/**
 * The browser's side of the WORLDTRACE API. Every function takes `fetch` from its caller, so tests can script the
 * server. Nothing here throws: a failure comes back as a value that says what failed, and the caller keeps showing
 * whatever it already holds (an unreachable server never empties the map).
 */
import type { ApiEnvelope, ApiError, BBox, ListMeta, WtRecord } from '../core/types.ts';
import type { HealthData } from '../server/handlers/health.ts';
import type { CameraStreamData, RecordDetail } from '../server/handlers/records.ts';
import type { SearchData } from '../server/handlers/search.ts';
import type { SourcesData } from '../server/handlers/sources.ts';
import { bboxParam } from './area.ts';
import type { LayerId } from './ui-layers.ts';

export type ClientErrorCode = ApiError['code'] | 'server_unreachable' | 'bad_response';
export interface ClientError {
  code: ClientErrorCode;
  message: string;
  sourceId?: string;
  hint?: string;
  docsUrl?: string;
  retryAfterSec?: number;
}

export type FetchInit = RequestInit & { cache?: 'default' | 'no-store' | 'reload' | 'no-cache' | 'force-cache' | 'only-if-cached' };
export type FetchFn = (input: string, init?: FetchInit) => Promise<Response>;

export interface ClientDeps {
  fetch: FetchFn;
  /** Prefix for every path. Empty for the same origin. */
  apiBase?: string;
}

/** A request that reached the server and got an envelope back, or one that did not. */
export type Fetched<T> =
  | { kind: 'envelope'; httpStatus: number; env: ApiEnvelope<T | null> }
  | { kind: 'failed'; error: ClientError }
  | { kind: 'aborted' };

function isEnvelope(v: unknown): v is ApiEnvelope<unknown> {
  if (typeof v !== 'object' || v === null) return false;
  const o = v as Record<string, unknown>;
  return typeof o.ok === 'boolean' && Array.isArray(o.errors) && typeof o.meta === 'object' && o.meta !== null && 'data' in o;
}

export async function fetchEnvelope<T>(deps: ClientDeps, path: string, signal?: AbortSignal): Promise<Fetched<T>> {
  let res: Response;
  try {
    res = await deps.fetch(`${deps.apiBase ?? ''}${path}`, { signal, headers: { accept: 'application/json' }, cache: 'no-store' });
  } catch (e) {
    if (signal?.aborted || (e instanceof Error && e.name === 'AbortError')) return { kind: 'aborted' };
    return { kind: 'failed', error: { code: 'server_unreachable', message: 'Could not reach the WORLDTRACE server.', hint: 'Check your connection. Data already on screen stays in place.' } };
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    if (signal?.aborted) return { kind: 'aborted' };
    return { kind: 'failed', error: { code: 'bad_response', message: `The server answered with something that is not JSON (HTTP ${res.status}).` } };
  }
  if (!isEnvelope(body)) return { kind: 'failed', error: { code: 'bad_response', message: `The server's answer was not in the expected shape (HTTP ${res.status}).` } };
  return { kind: 'envelope', httpStatus: res.status, env: body as ApiEnvelope<T | null> };
}

/* ------------------------------------------------------------------ */
/* Layers                                                              */
/* ------------------------------------------------------------------ */

/** How many records to ask each layer for. At or below the server's own maximum. */
export const CLIENT_LIMITS: Readonly<Record<LayerId, number>> = {
  cameras: 5000,
  flights: 3000,
  vessels: 2000,
  news: 100,
  events: 800,
  earthquakes: 1500,
  fires: 8000,
  weather: 100,
  airquality: 500,
  satellites: 100,
  launches: 50,
  infrastructure: 3000,
  outbreaks: 30,
  cyber: 100,
  economy: 50,
};

export function layerPath(id: LayerId, opts: { bbox?: BBox | null; limit?: number; extra?: Record<string, string> } = {}): string {
  const sp = new URLSearchParams();
  if (opts.bbox) sp.set('bbox', bboxParam(opts.bbox));
  sp.set('limit', String(opts.limit ?? CLIENT_LIMITS[id]));
  for (const [k, v] of Object.entries(opts.extra ?? {})) sp.set(k, v);
  return `/api/${id}?${sp.toString()}`;
}

export type LayerFetch =
  | { kind: 'ok'; records: WtRecord[]; meta: ListMeta; errors: ApiError[] }
  /** Nothing could be read. The caller keeps what it holds. */
  | { kind: 'failed'; errors: (ApiError | ClientError)[] }
  | { kind: 'aborted' };

export async function fetchLayer(deps: ClientDeps, id: LayerId, opts: { bbox?: BBox | null; limit?: number; extra?: Record<string, string> } = {}, signal?: AbortSignal): Promise<LayerFetch> {
  const r = await fetchEnvelope<WtRecord[]>(deps, layerPath(id, opts), signal);
  if (r.kind === 'aborted') return r;
  if (r.kind === 'failed') return { kind: 'failed', errors: [r.error] };
  const { env } = r;
  if (!Array.isArray(env.data)) return { kind: 'failed', errors: env.errors.length > 0 ? env.errors : [{ code: 'bad_response', message: 'The server answered without a list of records.' }] };
  if (!env.ok && env.data.length === 0) return { kind: 'failed', errors: env.errors };
  return { kind: 'ok', records: env.data, meta: env.meta, errors: env.errors };
}

/* ------------------------------------------------------------------ */
/* One record, one camera, health, sources, search                     */
/* ------------------------------------------------------------------ */

export type Loaded<T> = { kind: 'ok'; data: T; meta: ListMeta; errors: ApiError[] } | { kind: 'failed'; errors: (ApiError | ClientError)[] } | { kind: 'aborted' };

async function loadItem<T>(deps: ClientDeps, path: string, signal?: AbortSignal): Promise<Loaded<T>> {
  const r = await fetchEnvelope<T>(deps, path, signal);
  if (r.kind === 'aborted') return r;
  if (r.kind === 'failed') return { kind: 'failed', errors: [r.error] };
  if (r.env.data === null || r.env.data === undefined) return { kind: 'failed', errors: r.env.errors.length > 0 ? r.env.errors : [{ code: 'not_found', message: 'The server has no such item.' }] };
  return { kind: 'ok', data: r.env.data, meta: r.env.meta, errors: r.env.errors };
}

export const fetchRecordDetail = (deps: ClientDeps, id: string, opts: { refresh?: boolean } = {}, signal?: AbortSignal): Promise<Loaded<RecordDetail>> =>
  loadItem<RecordDetail>(deps, `/api/records/${encodeURIComponent(id)}${opts.refresh ? '?refresh=1' : ''}`, signal);

export const fetchCameraDetail = (deps: ClientDeps, id: string, opts: { refresh?: boolean } = {}, signal?: AbortSignal): Promise<Loaded<RecordDetail>> =>
  loadItem<RecordDetail>(deps, `/api/cameras/${encodeURIComponent(id)}${opts.refresh ? '?refresh=1' : ''}`, signal);

export function fetchCameraStream(deps: ClientDeps, id: string, opts: { verify?: boolean; refresh?: boolean } = {}, signal?: AbortSignal): Promise<Loaded<CameraStreamData>> {
  const sp = new URLSearchParams();
  if (opts.verify) sp.set('verify', '1');
  if (opts.refresh) sp.set('refresh', '1');
  const qs = sp.toString();
  return loadItem<CameraStreamData>(deps, `/api/cameras/${encodeURIComponent(id)}/stream${qs ? `?${qs}` : ''}`, signal);
}

export const fetchHealth = (deps: ClientDeps, signal?: AbortSignal): Promise<Loaded<HealthData>> => loadItem<HealthData>(deps, '/api/health', signal);
export const fetchSources = (deps: ClientDeps, signal?: AbortSignal): Promise<Loaded<SourcesData>> => loadItem<SourcesData>(deps, '/api/sources', signal);

export function fetchSearch(deps: ClientDeps, q: string, signal?: AbortSignal): Promise<Loaded<SearchData>> {
  return loadItem<SearchData>(deps, `/api/search?${new URLSearchParams({ q, limit: '12' }).toString()}`, signal);
}

/** The first error message worth showing, with its hint. */
export function describeErrors(errors: readonly (ApiError | ClientError)[]): string {
  const e = errors[0];
  if (!e) return 'Something went wrong.';
  return e.hint ? `${e.message} ${e.hint}` : e.message;
}
