export interface RateDecision {
  allowed: boolean;
  remaining: number;
  limit: number;
  retryAfterSec: number;
}

export interface TokenBucketOptions {
  /** Burst size. */
  capacity: number;
  /** Tokens added per second. */
  refillPerSec: number;
  /** Maximum distinct keys tracked (oldest evicted). */
  maxKeys?: number;
  now?: () => number;
}

/** In-memory token-bucket limiter used to protect our own API routes (and, transitively, upstream providers). */
export class TokenBucketLimiter {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();
  private readonly capacity: number;
  private readonly refillPerSec: number;
  private readonly maxKeys: number;
  private readonly now: () => number;

  constructor(opts: TokenBucketOptions) {
    this.capacity = Math.max(1, opts.capacity);
    this.refillPerSec = Math.max(0.001, opts.refillPerSec);
    this.maxKeys = opts.maxKeys ?? 10_000;
    this.now = opts.now ?? Date.now;
  }

  take(key: string, cost = 1): RateDecision {
    const t = this.now();
    let b = this.buckets.get(key);
    if (!b) {
      b = { tokens: this.capacity, at: t };
    } else {
      const elapsed = Math.max(0, (t - b.at) / 1000);
      b = { tokens: Math.min(this.capacity, b.tokens + elapsed * this.refillPerSec), at: t };
    }
    this.buckets.delete(key);
    let allowed = false;
    if (b.tokens >= cost) {
      b.tokens -= cost;
      allowed = true;
    }
    this.buckets.set(key, b);
    while (this.buckets.size > this.maxKeys) {
      const oldest = this.buckets.keys().next();
      if (oldest.done) break;
      this.buckets.delete(oldest.value);
    }
    const retryAfterSec = allowed ? 0 : Math.max(1, Math.ceil((cost - b.tokens) / this.refillPerSec));
    return { allowed, remaining: Math.floor(b.tokens), limit: this.capacity, retryAfterSec };
  }
}

const IPV4 = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const IPV6 = /^[0-9a-f:]+$/i;

/**
 * Identify the caller for rate limiting. Forwarding headers are only honoured when the deployment says
 * it sits behind a trusted proxy (TRUST_PROXY=true); otherwise every caller shares the key "shared"
 * and the limit acts as a process-wide cap.
 */
export function clientKey(headers: Headers, trustProxy: boolean): string {
  if (!trustProxy) return 'shared';
  const xff = headers.get('x-forwarded-for');
  const first = xff?.split(',')[0]?.trim();
  if (first && (IPV4.test(first) || (first.includes(':') && IPV6.test(first)))) return first;
  const real = headers.get('x-real-ip')?.trim();
  if (real && (IPV4.test(real) || (real.includes(':') && IPV6.test(real)))) return real;
  return 'shared';
}
