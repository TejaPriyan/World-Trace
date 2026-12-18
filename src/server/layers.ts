/**
 * The route engine shared by every data layer (`/api/cameras`, `/api/flights`, ...): validate the query, pick the
 * sources, run them through the cache/health/back-off machinery, apply backup sources, filter to the map area, sort,
 * and build one honest envelope. A layer is a LayerSpec; there is no per-layer copy of this logic.
 */
import type { Connector, ConnectorQuery, ParamDef } from '../core/connector.ts';
import type { ListQuery, ParseResult } from '../core/params.ts';
import type { SourceResult } from '../core/run-source.ts';
import type { ApiEnvelope, DataCategory, RecordList, WtRecord } from '../core/types.ts';
import type { AppContext } from './app.ts';
import type { Handler } from './http-util.ts';
import { buildRecordEnvelope, cacheControlFor, envelopeResponse, errorEnvelope } from '../core/envelope.ts';
import { geometryIntersectsBbox } from '../core/geo.ts';
import { parseListQuery } from '../core/params.ts';
import { runSource } from '../core/run-source.ts';
import { echoQuery, echoRaw, guard } from './http-util.ts';

export interface LayerSpec {
  /** Route name, e.g. "cameras". */
  name: string;
  /** Sources of these categories belong to the layer. */
  categories: readonly DataCategory[];
  /** Values accepted by ?category=, when the layer mixes several. */
  selectableCategories?: readonly DataCategory[];
  defaultLimit: number;
  maxLimit: number;
  /**
   * The limit handed to connectors. It is the same for every caller because the cache key does not include the
   * caller's limit: the user's own limit is applied afterwards, when the answer is built.
   */
  fetchLimit: number;
  requireBbox?: boolean;
  maxBboxSpanDeg?: number;
  /** "filter": keep what is inside the map area. "ignore": the area means nothing here (news, statistics). */
  area: 'filter' | 'ignore';
  /** Query parameters of the layer itself (the connectors' own parameters are added automatically). */
  extra?: readonly ParamDef[];
  filter?: (records: WtRecord[], q: ListQuery) => WtRecord[];
  sort?: (a: WtRecord, b: WtRecord) => number;
  /** Also ask the backup source when the primary answered but found nothing (aircraft: coverage is uneven). */
  fallbackOnEmpty?: boolean;
  /** Cache-Control s-maxage for the HTTP response. */
  cacheSec: number;
  /** How often the SSE stream re-reads this layer. */
  pushEverySec: number;
}

/** How long a layer's reply waits for its slowest sources by default, in seconds (LAYER_SOFT_DEADLINE_SEC). */
export const DEFAULT_SOFT_DEADLINE_SEC = 6;
/** A backup source is always given at least this long, even when the primaries used up the layer's whole wait. */
const MIN_BACKUP_WAIT_MS = 1500;

export interface LayerRun {
  envelope: RecordList;
  /** Records that matched, before the caller's limit. */
  total: number;
  results: SourceResult[];
}

export type LayerOutcome = { ok: true; run: LayerRun } | { ok: false; envelope: ApiEnvelope<null> };

export function candidatesFor(app: AppContext, spec: LayerSpec): Connector[] {
  return app.rt.registry.list().filter((c) => spec.categories.includes(c.def.category));
}

function unionParams(spec: LayerSpec, candidates: readonly Connector[]): ParamDef[] {
  const out = new Map<string, ParamDef>();
  for (const p of spec.extra ?? []) out.set(p.name, p);
  for (const c of candidates) for (const p of c.params ?? []) if (!out.has(p.name)) out.set(p.name, p);
  return [...out.values()];
}

/** Only the parameters a connector declares reach it, so unrelated parameters never split its cache. */
export function pickParams(c: Connector, params: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of c.params ?? []) {
    const v = params[p.name];
    if (v !== undefined) out[p.name] = v;
  }
  return out;
}

/** True when the source produced a usable answer (fresh or served from cache after a failure). */
function isUsable(r: SourceResult): boolean {
  return (r.report.status === 'working' || r.report.status === 'stale') && (r.error === undefined || r.records.length > 0);
}

/** A copy of the record without the provider's original fields (list responses leave them out; detail responses keep them). */
export function stripOriginal(r: WtRecord): WtRecord {
  if (r.original === undefined) return r;
  const { original: _dropped, ...rest } = r;
  return rest as WtRecord;
}

/** Validate a layer's query string. Cheap and side-effect free, so the SSE route can reject a bad request up front. */
export function parseLayerQuery(app: AppContext, spec: LayerSpec, sp: URLSearchParams): ParseResult<ListQuery> {
  return parseListQuery(sp, {
    defaultLimit: spec.defaultLimit,
    maxLimit: spec.maxLimit,
    requireBbox: spec.requireBbox === true,
    ...(spec.maxBboxSpanDeg !== undefined ? { maxBboxSpanDeg: spec.maxBboxSpanDeg } : {}),
    ...(spec.selectableCategories ? { categories: spec.selectableCategories } : {}),
    extra: unionParams(spec, candidatesFor(app, spec)),
  });
}

export interface RunLayerOptions {
  includeOriginal?: boolean;
  /** How long to wait for the slowest sources, in ms; 0 waits for all of them. Default: LAYER_SOFT_DEADLINE_SEC (6 s). */
  softDeadlineMs?: number;
}

export async function runLayer(app: AppContext, spec: LayerSpec, sp: URLSearchParams, opts: RunLayerOptions = {}): Promise<LayerOutcome> {
  const nowMs = app.rt.now();
  const candidates = candidatesFor(app, spec);
  const parsed = parseLayerQuery(app, spec, sp);
  if (!parsed.ok) return { ok: false, envelope: errorEnvelope(parsed.errors, nowMs, echoRaw(sp)) };
  const q = parsed.value;
  const echo = echoQuery(q);

  let chosen = candidates;
  if (q.category) chosen = chosen.filter((c) => c.def.category === q.category);
  let explicit = false;
  if (q.sources) {
    explicit = true;
    const byId = new Map(candidates.map((c) => [c.def.id, c] as const));
    const unknown = q.sources.filter((id) => !byId.has(id));
    if (unknown.length > 0) {
      return {
        ok: false,
        envelope: errorEnvelope(
          [{ code: 'invalid_parameter', message: `Not a source of the ${spec.name} layer: ${unknown.join(', ')}.`, hint: `sources=${candidates.map((c) => c.def.id).join(',')}` }],
          nowMs,
          echo,
        ),
      };
    }
    chosen = q.sources.flatMap((id) => byId.get(id) ?? []);
  }

  const queryFor = (c: Connector): ConnectorQuery => ({
    bbox: spec.area === 'filter' ? q.bbox : null,
    limit: spec.fetchLimit,
    q: c.searchable === true ? q.q : null,
    params: pickParams(c, q.params),
  });
  // The reply does not wait for the slowest source. One that is still loading when the wait is over is reported as such
  // and keeps loading in the background, so the next read finds it in the cache; the others are not held up by it.
  const softMs = opts.softDeadlineMs ?? app.rt.env.number('LAYER_SOFT_DEADLINE_SEC', DEFAULT_SOFT_DEADLINE_SEC, { min: 1, max: 120 }) * 1000;
  const waitEndsAt = Date.now() + softMs;
  const remainingMs = (): number => (softMs > 0 ? Math.max(MIN_BACKUP_WAIT_MS, waitEndsAt - Date.now()) : 0);
  const run = (c: Connector, waitMs: number): Promise<SourceResult> => runSource(app.rt, c, queryFor(c), { softDeadlineMs: waitMs });

  // Backup sources run only when their primary could not answer (or, where the layer says so, found nothing),
  // unless the caller named sources explicitly.
  const primaries = explicit ? chosen : chosen.filter((c) => !c.def.fallbackFor);
  const backups = explicit ? [] : chosen.filter((c) => c.def.fallbackFor);
  const backupFor = new Map(backups.map((b) => [b.def.id, b.def.fallbackFor] as const));
  const results = await Promise.all(primaries.map((c) => run(c, Math.max(0, softMs))));
  const notes: string[] = [];
  for (const backup of backups) {
    const primary = results.find((r) => r.sourceId === backup.def.fallbackFor);
    let reason: string | null = null;
    if (!primary) reason = null;
    else if (primary.report.pending === true && primary.records.length === 0) {
      reason = `${primary.report.name} is slow to answer, so the backup source ${backup.def.name} was asked as well.`;
    } else if (!isUsable(primary)) {
      const why = primary.error?.message ?? primary.report.message ?? primary.report.status;
      reason = `${primary.report.name} could not answer (${why.replace(/\.$/, '')}), so the backup source ${backup.def.name} was used.`;
    } else if (spec.fallbackOnEmpty === true && primary.records.length === 0) {
      reason = `${primary.report.name} found nothing for this area, so ${backup.def.name} was asked as well.`;
    } else continue;
    const coveredByEarlierBackup = results.some(
      (r) => backupFor.get(r.sourceId) === backup.def.fallbackFor && isUsable(r) && (spec.fallbackOnEmpty !== true || r.records.length > 0),
    );
    if (coveredByEarlierBackup) continue;
    if (reason) notes.push(reason);
    results.push(await run(backup, remainingMs()));
  }
  for (const r of results) {
    if (r.report.pending !== true) continue;
    notes.push(
      r.records.length > 0
        ? `${r.report.name} is slow to answer; its older data is shown meanwhile.`
        : `${r.report.name} is still loading and is not included yet.`,
    );
  }

  const merged = new Map<string, WtRecord>();
  for (const r of results) for (const rec of r.records) if (!merged.has(rec.id)) merged.set(rec.id, rec);
  const fetched = [...merged.values()];
  app.index.put(fetched, nowMs);

  let records = fetched;
  let noLocation = 0;
  if (q.bbox && spec.area === 'filter') {
    const box = q.bbox;
    records = records.filter((r) => {
      if (!r.geometry) {
        noLocation++;
        return false;
      }
      return geometryIntersectsBbox(r.geometry, box);
    });
  }
  if (q.q) {
    const needle = q.q.toLowerCase();
    const own = new Set(chosen.filter((c) => c.searchable === true).map((c) => c.def.id));
    records = records.filter((r) => own.has(r.sourceId) || `${r.title} ${r.summary ?? ''}`.toLowerCase().includes(needle));
  }
  if (spec.filter) records = spec.filter(records, q);
  if (spec.sort) records = [...records].sort(spec.sort);
  if (noLocation > 0) {
    notes.push(`${noLocation} record${noLocation === 1 ? ' has' : 's have'} no location and ${noLocation === 1 ? 'is' : 'are'} left out when a map area is requested.`);
  }

  const shown = records.slice(0, q.limit).map((r) => (opts.includeOriginal === true ? r : stripOriginal(r)));
  const envelope = buildRecordEnvelope({ records: shown, limit: q.limit, results, query: echo, bbox: q.bbox, nowMs, totalBeforeLimit: records.length, notes });
  if (shown.length === 0 && fetched.length > 0 && q.bbox && spec.area === 'filter' && !results.some((r) => r.report.pending === true)) {
    envelope.meta.emptyReason = 'no_coverage';
    envelope.meta.emptyDetail = `The sources hold ${fetched.length} record${fetched.length === 1 ? '' : 's'}, but none inside this map area.`;
  }
  return { ok: true, run: { envelope, total: records.length, results } };
}

export function layerHandler(spec: LayerSpec): Handler {
  return async (req, app) => {
    const limited = guard(req, app);
    if (limited) return limited;
    const url = new URL(req.url);
    const out = await runLayer(app, spec, url.searchParams, { includeOriginal: url.searchParams.get('original') === '1' });
    if (!out.ok) return envelopeResponse(out.envelope);
    return envelopeResponse(out.run.envelope, { cacheControl: cacheControlFor(spec.cacheSec) });
  };
}
