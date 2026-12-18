import { ConnectorError } from './errors.ts';

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export interface IntervalGateDeps {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Longest queue wait tolerated before failing fast with rate_limited. Default 30 s. */
  maxWaitMs?: number;
}

/**
 * Outbound pacing for one provider: consecutive upstream calls are at least `minIntervalMs` apart,
 * regardless of how many users or map movements trigger them. Slots are reserved synchronously, so
 * concurrent callers queue in order.
 */
export class IntervalGate {
  private nextAt = 0;
  private readonly minIntervalMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly maxWaitMs: number;

  constructor(minIntervalMs: number, deps: IntervalGateDeps = {}) {
    this.minIntervalMs = Math.max(0, minIntervalMs);
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? defaultSleep;
    this.maxWaitMs = deps.maxWaitMs ?? 30_000;
  }

  async wait(): Promise<void> {
    const t = this.now();
    const slot = Math.max(t, this.nextAt);
    const delay = slot - t;
    if (delay > this.maxWaitMs) {
      throw new ConnectorError('rate_limited', 'Too many queued requests for this provider; try again shortly.', {
        retryAfterSec: Math.ceil(delay / 1000),
      });
    }
    this.nextAt = slot + this.minIntervalMs;
    if (delay > 0) await this.sleep(delay);
  }
}

export interface FailureBackoffOptions {
  baseMs?: number;
  maxMs?: number;
  now?: () => number;
}

/**
 * Per-source circuit breaker: after consecutive failures the provider is left alone for an exponentially
 * growing period (15 s, 30 s, 60 s … capped), or for the provider's own Retry-After when given.
 *
 * One outage is counted once. A page opens several requests to the same provider at the same moment (different map
 * areas, different search texts), and when the provider is down they all fail within seconds of each other. Counting each
 * of them would run the wait up to its cap after a single bad moment, and the provider would then be left alone for
 * minutes after it had recovered. A failure of an attempt that began before the previous failure was recorded belongs to
 * the same outage and does not add to the count.
 */
export class FailureBackoff {
  private readonly state = new Map<string, { failures: number; until: number; lastAt: number }>();
  private readonly baseMs: number;
  private readonly maxMs: number;
  private readonly now: () => number;

  constructor(opts: FailureBackoffOptions = {}) {
    this.baseMs = opts.baseMs ?? 15_000;
    this.maxMs = opts.maxMs ?? 10 * 60_000;
    this.now = opts.now ?? Date.now;
  }

  /**
   * @param attemptStartedAt when the failed attempt began (epoch ms). Left out, the failure always counts.
   * @returns the epoch ms until which the source is left alone
   */
  recordFailure(id: string, retryAfterSec?: number, attemptStartedAt?: number): number {
    const now = this.now();
    const prev = this.state.get(id);
    const retryWait = retryAfterSec !== undefined ? Math.min(this.maxMs, retryAfterSec * 1000) : 0;
    if (prev && attemptStartedAt !== undefined && attemptStartedAt < prev.lastAt) {
      // The same outage, seen by a request that was already under way: the count stays, the wait may only grow.
      const until = Math.max(prev.until, retryWait > 0 ? now + retryWait : 0);
      this.state.set(id, { failures: prev.failures, until, lastAt: now });
      return until;
    }
    const failures = (prev?.failures ?? 0) + 1;
    const exp = Math.min(this.maxMs, this.baseMs * 2 ** (failures - 1));
    const until = now + (retryAfterSec !== undefined ? Math.max(exp, retryWait) : exp);
    this.state.set(id, { failures, until, lastAt: now });
    return until;
  }

  recordSuccess(id: string): void {
    this.state.delete(id);
  }

  /** Epoch ms until which calls should be skipped; 0 when the source is not backing off. */
  blockedUntil(id: string): number {
    const s = this.state.get(id);
    return s && s.until > this.now() ? s.until : 0;
  }

  failures(id: string): number {
    return this.state.get(id)?.failures ?? 0;
  }
}
