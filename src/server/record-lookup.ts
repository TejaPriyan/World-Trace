/**
 * Find ONE record by its id ("source:native-id"): in the server's recent results first, then by asking the provider
 * (for sources that can look a single record up, such as Windy whose image links expire), and otherwise by reading
 * the source's whole list. As a last resort, a copy this server stored in its database earlier. Never invents a record:
 * when nothing is found, it says so and says why.
 */
import type { Connector } from '../core/connector.ts';
import type { ApiError, DataCategory, SourceReport, WtRecord } from '../core/types.ts';
import type { SourceDefinition } from '../core/registry.ts';
import type { AppContext } from './app.ts';
import { ConnectorError, connectorErrorToApiCode } from '../core/errors.ts';
import { restampFreshness } from '../core/freshness.ts';
import { parseRecordId } from '../core/record.ts';
import { redactText } from '../core/redact.ts';
import { describeSource } from '../core/registry.ts';
import { buildReport, runSource } from '../core/run-source.ts';

export type ResolveResult =
  | {
      ok: true;
      record: WtRecord;
      connector: Connector;
      report: SourceReport;
      refreshed: boolean;
      /** True when the copy came from the database because nothing newer could be had. Its `fetchedAt` says how old it is. */
      fromStorage: boolean;
    }
  | { ok: false; error: ApiError };

const fail = (code: ApiError['code'], message: string, extra: Partial<ApiError> = {}): { ok: false; error: ApiError } => ({
  ok: false,
  error: { code, message, ...extra },
});

/** The API form of an error a connector threw outside `runSource` (a record lookup, a search). Secrets are scrubbed. */
export function apiErrorFor(def: SourceDefinition, e: ConnectorError, secrets: readonly string[]): ApiError {
  const out: ApiError = { code: connectorErrorToApiCode(e.kind), message: redactText(e.message, secrets), sourceId: def.id, docsUrl: e.docsUrl ?? def.documentationUrl };
  if (e.hint) out.hint = redactText(e.hint, secrets);
  if (e.retryAfterSec !== undefined) out.retryAfterSec = e.retryAfterSec;
  return out;
}

/** A report for a source from what the health store knows, without asking the provider anything. */
export function sourceReportFor(app: AppContext, def: SourceDefinition, recordCount: number, fetchedAt: string | null): SourceReport {
  const state = app.rt.health.get(def.id);
  const d = describeSource(def, app.rt.env, state, app.rt.isEnabled(def));
  return buildReport(def, state, { status: d.healthStatus, recordCount, fetchedAt, cache: 'none', stale: false });
}

const CLIENT_FAULTS: ReadonlySet<string> = new Set(['invalid_request', 'unsupported', 'not_found']);

export async function resolveRecord(
  app: AppContext,
  id: string,
  opts: { category?: DataCategory; refresh?: boolean } = {},
): Promise<ResolveResult> {
  const rt = app.rt;
  const parsed = parseRecordId(id);
  if (!parsed) return fail('invalid_parameter', 'That is not a WORLDTRACE record id. Expected "<source>:<id>".');
  const connector = rt.registry.get(parsed.sourceId);
  if (!connector) return fail('not_found', `There is no source called "${parsed.sourceId}".`);
  const def = connector.def;
  if (opts.category && def.category !== opts.category) return fail('not_found', `"${id}" is not a ${opts.category} record.`);
  if (!rt.isEnabled(def)) return fail('disabled', `${def.name} is disabled.`, { sourceId: def.id });
  const missing = rt.env.missing(def.requiredEnvVars);
  if (missing.length > 0) {
    return fail('not_configured', `${def.name} needs ${missing.join(' and ')} to be set.`, {
      sourceId: def.id,
      hint: `Set ${missing.join(', ')}; see docs/DATA_SOURCES.md.`,
      docsUrl: def.registrationUrl ?? def.documentationUrl,
    });
  }

  const nowMs = rt.now();
  let record = app.index.get(id)?.record;
  let refreshed = false;
  let fromStorage = false;
  const loadStored = async (): Promise<WtRecord | null> => {
    if (!app.store) return null;
    try {
      const copy = await app.store.get(id);
      // A row under this id that belongs to another source is not this record.
      return copy !== null && copy.id === id && copy.sourceId === def.id ? copy : null;
    } catch (e) {
      // The store promises not to throw. If one does anyway, a missing copy must not turn into a server error.
      rt.log.warn('the record store failed on a read', { sourceId: def.id, error: redactText(e instanceof Error ? e.message : String(e), rt.secrets) });
      return null;
    }
  };
  /** A copy saved by an earlier run, used only when nothing in memory or from the provider is available. Asked at most once. */
  let storedLoad: Promise<WtRecord | null> | undefined;
  const stored = (): Promise<WtRecord | null> => (storedLoad ??= loadStored());
  const expiringSoon = (r: WtRecord): boolean => {
    const t = Date.parse(String((r.meta as Record<string, unknown>).snapshotExpiresAt ?? ''));
    return Number.isFinite(t) && t - nowMs < 60_000;
  };

  if (connector.lookup && (opts.refresh === true || !record || expiringSoon(record))) {
    try {
      await rt.gateFor(def).wait();
      rt.health.markAttempt(def.id);
      const fresh = await connector.lookup(rt.ctx(), parsed.nativeId);
      if (fresh === null) return fail('not_found', `${def.name} no longer lists this record.`, { sourceId: def.id });
      record = fresh;
      refreshed = true;
      app.index.put([fresh], rt.now());
    } catch (e) {
      const err = e instanceof ConnectorError ? e : new ConnectorError('internal', `Unexpected error while looking up this record from ${def.name}.`, { sourceId: def.id });
      if (err.kind === 'internal') {
        rt.log.error('record lookup crashed', { sourceId: def.id, error: e instanceof Error ? { name: e.name, message: e.message, stack: e.stack } : String(e) });
      } else if (!CLIENT_FAULTS.has(err.kind)) {
        rt.health.recordFailure(def.id, err, undefined, rt.secrets);
      }
      // A copy we already hold is still better than nothing; the caller can see its age in `fetchedAt`.
      if (!record) {
        const copy = await stored();
        if (copy === null) return { ok: false, error: apiErrorFor(def, err, rt.secrets) };
        record = copy;
        fromStorage = true;
      }
    }
  }

  if (!record && connector.bboxMode === 'none') {
    const res = await runSource(rt, connector, { bbox: null, limit: 10_000, q: null, params: {} });
    app.index.put(res.records, rt.now());
    record = app.index.get(id)?.record;
    if (!record) {
      const copy = await stored();
      if (copy !== null) {
        record = copy;
        fromStorage = true;
      } else if (res.error && res.error.code !== 'invalid_parameter') {
        return { ok: false, error: res.error };
      }
    }
  }

  if (!record) {
    const copy = await stored();
    if (copy !== null) {
      record = copy;
      fromStorage = true;
    }
  }

  if (!record) {
    return fail('not_found', `${def.name} has no record "${parsed.nativeId}" in this server's recent results.`, {
      sourceId: def.id,
      hint: 'Open it from the map or a list again. This source can only be queried by area or by search.',
    });
  }
  return { ok: true, record: restampFreshness(record, def.freshness, rt.now()), connector, report: sourceReportFor(app, def, 1, record.fetchedAt), refreshed, fromStorage };
}
