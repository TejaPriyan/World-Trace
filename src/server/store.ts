/**
 * Optional persistence.
 *
 * The server keeps what it has fetched in memory (RecordIndex). When DATABASE_URL is set, every record that enters the
 * index is also written to PostgreSQL, so a restart does not forget what was seen, and a record can still be opened
 * after the layer that produced it has stopped answering.
 *
 * The database holds COPIES, each with the time it was fetched. It is never a source of current data: a stored record
 * keeps its `fetchedAt`, and its freshness is judged again when it is read back (see restampFreshness).
 */
import type { DataCategory, WtRecord } from '../core/types.ts';

/** The one method the store needs: a pg Pool or Client has it, and so does a test stand-in. */
export interface Queryable {
  query(text: string, params?: readonly unknown[]): Promise<{ rows: unknown[]; rowCount?: number | null }>;
}

export interface StoreStatus {
  kind: 'postgres';
  /** null until the first attempt to reach the database has finished. */
  connected: boolean | null;
  /** Which categories are written; null means all of them. */
  categories: readonly DataCategory[] | null;
  /** Records waiting to be written. */
  queued: number;
  /** Rows written (inserted or updated) since this process started. */
  written: number;
  /** Records not written: their category is not stored here, or they contained a configured secret. */
  skipped: number;
  /** Records discarded because the queue was full while the database was unavailable. */
  dropped: number;
  /** Records the database refused (a data error in that record), written around so the rest could go in. */
  rejected: number;
  failedBatches: number;
  lastWriteAt: string | null;
  /** The last failure, already redacted. Cleared by the next successful write. */
  lastError: string | null;
  lastPruneAt: string | null;
  pruned: number;
  retentionDays: number;
}

export interface RecordStore {
  /** Queue records for writing. Never throws and never waits for the database. */
  enqueue(records: readonly WtRecord[]): void;
  /** A stored copy by id, or null when there is none or the database cannot be read (the status says which). */
  get(id: string): Promise<WtRecord | null>;
  /** Write everything queued now. Resolves when the queue is empty or a write failed. */
  flush(): Promise<void>;
  status(): StoreStatus;
  /** Stop the timers, write what is queued if the database answers, and release the connection. */
  close(): Promise<void>;
}
