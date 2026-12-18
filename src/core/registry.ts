import type { DataCategory, HealthStatus, TrustBasis } from './types.ts';
import type { FreshnessPolicy } from './freshness.ts';
import type { Connector } from './connector.ts';
import type { EnvReader } from './env.ts';
import type { SourceRuntimeState } from './health.ts';

export type AuthType =
  | 'none'
  | 'api_key_header'
  | 'api_key_query'
  /** The key is one segment of the URL path (NASA FIRMS). It is masked by value in logs and results. */
  | 'api_key_path'
  /** The key is sent inside the first message of a WebSocket session (AISstream). */
  | 'api_key_message'
  | 'oauth2_client_credentials'
  | 'registration_required';

export type DataMode =
  | 'realtime_stream'
  | 'near_realtime'
  | 'periodic'
  | 'static_reference'
  | 'calculated'
  | 'directory';

export type CommercialUse = 'yes' | 'no' | 'conditional' | 'unknown';

export interface VerificationInfo {
  /**
   * live-probed   an HTTP probe from a networked machine succeeded (recorded by `npm run probe`; never claimed at build time)
   * docs-read     the provider's documentation page was read
   * sample-seen   a real sample payload was seen (may have been cached; not a probe)
   * search-only   seen only in search results / third-party text
   * unverified    implemented from prior knowledge of the provider's API; not yet confirmed
   */
  level: 'live-probed' | 'docs-read' | 'sample-seen' | 'search-only' | 'unverified';
  checkedOn: string;
  detail?: string;
}

export interface SourceFreshness {
  /** observed: judge each record by its own observation time. feed: judge every record by the feed's generation time. */
  basis: 'observed' | 'feed';
  policy: FreshnessPolicy;
}

/** Static description of one data source (spec section 12). Runtime state lives in the HealthStore. */
export interface SourceDefinition {
  id: string;
  name: string;
  category: DataCategory;
  baseUrl: string;
  documentationUrl: string;
  registrationUrl?: string;
  authType: AuthType;
  requiredEnvVars: readonly string[];
  optionalEnvVars?: readonly string[];
  dataMode: DataMode;
  coverage: string;
  expectedUpdateInterval: string;
  licence: string;
  attribution?: string;
  commercialUse: CommercialUse;
  commercialNote?: string;
  enabled: boolean;
  /** Default trust basis of the records this source produces. */
  trust: TrustBasis;
  /** null for static reference data, where "freshness" is not meaningful. */
  freshness: SourceFreshness | null;
  /** Server-side cache TTL. */
  ttlSec: number;
  /** How long an expired cache entry may still be served while the provider is failing. */
  staleIfErrorSec: number;
  /** Minimum spacing of upstream calls (ms). */
  minIntervalMs: number;
  verification: VerificationInfo;
  notes?: readonly string[];
  /**
   * When set, this source duplicates or backs up the named primary. It is only queried when the primary is
   * disabled, not configured or failing - or when it is asked for explicitly by id.
   */
  fallbackFor?: string;
}

export class SourceRegistry {
  private readonly byId = new Map<string, Connector>();

  register(c: Connector): this {
    if (this.byId.has(c.def.id)) throw new Error(`Duplicate source id: ${c.def.id}`);
    this.byId.set(c.def.id, c);
    return this;
  }

  get(id: string): Connector | undefined {
    return this.byId.get(id);
  }

  list(): Connector[] {
    return [...this.byId.values()];
  }

  forCategory(category: DataCategory): Connector[] {
    return this.list().filter((c) => c.def.category === category);
  }
}

/** What `/api/sources` returns for one source. Never contains secret values, only variable names. */
export interface SourceDescriptor {
  id: string;
  name: string;
  category: DataCategory;
  baseUrl: string;
  documentationUrl: string;
  registrationUrl: string | null;
  authType: AuthType;
  requiredEnvVars: readonly string[];
  missingEnvVars: string[];
  configured: boolean;
  dataMode: DataMode;
  coverage: string;
  expectedUpdateInterval: string;
  licence: string;
  attribution: string | null;
  commercialUse: CommercialUse;
  commercialNote: string | null;
  enabled: boolean;
  trust: TrustBasis;
  verification: VerificationInfo;
  notes: readonly string[];
  fallbackFor: string | null;
  healthStatus: HealthStatus;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
  lastMessage: string | null;
  consecutiveFailures: number;
  lastRecordCount: number | null;
  lastSkipped: number | null;
  lastProviderTimestamp: string | null;
}

export function describeSource(
  def: SourceDefinition,
  env: EnvReader,
  state: SourceRuntimeState | undefined,
  enabled: boolean,
): SourceDescriptor {
  const missing = env.missing(def.requiredEnvVars);
  const configured = missing.length === 0;
  let healthStatus: HealthStatus = state?.status ?? 'idle';
  if (!enabled) healthStatus = 'disabled';
  else if (!configured) healthStatus = 'not_configured';
  return {
    id: def.id,
    name: def.name,
    category: def.category,
    baseUrl: def.baseUrl,
    documentationUrl: def.documentationUrl,
    registrationUrl: def.registrationUrl ?? null,
    authType: def.authType,
    requiredEnvVars: def.requiredEnvVars,
    missingEnvVars: missing,
    configured,
    dataMode: def.dataMode,
    coverage: def.coverage,
    expectedUpdateInterval: def.expectedUpdateInterval,
    licence: def.licence,
    attribution: def.attribution ?? null,
    commercialUse: def.commercialUse,
    commercialNote: def.commercialNote ?? null,
    enabled,
    trust: def.trust,
    verification: def.verification,
    notes: def.notes ?? [],
    fallbackFor: def.fallbackFor ?? null,
    healthStatus,
    lastAttemptAt: state?.lastAttemptAt ?? null,
    lastSuccessAt: state?.lastSuccessAt ?? null,
    lastError: state?.lastError ?? null,
    lastMessage: state?.lastMessage ?? null,
    consecutiveFailures: state?.consecutiveFailures ?? 0,
    lastRecordCount: state?.lastRecordCount ?? null,
    lastSkipped: state?.lastSkipped ?? null,
    lastProviderTimestamp: state?.lastProviderTimestamp ?? null,
  };
}
