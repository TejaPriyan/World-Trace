/**
 * Keeps the layers that are switched on up to date.
 *
 * Fast-changing layers (aircraft, ships, earthquakes, events, fires, weather) are read over one live stream when the
 * browser can open one; every other layer, and every layer when the stream is unavailable, is polled at the layer's
 * own cadence. Both paths obey the same rules:
 *   - nothing is requested while the tab is hidden;
 *   - a layer that needs a map area is not requested when the view is too wide, and says why instead;
 *   - a failed read keeps the last good records and marks the layer with the error;
 *   - repeated failures slow the polling down (exponential, capped) and honour a provider's retry-after;
 *   - a layer whose answer says a source is still loading is read again after a few seconds, then a little less often,
 *     instead of after its usual interval, and goes back to the usual interval once nothing is loading any more;
 *   - requests for a view that was left behind are cancelled.
 */
import type { ApiError, BBox } from '../core/types.ts';
import type { StreamErrorEvent, StreamHello, StreamLayerEvent } from '../server/handlers/stream.ts';
import { bboxParam, boxContains, boxSpan, requestBox, tooWideMessage } from './area.ts';
import type { ClientDeps, ClientError, FetchFn } from './api-client.ts';
import { CLIENT_LIMITS, fetchLayer } from './api-client.ts';
import type { AppState, AppStore, LayerState } from './app-store.ts';
import { emptyLayer, setLayer, withBlocked, withDelta, withFailure, withSnapshot } from './app-store.ts';
import type { LayerId } from './ui-layers.ts';
import { LAYER_BY_ID, LAYER_IDS } from './ui-layers.ts';

export interface StreamHandle {
  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void;
  close(): void;
  /** 0 connecting, 1 open, 2 closed: the same numbers EventSource uses. */
  readonly readyState: number;
}

export interface LiveEnv {
  fetch: FetchFn;
  apiBase?: string;
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  /** Null when the browser cannot open an event stream: every layer is polled. */
  openStream: ((url: string) => StreamHandle) | null;
  isHidden(): boolean;
  onVisibilityChange(listener: () => void): () => void;
  random?(): number;
}

export interface Live {
  start(): void;
  stop(): void;
  /** Read one layer now (or every layer that is on), whatever the schedule says. */
  refresh(id?: LayerId): void;
}

export const DEBOUNCE_MS = 350;
export const STREAM_RETRY_MS = 120_000;
export const STREAM_CONNECT_TIMEOUT_MS = 12_000;
export const MAX_POLL_BACKOFF = 8;
/** First wait before a polled layer is read again while one of its sources is still loading. */
export const PENDING_POLL_MS = 3000;
/** The longest of those waits; they grow by half each time up to here. */
export const PENDING_POLL_MAX_MS = 10_000;
/** After this many reads in a row that were still waiting, the layer goes back to its usual interval. */
export const PENDING_POLL_LIMIT = 20;

/** How long to wait before the next read when `reads` reads in a row have found a source still loading. */
export function pendingPollDelayMs(reads: number): number {
  return Math.min(PENDING_POLL_MAX_MS, Math.round(PENDING_POLL_MS * 1.5 ** Math.max(0, reads - 1)));
}

type Plan = { kind: 'off' } | { kind: 'wait' } | { kind: 'blocked'; reason: string } | { kind: 'go'; box: BBox | null; viaStream: boolean };

export function planLayer(s: AppState, id: LayerId, streamUsable: boolean): Plan {
  if (!s.enabled[id]) return { kind: 'off' };
  const ui = LAYER_BY_ID[id];
  let box: BBox | null = null;
  if (ui.usesArea || ui.needsArea) {
    if (!s.view) return { kind: 'wait' };
    const tooWide = tooWideMessage(ui.label, s.view.bbox, ui.maxSpanDeg);
    if (tooWide) return { kind: 'blocked', reason: tooWide };
    if (ui.minZoom !== null && s.view.zoom < ui.minZoom) return { kind: 'blocked', reason: `Zoom in to load ${ui.label.toLowerCase()}.` };
    box = requestBox(s.view.bbox);
  }
  return { kind: 'go', box, viaStream: streamUsable && ui.streamable };
}

function signature(s: AppState): string {
  const on = LAYER_IDS.filter((id) => s.enabled[id]).join(',');
  const v = s.view ? `${s.view.zoom.toFixed(1)}|${s.view.bbox.map((n) => n.toFixed(1)).join(',')}` : 'none';
  return `${on}#${v}#${s.settings.useStream ? 1 : 0}`;
}

interface Runner {
  timer: unknown;
  controller: AbortController | null;
  failures: number;
  /** Reads in a row whose answer said a source was still loading. */
  loadingReads: number;
  box: BBox | null;
}

interface StreamRun {
  handle: StreamHandle;
  ids: LayerId[];
  box: BBox | null;
  errorsInRow: number;
  watchdog: unknown;
  opened: boolean;
}

function parseJson(data: unknown): unknown {
  if (typeof data !== 'string') return null;
  try {
    return JSON.parse(data);
  } catch {
    return null;
  }
}

const isLayerEvent = (v: unknown): v is StreamLayerEvent => {
  if (typeof v !== 'object' || v === null) return false;
  const o = v as Record<string, unknown>;
  return typeof o.layer === 'string' && (o.mode === 'snapshot' || o.mode === 'delta') && Array.isArray(o.upserts) && Array.isArray(o.removed) && Array.isArray(o.sources) && Array.isArray(o.errors);
};

export function createLive(store: AppStore, env: LiveEnv): Live {
  const deps: ClientDeps = { fetch: env.fetch, apiBase: env.apiBase ?? '' };
  const rand = env.random ?? Math.random;
  const runners = new Map<LayerId, Runner>();
  let stream: StreamRun | null = null;
  let streamBlockedUntil = 0;
  let streamRetryTimer: unknown = null;
  let debounce: unknown = null;
  let lastSignature = '';
  let unsubStore: (() => void) | null = null;
  let unsubVisibility: (() => void) | null = null;
  let running = false;

  const runner = (id: LayerId): Runner => {
    let r = runners.get(id);
    if (!r) {
      r = { timer: null, controller: null, failures: 0, loadingReads: 0, box: null };
      runners.set(id, r);
    }
    return r;
  };
  const held = (id: LayerId): LayerState => store.get().layers[id];

  /* ---------------- polling ---------------- */

  function stopRunner(id: LayerId): void {
    const r = runners.get(id);
    if (!r) return;
    if (r.timer !== null) env.clearTimeout(r.timer);
    r.timer = null;
    r.controller?.abort();
    r.controller = null;
    r.failures = 0;
    r.loadingReads = 0;
    r.box = null;
  }

  function nextDelayMs(id: LayerId, errors: readonly (ApiError | ClientError)[], failures: number): number {
    const base = LAYER_BY_ID[id].pollSec * 1000;
    const backoff = failures > 0 ? Math.min(2 ** failures, MAX_POLL_BACKOFF) : 1;
    const retryAfter = Math.max(0, ...errors.map((e) => ('retryAfterSec' in e && typeof e.retryAfterSec === 'number' ? e.retryAfterSec : 0))) * 1000;
    const jitter = 1 + (rand() - 0.5) * 0.2;
    return Math.round(Math.max(base * backoff * jitter, retryAfter));
  }

  function schedule(id: LayerId, delayMs: number): void {
    const r = runner(id);
    if (r.timer !== null) env.clearTimeout(r.timer);
    r.timer = env.setTimeout(() => {
      r.timer = null;
      if (!running || env.isHidden()) return;
      const plan = planLayer(store.get(), id, false);
      if (plan.kind !== 'go') return;
      void readOnce(id, plan.box);
    }, delayMs);
  }

  async function readOnce(id: LayerId, box: BBox | null): Promise<void> {
    const r = runner(id);
    r.controller?.abort();
    const controller = new AbortController();
    r.controller = controller;
    r.box = box;
    const before = held(id);
    if (before.status === 'off' || before.status === 'idle' || before.status === 'blocked') setLayer(store, id, { ...emptyLayer('loading'), version: before.version });
    const res = await fetchLayer(deps, id, { bbox: box }, controller.signal);
    if (r.controller !== controller || controller.signal.aborted) return; // superseded or stopped
    r.controller = null;
    const now = env.now();
    const current = held(id);
    if (res.kind === 'ok') {
      r.failures = 0;
      const m = res.meta;
      setLayer(
        store,
        id,
        withSnapshot(
          current,
          {
            records: res.records,
            truncated: m.truncated,
            generatedAt: m.generatedAt,
            sources: m.sources,
            notes: m.notes,
            errors: res.errors,
            emptyReason: m.emptyReason,
            emptyDetail: m.emptyDetail,
          },
          'poll',
          now,
          box,
        ),
      );
      // A source that has not finished answering is still on its way into the server's cache: look again soon.
      const waiting = m.sources.some((x) => x.pending === true) || m.emptyReason === 'loading';
      if (waiting && r.loadingReads < PENDING_POLL_LIMIT) {
        r.loadingReads++;
        schedule(id, Math.min(pendingPollDelayMs(r.loadingReads), LAYER_BY_ID[id].pollSec * 1000));
      } else {
        if (!waiting) r.loadingReads = 0;
        schedule(id, nextDelayMs(id, [], 0));
      }
    } else if (res.kind === 'failed') {
      r.failures++;
      setLayer(store, id, withFailure(current.status === 'loading' ? { ...current, status: 'idle' } : current, res.errors));
      schedule(id, nextDelayMs(id, res.errors, r.failures));
    }
  }

  /** Make sure a polled layer is being read: now when it is due, otherwise on its schedule. */
  function ensurePoll(id: LayerId, box: BBox | null, view: BBox | null): void {
    const r = runner(id);
    const h = held(id);
    const inFlight = r.controller !== null;
    if (view && box) {
      const heldBox = r.box ?? h.requestBox;
      const inside = heldBox !== null && boxContains(heldBox, view);
      let zoomedWayIn = false;
      if (inside && h.truncated && heldBox) {
        const a = boxSpan(view);
        const b = boxSpan(heldBox);
        zoomedWayIn = a.width * a.height < 0.25 * b.width * b.height;
      }
      if (!inside || zoomedWayIn) {
        void readOnce(id, box);
        return;
      }
    }
    if (inFlight || r.timer !== null) return;
    const age = h.okAtMs === null ? Infinity : env.now() - h.okAtMs;
    if (h.status === 'ready' && age < LAYER_BY_ID[id].pollSec * 1000) schedule(id, LAYER_BY_ID[id].pollSec * 1000 - age);
    else void readOnce(id, box);
  }

  /* ---------------- stream ---------------- */

  function closeStream(state: 'off' | 'failed'): void {
    if (stream) {
      if (stream.watchdog !== null) env.clearTimeout(stream.watchdog);
      try {
        stream.handle.close();
      } catch {
        /* closing twice is harmless */
      }
      stream = null;
    }
    if (store.get().stream !== state) store.set({ stream: state });
  }

  function failStream(): void {
    closeStream('failed');
    streamBlockedUntil = env.now() + STREAM_RETRY_MS;
    if (streamRetryTimer !== null) env.clearTimeout(streamRetryTimer);
    streamRetryTimer = env.setTimeout(() => {
      streamRetryTimer = null;
      if (running) reconcile();
    }, STREAM_RETRY_MS);
    reconcile(); // the layers that were streamed fall back to polling at once
  }

  function applyLayerEvent(run: StreamRun, ev: StreamLayerEvent): void {
    const id = ev.layer as LayerId;
    if (!run.ids.includes(id)) return;
    const current = held(id);
    const now = env.now();
    if (ev.mode === 'snapshot') {
      setLayer(
        store,
        id,
        withSnapshot(
          current,
          { records: ev.upserts, total: ev.total, truncated: ev.truncated, generatedAt: ev.generatedAt, sources: ev.sources, notes: ev.notes, errors: ev.errors, emptyReason: ev.emptyReason, emptyDetail: ev.emptyDetail },
          'stream',
          now,
          run.box,
        ),
      );
    } else {
      setLayer(store, id, withDelta(current, ev, now));
    }
  }

  function openStream(ids: LayerId[], box: BBox | null): void {
    if (!env.openStream) return;
    const sp = new URLSearchParams({ layers: ids.join(',') });
    if (box) sp.set('bbox', bboxParam(box));
    if (ids.length === 1 && ids[0]) {
      sp.set('limit', String(CLIENT_LIMITS[ids[0]]));
    } else if (ids.length > 1) {
      sp.set('limits', ids.map((id) => `${id}:${CLIENT_LIMITS[id]}`).join(','));
    }
    let handle: StreamHandle;
    try {
      handle = env.openStream(`${env.apiBase ?? ''}/api/stream?${sp.toString()}`);
    } catch {
      streamBlockedUntil = env.now() + STREAM_RETRY_MS;
      return;
    }
    const run: StreamRun = { handle, ids, box, errorsInRow: 0, watchdog: null, opened: false };
    stream = run;
    store.set({ stream: 'connecting' });
    for (const id of ids) {
      const h = held(id);
      if (h.status === 'off' || h.status === 'idle' || h.status === 'blocked') setLayer(store, id, { ...emptyLayer('loading'), version: h.version });
    }
    run.watchdog = env.setTimeout(() => {
      if (stream === run && !run.opened) failStream();
    }, STREAM_CONNECT_TIMEOUT_MS);
    handle.addEventListener('hello', (e) => {
      if (stream !== run) return;
      const hello = parseJson(e.data) as StreamHello | null;
      if (!hello || typeof hello !== 'object') return;
      run.opened = true;
      run.errorsInRow = 0;
      if (run.watchdog !== null) env.clearTimeout(run.watchdog);
      run.watchdog = null;
      store.set({ stream: 'open' });
    });
    handle.addEventListener('layer', (e) => {
      if (stream !== run) return;
      const ev = parseJson(e.data);
      if (isLayerEvent(ev)) applyLayerEvent(run, ev);
    });
    handle.addEventListener('layer_error', (e) => {
      if (stream !== run) return;
      const ev = parseJson(e.data) as StreamErrorEvent | null;
      if (!ev || typeof ev.layer !== 'string' || !Array.isArray(ev.errors)) return;
      const id = ev.layer as LayerId;
      if (run.ids.includes(id)) setLayer(store, id, withFailure(held(id).status === 'loading' ? { ...held(id), status: 'idle' } : held(id), ev.errors));
    });
    handle.addEventListener('bye', () => {
      // The server is closing on purpose (time limit, slow reader). The browser reconnects by itself.
      if (stream === run) store.set({ stream: 'connecting' });
    });
    handle.addEventListener('error', () => {
      if (stream !== run) return;
      run.errorsInRow++;
      if (handle.readyState === 2 || run.errorsInRow >= 3) failStream();
      else store.set({ stream: 'connecting' });
    });
  }

  function ensureStream(ids: LayerId[], boxes: Map<LayerId, BBox | null>, view: BBox | null): void {
    if (ids.length === 0) {
      if (stream) closeStream('off');
      return;
    }
    // One box serves every layer on the stream; layers that ignore the area are unaffected by it.
    const needsBox = ids.some((id) => boxes.get(id));
    const wanted = needsBox && view ? requestBox(view) : null;
    if (stream && sameIds(stream.ids, ids)) {
      if (!needsBox) return;
      if (stream.box && view && boxContains(stream.box, view)) {
        const a = boxSpan(view);
        const b = boxSpan(stream.box);
        if (a.width * a.height >= 0.25 * b.width * b.height) return; // still the right size of area
      }
    }
    if (stream) closeStream('off');
    openStream(ids, wanted);
  }

  const sameIds = (a: readonly LayerId[], b: readonly LayerId[]): boolean => a.length === b.length && a.every((x) => b.includes(x));

  /* ---------------- reconcile ---------------- */

  function pauseAll(): void {
    for (const id of runners.keys()) {
      const r = runner(id);
      if (r.timer !== null) env.clearTimeout(r.timer);
      r.timer = null;
      r.controller?.abort();
      r.controller = null;
    }
    if (stream) closeStream('off');
  }

  function reconcile(): void {
    if (!running) return;
    const s = store.get();
    if (env.isHidden()) {
      pauseAll();
      return;
    }
    const streamUsable = s.settings.useStream && env.openStream !== null && env.now() >= streamBlockedUntil;
    const streamIds: LayerId[] = [];
    const boxes = new Map<LayerId, BBox | null>();
    for (const id of LAYER_IDS) {
      const plan = planLayer(s, id, streamUsable);
      const h = held(id);
      switch (plan.kind) {
        case 'off':
          stopRunner(id);
          if (h.status !== 'off') setLayer(store, id, { ...emptyLayer('off'), version: h.version + 1 });
          break;
        case 'wait':
          stopRunner(id);
          if (h.status === 'off') setLayer(store, id, emptyLayer('idle'));
          break;
        case 'blocked':
          stopRunner(id);
          if (h.status !== 'blocked' || h.blockedReason !== plan.reason) setLayer(store, id, { ...withBlocked(plan.reason), version: h.version + 1 });
          break;
        case 'go':
          if (plan.viaStream) {
            stopRunner(id);
            streamIds.push(id);
            boxes.set(id, plan.box);
          } else {
            ensurePoll(id, plan.box, s.view?.bbox ?? null);
          }
          break;
      }
    }
    ensureStream(streamIds, boxes, s.view?.bbox ?? null);
  }

  /* ---------------- public ---------------- */

  function onStoreChange(): void {
    if (!running) return;
    const sig = signature(store.get());
    if (sig === lastSignature) return;
    lastSignature = sig;
    if (debounce !== null) env.clearTimeout(debounce);
    debounce = env.setTimeout(() => {
      debounce = null;
      reconcile();
    }, DEBOUNCE_MS);
  }

  return {
    start() {
      if (running) return;
      running = true;
      lastSignature = signature(store.get());
      unsubStore = store.subscribe(onStoreChange);
      unsubVisibility = env.onVisibilityChange(() => {
        if (env.isHidden()) pauseAll();
        else reconcile();
      });
      reconcile();
    },
    stop() {
      running = false;
      unsubStore?.();
      unsubVisibility?.();
      unsubStore = unsubVisibility = null;
      if (debounce !== null) env.clearTimeout(debounce);
      if (streamRetryTimer !== null) env.clearTimeout(streamRetryTimer);
      debounce = streamRetryTimer = null;
      for (const id of [...runners.keys()]) stopRunner(id);
      if (stream) closeStream('off');
    },
    refresh(id) {
      if (!running) return;
      const s = store.get();
      for (const lid of id ? [id] : LAYER_IDS) {
        const plan = planLayer(s, lid, false);
        if (plan.kind === 'go') void readOnce(lid, plan.box);
      }
    },
  };
}
