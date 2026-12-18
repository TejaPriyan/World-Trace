import type { Connector, ConnectorContext } from '../../core/connector.ts';
import type { HttpResult } from '../../core/http.ts';
import type { AircraftMeta } from '../../core/meta.ts';
import type { SourceDefinition } from '../../core/registry.ts';
import type { BBox, WtRecord } from '../../core/types.ts';
import { openSkyCategoryToEmitter } from '../../core/aviation.ts';
import { ConnectorError } from '../../core/errors.ts';
import { toIso } from '../../core/freshness.ts';
import { bboxContains, splitBbox } from '../../core/geo.ts';
import { asArray, bool, isRecord, num, pickFields, str } from '../../core/guards.ts';
import { httpRequest } from '../../core/http.ts';
import { SkipCounter } from '../../core/record.ts';
import { iso, providerHttp } from '../_http.ts';
import { buildAircraftRecord } from './common.ts';

export const OPENSKY_STATES_URL = 'https://opensky-network.org/api/states/all';
export const OPENSKY_TOKEN_URL = 'https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token';

export const OPENSKY_DEF: SourceDefinition = {
  id: 'opensky',
  name: 'OpenSky Network (aircraft state vectors)',
  category: 'aircraft',
  baseUrl: 'https://opensky-network.org/api/',
  documentationUrl: 'https://openskynetwork.github.io/opensky-api/rest.html',
  registrationUrl: 'https://opensky-network.org/',
  authType: 'oauth2_client_credentials',
  // Anonymous access is allowed (with a small daily allowance), so nothing is strictly required.
  requiredEnvVars: [],
  optionalEnvVars: ['OPENSKY_CLIENT_ID', 'OPENSKY_CLIENT_SECRET'],
  dataMode: 'near_realtime',
  coverage: "Worldwide wherever OpenSky's volunteer receivers hear aircraft. Coverage is uneven; an empty area does not mean there is no air traffic.",
  expectedUpdateInterval: 'Query time resolution is 10 s anonymously and 5 s with credentials; a position is at most about 15 s old when OpenSky includes its time',
  licence: 'OpenSky Network terms (the REST API page does not state them)',
  attribution: 'Aircraft data: The OpenSky Network, https://opensky-network.org',
  commercialUse: 'unknown',
  commercialNote: 'The REST API page states no licence, attribution or commercial-use terms. Check OpenSky\'s terms of use before any public or commercial deployment.',
  enabled: true,
  trust: 'directly_observed',
  freshness: { basis: 'observed', policy: { liveWithinSec: 60, staleAfterSec: 5 * 60, expireAfterSec: 30 * 60 } },
  ttlSec: 60,
  staleIfErrorSec: 60,
  minIntervalMs: 5000,
  verification: {
    level: 'docs-read',
    checkedOn: '2026-11-01',
    detail:
      'The REST API reference was read: GET /states/all with lamin/lomin/lamax/lomax and extended=1; the 18-field state vector (index order, units, null rules); the position_source and category enumerations; the credit cost by bounding-box area; the X-Rate-Limit-Remaining and X-Rate-Limit-Retry-After-Seconds headers; the anonymous (400 credits per day, 10 s resolution) and authenticated (4,000 or 8,000 credits per day, 5 s) allowances; and the OAuth2 client-credentials flow (token endpoint, 30-minute tokens, Bearer header; basic auth is no longer accepted). The page does not say whether "states" is null when no aircraft are in range, so null and an empty array are both handled. Nothing has been requested from OpenSky from this build environment.',
  },
  notes: [
    'Works anonymously (400 API credits per day for everyone using this server). With OPENSKY_CLIENT_ID and OPENSKY_CLIENT_SECRET it uses OAuth2 client credentials, a larger allowance and 5 s resolution.',
    'A request costs 1 to 4 credits depending on the area of the map view (about 25 / 100 / 400 square degrees are the documented steps), so cache lifetimes are scaled to the cost.',
    'OpenSky omits the position time when no position report arrived in the last 15 s. Such an aircraft keeps an unknown observation time and is never shown as live.',
    'The country is inferred from the ICAO address (a registration country), not the flight origin. OpenSky does not supply registration, aircraft type or military flags, so those fields stay empty rather than being filled from another source.',
    'The OAuth2 bearer token is held in server memory only (30-minute lifetime, renewed a minute early) and is scrubbed from logs and error messages.',
  ],
  fallbackFor: 'adsb-lol',
};

/* ───────────────────────── credits ───────────────────────── */

/**
 * API credits one /states/all request costs for an area, from the documented steps (up to 25 square degrees = 1,
 * 25-100 = 2, 100-400 = 3, larger or global = 4). A box that crosses the antimeridian is two requests.
 */
export function creditCostForBbox(b: BBox): number {
  let total = 0;
  for (const part of splitBbox(b)) {
    const area = (part[2] - part[0]) * (part[3] - part[1]);
    total += area <= 25 ? 1 : area <= 100 ? 2 : area <= 400 ? 3 : 4;
  }
  return total;
}

/** Seconds of cache life per credit spent: about one credit per minute anonymously, one per 10 s with credentials. */
export const OPENSKY_SEC_PER_CREDIT = { anonymous: 60, authenticated: 10 } as const;

/* ───────────────────────── OAuth2 token ───────────────────────── */

export interface OpenSkyCredentials {
  clientId: string;
  clientSecret: string;
}

/**
 * Holds one bearer token in memory. Concurrent callers share one token request; the token is renewed shortly
 * before it expires and can be dropped when the API answers 401.
 */
export class OpenSkyTokenManager {
  private token: { value: string; expiresAtMs: number } | null = null;
  private inflight: Promise<string> | null = null;
  private readonly refreshEarlyMs: number;
  /** How many token requests have been made (for tests and diagnostics). */
  tokenRequests = 0;

  constructor(refreshEarlyMs = 60_000) {
    this.refreshEarlyMs = refreshEarlyMs;
  }

  invalidate(): void {
    this.token = null;
  }

  async get(ctx: ConnectorContext, creds: OpenSkyCredentials): Promise<string> {
    if (this.token && this.token.expiresAtMs - this.refreshEarlyMs > ctx.now()) return this.token.value;
    this.inflight ??= this.request(ctx, creds).finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private async request(ctx: ConnectorContext, creds: OpenSkyCredentials): Promise<string> {
    this.tokenRequests++;
    const body = new URLSearchParams({ grant_type: 'client_credentials', client_id: creds.clientId, client_secret: creds.clientSecret }).toString();
    const res = await httpRequest(
      OPENSKY_TOKEN_URL,
      providerHttp(ctx, OPENSKY_DEF, {
        method: 'POST',
        body,
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        accept: 'application/json',
        authenticated: true,
        secrets: [...ctx.secrets, creds.clientSecret, creds.clientId],
        timeoutMs: 10_000,
        // An OAuth server answers a wrong client id/secret with 400 or 401.
        classifyError: (status) =>
          status === 400 || status === 401
            ? { kind: 'auth', message: 'OpenSky rejected the OPENSKY_CLIENT_ID / OPENSKY_CLIENT_SECRET pair.' }
            : null,
      }),
    );
    const j = res.json();
    const value = isRecord(j) ? str(j.access_token, 8192) : null;
    if (!value) throw new ConnectorError('bad_response', 'The OpenSky token endpoint did not return an access token.', { sourceId: OPENSKY_DEF.id });
    const expiresIn = isRecord(j) ? num(j.expires_in) : null;
    // The documentation gives a 30-minute lifetime; use the provider's own figure when it sends one.
    const lifetimeSec = expiresIn !== null && expiresIn > 0 ? expiresIn : 1800;
    this.token = { value, expiresAtMs: ctx.now() + lifetimeSec * 1000 };
    return value;
  }
}

/* ───────────────────────── normalisation ───────────────────────── */

function positionSourceOf(code: number | null): AircraftMeta['positionSource'] {
  switch (code) {
    case null:
      return null;
    case 0:
      return 'ADS-B';
    case 1:
      return 'ASTERIX';
    case 2:
      return 'MLAT';
    case 3:
      return 'FLARM';
    default:
      return 'other';
  }
}

const STATE_FIELD_NAMES = [
  'icao24',
  'callsign',
  'origin_country',
  'time_position',
  'last_contact',
  'longitude',
  'latitude',
  'baro_altitude',
  'on_ground',
  'velocity',
  'true_track',
  'vertical_rate',
  'sensors',
  'geo_altitude',
  'squawk',
  'spi',
  'position_source',
  'category',
] as const;

/**
 * Turn an OpenSky /states/all response into records. State vectors are positional arrays, so every field is read by
 * its documented index. Nothing is invented: a null stays null, and an aircraft without a position is skipped.
 */
export function normalizeOpenSky(
  json: unknown,
  fetchedAt: string,
): { records: WtRecord<AircraftMeta>[]; providerTimestamp: string | null; skips: SkipCounter } {
  if (!isRecord(json) || !('states' in json) || (json.states !== null && !Array.isArray(json.states))) {
    throw new ConnectorError('bad_response', 'OpenSky response did not contain a "states" array.', { sourceId: OPENSKY_DEF.id });
  }
  const timeSec = num(json.time);
  const providerTimestamp = timeSec !== null ? toIso(timeSec) : null;
  const nowSec = timeSec ?? Date.parse(fetchedAt) / 1000;
  const skips = new SkipCounter();
  const records: WtRecord<AircraftMeta>[] = [];
  const seen = new Set<string>();

  for (const row of asArray(json.states)) {
    if (!Array.isArray(row)) {
      skips.add('malformed state vector');
      continue;
    }
    const icao = str(row[0], 12)?.toLowerCase() ?? null;
    if (!icao || !/^[0-9a-f]{6}$/.test(icao)) {
      skips.add('invalid address');
      continue;
    }
    if (seen.has(icao)) {
      skips.add('duplicate address');
      continue;
    }
    seen.add(icao);
    const lon = num(row[5]);
    const lat = num(row[6]);
    if (lon === null || lat === null) {
      skips.add('no position');
      continue;
    }

    const transformations: string[] = ['State-vector fields were read by their documented array index; altitudes (m), speed (m/s) and vertical rate (m/s) are already SI units.'];
    const tp = num(row[3]);
    const positionSec = tp !== null && tp > 0 && tp <= nowSec + 60 ? tp : null;
    if (positionSec !== null) {
      transformations.push('Observation time = time_position (the last position update). last_contact (the last message of any kind) is kept separately.');
    } else if (tp !== null) {
      transformations.push('OpenSky gave a position time in the future; it was ignored, so the age of this position is unknown.');
    } else {
      transformations.push('OpenSky gave no position time (it omits it when no position report arrived in the last 15 s), so the age of this position is unknown.');
    }
    const country = str(row[2], 80);
    if (country) transformations.push('The country is inferred from the ICAO address by OpenSky; it is not the flight origin.');

    const velocity = num(row[9]);
    const track = num(row[10]);
    const squawk = str(row[14], 4);
    const lastContact = num(row[4]);
    const meta: AircraftMeta = {
      icao24: icao,
      nonIcaoAddress: false,
      callsign: str(row[1], 8),
      registration: null,
      aircraftType: null,
      category: openSkyCategoryToEmitter(num(row[17])),
      registrationCountry: country,
      onGround: bool(row[8]),
      baroAltitudeM: num(row[7]),
      geoAltitudeM: num(row[13]),
      groundSpeedMs: velocity !== null && velocity >= 0 && velocity <= 1000 ? velocity : null,
      trackDeg: track !== null && track >= 0 && track <= 360 ? track : null,
      verticalRateMs: num(row[11]),
      squawk: squawk !== null && /^[0-7]{4}$/.test(squawk) ? squawk : null,
      emergency: null,
      military: null,
      positionSource: positionSourceOf(num(row[16])),
      positionAgeSec: positionSec !== null ? Math.max(0, Math.round(nowSec - positionSec)) : null,
      lastContactAt: lastContact !== null && lastContact > 0 ? toIso(lastContact) : null,
      provider: 'OpenSky Network',
    };
    const raw: Record<string, unknown> = {};
    STATE_FIELD_NAMES.forEach((name, i) => {
      if (name !== 'sensors') raw[name] = row[i];
    });
    const rec = buildAircraftRecord(OPENSKY_DEF, fetchedAt, {
      meta,
      lon,
      lat,
      observedAt: positionSec !== null ? new Date(positionSec * 1000).toISOString() : null,
      transformations,
      original: pickFields(raw, Object.keys(raw)),
    });
    if (rec) records.push(rec);
    else skips.add('invalid coordinates');
  }
  return { records, providerTimestamp, skips };
}

/* ───────────────────────── the connector ───────────────────────── */

const coord = (n: number): string => String(Math.round(n * 1000) / 1000);

async function requestStates(
  ctx: ConnectorContext,
  tokens: OpenSkyTokenManager,
  creds: OpenSkyCredentials | null,
  url: string,
  signal: AbortSignal | undefined,
): Promise<HttpResult> {
  for (let attempt = 0; ; attempt++) {
    const headers: Record<string, string> = {};
    let secrets: readonly string[] = ctx.secrets;
    if (creds) {
      const token = await tokens.get(ctx, creds);
      headers.authorization = `Bearer ${token}`;
      secrets = [...ctx.secrets, token];
    }
    try {
      return await httpRequest(
        url,
        providerHttp(ctx, OPENSKY_DEF, {
          headers,
          secrets,
          authenticated: creds !== null,
          timeoutMs: 15_000,
          maxBytes: 10 * 1024 * 1024,
          ...(signal ? { signal } : {}),
        }),
      );
    } catch (e) {
      // A 401 means the token expired (or was revoked): drop it, get a new one, and retry exactly once.
      if (creds && attempt === 0 && e instanceof ConnectorError && e.kind === 'auth' && e.status === 401) {
        tokens.invalidate();
        continue;
      }
      throw e;
    }
  }
}

export interface OpenSkyOptions {
  tokens?: OpenSkyTokenManager;
}

export function createOpenSkyConnector(opts: OpenSkyOptions = {}): Connector {
  const tokens = opts.tokens ?? new OpenSkyTokenManager();
  // Remembered from the latest request so that cache lifetimes can reflect the daily allowance in use.
  let mode: 'anonymous' | 'authenticated' = 'anonymous';

  return {
    def: OPENSKY_DEF,
    bboxMode: 'native',
    ttlFor(q) {
      const cost = q.bbox ? creditCostForBbox(q.bbox) : 4;
      return Math.min(900, cost * OPENSKY_SEC_PER_CREDIT[mode]);
    },
    async fetch(ctx, q) {
      if (!q.bbox) {
        throw new ConnectorError('invalid_request', 'The aircraft layer needs a map area (bbox).', { sourceId: OPENSKY_DEF.id, hint: 'bbox=west,south,east,north' });
      }
      const bbox = q.bbox;
      const clientId = ctx.env.get('OPENSKY_CLIENT_ID');
      const clientSecret = ctx.env.get('OPENSKY_CLIENT_SECRET');
      const creds: OpenSkyCredentials | null = clientId && clientSecret ? { clientId, clientSecret } : null;
      mode = creds ? 'authenticated' : 'anonymous';

      const notes: string[] = [];
      if (!creds && (clientId || clientSecret)) {
        notes.push('Only one of OPENSKY_CLIENT_ID and OPENSKY_CLIENT_SECRET is set. Both are needed for authenticated access, so anonymous access is being used.');
      }
      notes.push(
        creds
          ? 'OpenSky access: authenticated (OAuth2 client credentials).'
          : 'OpenSky access: anonymous (400 API credits per day for everyone using this server). Set OPENSKY_CLIENT_ID and OPENSKY_CLIENT_SECRET for a larger allowance.',
      );

      const merged: WtRecord<AircraftMeta>[] = [];
      const seen = new Set<string>();
      const skips = new SkipCounter();
      let providerTimestamp: string | null = null;
      let remaining: number | null = null;
      for (const part of splitBbox(bbox)) {
        const params = new URLSearchParams({ lamin: coord(part[1]), lomin: coord(part[0]), lamax: coord(part[3]), lomax: coord(part[2]), extended: '1' });
        const res = await requestStates(ctx, tokens, creds, `${OPENSKY_STATES_URL}?${params.toString()}`, q.signal);
        const out = normalizeOpenSky(res.json(), iso(ctx));
        providerTimestamp = out.providerTimestamp ?? providerTimestamp;
        for (const [reason, n] of Object.entries(out.skips.reasons)) for (let i = 0; i < n; i++) skips.add(reason);
        for (const r of out.records) {
          if (seen.has(r.meta.icao24)) continue;
          seen.add(r.meta.icao24);
          merged.push(r);
        }
        const rem = num(res.headers.get('x-rate-limit-remaining'));
        if (rem !== null) remaining = rem;
      }

      let outside = 0;
      const records = merged.filter((r) => {
        const pt = r.geometry?.type === 'Point' ? r.geometry.coordinates : null;
        const keep = pt !== null && bboxContains(bbox, pt[0], pt[1]);
        if (!keep) outside++;
        return keep;
      });
      if (remaining !== null) {
        notes.push(`OpenSky reports ${remaining} API credits remaining${remaining < 50 ? '; requests are refused (HTTP 429) when they run out' : ''}.`);
      }
      const noPos = skips.reasons['no position'] ?? 0;
      if (noPos > 0) notes.push(`${noPos} aircraft had no position and are not shown.`);
      const unknownAge = records.filter((r) => r.observedAt === null).length;
      if (unknownAge > 0) notes.push(`${unknownAge} aircraft have a position but no position time, so their age is unknown.`);
      if (outside > 0) notes.push(`${outside} aircraft outside the map area were dropped.`);
      return {
        records,
        providerTimestamp,
        skipped: skips.total,
        notes,
        ...(records.length === 0
          ? { emptyReason: 'no_results' as const, message: 'OpenSky returned no aircraft for this area. Coverage depends on volunteer receivers, so an empty result does not mean the sky is empty.' }
          : {}),
      };
    },
  };
}
