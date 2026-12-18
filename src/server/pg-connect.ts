/**
 * The only file that loads the `pg` driver, and only when a database is configured. Everything else sees `Queryable`.
 * `pg` is listed in `serverExternalPackages` (next.config.ts), so the Next.js server build leaves it as a plain
 * runtime require instead of bundling it.
 */
import type { Queryable } from './store.ts';

export interface PgConnection {
  db: Queryable;
  /** Close the pool. */
  release(): Promise<void>;
}

interface PoolLike {
  query(text: string, values?: unknown[]): Promise<{ rows: unknown[]; rowCount: number | null }>;
  end(): Promise<void>;
  on(event: 'error', listener: (err: Error) => void): unknown;
}
type PoolConstructor = new (config: Record<string, unknown>) => PoolLike;

export async function connectPg(connectionString: string, opts: { max?: number; onIdleError?: (err: Error) => void } = {}): Promise<PgConnection> {
  const mod = (await import('pg')) as unknown as { Pool?: PoolConstructor; default?: { Pool?: PoolConstructor } };
  const Pool = mod.Pool ?? mod.default?.Pool;
  if (!Pool) throw new Error('The "pg" package did not provide a Pool. Check that it is installed (npm install).');
  const pool = new Pool({
    connectionString,
    max: opts.max ?? 4,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    // A statement that runs this long is stuck, not slow.
    statement_timeout: 15_000,
    application_name: 'worldtrace',
  });
  // An error on an idle connection (the server restarted) must not crash the process; the next query reconnects.
  pool.on('error', (err) => opts.onIdleError?.(err));
  return {
    db: { query: (text, params) => pool.query(text, params ? [...params] : undefined) },
    release: () => pool.end(),
  };
}
