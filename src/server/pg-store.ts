/**
 * The PostgreSQL record store. It sees the database only through `Queryable`, so it is tested without one and
 * the driver is loaded only when a database is configured (see pg-connect.ts).
 *
 * Writes never sit on a request's path: `enqueue` only remembers the record, and a timer writes them in batches.
 * One statement per batch (a jsonb document of rows, expanded by the server) keeps it to a single round trip.
 * When the database is down the queue is bounded and the oldest records are dropped, and that is counted and shown
 * in /api/health. A row only ever moves forward in time: an older copy never replaces a newer one.
 */
import type { Logger } from '../core/log.ts';
import type { DataCategory, Geometry, WtRecord } from '../core/types.ts';
import type { Queryable, RecordStore, StoreStatus } from './store.ts';
import { geometryBounds } from '../core/geo.ts';
import { redactText } from '../core/redact.ts';
import { DATA_CATEGORIES } from '../core/types.ts';

/** One row of `wt_records`, as it is sent to the database. `data` is the record without the provider's original fields. */
export interface StoredRow {
  id: string;
  source_id: string;
  category: DataCategory;
  title: string;
  summary: string | null;
  min_lon: number | null;
  min_lat: number | null;
  max_lon: number | null;
  max_lat: number | null;
  observed_at: string | null;
  published_at: string | null;
  fetched_at: string;
  trust: string;
  data: Omit<WtRecord, 'original'>;
}

export const UPSERT_SQL = `INSERT INTO wt_records AS t
  (id, source_id, category, title, summary, min_lon, min_lat, max_lon, max_lat, observed_at, published_at, fetched_at, trust, data)
SELECT r.id, r.source_id, r.category, r.title, r.summary, r.min_lon, r.min_lat, r.max_lon, r.max_lat,
       r.observed_at, r.published_at, r.fetched_at, r.trust, r.data
FROM jsonb_to_recordset($1::jsonb) AS r(
  id text, source_id text, category text, title text, summary text,
  min_lon double precision, min_lat double precision, max_lon double precision, max_lat double precision,
  observed_at timestamptz, published_at timestamptz, fetched_at timestamptz, trust text, data jsonb)
ON CONFLICT (id) DO UPDATE SET
  source_id = EXCLUDED.source_id, category = EXCLUDED.category, title = EXCLUDED.title, summary = EXCLUDED.summary,
  min_lon = EXCLUDED.min_lon, min_lat = EXCLUDED.min_lat, max_lon = EXCLUDED.max_lon, max_lat = EXCLUDED.max_lat,
  observed_at = EXCLUDED.observed_at, published_at = EXCLUDED.published_at, fetched_at = EXCLUDED.fetched_at,
  trust = EXCLUDED.trust, data = EXCLUDED.data, last_seen_at = now()
WHERE t.fetched_at <= EXCLUDED.fetched_at`;

export const GET_SQL = 'SELECT data FROM wt_records WHERE id = $1';

export const PRUNE_SQL = "DELETE FROM wt_records WHERE last_seen_at < now() - make_interval(days => $1::int)";

const CATEGORY_SET: ReadonlySet<string> = new Set(DATA_CATEGORIES);

/** An ISO timestamp the database will accept, or null. */
function validTime(value: string | null): string | null {
  if (value === null) return null;
  const t = Date.parse(value);
  if (!Number.isFinite(t)) return null;
  const year = new Date(t).getUTCFullYear();
  return year >= 1900 && year <= 2200 ? new Date(t).toISOString() : null;
}

const clampTo = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n));

function boundsOf(geometry: Geometry | null): [number, number, number, number] | null {
  if (!geometry) return null;
  const b = geometryBounds(geometry);
  if (!b) return null;
  return [clampTo(b[0], -180, 180), clampTo(b[1], -90, 90), clampTo(b[2], -180, 180), clampTo(b[3], -90, 90)];
}

/** The row for one record, or null when it cannot be stored (its fetch time is not a time). */
export function recordToRow(rec: WtRecord): StoredRow | null {
  const fetchedAt = validTime(rec.fetchedAt);
  if (fetchedAt === null) return null;
  const { original: _dropped, ...data } = rec;
  const b = boundsOf(rec.geometry);
  return {
    id: rec.id,
    source_id: rec.sourceId,
    category: rec.category,
    title: rec.title,
    summary: rec.summary,
    min_lon: b ? b[0] : null,
    min_lat: b ? b[1] : null,
    max_lon: b ? b[2] : null,
    max_lat: b ? b[3] : null,
    observed_at: validTime(rec.observedAt),
    published_at: validTime(rec.publishedAt),
    fetched_at: fetchedAt,
    trust: rec.trust,
    data,
  };
}

/** A record read back from `data`, or null when it is not shaped like one (a hand-edited or damaged row). */
export function parseStoredRecord(value: unknown): WtRecord | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const r = value as Record<string, unknown>;
  const text = (k: string): boolean => typeof r[k] === 'string' && (r[k] as string).length > 0;
  if (!text('id') || !text('sourceId') || !text('title') || !text('fetchedAt')) return null;
  if (typeof r.category !== 'string' || !CATEGORY_SET.has(r.category)) return null;
  if (!Number.isFinite(Date.parse(r.fetchedAt as string))) return null;
  const g = r.geometry;
  if (g !== null && g !== undefined) {
    if (typeof g !== 'object' || Array.isArray(g) || typeof (g as { type?: unknown }).type !== 'string' || !Array.isArray((g as { coordinates?: unknown }).coordinates)) return null;
  }
  if (typeof r.meta !== 'object' || r.meta === null || Array.isArray(r.meta)) return null;
  return value as WtRecord;
}

/** JSON for the database: a NUL character cannot be stored in text or jsonb, and would fail a whole batch. */
function toJson(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) => (typeof v === 'string' && v.includes('\u0000') ? v.replaceAll('\u0000', '') : v));
}

/**
 * A short, safe description of a database error, for /api/health. It never repeats the driver's message, which can
 * carry host names, addresses and user names. The full message (secrets removed) goes to the server log instead.
 */
export function describeDbError(e: unknown): string {
  const code = typeof e === 'object' && e !== null ? (e as { code?: unknown }).code : undefined;
  const message = e instanceof Error ? e.message : String(e);
  if (typeof code === 'string') {
    if (code === '28P01' || code === '28000') return 'The database refused the login. Check the user and password in DATABASE_URL.';
    if (code === '3D000') return 'The database named in DATABASE_URL does not exist.';
    if (code === '42P01') return 'The table wt_records does not exist. Run "npm run db:migrate".';
    if (code === '42501') return 'The database user is not allowed to use wt_records.';
    if (code === '57014') return 'A database statement ran too long and was cancelled.';
    if (/^(ECONNREFUSED|ENOTFOUND|ETIMEDOUT|ECONNRESET|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN)$/.test(code) || /^(08|57P)/.test(code)) return 'The database could not be reached.';
    if (/^[0-9A-Z]{5}$/.test(code)) return `The database returned an error (SQLSTATE ${code}).`;
  }
  if (/timeout|timed out|terminated|ECONNREFUSED|ENOTFOUND|ECONNRESET/i.test(message)) return 'The database could not be reached.';
  if (/Cannot find (module|package)|did not provide a Pool/i.test(message)) return 'The "pg" package is not installed. Run "npm install".';
  if (/invalid connection string|Invalid URL|unsupported protocol/i.test(message)) return 'DATABASE_URL is not a valid PostgreSQL connection string.';
  return 'The database could not be used (see the server log).';
}

/** An error that belongs to one record's data (SQLSTATE class 22 or 23), not to the connection. */
function isDataError(e: unknown): boolean {
  const code = typeof e === 'object' && e !== null ? (e as { code?: unknown }).code : undefined;
  return typeof code === 'string' && /^(22|23)/.test(code);
}

export interface PgStoreOptions {
  /** Resolves the database handle on first use, so the driver is loaded only when it is needed. */
  open: () => Promise<Queryable>;
  /** Releases the connection opened by `open`. */
  release?: () => Promise<void>;
  now: () => number;
  log: Logger;
  /** Configured secret values: a record that contains one is not stored. */
  secrets: readonly string[];
  /** Categories written; null means all. */
  categories: ReadonlySet<DataCategory> | null;
  batchSize?: number;
  flushMs?: number;
  maxQueue?: number;
  retentionDays?: number;
  pruneEveryMs?: number;
}

export class PgRecordStore implements RecordStore {
  private readonly o: Required<Omit<PgStoreOptions, 'release'>> & Pick<PgStoreOptions, 'release'>;
  private readonly pending = new Map<string, WtRecord>();
  private dbPromise: Promise<Queryable> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private chain: Promise<void> = Promise.resolve();
  private closed = false;
  private consecutiveFailures = 0;
  private lastPruneAtMs = 0;

  private connected: boolean | null = null;
  private written = 0;
  private skipped = 0;
  private dropped = 0;
  private rejected = 0;
  private failedBatches = 0;
  private lastWriteAt: string | null = null;
  private lastError: string | null = null;
  private lastPruneAt: string | null = null;
  private pruned = 0;

  constructor(opts: PgStoreOptions) {
    this.o = {
      ...opts,
      batchSize: opts.batchSize ?? 500,
      flushMs: opts.flushMs ?? 2000,
      maxQueue: opts.maxQueue ?? 20_000,
      retentionDays: opts.retentionDays ?? 30,
      pruneEveryMs: opts.pruneEveryMs ?? 3_600_000,
    };
  }

  enqueue(records: readonly WtRecord[]): void {
    if (this.closed) return;
    for (const rec of records) {
      if (this.o.categories && !this.o.categories.has(rec.category)) {
        this.skipped += 1;
        continue;
      }
      this.pending.delete(rec.id); // the newest copy of an id goes last
      this.pending.set(rec.id, rec);
    }
    this.trimQueue();
    if (this.pending.size > 0) this.schedule(this.o.flushMs);
  }

  async get(id: string): Promise<WtRecord | null> {
    try {
      const db = await this.db();
      const res = await db.query(GET_SQL, [id]);
      this.connected = true;
      const row = res.rows[0] as { data?: unknown } | undefined;
      if (!row) return null;
      const rec = parseStoredRecord(row.data);
      if (!rec) this.o.log.warn('a stored record is not shaped like a record and was ignored', { id });
      return rec;
    } catch (e) {
      this.noteFailure(e, 'read');
      return null;
    }
  }

  flush(): Promise<void> {
    const run = this.chain.then(() => this.drain());
    this.chain = run.catch(() => undefined);
    return run;
  }

  status(): StoreStatus {
    return {
      kind: 'postgres',
      connected: this.connected,
      categories: this.o.categories ? [...this.o.categories] : null,
      queued: this.pending.size,
      written: this.written,
      skipped: this.skipped,
      dropped: this.dropped,
      rejected: this.rejected,
      failedBatches: this.failedBatches,
      lastWriteAt: this.lastWriteAt,
      lastError: this.lastError,
      lastPruneAt: this.lastPruneAt,
      pruned: this.pruned,
      retentionDays: this.o.retentionDays,
    };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    // One last attempt to write what is queued, but a database that does not answer must not hold the process open.
    let waited: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([this.flush(), new Promise<void>((resolve) => { waited = setTimeout(resolve, 5000); })]);
    if (waited) clearTimeout(waited);
    this.closed = true;
    try {
      await this.o.release?.();
    } catch {
      // Closing is best effort.
    }
  }

  /* ------------------------------------------------------------------ */

  private db(): Promise<Queryable> {
    if (!this.dbPromise) {
      this.dbPromise = this.o.open().catch((e: unknown) => {
        this.dbPromise = null; // try again next time
        throw e;
      });
    }
    return this.dbPromise;
  }

  private trimQueue(): void {
    while (this.pending.size > this.o.maxQueue) {
      const oldest = this.pending.keys().next();
      if (oldest.done) break;
      this.pending.delete(oldest.value);
      this.dropped += 1;
    }
  }

  private schedule(delayMs: number): void {
    if (this.timer || this.closed) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, delayMs);
    this.timer.unref?.();
  }

  private noteFailure(e: unknown, what: 'write' | 'read' | 'prune'): void {
    const detail = redactText(e instanceof Error ? e.message : String(e), this.o.secrets).slice(0, 300);
    this.lastError = describeDbError(e);
    this.connected = false;
    // The full message, with secrets removed, is for the server log only.
    this.o.log.warn(`database ${what} failed`, { error: detail, code: (e as { code?: unknown } | null)?.code });
  }

  private async drain(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    while (this.pending.size > 0 && !this.closed) {
      const batch: WtRecord[] = [];
      for (const [id, rec] of this.pending) {
        batch.push(rec);
        this.pending.delete(id);
        if (batch.length >= this.o.batchSize) break;
      }
      if (!(await this.writeBatch(batch))) break;
    }
    if (this.consecutiveFailures === 0) await this.maybePrune();
    if (this.pending.size > 0 && !this.closed) {
      const backoff = this.consecutiveFailures === 0 ? this.o.flushMs : Math.min(60_000, this.o.flushMs * 2 ** Math.min(this.consecutiveFailures, 6));
      this.schedule(backoff);
    }
  }

  /** The rows worth writing from a batch. Records that cannot be stored are counted and left out. */
  private prepare(batch: readonly WtRecord[]): StoredRow[] {
    const rows: StoredRow[] = [];
    for (const rec of batch) {
      const row = recordToRow(rec);
      if (row === null) {
        this.skipped += 1;
        continue;
      }
      rows.push(row);
    }
    // Defence in depth: a provider key must never reach the database, even if a connector let one into a record.
    const sensitive = this.o.secrets
      .filter((s) => s.length >= 6)
      .flatMap((s) => {
        const escaped = JSON.stringify(s).slice(1, -1); // how the secret would look inside JSON text
        return escaped === s ? [s] : [s, escaped];
      });
    if (sensitive.length > 0 && rows.length > 0) {
      const whole = toJson(rows);
      if (sensitive.some((s) => whole.includes(s))) {
        return rows.filter((row) => {
          const text = toJson(row);
          if (!sensitive.some((s) => text.includes(s))) return true;
          this.skipped += 1;
          this.o.log.warn('a record contained a configured secret and was not stored', { id: row.id, sourceId: row.source_id });
          return false;
        });
      }
    }
    return rows;
  }

  private async writeBatch(batch: WtRecord[]): Promise<boolean> {
    const rows = this.prepare(batch);
    if (rows.length === 0) return true;
    try {
      const db = await this.db();
      const res = await db.query(UPSERT_SQL, [toJson(rows)]);
      this.afterWrite(res.rowCount ?? rows.length);
      return true;
    } catch (e) {
      if (isDataError(e) && rows.length > 1) return this.writeOneByOne(rows);
      if (isDataError(e)) {
        this.rejected += 1;
        this.o.log.warn('the database refused a record', { id: rows[0]?.id, code: (e as { code?: unknown }).code });
        return true;
      }
      this.failBatch(e, batch);
      return false;
    }
  }

  /** A batch failed on a data error: write around the record that caused it, so one bad row cannot stop the rest. */
  private async writeOneByOne(rows: readonly StoredRow[]): Promise<boolean> {
    for (const [i, row] of rows.entries()) {
      try {
        const db = await this.db();
        const res = await db.query(UPSERT_SQL, [toJson([row])]);
        this.afterWrite(res.rowCount ?? 1);
      } catch (e) {
        if (isDataError(e)) {
          this.rejected += 1;
          this.o.log.warn('the database refused a record', { id: row.id, code: (e as { code?: unknown }).code });
          continue;
        }
        this.failBatch(e, rows.slice(i).map((r) => r.data as WtRecord));
        return false;
      }
    }
    return true;
  }

  private afterWrite(count: number): void {
    this.written += count;
    this.connected = true;
    this.lastError = null;
    this.consecutiveFailures = 0;
    this.lastWriteAt = new Date(this.o.now()).toISOString();
  }

  private failBatch(e: unknown, records: readonly WtRecord[]): void {
    this.failedBatches += 1;
    this.consecutiveFailures += 1;
    this.noteFailure(e, 'write');
    for (const rec of records) if (!this.pending.has(rec.id)) this.pending.set(rec.id, rec); // keep it, unless a newer copy is queued
    this.trimQueue();
  }

  private async maybePrune(): Promise<void> {
    const nowMs = this.o.now();
    if (this.connected !== true || nowMs - this.lastPruneAtMs < this.o.pruneEveryMs) return;
    this.lastPruneAtMs = nowMs;
    try {
      const db = await this.db();
      const res = await db.query(PRUNE_SQL, [this.o.retentionDays]);
      this.pruned += res.rowCount ?? 0;
      this.lastPruneAt = new Date(nowMs).toISOString();
    } catch (e) {
      this.noteFailure(e, 'prune');
    }
  }
}
