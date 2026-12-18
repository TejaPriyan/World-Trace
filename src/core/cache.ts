export type CacheOutcome = 'hit' | 'miss' | 'stale' | 'deduped';

export interface CacheEntry<T> {
  value: T;
  storedAt: number;
  expiresAt: number;
  /** After this instant the entry may no longer be served, even if the provider is failing. */
  staleUntil: number;
}

export interface LoadResult<T> {
  value: T;
  outcome: CacheOutcome;
  storedAt: number;
  /** Present when outcome is "stale": the error that prevented a refresh. */
  error?: unknown;
}

export interface TtlCacheOptions {
  maxEntries?: number;
  now?: () => number;
}

/**
 * In-memory TTL cache with request de-duplication (concurrent callers share one in-flight load) and
 * stale-if-error (an expired entry may be served for a bounded time when the refresh fails).
 * Least-recently-used entries are evicted beyond `maxEntries`.
 */
export class TtlCache<T> {
  private readonly map = new Map<string, CacheEntry<T>>();
  private readonly inflight = new Map<string, Promise<LoadResult<T>>>();
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(opts: TtlCacheOptions = {}) {
    this.maxEntries = opts.maxEntries ?? 500;
    this.now = opts.now ?? Date.now;
  }

  get size(): number {
    return this.map.size;
  }

  /** The entry regardless of expiry (used to serve stale data). */
  peek(key: string): CacheEntry<T> | undefined {
    return this.map.get(key);
  }

  /** The entry only while it is fresh. */
  get(key: string): CacheEntry<T> | undefined {
    const e = this.map.get(key);
    if (!e || this.now() >= e.expiresAt) return undefined;
    this.touch(key, e);
    return e;
  }

  set(key: string, value: T, ttlMs: number, staleMs = 0): CacheEntry<T> {
    const storedAt = this.now();
    const entry: CacheEntry<T> = {
      value,
      storedAt,
      expiresAt: storedAt + Math.max(0, ttlMs),
      staleUntil: storedAt + Math.max(0, ttlMs) + Math.max(0, staleMs),
    };
    this.map.delete(key);
    this.map.set(key, entry);
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next();
      if (oldest.done) break;
      this.map.delete(oldest.value);
    }
    return entry;
  }

  delete(key: string): void {
    this.map.delete(key);
  }

  clear(): void {
    this.map.clear();
  }

  private touch(key: string, e: CacheEntry<T>): void {
    this.map.delete(key);
    this.map.set(key, e);
  }

  async getOrLoad(
    key: string,
    loader: () => Promise<T>,
    o: { ttlMs: number; staleIfErrorMs?: number },
  ): Promise<LoadResult<T>> {
    const existing = this.map.get(key);
    if (existing && this.now() < existing.expiresAt) {
      this.touch(key, existing);
      return { value: existing.value, outcome: 'hit', storedAt: existing.storedAt };
    }
    const pending = this.inflight.get(key);
    if (pending) {
      const r = await pending;
      return r.outcome === 'stale' ? r : { ...r, outcome: 'deduped' };
    }
    const p = this.load(key, loader, o, existing);
    this.inflight.set(key, p);
    try {
      return await p;
    } finally {
      this.inflight.delete(key);
    }
  }

  private async load(
    key: string,
    loader: () => Promise<T>,
    o: { ttlMs: number; staleIfErrorMs?: number },
    existing: CacheEntry<T> | undefined,
  ): Promise<LoadResult<T>> {
    try {
      const value = await loader();
      const entry = this.set(key, value, o.ttlMs, o.staleIfErrorMs ?? 0);
      return { value, outcome: 'miss', storedAt: entry.storedAt };
    } catch (error) {
      if (existing && this.now() < existing.staleUntil) {
        return { value: existing.value, outcome: 'stale', storedAt: existing.storedAt, error };
      }
      throw error;
    }
  }
}
