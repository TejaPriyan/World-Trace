import type { FreshnessState } from './types.ts';

export interface FreshnessPolicy {
  /** Age (seconds) up to which an observation is presented as "live". */
  liveWithinSec: number;
  /** Age up to which it is "recent"; older records are "stale". */
  staleAfterSec: number;
  /** Age after which it is "expired" and must not be presented as current at all. */
  expireAfterSec: number;
}

/** Observations stamped further in the future than this are treated as suspect (unknown). */
export const MAX_CLOCK_SKEW_SEC = 600;

/**
 * Classify how current an observation is. A successful HTTP response does not make data fresh -
 * only the observation timestamp does. Records without a timestamp are "unknown", never "live".
 */
export function classifyFreshness(
  observedAt: string | null | undefined,
  nowMs: number,
  policy: FreshnessPolicy,
): FreshnessState {
  if (!observedAt) return 'unknown';
  const t = Date.parse(observedAt);
  if (!Number.isFinite(t)) return 'unknown';
  const ageSec = (nowMs - t) / 1000;
  if (ageSec < -MAX_CLOCK_SKEW_SEC) return 'unknown';
  if (ageSec <= policy.liveWithinSec) return 'live';
  if (ageSec <= policy.staleAfterSec) return 'recent';
  if (ageSec <= policy.expireAfterSec) return 'stale';
  return 'expired';
}

/** How a source's records are judged. Same shape as the registry's `SourceFreshness`. */
export interface FreshnessRule {
  basis: 'observed' | 'feed';
  policy: FreshnessPolicy;
}

const DEGREE: Record<FreshnessState, number> = { live: 0, recent: 1, stale: 2, expired: 3, unknown: -1 };

/**
 * The freshness of a copy of a record that has been held for a while (in memory, or in the database). A copy only
 * ever gets older:
 *  - an "observed" record is judged again by its own observation time;
 *  - a "feed" record carries the state its feed had when it was fetched, and the feed has aged since: the copy is
 *    judged by its fetch time, and never reported as fresher than it was when fetched.
 * "unknown" stays unknown, and a source without a freshness rule is left alone.
 */
export function restampFreshness<R extends { freshness: FreshnessState; observedAt: string | null; fetchedAt: string }>(
  rec: R,
  rule: FreshnessRule | null | undefined,
  nowMs: number,
): R {
  if (!rule) return rec;
  if (rule.basis === 'observed') return { ...rec, freshness: classifyFreshness(rec.observedAt, nowMs, rule.policy) };
  const aged = classifyFreshness(rec.fetchedAt, nowMs, rule.policy);
  if (rec.freshness === 'unknown' || aged === 'unknown') return rec;
  return DEGREE[aged] > DEGREE[rec.freshness] ? { ...rec, freshness: aged } : rec;
}

export function ageSeconds(observedAt: string | null | undefined, nowMs: number): number | null {
  if (!observedAt) return null;
  const t = Date.parse(observedAt);
  return Number.isFinite(t) ? Math.round((nowMs - t) / 1000) : null;
}

/** Normalise many timestamp shapes (epoch s/ms, ISO, RFC 2822) to an ISO string, or null. */
export function toIso(value: unknown, opts: { assumeUtc?: boolean } = {}): string | null {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return null;
    const ms = value < 1e11 ? value * 1000 : value; // seconds vs milliseconds
    const d = new Date(ms);
    return Number.isFinite(d.getTime()) ? d.toISOString() : null;
  }
  if (typeof value === 'string') {
    const s = value.trim();
    if (!s) return null;
    if (/^\d{10}(\.\d+)?$/.test(s)) return toIso(Number(s));
    if (/^\d{13}$/.test(s)) return toIso(Number(s));
    // Common compact form 20260103T101500Z
    const compact = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(s);
    if (compact) return toIso(`${compact[1]}-${compact[2]}-${compact[3]}T${compact[4]}:${compact[5]}:${compact[6]}Z`);
    // A date-time without a zone designator is ambiguous. Refuse to guess unless the caller knows it is UTC.
    if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(s)) {
      if (!opts.assumeUtc) return null;
      const dz = new Date(`${s.replace(' ', 'T')}Z`);
      return Number.isFinite(dz.getTime()) ? dz.toISOString() : null;
    }
    const d = new Date(s);
    return Number.isFinite(d.getTime()) ? d.toISOString() : null;
  }
  return null;
}

/** A duration in words for messages: "45 s", "12 min", "3.5 h", "2.1 d". */
export function fmtAge(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 90) return `${s} s`;
  const m = Math.round(s / 60);
  if (m < 90) return `${m} min`;
  const h = s / 3600;
  if (h < 36) return `${h.toFixed(1)} h`;
  return `${(h / 24).toFixed(1)} d`;
}
