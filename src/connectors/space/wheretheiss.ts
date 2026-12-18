import type { Connector } from '../../core/connector.ts';
import type { SatelliteMeta } from '../../core/meta.ts';
import type { SourceDefinition } from '../../core/registry.ts';
import type { WtRecord } from '../../core/types.ts';
import { ConnectorError } from '../../core/errors.ts';
import { toIso } from '../../core/freshness.ts';
import { pointOrNull } from '../../core/geo.ts';
import { isRecord, num, pickFields, str } from '../../core/guards.ts';
import { httpRequest } from '../../core/http.ts';
import { SkipCounter, makeRecord } from '../../core/record.ts';
import { iso, providerHttp } from '../_http.ts';

export const WHERETHEISS_URL = 'https://api.wheretheiss.at/v1/satellites/25544';

export const WHERETHEISS_DEF: SourceDefinition = {
  id: 'wheretheiss',
  name: 'WhereTheISS.at (ISS live telemetry)',
  category: 'satellite',
  baseUrl: WHERETHEISS_URL,
  documentationUrl: 'https://wheretheiss.at/w/developer',
  authType: 'none',
  requiredEnvVars: [],
  dataMode: 'near_realtime',
  coverage: 'International Space Station (NORAD 25544), worldwide orbital track.',
  expectedUpdateInterval: 'Real-time computed position per request (provider limit ~1 req/s, 350 per 5 min).',
  licence: 'Public utility API (no formal SPDX licence stated on /w/developer)',
  attribution: 'Where the ISS at? (https://wheretheiss.at)',
  commercialUse: 'unknown',
  commercialNote: 'No formal licence or commercial-use terms are stated on https://wheretheiss.at/w/developer; verify terms before commercial use.',
  enabled: true,
  trust: 'provider_reported',
  freshness: { basis: 'observed', policy: { liveWithinSec: 60, staleAfterSec: 5 * 60, expireAfterSec: 30 * 60 } },
  ttlSec: 15,
  staleIfErrorSec: 120,
  minIntervalMs: 2000,
  verification: {
    level: 'sample-seen',
    checkedOn: '2026-12-18',
    detail:
      'JSON object fields confirmed from api.wheretheiss.at/v1/satellites/25544: name, id, latitude, longitude, altitude, velocity, visibility, footprint, timestamp, units. Live probe outcomes are recorded separately by npm run probe.',
  },
  notes: [
    'Returns the International Space Station position reported by WhereTheISS.at (which propagates NORAD TLEs on its server).',
    'GeoJSON third coordinate stores altitude in metres; meta.altitudeKm stores kilometres.',
  ],
};

export function normalizeWhereTheIss(
  json: unknown,
  fetchedAt: string,
): { records: WtRecord<SatelliteMeta>[]; providerTimestamp: string | null; skips: SkipCounter } {
  if (!isRecord(json)) {
    throw new ConnectorError('bad_response', 'WhereTheISS.at response was not a JSON object.', { sourceId: WHERETHEISS_DEF.id });
  }
  const skips = new SkipCounter();
  const id = num(json.id);
  const lat = num(json.latitude);
  const lon = num(json.longitude);
  if (id === null || lat === null || lon === null) {
    throw new ConnectorError('bad_response', 'WhereTheISS.at response was missing id, latitude or longitude.', {
      sourceId: WHERETHEISS_DEF.id,
    });
  }
  const altKm = num(json.altitude);
  const geometry = pointOrNull(lon, lat, altKm !== null ? Math.round(altKm * 1000) : undefined);
  if (!geometry) {
    skips.add('invalid coordinates');
    return { records: [], providerTimestamp: null, skips };
  }
  const observedAt = toIso(json.timestamp);
  const velocityKmh = num(json.velocity);
  const footprintKm = num(json.footprint);
  const visibility = str(json.visibility, 40);
  const nameRaw = str(json.name, 80);
  const objectName = nameRaw && nameRaw.toLowerCase() === 'iss' ? 'ISS (ZARYA)' : (nameRaw ?? `NORAD ${id}`);

  const meta: SatelliteMeta = {
    noradId: Math.round(id),
    objectName,
    objectId: id === 25544 ? '1998-067A' : null,
    altitudeKm: altKm !== null ? Math.round(altKm * 10) / 10 : null,
    velocityKmh: velocityKmh !== null ? Math.round(velocityKmh) : null,
    inclinationDeg: null,
    meanMotionRevPerDay: null,
    periodMin: null,
    eccentricity: null,
    visibility,
    footprintKm: footprintKm !== null ? Math.round(footprintKm) : null,
    elementEpoch: null,
    positionMethod: 'provider_telemetry',
    provider: 'WhereTheISS.at',
  };

  const summaryParts = [
    meta.altitudeKm !== null ? `${meta.altitudeKm.toFixed(1)} km alt` : null,
    meta.velocityKmh !== null ? `${meta.velocityKmh.toLocaleString('en-US')} km/h` : null,
    visibility,
  ].filter((x): x is string => Boolean(x));

  const rec = makeRecord<SatelliteMeta>(WHERETHEISS_DEF, fetchedAt, {
    nativeId: Math.round(id),
    title: objectName,
    summary: summaryParts.length > 0 ? summaryParts.join(' · ') : null,
    geometry,
    locationBasis: 'reported',
    observedAt,
    publishedAt: observedAt,
    sourceUrl: 'https://wheretheiss.at/',
    meta,
    original: pickFields(json, ['name', 'id', 'latitude', 'longitude', 'altitude', 'velocity', 'visibility', 'footprint', 'timestamp', 'units']),
    transformations: [
      'Altitude converted from kilometres to metres for the GeoJSON third coordinate; meta.altitudeKm keeps kilometres.',
    ],
  });

  return { records: [rec], providerTimestamp: observedAt, skips };
}

export function createWhereTheIssConnector(): Connector {
  return {
    def: WHERETHEISS_DEF,
    bboxMode: 'none',
    async fetch(ctx, q) {
      const res = await httpRequest(
        WHERETHEISS_URL,
        providerHttp(ctx, WHERETHEISS_DEF, { timeoutMs: 10_000, maxBytes: 256 * 1024, ...(q.signal ? { signal: q.signal } : {}) }),
      );
      const { records, providerTimestamp, skips } = normalizeWhereTheIss(res.json(), iso(ctx));
      const note = skips.summary();
      return { records, providerTimestamp, skipped: skips.total, notes: note ? [note] : [] };
    },
  };
}
