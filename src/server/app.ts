import type { Connector } from '../core/connector.ts';
import type { FetchLike } from '../core/http.ts';
import type { Logger } from '../core/log.ts';
import type { PlaybackVerification } from '../core/playback.ts';
import type { Runtime } from '../core/runtime.ts';
import type { AisConnector } from '../connectors/vessels/aisstream.ts';
import type { SafeFetchOptions, SafeFetchResult } from './safe-fetch.ts';
import { TokenBucketLimiter } from '../core/rate-limit.ts';
import { createRuntime } from '../core/runtime.ts';
import { APP_VERSION } from '../core/version.ts';
import { createConnectors } from './connectors.ts';
import { connectPg } from './pg-connect.ts';
import type { PgConnection } from './pg-connect.ts';
import { PgRecordStore } from './pg-store.ts';
import { RecordIndex } from './record-index.ts';
import { createSafeFetcher } from './safe-fetch.ts';
import { parseStoreCategories } from './store-config.ts';
import type { RecordStore } from './store.ts';

export interface AppOptions {
  env?: Record<string, string | undefined>;
  fetch?: FetchLike;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  log?: Logger;
  /** Replaces the real connectors (tests). */
  connectors?: readonly Connector[];
  safeFetch?: (url: string, opts?: SafeFetchOptions) => Promise<SafeFetchResult>;
  /** Replaces the PostgreSQL store that DATABASE_URL would create (tests). `null` means no store, whatever DATABASE_URL says. */
  store?: RecordStore | null;
}

export interface StreamCounter {
  open: number;
  max: number;
}

export interface VerifyCacheEntry {
  atMs: number;
  ttlMs?: number;
  value: PlaybackVerification;
  /** Observed media sequence for open-ended streams without EXT-X-PROGRAM-DATE-TIME, used to confirm sequence advancement. */
  seq?: { mediaSequence: number; targetDurationSec: number | null; atMs: number };
}

/** Everything a route handler needs. One instance per server process; handlers never keep their own state. */
export interface AppContext {
  rt: Runtime;
  index: RecordIndex;
  /** Present only when DATABASE_URL is set (or a test supplied one). Everything works without it. */
  store: RecordStore | null;
  limiter: TokenBucketLimiter;
  trustProxy: boolean;
  safeFetch: (url: string, opts?: SafeFetchOptions) => Promise<SafeFetchResult>;
  startedAtMs: number;
  version: string;
  /** The vessel connector, when the real set is in use. Lets /api/health report the WebSocket state. */
  ais: AisConnector | null;
  streams: StreamCounter;
  /** Recent playlist checks by URL, so a gallery full of "verify" requests does not hammer providers. */
  verifyCache: Map<string, VerifyCacheEntry>;
}

export function createApp(opts: AppOptions = {}): AppContext {
  const set = opts.connectors ? null : createConnectors();
  const rtOpts: Parameters<typeof createRuntime>[0] = { connectors: opts.connectors ?? set?.connectors ?? [] };
  if (opts.env) rtOpts.env = opts.env;
  if (opts.fetch) rtOpts.fetch = opts.fetch;
  if (opts.now) rtOpts.now = opts.now;
  if (opts.sleep) rtOpts.sleep = opts.sleep;
  if (opts.random) rtOpts.random = opts.random;
  if (opts.log) rtOpts.log = opts.log;
  const rt = createRuntime(rtOpts);
  const store = opts.store !== undefined ? opts.store : createStore(rt);
  return {
    rt,
    store,
    index: new RecordIndex(rt.env.number('RECORD_INDEX_MAX', 20_000, { min: 1000, max: 200_000 }), store ? (records) => store.enqueue(records) : undefined),
    limiter: new TokenBucketLimiter({
      capacity: rt.env.number('API_RATE_BURST', 120, { min: 1, max: 100_000 }),
      refillPerSec: rt.env.number('API_RATE_PER_SEC', 6, { min: 0.1, max: 10_000 }),
      now: rt.now,
    }),
    trustProxy: rt.env.flag('TRUST_PROXY'),
    safeFetch: opts.safeFetch ?? createSafeFetcher(),
    startedAtMs: rt.now(),
    version: APP_VERSION,
    ais: set?.ais ?? null,
    streams: { open: 0, max: rt.env.number('MAX_STREAMS', 100, { min: 1, max: 10_000 }) },
    verifyCache: new Map(),
  };
}

/** The PostgreSQL store, when DATABASE_URL is set. The `pg` driver is loaded on the first write, not here. */
function createStore(rt: Runtime): RecordStore | null {
  const url = rt.env.get('DATABASE_URL');
  if (!url) return null;
  const log = rt.log.child({ component: 'store' });
  const { categories, unknown } = parseStoreCategories(rt.env.get('DATABASE_STORE_CATEGORIES'));
  if (unknown.length > 0) log.warn('DATABASE_STORE_CATEGORIES names things that are not categories; they are ignored', { unknown });
  let conn: PgConnection | null = null;
  return new PgRecordStore({
    open: async () => {
      conn ??= await connectPg(url, {
        max: rt.env.number('DATABASE_POOL_MAX', 4, { min: 1, max: 50 }),
        onIdleError: (err) => log.warn('an idle database connection failed', { error: err.message }),
      });
      return conn.db;
    },
    release: async () => {
      await conn?.release();
    },
    now: rt.now,
    log,
    secrets: rt.secrets,
    categories,
    retentionDays: rt.env.number('DATABASE_RETENTION_DAYS', 30, { min: 1, max: 3650 }),
  });
}

const KEY = Symbol.for('worldtrace.app');

/** The process-wide app. Kept on globalThis so a dev-server reload does not drop the vessel WebSocket and caches. */
export function getApp(): AppContext {
  const g = globalThis as unknown as Record<symbol, AppContext | undefined>;
  const existing = g[KEY];
  if (existing) return existing;
  const app = createApp();
  g[KEY] = app;
  return app;
}
