/**
 * GET /api/stream?layers=flights,earthquakes&bbox=west,south,east,north[&limit=N]
 *
 * Live updates over Server-Sent Events (protocol version 1). Each requested layer is re-read on its own schedule
 * through the same cache, health and back-off machinery as the plain /api routes, so many viewers share one upstream
 * request. The stream carries what the providers returned and nothing else.
 *
 *   event: hello        { protocol, serverTime, layers: [{name, everySec}], maxSeconds, note }
 *   event: layer        { layer, mode: "snapshot" | "delta", generatedAt, total, count, upserts: Record[],
 *                         removed: string[], sources, notes, errors, truncated, emptyReason?, emptyDetail? }
 *   event: layer_error  { layer, errors }       the layer could not be read; what the client holds stays in place
 *   event: bye          { reason }              the server is closing (max_duration, slow_client)
 *   : ping                                       a comment every few seconds, so proxies keep the connection open
 *
 * The first "layer" event of a layer is a full snapshot; later ones carry only records that appeared or changed
 * (upserts) and ids that left the view (removed). A failed read never removes anything. A source that is slow to answer
 * does not hold a layer back: the layer is sent with what is ready, the slow source is marked `pending` in `sources`
 * (and `emptyReason` is "loading" while nothing at all has arrived), and the layer is read again after a few seconds
 * instead of after its usual interval, so the slow source's records arrive as soon as it answers. The connection is
 * closed after `maxSeconds`; EventSource reconnects and receives a fresh snapshot. A client that stops reading is dropped.
 * Where this stream cannot be used (some proxies buffer it), the plain /api routes give the same data.
 */
import type { ApiError, EmptyReason, SourceReport, WtRecord } from '../../core/types.ts';
import type { Handler } from '../http-util.ts';
import type { LayerSpec } from '../layers.ts';
import { envelopeResponse, errorEnvelope, errorResponse, isFailureCode } from '../../core/envelope.ts';
import { shortHash } from '../../core/hash.ts';
import { badRequest, echoRaw, guard } from '../http-util.ts';
import { LAYERS } from '../layer-specs.ts';
import { parseLayerQuery, runLayer } from '../layers.ts';

export const STREAM_PROTOCOL = 1;

export interface StreamOptions {
  /** Milliseconds between `: ping` comments. Default 20 000. */
  heartbeatMs?: number;
  /** The connection is closed after this many seconds. Default 900. */
  maxSeconds?: number;
  /** Floor for how often one layer is re-read, in ms. Default: STREAM_MIN_INTERVAL_SEC (5 s). */
  minIntervalMs?: number;
  /** Overrides each layer's own push interval (tests). */
  intervalMs?: (spec: LayerSpec) => number;
  /** Most layers one connection may ask for. Default 6. */
  maxLayers?: number;
  /** How soon a layer with a source still loading is read again, in ms (never later than its usual interval). Default 3000. */
  pendingRetickMs?: number;
  /** How long one read of a layer waits for its slowest source, in ms (tests). Default: LAYER_SOFT_DEADLINE_SEC. */
  softDeadlineMs?: number;
}

export interface StreamHello {
  protocol: number;
  serverTime: string;
  layers: { name: string; everySec: number }[];
  maxSeconds: number;
  note: string;
}

export interface StreamLayerEvent {
  layer: string;
  mode: 'snapshot' | 'delta';
  generatedAt: string;
  /** Records that matched, before the limit. */
  total: number;
  /** Records in the current view (after the limit). */
  count: number;
  upserts: WtRecord[];
  removed: string[];
  sources: SourceReport[];
  notes: string[];
  errors: ApiError[];
  truncated: boolean;
  emptyReason?: EmptyReason;
  emptyDetail?: string;
}

export interface StreamErrorEvent {
  layer: string;
  errors: ApiError[];
}

/** Query keys that are never handed on to a layer: they are the stream's own, or would mean different things per layer. */
const NOT_PASSED_ON = new Set(['layers', 'sources', 'category', 'q', 'limit', 'limits', 'original']);
/** A client this many unread messages behind is dropped. */
const STALL_CHUNKS = 32;

function frame(event: string, data: unknown): string {
  // JSON.stringify never emits a raw newline, so one data line is always valid.
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/** What makes a record "changed" for the delta: everything except when WORLDTRACE fetched it. */
function fingerprint(r: WtRecord): string {
  return shortHash(JSON.stringify([r.observedAt, r.publishedAt, r.freshness, r.title, r.summary, r.geometry, r.meta]));
}

/** Parse optional `limits=earthquakes:1500,events:800` per-layer limit overrides. */
function parsePerLayerLimits(raw: string | null): Map<string, string> | null {
  const out = new Map<string, string>();
  if (raw === null || raw.trim() === '') return out;
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const colon = trimmed.indexOf(':');
    if (colon <= 0 || colon === trimmed.length - 1) return null;
    const name = trimmed.slice(0, colon).trim();
    const val = trimmed.slice(colon + 1).trim();
    if (!Object.hasOwn(LAYERS, name) || !/^\d{1,6}$/.test(val) || Number(val) < 1) return null;
    out.set(name, val);
  }
  return out;
}

function paramsFor(spec: LayerSpec, source: URLSearchParams, perLayerLimits: ReadonlyMap<string, string>): URLSearchParams {
  const sp = new URLSearchParams();
  for (const [k, v] of source.entries()) if (!NOT_PASSED_ON.has(k)) sp.append(k, v);
  const raw = perLayerLimits.get(spec.name) ?? source.get('limit');
  if (raw !== null && raw !== '') {
    // A valid limit above this layer's maximum is clamped; anything else is kept so that validation reports it.
    sp.set('limit', /^\d{1,6}$/.test(raw) && Number(raw) >= 1 ? String(Math.min(Number(raw), spec.maxLimit)) : raw);
  }
  return sp;
}

export function createStreamHandler(opts: StreamOptions = {}): Handler {
  const heartbeatMs = opts.heartbeatMs ?? 20_000;
  const maxSeconds = opts.maxSeconds ?? 900;
  const maxLayers = opts.maxLayers ?? 6;
  const pendingRetickMs = Math.max(250, opts.pendingRetickMs ?? 3000);

  return async (req, app) => {
    const limited = guard(req, app, 2);
    if (limited) return limited;

    const url = new URL(req.url);
    const layerList = Object.keys(LAYERS).join(',');
    const rawLayers = url.searchParams.get('layers');
    if (!rawLayers) return badRequest(app, 'layers is required.', `layers=flights,earthquakes (any of: ${layerList})`);
    const names = [...new Set(rawLayers.split(',').map((s) => s.trim()).filter(Boolean))];
    if (names.length === 0 || names.length > maxLayers) return badRequest(app, `layers must name between 1 and ${maxLayers} layers.`, `Any of: ${layerList}`);
    const unknown = names.filter((n) => !Object.hasOwn(LAYERS, n));
    if (unknown.length > 0) return badRequest(app, `Unknown layer: ${unknown.join(', ')}.`, `Any of: ${layerList}`);

    const perLayerLimits = parsePerLayerLimits(url.searchParams.get('limits'));
    if (perLayerLimits === null) {
      return badRequest(app, 'limits must be comma-separated layer:positive-integer pairs.', 'limits=earthquakes:1500,events:800');
    }

    // Validate every layer's query before opening anything, so a bad request gets a normal 400 and not a dead stream.
    const plan: { spec: LayerSpec; sp: URLSearchParams }[] = [];
    for (const name of names) {
      const spec = LAYERS[name];
      if (!spec) continue;
      const sp = paramsFor(spec, url.searchParams, perLayerLimits);
      const parsed = parseLayerQuery(app, spec, sp);
      if (!parsed.ok) {
        const errors = parsed.errors.map((e) => ({ ...e, message: `${spec.name}: ${e.message}` }));
        return envelopeResponse(errorEnvelope(errors, app.rt.now(), echoRaw(url.searchParams)));
      }
      plan.push({ spec, sp });
    }

    if (app.streams.open >= app.streams.max) {
      const res = errorResponse('rate_limited', 'This server has as many live streams open as it allows. Try again shortly, or use the plain /api routes.', app.rt.now(), {
        retryAfterSec: 30,
        hint: 'Retry in 30 s.',
      });
      res.headers.set('retry-after', '30');
      return res;
    }

    const floorMs = opts.minIntervalMs ?? app.rt.env.number('STREAM_MIN_INTERVAL_SEC', 5, { min: 1, max: 3600 }) * 1000;
    const intervalFor = (spec: LayerSpec): number => Math.max(floorMs, opts.intervalMs ? opts.intervalMs(spec) : spec.pushEverySec * 1000);

    const enc = new TextEncoder();
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const known = new Map<string, Map<string, string>>();
    const running = new Set<string>();
    let closed = false;
    let controller: ReadableStreamDefaultController<Uint8Array> | null = null;

    function finish(reason?: string): void {
      if (closed) return;
      closed = true;
      for (const t of timers) clearTimeout(t);
      timers.clear();
      app.streams.open = Math.max(0, app.streams.open - 1);
      req.signal.removeEventListener('abort', onAbort);
      if (controller) {
        try {
          if (reason) controller.enqueue(enc.encode(frame('bye', { reason })));
          controller.close();
        } catch {
          /* already closed or errored */
        }
      }
    }
    function onAbort(): void {
      finish();
    }
    function write(text: string): void {
      if (closed || !controller) return;
      const room = controller.desiredSize;
      if (room !== null && room < -STALL_CHUNKS) {
        app.rt.log.warn('closing a live stream whose client stopped reading');
        finish('slow_client');
        return;
      }
      try {
        controller.enqueue(enc.encode(text));
      } catch {
        finish();
      }
    }
    function later(fn: () => void, ms: number): void {
      if (closed) return;
      const t = setTimeout(() => {
        timers.delete(t);
        fn();
      }, ms);
      timers.add(t);
    }

    async function tick(spec: LayerSpec, sp: URLSearchParams): Promise<void> {
      if (closed || running.has(spec.name)) return;
      running.add(spec.name);
      let sourceStillLoading = false;
      try {
        const out = await runLayer(app, spec, sp, opts.softDeadlineMs !== undefined ? { softDeadlineMs: opts.softDeadlineMs } : {});
        if (closed) return;
        if (!out.ok) {
          write(frame('layer_error', { layer: spec.name, errors: out.envelope.errors } satisfies StreamErrorEvent));
          return;
        }
        const env = out.run.envelope;
        sourceStillLoading = out.run.results.some((r) => r.report.pending === true);
        const failed = env.errors.some((e) => isFailureCode(e.code));
        if (env.data.length === 0 && failed && !sourceStillLoading) {
          // Nothing could be read. Say so, and do not tell the client that everything it holds has disappeared.
          write(frame('layer_error', { layer: spec.name, errors: env.errors } satisfies StreamErrorEvent));
          return;
        }
        const previous = known.get(spec.name);
        const next = new Map<string, string>();
        const upserts: WtRecord[] = [];
        for (const r of env.data) {
          const fp = fingerprint(r);
          next.set(r.id, fp);
          if (!previous || previous.get(r.id) !== fp) upserts.push(r);
        }
        const removed = previous ? [...previous.keys()].filter((id) => !next.has(id)) : [];
        known.set(spec.name, next);
        const event: StreamLayerEvent = {
          layer: spec.name,
          mode: previous ? 'delta' : 'snapshot',
          generatedAt: env.meta.generatedAt,
          total: out.run.total,
          count: env.data.length,
          upserts,
          removed,
          sources: env.meta.sources,
          notes: env.meta.notes ?? [],
          errors: env.errors,
          truncated: env.meta.truncated,
          ...(env.meta.emptyReason ? { emptyReason: env.meta.emptyReason } : {}),
          ...(env.meta.emptyDetail ? { emptyDetail: env.meta.emptyDetail } : {}),
        };
        write(frame('layer', event));
      } catch (e) {
        app.rt.log.error('live stream layer crashed', { layer: spec.name, error: e instanceof Error ? { name: e.name, message: e.message, stack: e.stack } : String(e) });
        write(frame('layer_error', { layer: spec.name, errors: [{ code: 'internal_error', message: 'WORLDTRACE hit an unexpected error reading this layer.' }] } satisfies StreamErrorEvent));
      } finally {
        running.delete(spec.name);
        // A layer with a source still loading is read again soon: the source's answer is already on its way into the cache.
        later(() => void tick(spec, sp), sourceStillLoading ? Math.min(intervalFor(spec), pendingRetickMs) : intervalFor(spec));
      }
    }

    app.streams.open++;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
      },
      cancel() {
        finish();
      },
    });
    req.signal.addEventListener('abort', onAbort, { once: true });

    write('retry: 5000\n\n');
    const hello: StreamHello = {
      protocol: STREAM_PROTOCOL,
      serverTime: new Date(app.rt.now()).toISOString(),
      layers: plan.map(({ spec }) => ({ name: spec.name, everySec: Math.round(intervalFor(spec) / 1000) })),
      maxSeconds,
      note: 'Each layer starts with a full snapshot and then sends only changes. If a layer reports an error, the last data stays in place and is not removed.',
    };
    write(frame('hello', hello));
    const beat = (): void => {
      write(': ping\n\n');
      later(beat, heartbeatMs);
    };
    later(beat, heartbeatMs);
    later(() => finish('max_duration'), maxSeconds * 1000);
    for (const { spec, sp } of plan) void tick(spec, sp);

    return new Response(body, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store, no-transform',
        'x-accel-buffering': 'no',
        'x-content-type-options': 'nosniff',
      },
    });
  };
}
