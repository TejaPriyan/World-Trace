import type { BBox, EmptyReason, WtRecord } from './types.ts';
import type { SourceDefinition } from './registry.ts';
import type { EnvReader } from './env.ts';
import type { FetchLike } from './http.ts';
import type { Limiter } from './limiter.ts';
import type { Logger } from './log.ts';

/** Everything a connector may touch. Connectors never read process.env or the global fetch directly. */
export interface ConnectorContext {
  env: EnvReader;
  fetch: FetchLike;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  random: () => number;
  log: Logger;
  /** Secret values to scrub from messages. */
  secrets: readonly string[];
  userAgent: string;
  /** The server-wide cap on outbound requests. Absent in tests that do not need one. */
  limiter?: Limiter | undefined;
}

export interface ConnectorQuery {
  /** Present only for connectors with bboxMode "native"; already quantised to the cache grid. */
  bbox: BBox | null;
  limit: number;
  q: string | null;
  /** Validated connector-specific parameters (see Connector.params). */
  params: Readonly<Record<string, string>>;
  signal?: AbortSignal;
}

export interface ConnectorOutput {
  records: WtRecord[];
  /** The provider's own "generated/updated" stamp for this response, when it supplies one. */
  providerTimestamp?: string | null;
  /** Items the provider returned that were rejected during normalisation (bad coordinates etc.). */
  skipped?: number;
  notes?: string[];
  message?: string;
  emptyReason?: Extract<EmptyReason, 'no_coverage' | 'no_results'>;
}

/**
 * native: the provider can answer for an area, so the runner passes a (quantised) bbox and caches per area.
 * none:   the provider returns a global/unfiltered list; one cache entry serves every viewport and the
 *         API layer filters by bbox afterwards.
 */
export type BboxMode = 'native' | 'none';

export interface ParamDef {
  name: string;
  description: string;
  example: string;
  /** Returns the normalised value, or null when the raw value is not acceptable. */
  validate(raw: string): string | null;
}

export interface Connector {
  readonly def: SourceDefinition;
  readonly bboxMode: BboxMode;
  readonly params?: readonly ParamDef[];
  /**
   * True when the connector applies the free-text query `q` itself (at the provider or while normalising). The API
   * layer passes `q` only to such connectors and filters the other connectors' records by title and summary, so a
   * search never splits the cache of a connector that would ignore it.
   */
  readonly searchable?: boolean;
  /** Cache-key suffix. Defaults to bbox + q + sorted params (limit excluded). */
  cacheKey?(q: ConnectorQuery): string;
  /** Per-query TTL override in seconds. */
  ttlFor?(q: ConnectorQuery): number;
  fetch(ctx: ConnectorContext, q: ConnectorQuery): Promise<ConnectorOutput>;
  /**
   * Optional: refresh ONE record by its provider id. Used by detail views whose links expire (e.g. Windy's
   * tokenised image URLs). Returns null when the provider no longer knows the id.
   */
  lookup?(ctx: ConnectorContext, nativeId: string, signal?: AbortSignal): Promise<WtRecord | null>;
}
