import type { Confidence, DataCategory, Geometry, LocationBasis, TrustBasis, WtRecord } from './types.ts';

export function recordId(sourceId: string, nativeId: string | number): string {
  return `${sourceId}:${encodeURIComponent(String(nativeId))}`;
}

export function parseRecordId(id: string): { sourceId: string; nativeId: string } | null {
  const i = id.indexOf(':');
  if (i <= 0 || i === id.length - 1) return null;
  try {
    return { sourceId: id.slice(0, i), nativeId: decodeURIComponent(id.slice(i + 1)) };
  } catch {
    return null;
  }
}

/** The subset of a source definition needed to stamp a record. */
export interface RecordDefaults {
  id: string;
  name: string;
  category: DataCategory;
  licence: string;
  trust: TrustBasis;
}

export interface RecordInit<M extends object> {
  nativeId: string | number;
  category?: DataCategory;
  title: string;
  summary?: string | null;
  geometry?: Geometry | null;
  locationBasis?: LocationBasis;
  observedAt?: string | null;
  publishedAt?: string | null;
  sourceUrl?: string | null;
  trust?: TrustBasis;
  confidence?: Confidence | null;
  meta: M;
  original?: Record<string, unknown>;
  transformations?: string[];
}

/** Build a unified record. Anything the provider did not supply stays null; nothing is invented. */
export function makeRecord<M extends object>(def: RecordDefaults, fetchedAt: string, init: RecordInit<M>): WtRecord<M> {
  const geometry = init.geometry ?? null;
  const rec: WtRecord<M> = {
    id: recordId(def.id, init.nativeId),
    category: init.category ?? def.category,
    sourceId: def.id,
    sourceName: def.name,
    title: init.title,
    summary: init.summary ?? null,
    geometry,
    locationBasis: geometry ? (init.locationBasis ?? 'exact') : 'none',
    observedAt: init.observedAt ?? null,
    publishedAt: init.publishedAt ?? null,
    fetchedAt,
    sourceUrl: init.sourceUrl ?? null,
    trust: init.trust ?? def.trust,
    confidence: init.confidence ?? null,
    licence: def.licence,
    freshness: 'unknown',
    freshnessBasis: null,
    meta: init.meta,
  };
  if (init.original) rec.original = init.original;
  if (init.transformations && init.transformations.length > 0) rec.transformations = init.transformations;
  return rec;
}

/** Counts items rejected during normalisation so health reports can say "N of M usable". */
export class SkipCounter {
  readonly reasons: Record<string, number> = {};
  total = 0;

  add(reason: string): void {
    this.reasons[reason] = (this.reasons[reason] ?? 0) + 1;
    this.total += 1;
  }

  summary(): string | null {
    if (this.total === 0) return null;
    const parts = Object.entries(this.reasons).map(([k, v]) => `${k} ×${v}`);
    return `${this.total} item(s) skipped: ${parts.join(', ')}.`;
  }
}
