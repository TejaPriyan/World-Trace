import type { ApiEnvelope, ApiError, ApiErrorCode, BBox, EmptyReason, ListMeta, RecordList, SourceReport, WtRecord } from './types.ts';
import type { SourceResult } from './run-source.ts';

const FAILURE_CODES: ReadonlySet<ApiErrorCode> = new Set<ApiErrorCode>([
  'auth_failed',
  'rate_limited',
  'provider_unavailable',
  'provider_timeout',
  'bad_provider_response',
  'internal_error',
]);

/** Failures are things that went wrong; "not configured", "disabled" and "no coverage" are normal states. */
export function isFailureCode(code: ApiErrorCode): boolean {
  return FAILURE_CODES.has(code);
}

/** Reported on a source, but not a sign that the request failed: the source is simply not switched on here. */
const NORMAL_STATE_CODES: ReadonlySet<ApiErrorCode> = new Set<ApiErrorCode>(['not_configured', 'disabled']);

/**
 * True when nothing in `errors` means the request itself failed. A refusal of the request (a bad parameter, an unknown
 * id, an unsupported request) counts as failed even though it is not the provider's fault: an answer with no data and
 * one of those errors must never say `ok: true`.
 */
export function noRequestFailure(errors: readonly ApiError[]): boolean {
  return errors.every((e) => NORMAL_STATE_CODES.has(e.code));
}

export function httpStatusForCode(code: ApiErrorCode): number {
  switch (code) {
    case 'invalid_parameter':
      return 400;
    case 'not_found':
      return 404;
    case 'rate_limited':
      return 429;
    case 'unsupported':
      return 422;
    case 'provider_timeout':
      return 504;
    case 'auth_failed':
    case 'provider_unavailable':
    case 'bad_provider_response':
      return 502;
    case 'not_configured':
    case 'disabled':
      return 200;
    case 'internal_error':
    default:
      return 500;
  }
}

export function cacheControlFor(ttlSec: number): string {
  const s = Math.max(0, Math.floor(ttlSec));
  return s === 0 ? 'no-store' : `public, max-age=0, s-maxage=${s}, stale-while-revalidate=${s * 2}`;
}

export function explainEmpty(results: readonly SourceResult[]): { reason: EmptyReason; detail: string } {
  if (results.length === 0) return { reason: 'no_coverage', detail: 'No data source is registered for this request.' };
  // A source that has not answered yet may still bring records, so an empty answer now is "loading", not "nothing here".
  const loading = results.filter((r) => r.report.pending === true);
  if (loading.length > 0) {
    const one = loading.length === 1;
    return {
      reason: 'loading',
      detail: `Waiting for: ${loading.map((r) => r.report.name).join(', ')}. ${one ? 'It' : 'They'} will appear as soon as ${one ? 'it answers' : 'they answer'}.`,
    };
  }
  const notConfigured = results.filter((r) => r.report.status === 'not_configured');
  if (notConfigured.length === results.length) {
    const first = results[0]?.error;
    return {
      reason: 'missing_credentials',
      detail: `No credentials are configured for: ${results.map((r) => r.report.name).join(', ')}.${first?.hint ? ` ${first.hint}` : ''}`,
    };
  }
  if (results.every((r) => r.report.status === 'disabled')) {
    return { reason: 'disabled', detail: 'The sources for this layer are disabled by configuration.' };
  }
  const usable = results.filter((r) => r.report.status === 'working' || r.report.status === 'stale');
  if (usable.length === 0) {
    if (results.some((r) => r.report.status === 'rate_limited')) {
      return { reason: 'rate_limited', detail: 'The provider is rate limiting requests; WORLDTRACE is backing off.' };
    }
    return {
      reason: 'provider_unavailable',
      detail: `The provider could not be reached or returned unusable data: ${results.map((r) => `${r.report.name} (${r.report.status})`).join(', ')}.`,
    };
  }
  const suffix =
    notConfigured.length > 0 ? ` Not configured: ${notConfigured.map((r) => r.report.name).join(', ')}.` : '';
  const noCov = results.find((r) => r.emptyReason === 'no_coverage');
  if (noCov) {
    return { reason: 'no_coverage', detail: `${noCov.report.message ?? 'The selected area is outside the provider coverage.'}${suffix}` };
  }
  return { reason: 'no_results', detail: `The provider responded but returned no records for this request.${suffix}` };
}

export interface RecordEnvelopeArgs {
  records: WtRecord[];
  limit: number;
  results: readonly SourceResult[];
  query: Record<string, string>;
  bbox: BBox | null;
  nowMs: number;
  extraErrors?: ApiError[];
  totalBeforeLimit?: number;
  notes?: string[];
}

export function buildRecordEnvelope(args: RecordEnvelopeArgs): RecordList {
  const errors: ApiError[] = [];
  for (const r of args.results) if (r.error) errors.push(r.error);
  if (args.extraErrors) errors.push(...args.extraErrors);
  const total = args.totalBeforeLimit ?? args.records.length;
  const data = args.records.slice(0, args.limit);
  const meta: ListMeta = {
    count: data.length,
    limit: args.limit,
    truncated: total > data.length,
    generatedAt: new Date(args.nowMs).toISOString(),
    query: args.query,
    sources: args.results.map((r) => r.report),
  };
  if (args.bbox) meta.bbox = args.bbox;
  if (args.notes && args.notes.length > 0) meta.notes = args.notes;
  if (data.length === 0) {
    const e = explainEmpty(args.results);
    meta.emptyReason = e.reason;
    meta.emptyDetail = e.detail;
  }
  const failed = errors.some((e) => isFailureCode(e.code));
  // While a source is still answering the request has not failed: the reader is told to look again shortly.
  const pending = args.results.some((r) => r.report.pending === true);
  return { ok: data.length > 0 || !failed || pending, data, meta, errors };
}

export function buildItemEnvelope<T>(args: {
  data: T | null;
  sources?: SourceReport[];
  errors?: ApiError[];
  query?: Record<string, string>;
  /** Things the reader should know about this answer (it is a stored copy, say). */
  notes?: string[];
  nowMs: number;
}): ApiEnvelope<T | null> {
  const errors = args.errors ?? [];
  const meta: ListMeta = {
    count: args.data === null ? 0 : Array.isArray(args.data) ? args.data.length : 1,
    limit: 0,
    truncated: false,
    generatedAt: new Date(args.nowMs).toISOString(),
    query: args.query ?? {},
    sources: args.sources ?? [],
  };
  if (args.notes && args.notes.length > 0) meta.notes = args.notes;
  return { ok: args.data !== null || noRequestFailure(errors), data: args.data, meta, errors };
}

export function errorEnvelope(errors: ApiError[], nowMs: number, query: Record<string, string> = {}): ApiEnvelope<null> {
  return buildItemEnvelope<null>({ data: null, errors, nowMs, query }) as ApiEnvelope<null>;
}

const BASE_HEADERS: Record<string, string> = {
  'content-type': 'application/json; charset=utf-8',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};

export function jsonResponse(
  body: unknown,
  init: { status?: number; cacheControl?: string; headers?: Record<string, string> } = {},
): Response {
  const headers = new Headers({ ...BASE_HEADERS, 'cache-control': init.cacheControl ?? 'no-store', ...init.headers });
  return new Response(JSON.stringify(body), { status: init.status ?? 200, headers });
}

/** Serialise an envelope; the HTTP status follows the first failure when nothing could be served. */
export function envelopeResponse(env: ApiEnvelope<unknown>, opts: { cacheControl?: string; headers?: Record<string, string> } = {}): Response {
  let status = 200;
  if (!env.ok) {
    const first = env.errors.find((e) => isFailureCode(e.code)) ?? env.errors[0];
    status = first ? httpStatusForCode(first.code) : 500;
    if (status === 200) status = 500;
  } else if (env.data === null && env.errors.length > 0) {
    const first = env.errors[0];
    if (first) status = httpStatusForCode(first.code);
  }
  const cacheControl = status === 200 ? opts.cacheControl : 'no-store';
  const init: { status: number; cacheControl?: string; headers?: Record<string, string> } = { status };
  if (cacheControl) init.cacheControl = cacheControl;
  if (opts.headers) init.headers = opts.headers;
  return jsonResponse(env, init);
}

export function errorResponse(code: ApiErrorCode, message: string, nowMs: number, extra: Partial<ApiError> = {}): Response {
  const err: ApiError = { code, message, ...extra };
  return envelopeResponse(errorEnvelope([err], nowMs));
}
