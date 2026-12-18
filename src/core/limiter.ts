/**
 * A cap on how many requests this server has open to other servers at once.
 *
 * Why it exists. Opening a page starts every layer at the same moment, and every layer starts several providers. Twenty or
 * thirty connections at once is more than some machines and networks (a Windows laptop behind a home router, a proxy, a
 * small container) can set up in time: the connection attempts queue behind each other, and the ones at the back run out
 * of their connect timeout while they were only waiting. The result looks like providers timing out when they are fine.
 * Making requests wait for their turn here, before their own timeout clock starts, removes that failure.
 *
 * Two lanes. Most calls are small API reads. A few are large downloads (the OurAirports file, Caltrans' district files,
 * Digitraffic's station list) that can take tens of seconds on a slow link. Those go in the "bulk" lane, which has its own
 * small allowance, so a long download can never use up the connections the small calls need.
 *
 * A limit per host as well, so one provider is never opened a dozen connections at once (it is also good manners).
 *
 * The module is pure: no network, no clock of its own beyond the injectable timers.
 */
import { ConnectorError } from './errors.ts';

export type Lane = 'normal' | 'bulk';

export interface LimiterOptions {
  /** Requests open at once, all hosts together, in the normal lane. */
  maxTotal: number;
  /** Requests open at once to one host, both lanes together. */
  maxPerHost: number;
  /** Requests open at once in the bulk lane, all hosts together. */
  maxBulk: number;
  /** A request that has waited this long for its turn gives up. */
  maxWaitMs: number;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
}

export interface AcquireOptions {
  lane?: Lane | undefined;
  /** When it aborts while the request is still waiting, the wait ends. */
  signal?: AbortSignal | undefined;
}

export interface LimiterStats {
  /** Open now in the normal lane. */
  active: number;
  /** Open now in the bulk lane. */
  activeBulk: number;
  /** Waiting for a turn. */
  queued: number;
  hosts: Readonly<Record<string, { active: number; queued: number }>>;
}

export interface Limiter {
  /** Resolves when the request may start. The function it returns must be called when the request is over. */
  acquire(host: string, options?: AcquireOptions): Promise<() => void>;
  stats(): LimiterStats;
}

/**
 * A request never got to start: it waited too long for its turn, or was cancelled while it waited. It says nothing
 * about the provider, so it must not count as a failure of the source.
 */
export class QueueWaitError extends ConnectorError {
  readonly cancelled: boolean;

  constructor(message: string, cancelled: boolean) {
    super('unavailable', message);
    this.name = 'QueueWaitError';
    this.cancelled = cancelled;
  }
}

export const DEFAULT_LIMITS: Readonly<Omit<LimiterOptions, 'setTimeout' | 'clearTimeout'>> = {
  maxTotal: 8,
  maxPerHost: 4,
  maxBulk: 3,
  maxWaitMs: 45_000,
};

interface Waiter {
  host: string;
  lane: Lane;
  resolve: (release: () => void) => void;
  reject: (error: unknown) => void;
  timer: unknown;
  signal: AbortSignal | undefined;
  onAbort: (() => void) | null;
}

const atLeastOne = (n: number): number => (Number.isFinite(n) ? Math.max(1, Math.floor(n)) : 1);

export function createLimiter(options: Partial<LimiterOptions> = {}): Limiter {
  const maxTotal = atLeastOne(options.maxTotal ?? DEFAULT_LIMITS.maxTotal);
  const maxPerHost = atLeastOne(options.maxPerHost ?? DEFAULT_LIMITS.maxPerHost);
  const maxBulk = atLeastOne(options.maxBulk ?? DEFAULT_LIMITS.maxBulk);
  const maxWaitMs = Math.max(1, options.maxWaitMs ?? DEFAULT_LIMITS.maxWaitMs);
  const setTimer =
    options.setTimeout ??
    ((fn: () => void, ms: number): unknown => {
      const handle = setTimeout(fn, ms);
      // A request that is only waiting for its turn must not keep a script or a test process alive.
      (handle as { unref?: () => void }).unref?.();
      return handle;
    });
  const clearTimer = options.clearTimeout ?? ((handle: unknown): void => clearTimeout(handle as ReturnType<typeof setTimeout>));

  let activeNormal = 0;
  let activeBulk = 0;
  const perHost = new Map<string, number>();
  const queue: Waiter[] = [];

  const hostActive = (host: string): number => perHost.get(host) ?? 0;
  const canStart = (host: string, lane: Lane): boolean =>
    (lane === 'bulk' ? activeBulk < maxBulk : activeNormal < maxTotal) && hostActive(host) < maxPerHost;

  function start(host: string, lane: Lane): () => void {
    if (lane === 'bulk') activeBulk++;
    else activeNormal++;
    perHost.set(host, hostActive(host) + 1);
    let released = false;
    return () => {
      if (released) return; // calling it twice must not free two places
      released = true;
      if (lane === 'bulk') activeBulk--;
      else activeNormal--;
      const left = hostActive(host) - 1;
      if (left <= 0) perHost.delete(host);
      else perHost.set(host, left);
      pump();
    };
  }

  function forget(w: Waiter): void {
    const at = queue.indexOf(w);
    if (at >= 0) queue.splice(at, 1);
    if (w.timer !== null) clearTimer(w.timer);
    w.timer = null;
    if (w.signal && w.onAbort) w.signal.removeEventListener('abort', w.onAbort);
    w.onAbort = null;
  }

  /** Start every waiter that can start now, oldest first. A waiter blocked only by its own host does not hold up the others. */
  function pump(): void {
    let i = 0;
    while (i < queue.length) {
      const w = queue[i];
      if (!w || !canStart(w.host, w.lane)) {
        i++;
        continue;
      }
      forget(w); // removes it from the queue, so the next waiter is now at index i
      w.resolve(start(w.host, w.lane));
    }
  }

  return {
    acquire(host, a = {}) {
      const lane: Lane = a.lane ?? 'normal';
      const signal = a.signal;
      if (signal?.aborted) return Promise.reject(new QueueWaitError('The request was cancelled before it started.', true));
      // Waiters only ever exist because a limit was reached, and pump() runs whenever a place frees up, so a request that
      // can start now is not taking a place from anyone who could use it.
      if (canStart(host, lane)) return Promise.resolve(start(host, lane));
      return new Promise<() => void>((resolve, reject) => {
        const w: Waiter = { host, lane, resolve, reject, timer: null, signal, onAbort: null };
        w.timer = setTimer(() => {
          forget(w);
          reject(
            new QueueWaitError(
              `Waited ${Math.round(maxWaitMs / 1000)} s for a free connection to ${host} (this server limits how many requests it has open at once) and gave up.`,
              false,
            ),
          );
        }, maxWaitMs);
        if (signal) {
          w.onAbort = () => {
            forget(w);
            reject(new QueueWaitError('The request was cancelled while it waited for its turn.', true));
          };
          signal.addEventListener('abort', w.onAbort, { once: true });
        }
        queue.push(w);
      });
    },
    stats() {
      const hosts: Record<string, { active: number; queued: number }> = {};
      for (const [host, active] of perHost) hosts[host] = { active, queued: 0 };
      for (const w of queue) (hosts[w.host] ??= { active: 0, queued: 0 }).queued++;
      return { active: activeNormal, activeBulk, queued: queue.length, hosts };
    },
  };
}
