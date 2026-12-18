import type { DataCategory, WtRecord } from '../core/types.ts';

export interface IndexedRecord {
  record: WtRecord;
  seenAtMs: number;
}

export interface SearchHit {
  record: WtRecord;
  score: number;
  /** Which kind of field matched: an identifier (callsign, MMSI, IATA ...), the title, or other text. */
  matchedOn: 'identifier' | 'title' | 'text';
}

/** Meta fields that identify a thing: an exact match on one of these is the best possible hit. */
const IDENTIFIER_FIELDS = ['callsign', 'registration', 'icao24', 'mmsi', 'imo', 'callSign', 'ident', 'iataCode', 'icaoCode', 'gpsCode', 'cveId', 'donId'] as const;
/** Meta fields with names and places in them. */
const TEXT_FIELDS = ['name', 'locationName', 'road', 'municipality', 'operator', 'place', 'areaDesc', 'vendorProject', 'product', 'country', 'region'] as const;

function metaString(rec: WtRecord, field: string): string | null {
  const v = (rec.meta as Record<string, unknown>)[field];
  return typeof v === 'string' && v !== '' ? v : null;
}

/** Score one record against a lower-case needle. Null when nothing matches. */
export function scoreRecord(rec: WtRecord, needle: string): { score: number; matchedOn: SearchHit['matchedOn'] } | null {
  let best: { score: number; matchedOn: SearchHit['matchedOn'] } | null = null;
  const offer = (score: number, matchedOn: SearchHit['matchedOn']): void => {
    if (best === null || score > best.score) best = { score, matchedOn };
  };
  for (const f of IDENTIFIER_FIELDS) {
    const v = metaString(rec, f)?.toLowerCase();
    if (!v) continue;
    if (v === needle) offer(100, 'identifier');
    else if (v.startsWith(needle)) offer(88, 'identifier');
  }
  const title = rec.title.toLowerCase();
  if (title === needle) offer(95, 'title');
  else if (title.startsWith(needle)) offer(80, 'title');
  else if (title.split(/[^\p{L}\p{N}]+/u).some((w) => w.startsWith(needle))) offer(65, 'title');
  else if (title.includes(needle)) offer(45, 'title');
  if (best === null) {
    for (const f of TEXT_FIELDS) if (metaString(rec, f)?.toLowerCase().includes(needle)) offer(30, 'text');
    if (rec.summary?.toLowerCase().includes(needle)) offer(20, 'text');
  }
  return best;
}

/**
 * True when the needle appears as a substring in something a person can read on the record: its title, its summary, or
 * one of the identifier and name fields. `scoreRecord` credits only whole words and prefixes of identifiers, so a
 * provider's own substring match (the "JFK" inside "KJFK") is still a mention here. A record that does not mention the
 * text anywhere cannot explain why it was returned for it, so a search does not list it.
 */
export function recordMentions(rec: WtRecord, needle: string): boolean {
  if (rec.title.toLowerCase().includes(needle)) return true;
  if (rec.summary?.toLowerCase().includes(needle)) return true;
  for (const f of IDENTIFIER_FIELDS) if (metaString(rec, f)?.toLowerCase().includes(needle)) return true;
  for (const f of TEXT_FIELDS) if (metaString(rec, f)?.toLowerCase().includes(needle)) return true;
  return false;
}

/**
 * The records this process has recently served, by id. It lets a detail view or a search find something a layer
 * returned a moment ago without asking the provider again. It holds only what providers really returned, and it
 * forgets the least recently seen records first.
 */
export class RecordIndex {
  private readonly map = new Map<string, IndexedRecord>();
  private readonly max: number;
  private readonly onPut: ((records: readonly WtRecord[]) => void) | undefined;

  /** `onPut` hears about every batch of records that enters the index (the database store uses it). It must not throw. */
  constructor(max = 20_000, onPut?: (records: readonly WtRecord[]) => void) {
    this.max = Math.max(100, max);
    this.onPut = onPut;
  }

  get size(): number {
    return this.map.size;
  }

  put(records: readonly WtRecord[], nowMs: number): void {
    for (const record of records) {
      this.map.delete(record.id); // re-insert at the end: most recently seen
      this.map.set(record.id, { record, seenAtMs: nowMs });
    }
    while (this.map.size > this.max) {
      const oldest = this.map.keys().next();
      if (oldest.done) break;
      this.map.delete(oldest.value);
    }
    if (this.onPut && records.length > 0) {
      try {
        this.onPut(records);
      } catch {
        // Persistence is a copy on the side: a fault in it must never fail the request that produced the records.
      }
    }
  }

  get(id: string): IndexedRecord | undefined {
    return this.map.get(id);
  }

  search(q: string, opts: { categories?: readonly DataCategory[]; limit?: number } = {}): SearchHit[] {
    const needle = q.trim().toLowerCase();
    if (needle.length < 2) return [];
    const hits: SearchHit[] = [];
    for (const { record } of this.map.values()) {
      if (opts.categories && !opts.categories.includes(record.category)) continue;
      const s = scoreRecord(record, needle);
      if (s) hits.push({ record, ...s });
    }
    hits.sort((a, b) => b.score - a.score || a.record.title.localeCompare(b.record.title));
    return hits.slice(0, Math.max(1, opts.limit ?? 20));
  }
}
