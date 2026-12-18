/**
 * WORLDTRACE unified data model.
 *
 * Rules for everything under `src/core` and `src/connectors`:
 *  - Erasable TypeScript only (no enums, namespaces or constructor parameter properties) and
 *    explicit `.ts` import specifiers, so modules run under Node's native type stripping in tests.
 *  - Use `import type` for type-only imports.
 *  - Never import Next.js, React or browser-only modules here.
 */

/* ------------------------------------------------------------------ */
/* Categories, trust and freshness                                     */
/* ------------------------------------------------------------------ */

export const DATA_CATEGORIES = [
  'camera',
  'aircraft',
  'vessel',
  'news',
  'earthquake',
  'natural_event',
  'fire',
  'weather',
  'warning',
  'satellite',
  'launch',
  'infrastructure',
  'cyber',
  'economy',
  'market',
  'conflict',
  'outbreak',
  'air_quality',
] as const;
export type DataCategory = (typeof DATA_CATEGORIES)[number];

/**
 * How the information was obtained. Every record carries exactly one of these (spec section 14).
 *  directly_observed  - a sensor/feed observed it (camera image, ADS-B/AIS broadcast, seismometer network solution)
 *  provider_reported  - an authority/provider published it (official warning, catalogue entry, provider metadata)
 *  satellite_detected - detected by a satellite instrument (thermal anomaly) - NOT confirmed ground truth
 *  news_reported      - reported in the media; location may be inferred
 *  estimated          - model output / forecast / interpolation by the provider
 *  calculated         - computed by WORLDTRACE (e.g. orbital propagation from published elements)
 *  unverified         - discovered but not validated
 */
export const TRUST_BASES = [
  'directly_observed',
  'provider_reported',
  'satellite_detected',
  'news_reported',
  'estimated',
  'calculated',
  'unverified',
] as const;
export type TrustBasis = (typeof TRUST_BASES)[number];

export const FRESHNESS_STATES = ['live', 'recent', 'stale', 'expired', 'unknown'] as const;
export type FreshnessState = (typeof FRESHNESS_STATES)[number];

/** How trustworthy the *location* of a record is. */
export type LocationBasis =
  | 'exact' //        precise position of the entity itself (camera mount, aircraft GPS fix)
  | 'reported' //     position reported by the authority for an event (e.g. epicentre)
  | 'approximate' //  coarse (country/region centroid, grid cell)
  | 'inferred' //     derived by WORLDTRACE (e.g. a place name found in a news article)
  | 'calculated' //   computed by WORLDTRACE (e.g. subsatellite position propagated from published orbital elements)
  | 'none'; //        no geometry

export interface Confidence {
  level: 'low' | 'medium' | 'high';
  note?: string;
}

/* ------------------------------------------------------------------ */
/* Geometry                                                            */
/* ------------------------------------------------------------------ */

/** GeoJSON position: [longitude, latitude] or [longitude, latitude, altitude-metres]. */
export type Position = [number, number] | [number, number, number];

export interface PointGeometry {
  type: 'Point';
  coordinates: Position;
}
export interface MultiPointGeometry {
  type: 'MultiPoint';
  coordinates: Position[];
}
export interface LineStringGeometry {
  type: 'LineString';
  coordinates: Position[];
}
export interface MultiLineStringGeometry {
  type: 'MultiLineString';
  coordinates: Position[][];
}
export interface PolygonGeometry {
  type: 'Polygon';
  coordinates: Position[][];
}
export interface MultiPolygonGeometry {
  type: 'MultiPolygon';
  coordinates: Position[][][];
}
export type Geometry =
  | PointGeometry
  | MultiPointGeometry
  | LineStringGeometry
  | MultiLineStringGeometry
  | PolygonGeometry
  | MultiPolygonGeometry;

/** [west, south, east, north]. west > east means the box crosses the antimeridian. */
export type BBox = [west: number, south: number, east: number, north: number];

/* ------------------------------------------------------------------ */
/* The unified record                                                  */
/* ------------------------------------------------------------------ */

/**
 * One piece of real data from one source. Not every field exists for every record; fields that a
 * provider does not supply are `null` (never invented). Source-specific fields live in `meta`.
 *
 * Timestamps (spec section 11), all ISO-8601 UTC strings:
 *  observedAt  - when the measurement/event was observed (null if the provider does not say)
 *  publishedAt - when the provider published/updated it
 *  fetchedAt   - when WORLDTRACE retrieved it from the provider
 * `lastSuccessfulAt` is a property of the *source* (see SourceReport), not of each record.
 */
export interface WtRecord<M extends object = Record<string, unknown>> {
  /** `${sourceId}:${nativeId}` (nativeId URI-encoded when it contains unsafe characters). */
  id: string;
  category: DataCategory;
  sourceId: string;
  sourceName: string;
  title: string;
  summary: string | null;
  geometry: Geometry | null;
  locationBasis: LocationBasis;
  observedAt: string | null;
  publishedAt: string | null;
  fetchedAt: string;
  /** Link to the original record/page at the provider (never invented). */
  sourceUrl: string | null;
  trust: TrustBasis;
  confidence: Confidence | null;
  /** Short licence id, e.g. "ODbL-1.0". Full details come from the source registry. */
  licence: string;
  /** Recomputed by the API layer at response time from observedAt + the source's freshness policy. */
  freshness: FreshnessState;
  /**
   * What `freshness` is measured against: the record's own observation time ("observed", e.g. aircraft,
   * camera frames, weather) or the generation time of the provider feed ("feed", e.g. event catalogues,
   * where an old event in a current feed is still correctly reported). null = not applicable.
   */
  freshnessBasis: 'observed' | 'feed' | null;
  /** Category/source specific fields (units documented per connector). */
  meta: M;
  /** Selected original provider fields, for the source inspector. Only present when requested. */
  original?: Record<string, unknown>;
  /** Human-readable list of transformations WORLDTRACE applied (unit conversion, inferred location, ...). */
  transformations?: string[];
}

/* ------------------------------------------------------------------ */
/* Source health and API envelope                                      */
/* ------------------------------------------------------------------ */

export const HEALTH_STATUSES = [
  'working',
  'stale',
  'misconfigured',
  'rate_limited',
  'unavailable',
  'not_configured',
  'disabled',
  'idle',
] as const;
/**
 * working        last attempt succeeded and upstream data is current
 * stale          last attempt succeeded but the provider data itself is older than its freshness policy
 * misconfigured  credentials present but rejected (401/403) or setup invalid
 * rate_limited   provider answered 429 / quota exceeded
 * unavailable    network error, timeout, 5xx or unparsable response
 * not_configured required credentials/env vars are missing
 * disabled       switched off by configuration
 * idle           configured but not requested yet in this process
 */
export type HealthStatus = (typeof HEALTH_STATUSES)[number];

export type CacheStatus = 'hit' | 'miss' | 'stale' | 'deduped' | 'bypass' | 'none';

export interface SourceReport {
  sourceId: string;
  name: string;
  status: HealthStatus;
  recordCount: number;
  fetchedAt: string | null;
  lastSuccessfulAt: string | null;
  cache: CacheStatus;
  /** True when the response was served from an expired cache entry because the provider failed. */
  stale: boolean;
  /**
   * True when the source has not finished answering yet. The request is not abandoned: it carries on in the background,
   * so asking again a few seconds later returns it. This is not a failure and says nothing about the provider's health.
   * `records` may hold an older copy of the answer meanwhile (then `stale` is true as well) or nothing at all.
   */
  pending?: boolean;
  message?: string;
  licence: string;
  attribution?: string;
  docsUrl: string;
  notes?: string[];
}

export const API_ERROR_CODES = [
  'invalid_parameter',
  'not_configured',
  'auth_failed',
  'rate_limited',
  'provider_unavailable',
  'provider_timeout',
  'bad_provider_response',
  'unsupported',
  'not_found',
  'disabled',
  'internal_error',
] as const;
export type ApiErrorCode = (typeof API_ERROR_CODES)[number];

export interface ApiError {
  code: ApiErrorCode;
  message: string;
  sourceId?: string;
  /** Actionable text, e.g. which env var to set. Never contains secret values. */
  hint?: string;
  docsUrl?: string;
  retryAfterSec?: number;
}

export type EmptyReason =
  | 'missing_credentials'
  | 'provider_unavailable'
  | 'rate_limited'
  | 'no_coverage'
  | 'no_results'
  | 'disabled'
  /** A source is still answering; nothing has arrived yet. Not the same as "nothing there": ask again shortly. */
  | 'loading';

export interface ListMeta {
  count: number;
  limit: number;
  truncated: boolean;
  generatedAt: string;
  bbox?: BBox;
  query: Record<string, string>;
  sources: SourceReport[];
  emptyReason?: EmptyReason;
  emptyDetail?: string;
  /** Plain-language remarks about how this answer was assembled (a backup source was used, records were left out ...). */
  notes?: string[];
}

/** Consistent response shape for every `/api/*` data route. */
export interface ApiEnvelope<T> {
  ok: boolean;
  data: T;
  meta: ListMeta;
  errors: ApiError[];
}

export type RecordList = ApiEnvelope<WtRecord[]>;
