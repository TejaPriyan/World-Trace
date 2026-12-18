import type { Connector, ConnectorContext, ConnectorOutput } from './connector.ts';
import type { SourceDefinition } from './registry.ts';
import type { EnvReader } from './env.ts';
import type { FetchLike } from './http.ts';
import type { Limiter } from './limiter.ts';
import type { LogLevel, Logger } from './log.ts';
import { TtlCache } from './cache.ts';
import { createEnvReader } from './env.ts';
import { FailureBackoff, IntervalGate } from './gate.ts';
import { HealthStore } from './health.ts';
import { DEFAULT_USER_AGENT } from './http.ts';
import { DEFAULT_LIMITS, createLimiter } from './limiter.ts';
import { createLogger } from './log.ts';
import { SourceRegistry } from './registry.ts';

export interface CachedResult {
  output: ConnectorOutput;
  fetchedAt: string;
  durationMs: number;
}

export interface RuntimeOptions {
  env?: Record<string, string | undefined>;
  fetch?: FetchLike;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  log?: Logger;
  connectors?: readonly Connector[];
  maxCacheEntries?: number;
  /** Replaces the cap on open outbound requests that is otherwise built from the OUTBOUND_* settings. */
  limiter?: Limiter;
}

/** Process-wide services shared by every request: config, cache, health, pacing and the source registry. */
export interface Runtime {
  env: EnvReader;
  fetch: FetchLike;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  random: () => number;
  log: Logger;
  secrets: string[];
  userAgent: string;
  /** The cap on requests open to other servers at once, shared by every connector. */
  limiter: Limiter;
  registry: SourceRegistry;
  health: HealthStore;
  cache: TtlCache<CachedResult>;
  backoff: FailureBackoff;
  isEnabled(def: SourceDefinition): boolean;
  gateFor(def: SourceDefinition): IntervalGate;
  ctx(): ConnectorContext;
}

const LEVELS: readonly LogLevel[] = ['debug', 'info', 'warn', 'error'];

export function createRuntime(opts: RuntimeOptions = {}): Runtime {
  const envSource: Record<string, string | undefined> =
    opts.env ?? (typeof process !== 'undefined' ? (process.env as Record<string, string | undefined>) : {});
  const env = createEnvReader(envSource);
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const random = opts.random ?? Math.random;
  const secrets = env.secretValues();
  const levelRaw = env.get('LOG_LEVEL');
  const level = LEVELS.find((l) => l === levelRaw) ?? 'info';
  const log = opts.log ?? createLogger({ secrets, level, now });
  const fetchFn: FetchLike = opts.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const userAgent = env.get('WORLDTRACE_USER_AGENT') ?? DEFAULT_USER_AGENT;
  const disabled = new Set(env.list('DISABLED_SOURCES'));
  const gates = new Map<string, IntervalGate>();
  const limiter =
    opts.limiter ??
    createLimiter({
      maxTotal: env.number('OUTBOUND_MAX_CONCURRENT', DEFAULT_LIMITS.maxTotal, { min: 1, max: 100 }),
      maxPerHost: env.number('OUTBOUND_MAX_PER_HOST', DEFAULT_LIMITS.maxPerHost, { min: 1, max: 50 }),
      maxBulk: env.number('OUTBOUND_MAX_BULK', DEFAULT_LIMITS.maxBulk, { min: 1, max: 20 }),
      maxWaitMs: env.number('OUTBOUND_MAX_WAIT_SEC', DEFAULT_LIMITS.maxWaitMs / 1000, { min: 1, max: 600 }) * 1000,
    });

  const registry = new SourceRegistry();
  for (const c of opts.connectors ?? []) registry.register(c);

  const ctx: ConnectorContext = { env, fetch: fetchFn, now, sleep, random, log, secrets, userAgent, limiter };

  return {
    env,
    fetch: fetchFn,
    now,
    sleep,
    random,
    log,
    secrets,
    userAgent,
    limiter,
    registry,
    health: new HealthStore(now),
    cache: new TtlCache<CachedResult>({ maxEntries: opts.maxCacheEntries ?? 400, now }),
    backoff: new FailureBackoff({ now }),
    isEnabled: (def) => def.enabled && !disabled.has(def.id),
    gateFor(def) {
      let g = gates.get(def.id);
      if (!g) {
        g = new IntervalGate(def.minIntervalMs, { now, sleep });
        gates.set(def.id, g);
      }
      return g;
    },
    ctx: () => ctx,
  };
}
