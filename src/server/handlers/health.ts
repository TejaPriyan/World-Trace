/**
 * GET /api/health. Cheap and honest: it reports this process and what the sources have actually done so far. It
 * never calls a provider, so a load balancer can poll it. "ok" means the process answers; the source counts say how
 * much of the world is currently readable. A source that nobody has asked for yet is "idle", which is not "working".
 */
import type { AisStatus } from '../../connectors/vessels/aisstream.ts';
import type { HealthStatus } from '../../core/types.ts';
import type { Handler } from '../http-util.ts';
import type { StoreStatus } from '../store.ts';
import { buildItemEnvelope, envelopeResponse } from '../../core/envelope.ts';
import { describeSource } from '../../core/registry.ts';
import { HEALTH_STATUSES } from '../../core/types.ts';
import { guard } from '../http-util.ts';

export interface HealthProblem {
  id: string;
  name: string;
  status: HealthStatus;
  message: string | null;
  lastSuccessAt: string | null;
}

export interface HealthData {
  /** "ok": the process answers and no source has reported a problem. "degraded": at least one source has. */
  status: 'ok' | 'degraded';
  summary: string;
  app: { name: string; version: string; startedAt: string; uptimeSec: number; node: string | null };
  sources: { total: number; byStatus: Record<HealthStatus, number>; problems: HealthProblem[] };
  streams: { open: number; max: number };
  recordIndex: { size: number };
  database:
    | { configured: false; mode: 'memory'; note: string }
    | { configured: true; mode: 'postgres'; note: string; store: StoreStatus };
  vesselStream: AisStatus | null;
}

/** The storage line of the health report, in words, from what the store itself counted. */
export function describeDatabase(store: StoreStatus | null): HealthData['database'] {
  if (store === null) {
    return {
      configured: false,
      mode: 'memory',
      note: 'Records are held in memory by this process and are forgotten when it restarts. Set DATABASE_URL and run "npm run db:migrate" to keep a copy in PostgreSQL.',
    };
  }
  const parts: string[] = [];
  if (store.connected === null) parts.push('PostgreSQL is configured. Nothing has been written yet.');
  else if (store.connected) parts.push(`Writing copies to PostgreSQL: ${store.written} rows written, ${store.queued} waiting.`);
  else parts.push(`PostgreSQL is configured but the last attempt failed. ${store.lastError ?? ''}`.trim(), `${store.queued} records are waiting.`);
  if (store.dropped > 0) parts.push(`${store.dropped} records were dropped because the database was unavailable and the queue filled.`);
  if (store.rejected > 0) parts.push(`${store.rejected} records were refused by the database.`);
  return { configured: true, mode: 'postgres', note: parts.join(' '), store };
}

const PROBLEM_STATUSES: ReadonlySet<HealthStatus> = new Set<HealthStatus>(['unavailable', 'misconfigured', 'rate_limited', 'stale']);

export const healthHandler: Handler = async (req, app) => {
  const limited = guard(req, app);
  if (limited) return limited;
  const rt = app.rt;
  const nowMs = rt.now();

  const byStatus = Object.fromEntries(HEALTH_STATUSES.map((s) => [s, 0])) as Record<HealthStatus, number>;
  const problems: HealthProblem[] = [];
  let total = 0;
  for (const c of rt.registry.list()) {
    total++;
    const d = describeSource(c.def, rt.env, rt.health.get(c.def.id), rt.isEnabled(c.def));
    byStatus[d.healthStatus]++;
    if (PROBLEM_STATUSES.has(d.healthStatus)) {
      problems.push({ id: d.id, name: d.name, status: d.healthStatus, message: d.lastError ?? d.lastMessage, lastSuccessAt: d.lastSuccessAt });
    }
  }

  const parts = [
    `${total} sources registered`,
    `${byStatus.working} working`,
    `${byStatus.idle} not requested yet`,
    `${byStatus.not_configured} need credentials`,
    `${problems.length} with problems`,
  ];
  if (byStatus.disabled > 0) parts.push(`${byStatus.disabled} disabled`);

  const data: HealthData = {
    status: problems.length > 0 ? 'degraded' : 'ok',
    summary: `${parts.join(', ')}.`,
    app: {
      name: 'WORLDTRACE',
      version: app.version,
      startedAt: new Date(app.startedAtMs).toISOString(),
      uptimeSec: Math.max(0, Math.round((nowMs - app.startedAtMs) / 1000)),
      node: typeof process !== 'undefined' ? process.version : null,
    },
    sources: { total, byStatus, problems },
    streams: { open: app.streams.open, max: app.streams.max },
    recordIndex: { size: app.index.size },
    database: describeDatabase(app.store?.status() ?? null),
    vesselStream: app.ais?.getClient()?.status() ?? null,
  };
  return envelopeResponse(buildItemEnvelope({ data, nowMs }));
};
