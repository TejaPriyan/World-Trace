import type { ApiError, CacheStatus, EmptyReason, HealthStatus, SourceReport, WtRecord } from './types.ts';
import type { BboxMode, Connector, ConnectorOutput, ConnectorQuery } from './connector.ts';
import type { LoadResult } from './cache.ts';
import type { SourceRuntimeState } from './health.ts';
import type { SourceDefinition } from './registry.ts';
import type { CachedResult, Runtime } from './runtime.ts';
import { ConnectorError, connectorErrorToApiCode } from './errors.ts';
import { classifyFreshness, fmtAge } from './freshness.ts';
import { bboxKey, quantizeForCache } from './geo.ts';
import { statusForError } from './health.ts';
import { QueueWaitError } from './limiter.ts';
import { redactText } from './redact.ts';

export { fmtAge };

export interface SourceResult {
  sourceId: string;
  records: WtRecord[];
  report: SourceReport;
  error?: ApiError;
  emptyReason?: EmptyReason;
}

/** Thrown inside the loader while a source is in its failure back-off window. It is not an upstream attempt. */
class BackoffActive extends ConnectorError {}

/** The caller asked for something invalid. That says nothing about whether the provider is healthy. */
function isClientFault(err: ConnectorError): boolean {
  return err.kind === 'invalid_request' || err.kind === 'unsupported';
}


function defaultCacheKey(q: ConnectorQuery, mode: BboxMode): string {
  const parts: string[] = [mode === 'native' && q.bbox ? bboxKey(q.bbox) : 'world'];
  if (q.q) parts.push(`q=${q.q}`);
  for (const k of Object.keys(q.params).sort()) parts.push(`${k}=${q.params[k]}`);
  return parts.join('|');
}

function toApiError(def: SourceDefinition, err: ConnectorError): ApiError {
  const e: ApiError = { code: connectorErrorToApiCode(err.kind), message: err.message, sourceId: def.id };
  if (err.hint) e.hint = err.hint;
  if (err.retryAfterSec !== undefined) e.retryAfterSec = err.retryAfterSec;
  e.docsUrl = err.docsUrl ?? def.documentationUrl;
  return e;
}

/**
 * A copy of the error whose message and hint have been scrubbed of secrets. Connectors are told never to put a key
 * in a message, and the HTTP client masks the URLs it builds, but a provider's own error text can echo the key it
 * was sent, so nothing leaves the core unscrubbed.
 */
function scrubbed(e: ConnectorError, secrets: readonly string[]): ConnectorError {
  if (e instanceof BackoffActive) return e; // built here, from nothing the provider said
  const message = redactText(e.message, secrets);
  const hint = e.hint === undefined ? undefined : redactText(e.hint, secrets);
  if (message === e.message && hint === e.hint) return e;
  return new ConnectorError(e.kind, message, {
    sourceId: e.sourceId,
    status: e.status,
    hint,
    retryAfterSec: e.retryAfterSec,
    docsUrl: e.docsUrl,
    cause: e.cause,
  });
}

function coerceError(e: unknown, def: SourceDefinition, secrets: readonly string[]): ConnectorError {
  if (e instanceof ConnectorError) return scrubbed(e, secrets);
  const detail = e instanceof Error ? redactText(e.message, secrets) : 'unknown error';
  return new ConnectorError('internal', `Unexpected error while processing data from ${def.name}.`, {
    sourceId: def.id,
    cause: new Error(detail),
  });
}

export interface ReportArgs {
  status: HealthStatus;
  recordCount: number;
  fetchedAt: string | null;
  cache: CacheStatus;
  stale: boolean;
  /** The source has not finished answering; see SourceReport.pending. */
  pending?: boolean | undefined;
  message?: string | undefined;
  notes?: string[] | undefined;
}

export function buildReport(def: SourceDefinition, state: SourceRuntimeState | undefined, a: ReportArgs): SourceReport {
  const r: SourceReport = {
    sourceId: def.id,
    name: def.name,
    status: a.status,
    recordCount: a.recordCount,
    fetchedAt: a.fetchedAt,
    lastSuccessfulAt: state?.lastSuccessAt ?? null,
    cache: a.cache,
    stale: a.stale,
    licence: def.licence,
    docsUrl: def.documentationUrl,
  };
  if (a.pending) r.pending = true;
  if (a.message) r.message = a.message;
  if (def.attribution) r.attribution = def.attribution;
  if (a.notes && a.notes.length > 0) r.notes = a.notes;
  return r;
}

/**
 * Stamp each record's freshness. A successful HTTP response proves nothing: "observed" sources are judged by
 * the record's own observation time, "feed" sources by the provider's generation time (or, if the provider
 * supplies none, by when we fetched it).
 */
function stampFreshness(def: SourceDefinition, out: ConnectorOutput, fetchedAt: string, nowMs: number): WtRecord[] {
  const f = def.freshness;
  if (!f) return out.records.map((r) => ({ ...r, freshness: 'unknown' as const, freshnessBasis: null }));
  if (f.basis === 'feed') {
    const state = classifyFreshness(out.providerTimestamp ?? fetchedAt, nowMs, f.policy);
    return out.records.map((r) => ({ ...r, freshness: state, freshnessBasis: 'feed' as const }));
  }
  return out.records.map((r) => ({
    ...r,
    freshness: classifyFreshness(r.observedAt, nowMs, f.policy),
    freshnessBasis: 'observed' as const,
  }));
}

function staleReason(def: SourceDefinition, out: ConnectorOutput, nowMs: number, records: readonly WtRecord[]): string | null {
  const f = def.freshness;
  if (!f) return null;
  if (f.basis === 'feed') {
    if (!out.providerTimestamp) return null;
    const st = classifyFreshness(out.providerTimestamp, nowMs, f.policy);
    if (st !== 'stale' && st !== 'expired') return null;
    return `The provider's feed was generated ${fmtAge(nowMs - Date.parse(out.providerTimestamp))} ago.`;
  }
  let newest = -Infinity;
  for (const r of records) {
    const t = r.observedAt ? Date.parse(r.observedAt) : NaN;
    if (Number.isFinite(t) && t > newest) newest = t;
  }
  if (!Number.isFinite(newest)) return null;
  const st = classifyFreshness(new Date(newest).toISOString(), nowMs, f.policy);
  return st === 'stale' || st === 'expired' ? `The newest observation is ${fmtAge(nowMs - newest)} old.` : null;
}

function finalize(rt: Runtime, connector: Connector, res: LoadResult<CachedResult>): SourceResult {
  const def = connector.def;
  const nowMs = rt.now();
  const cached = res.value;
  const out = cached.output;
  const records = stampFreshness(def, out, cached.fetchedAt, nowMs);
  const scrub = (s: string): string => redactText(s, rt.secrets);
  let status: HealthStatus = 'working';
  let message: string | undefined = out.message === undefined ? undefined : scrub(out.message);
  let stale = false;
  let pending = false;
  let error: ApiError | undefined;

  if (res.outcome === 'stale' && res.error instanceof QueueWaitError) {
    // The refresh never reached the provider: this server was busy with other requests. That says nothing about the
    // provider, so it is not an error and not a health change. The older copy is shown and the next read tries again.
    status = rt.health.get(def.id)?.status ?? 'working';
    stale = true;
    pending = true;
    message = `${def.name} could not be refreshed just now because this server was busy with other requests. Showing data cached ${fmtAge(nowMs - res.storedAt)} ago.`;
  } else if (res.outcome === 'stale') {
    const err = coerceError(res.error, def, rt.secrets);
    status = statusForError(err.kind);
    stale = true;
    message = `${err.message} Showing data cached ${fmtAge(nowMs - res.storedAt)} ago.`;
    error = toApiError(def, err);
    error.message = message;
  } else {
    const reason = staleReason(def, out, nowMs, records);
    if (reason) {
      status = 'stale';
      message = reason;
      rt.health.setStatus(def.id, 'stale', reason);
    } else if (rt.health.get(def.id)?.status === 'stale') {
      rt.health.setStatus(def.id, 'working', message ?? null);
    }
  }

  const report = buildReport(def, rt.health.get(def.id), {
    status,
    recordCount: records.length,
    fetchedAt: cached.fetchedAt,
    cache: res.outcome,
    stale,
    pending,
    message,
    notes: out.notes?.map(scrub),
  });
  const result: SourceResult = { sourceId: def.id, records, report };
  if (error) result.error = error;
  if (out.emptyReason) result.emptyReason = out.emptyReason;
  return result;
}

/** What the deadline race resolves to when the deadline passes first. */
const LATE: unique symbol = Symbol('late');

/** Resolves with the answer, or with LATE when `ms` pass first. The promise itself is left running, never cancelled. */
function withDeadline<T>(p: Promise<T>, ms: number | undefined): Promise<T | typeof LATE> {
  if (ms === undefined || !(ms > 0)) return p;
  return new Promise<T | typeof LATE>((resolve, reject) => {
    const timer = setTimeout(() => resolve(LATE), ms);
    // Both outcomes are handled here, so an answer that arrives after the deadline can never be an unhandled rejection.
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

/**
 * What a source reports when its answer is not ready yet: nothing has failed, the request is still running. Without an
 * older copy of this same answer there are no records and the reason is "loading", which the screen words as "still
 * loading", never as "nothing here".
 */
function stillLoading(rt: Runtime, def: SourceDefinition, why: string): SourceResult {
  const st = rt.health.get(def.id);
  const previous = st?.lastError ? ` The previous attempt failed: ${st.lastError}` : '';
  return {
    sourceId: def.id,
    records: [],
    report: buildReport(def, st, {
      status: st?.status ?? 'idle',
      recordCount: 0,
      fetchedAt: null,
      cache: 'none',
      stale: false,
      pending: true,
      message: `${why}${previous}`,
    }),
    emptyReason: 'loading',
  };
}

/**
 * The answer for a source that did not finish within the soft deadline. The load is not cancelled: it carries on and
 * fills the cache, so the next read is served from it. Meanwhile the reader gets the older copy of this same answer if
 * the cache still holds one, and otherwise an honest "still loading".
 */
function slowResult(rt: Runtime, connector: Connector, key: string): SourceResult {
  const def = connector.def;
  const nowMs = rt.now();
  const entry = rt.cache.peek(key);
  if (!entry || nowMs >= entry.staleUntil) {
    return stillLoading(rt, def, `${def.name} is still loading. It will appear as soon as it answers.`);
  }
  const out = entry.value.output;
  const records = stampFreshness(def, out, entry.value.fetchedAt, nowMs);
  const scrub = (s: string): string => redactText(s, rt.secrets);
  return {
    sourceId: def.id,
    records,
    report: buildReport(def, rt.health.get(def.id), {
      status: rt.health.get(def.id)?.status ?? 'working',
      recordCount: records.length,
      fetchedAt: entry.value.fetchedAt,
      cache: 'stale',
      stale: true,
      pending: true,
      message: `${def.name} is slow to answer. Showing data cached ${fmtAge(nowMs - entry.storedAt)} ago while it refreshes.`,
      notes: out.notes?.map(scrub),
    }),
  };
}

export interface RunSourceOptions {
  /**
   * Stop waiting for the provider after this many milliseconds. The request is not cancelled: it carries on in the
   * background and fills the cache, and what comes back now says the source is still loading (or shows an older copy).
   * Left out, or 0, the caller waits for as long as the connector takes, within its own timeouts.
   */
  softDeadlineMs?: number | undefined;
}

/**
 * Run one connector for one query: enabled/credential checks, cache + request de-duplication, outbound pacing,
 * failure back-off, stale-if-error, health bookkeeping and freshness stamping. Never throws.
 */
export async function runSource(rt: Runtime, connector: Connector, query: ConnectorQuery, options: RunSourceOptions = {}): Promise<SourceResult> {
  const def = connector.def;

  if (!rt.isEnabled(def)) {
    rt.health.setStatus(def.id, 'disabled', 'Disabled by configuration.');
    return {
      sourceId: def.id,
      records: [],
      report: buildReport(def, rt.health.get(def.id), {
        status: 'disabled',
        recordCount: 0,
        fetchedAt: null,
        cache: 'none',
        stale: false,
        message: 'Disabled by configuration (DISABLED_SOURCES).',
      }),
      error: { code: 'disabled', message: `${def.name} is disabled.`, sourceId: def.id },
    };
  }

  const missing = rt.env.missing(def.requiredEnvVars);
  if (missing.length > 0) {
    const message = `${def.name} needs ${missing.join(' and ')} to be set.`;
    rt.health.setStatus(def.id, 'not_configured', message);
    const error: ApiError = {
      code: 'not_configured',
      message,
      sourceId: def.id,
      hint: `Set ${missing.join(', ')} in .env.local${def.registrationUrl ? ` (register at ${def.registrationUrl})` : ''}; see docs/DATA_SOURCES.md.`,
      docsUrl: def.registrationUrl ?? def.documentationUrl,
    };
    return {
      sourceId: def.id,
      records: [],
      report: buildReport(def, rt.health.get(def.id), {
        status: 'not_configured',
        recordCount: 0,
        fetchedAt: null,
        cache: 'none',
        stale: false,
        message,
      }),
      error,
    };
  }

  const effective: ConnectorQuery = {
    ...query,
    bbox: connector.bboxMode === 'native' && query.bbox ? quantizeForCache(query.bbox) : null,
  };
  const key = `${def.id}|${connector.cacheKey ? connector.cacheKey(effective) : defaultCacheKey(effective, connector.bboxMode)}`;
  const ttlSec = connector.ttlFor ? connector.ttlFor(effective) : def.ttlSec;

  const loader = async (): Promise<CachedResult> => {
    const until = rt.backoff.blockedUntil(def.id);
    if (until > rt.now()) {
      const st = rt.health.get(def.id);
      throw new BackoffActive(
        st?.lastErrorKind ?? 'unavailable',
        `${def.name} is being left alone after ${rt.backoff.failures(def.id)} failed attempt(s); retrying in ${Math.ceil((until - rt.now()) / 1000)} s.`,
        { sourceId: def.id, docsUrl: def.documentationUrl },
      );
    }
    await rt.gateFor(def).wait();
    const started = rt.now();
    rt.health.markAttempt(def.id);
    try {
      const out = await connector.fetch(rt.ctx(), effective);
      if (!out || !Array.isArray(out.records)) {
        throw new ConnectorError('internal', `${def.name} connector returned an invalid result.`, { sourceId: def.id });
      }
      const durationMs = rt.now() - started;
      rt.backoff.recordSuccess(def.id);
      rt.health.recordSuccess(def.id, {
        recordCount: out.records.length,
        skipped: out.skipped ?? 0,
        providerTimestamp: out.providerTimestamp ?? null,
        durationMs,
        message: out.message ?? null,
      });
      return { output: out, fetchedAt: new Date(rt.now()).toISOString(), durationMs };
    } catch (e) {
      // It never reached the provider (this server's own limit on open requests made it wait too long, or it was
      // cancelled while it waited). Nothing is known about the provider, so no failure and no back-off are recorded.
      if (e instanceof QueueWaitError) throw e;
      const err = coerceError(e, def, rt.secrets);
      // A bad request must not mark the source unavailable or start a back-off that would block everyone else.
      if (isClientFault(err)) throw err;
      if (err.kind === 'internal') {
        rt.log.error('connector crashed', {
          sourceId: def.id,
          error: e instanceof Error ? { name: e.name, message: e.message, stack: e.stack } : String(e),
        });
      } else {
        rt.log.warn('source fetch failed', { sourceId: def.id, kind: err.kind, message: err.message });
      }
      rt.backoff.recordFailure(def.id, err.retryAfterSec, started);
      rt.health.recordFailure(def.id, err, rt.now() - started, rt.secrets);
      throw err;
    }
  };

  try {
    const loading = rt.cache.getOrLoad(key, loader, { ttlMs: ttlSec * 1000, staleIfErrorMs: def.staleIfErrorSec * 1000 });
    const res = await withDeadline(loading, options.softDeadlineMs);
    if (res === LATE) return slowResult(rt, connector, key);
    return finalize(rt, connector, res);
  } catch (e) {
    if (e instanceof QueueWaitError) {
      return stillLoading(rt, def, `${def.name} could not start just now because this server was busy with other requests. It will be tried again.`);
    }
    const err = coerceError(e, def, rt.secrets);
    const st = rt.health.get(def.id);
    const status: HealthStatus =
      err instanceof BackoffActive
        ? (st?.status ?? statusForError(err.kind))
        : isClientFault(err)
          ? (st?.status ?? 'idle')
          : statusForError(err.kind);
    return {
      sourceId: def.id,
      records: [],
      report: buildReport(def, st, {
        status,
        recordCount: 0,
        fetchedAt: null,
        cache: 'none',
        stale: false,
        message: err.message,
      }),
      error: toApiError(def, err),
    };
  }
}
