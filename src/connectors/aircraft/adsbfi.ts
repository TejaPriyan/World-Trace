import type { Connector } from '../../core/connector.ts';
import type { AircraftMeta } from '../../core/meta.ts';
import type { SourceDefinition } from '../../core/registry.ts';
import type { WtRecord } from '../../core/types.ts';
import { feetPerMinToMs, feetToMetres, knotsToMs } from '../../core/aviation.ts';
import { ConnectorError } from '../../core/errors.ts';
import { toIso } from '../../core/freshness.ts';
import { KM_PER_NM, bboxContains, bboxToCircle, splitBbox } from '../../core/geo.ts';
import { asArray, isRecord, num, pickFields, str } from '../../core/guards.ts';
import { httpRequest } from '../../core/http.ts';
import { SkipCounter } from '../../core/record.ts';
import { iso, providerHttp } from '../_http.ts';
import { buildAircraftRecord } from './common.ts';

export const ADSBFI_DEF: SourceDefinition = {
  id: 'adsb-fi',
  name: 'adsb.fi (community ADS-B open data)',
  category: 'aircraft',
  baseUrl: 'https://opendata.adsb.fi/api/',
  documentationUrl: 'https://github.com/adsbfi/opendata',
  authType: 'none',
  requiredEnvVars: [],
  fallbackFor: 'adsb-lol',
  dataMode: 'near_realtime',
  coverage: 'Worldwide wherever volunteer feeders contribute to adsb.fi (strongest in Europe and North America, uneven elsewhere).',
  expectedUpdateInterval: 'Positions are typically under a few seconds old; each aircraft carries seen_pos (seconds since last position).',
  licence: 'adsb.fi open data terms (personal, non-commercial use only)',
  attribution: 'Aircraft data: adsb.fi contributors (non-commercial open data)',
  commercialUse: 'no',
  commercialNote: 'adsb.fi open data terms permit personal, non-commercial use only; commercial redistribution or exploitation is prohibited.',
  enabled: true,
  trust: 'directly_observed',
  freshness: { basis: 'observed', policy: { liveWithinSec: 60, staleAfterSec: 5 * 60, expireAfterSec: 30 * 60 } },
  ttlSec: 8,
  staleIfErrorSec: 30,
  minIntervalMs: 1200,
  verification: {
    level: 'docs-read',
    checkedOn: '2026-12-08',
    detail:
      'Endpoint /api/v2/lat/{lat}/lon/{lon}/dist/{nm} (250 nm maximum), the 1 req/s rate limit on public endpoints, the personal/non-commercial licence restriction and the readsb v2 aircraft response array were read in the adsbfi/opendata repository documentation. Live responses are recorded separately by npm run probe.',
  },
  notes: [
    'Backup source for the aircraft layer: asked automatically when adsb.lol cannot answer or returns no aircraft for an area.',
    'Public positional queries cover a circle of at most 250 nautical miles and allow at most one request per second; retries are disabled so error responses never double-count against the provider rate limit.',
    'Altitudes (feet), speeds (knots) and vertical rates (feet per minute) are converted to metres and metres per second; aircraft reporting "ground" carry an unknown altitude rather than zero.',
  ],
};

export const ADSBFI_MAX_RADIUS_NM = 250;

function sourceOf(type: string | null): AircraftMeta['positionSource'] {
  if (!type) return null;
  const t = type.toLowerCase();
  if (t.startsWith('adsb')) return 'ADS-B';
  if (t.startsWith('mlat')) return 'MLAT';
  if (t.startsWith('tisb')) return 'TIS-B';
  if (t.startsWith('adsr')) return 'ADS-R';
  if (t.startsWith('mode_s')) return 'Mode S';
  return 'other';
}

export function normalizeAdsbFi(
  json: unknown,
  fetchedAt: string,
): { records: WtRecord<AircraftMeta>[]; providerTimestamp: string | null; skips: SkipCounter } {
  const list = isRecord(json) ? (Array.isArray(json.aircraft) ? json.aircraft : Array.isArray(json.ac) ? json.ac : null) : null;
  if (!isRecord(json) || !list) {
    throw new ConnectorError('bad_response', 'adsb.fi response did not contain an "aircraft" array.', { sourceId: ADSBFI_DEF.id });
  }
  const nowIso = toIso(json.now);
  const nowMs = nowIso ? Date.parse(nowIso) : null;
  const skips = new SkipCounter();
  const records: WtRecord<AircraftMeta>[] = [];
  const seen = new Set<string>();
  for (const a of asArray(list)) {
    if (!isRecord(a)) {
      skips.add('malformed aircraft');
      continue;
    }
    const hexRaw = str(a.hex)?.toLowerCase() ?? null;
    const nonIcao = hexRaw?.startsWith('~') ?? false;
    const hex = hexRaw?.replace(/^~/, '') ?? null;
    if (!hex || !/^[0-9a-f]{6}$/.test(hex)) {
      skips.add('invalid hex address');
      continue;
    }
    if (seen.has(hex)) {
      skips.add('duplicate address');
      continue;
    }
    seen.add(hex);
    const lat = num(a.lat);
    const lon = num(a.lon);
    if (lat === null || lon === null) {
      skips.add('no position');
      continue;
    }
    const altBaro = a.alt_baro;
    const onGround = altBaro === 'ground' ? true : num(altBaro) !== null ? false : null;
    const seenPos = num(a.seen_pos);
    const dbFlags = num(a.dbFlags);
    const emergency = str(a.emergency);
    const rate = num(a.baro_rate) ?? num(a.geom_rate);
    const gs = num(a.gs);
    const altGeom = num(a.alt_geom);
    const altB = typeof altBaro === 'number' ? altBaro : null;
    const track = num(a.track);
    const meta: AircraftMeta = {
      icao24: hex,
      nonIcaoAddress: nonIcao,
      callsign: str(a.flight, 12),
      registration: str(a.r, 20),
      aircraftType: str(a.t, 8),
      category: str(a.category, 4),
      registrationCountry: null,
      onGround,
      baroAltitudeM: altB !== null ? feetToMetres(altB) : null,
      geoAltitudeM: altGeom !== null ? feetToMetres(altGeom) : null,
      groundSpeedMs: gs !== null ? knotsToMs(gs) : null,
      trackDeg: track !== null && track >= 0 && track <= 360 ? track : null,
      verticalRateMs: rate !== null ? feetPerMinToMs(rate) : null,
      squawk: str(a.squawk, 4),
      emergency: emergency && emergency.toLowerCase() !== 'none' ? emergency : null,
      military: dbFlags !== null ? (dbFlags & 1) === 1 : null,
      positionSource: sourceOf(str(a.type)),
      positionAgeSec: seenPos !== null ? Math.round(seenPos) : null,
      lastContactAt: null,
      provider: 'adsb.fi',
    };
    const rec = buildAircraftRecord(ADSBFI_DEF, fetchedAt, {
      meta,
      lon,
      lat,
      observedAt: nowMs !== null && seenPos !== null && seenPos >= 0 ? new Date(nowMs - seenPos * 1000).toISOString() : null,
      transformations: [
        'Altitude (feet) converted to metres, speed (knots) to m/s and vertical rate (feet per minute) to m/s.',
        'Observation time = the provider response time minus seen_pos (seconds since the last position).',
        ...(altBaro === 'ground' ? ['The aircraft reports "ground"; its altitude is unknown, not zero.'] : []),
      ],
      original: pickFields(a, ['hex', 'type', 'flight', 'r', 't', 'desc', 'alt_baro', 'alt_geom', 'gs', 'track', 'baro_rate', 'squawk', 'emergency', 'category', 'seen', 'seen_pos', 'rssi', 'dbFlags', 'messages']),
    });
    if (rec) records.push(rec);
    else skips.add('invalid coordinates');
  }
  return { records, providerTimestamp: nowIso, skips };
}

export function createAdsbFiConnector(): Connector {
  return {
    def: ADSBFI_DEF,
    bboxMode: 'native',
    async fetch(ctx, q) {
      if (!q.bbox) {
        throw new ConnectorError('invalid_request', 'The aircraft layer needs a map area (bbox).', { sourceId: ADSBFI_DEF.id, hint: 'bbox=west,south,east,north' });
      }
      const bbox = q.bbox;
      const calls = splitBbox(bbox).map((part) => {
        const c = bboxToCircle(part);
        return { lat: c.lat, lon: c.lon, radiusNm: Math.max(1, Math.ceil(c.radiusKm / KM_PER_NM)) };
      });
      const widest = Math.max(...calls.map((c) => c.radiusNm));
      if (widest > ADSBFI_MAX_RADIUS_NM) {
        throw new ConnectorError('invalid_request', `This view needs a ${widest} nm search radius; adsb.fi serves at most ${ADSBFI_MAX_RADIUS_NM} nm. Zoom in.`, {
          sourceId: ADSBFI_DEF.id,
        });
      }
      const merged: WtRecord<AircraftMeta>[] = [];
      let providerTimestamp: string | null = null;
      const skips = new SkipCounter();
      const seen = new Set<string>();
      for (const c of calls) {
        const url = `${ADSBFI_DEF.baseUrl}v2/lat/${c.lat.toFixed(4)}/lon/${c.lon.toFixed(4)}/dist/${c.radiusNm}`;
        const res = await httpRequest(url, providerHttp(ctx, ADSBFI_DEF, { timeoutMs: 10_000, retries: 0, ...(q.signal ? { signal: q.signal } : {}) }));
        const out = normalizeAdsbFi(res.json(), iso(ctx));
        providerTimestamp = out.providerTimestamp ?? providerTimestamp;
        for (const [reason, n] of Object.entries(out.skips.reasons)) for (let i = 0; i < n; i++) skips.add(reason);
        for (const r of out.records) {
          if (seen.has(r.meta.icao24)) continue;
          seen.add(r.meta.icao24);
          merged.push(r);
        }
      }
      let outside = 0;
      const records = merged.filter((r) => {
        const pt = r.geometry?.type === 'Point' ? r.geometry.coordinates : null;
        const keep = pt !== null && bboxContains(bbox, pt[0], pt[1]);
        if (!keep) outside++;
        return keep;
      });
      const notes: string[] = [];
      const noPos = skips.reasons['no position'] ?? 0;
      if (noPos > 0) notes.push(`${noPos} aircraft in range had no position yet and are not shown.`);
      if (outside > 0) notes.push(`${outside} aircraft inside the search circle but outside the map area were dropped.`);
      return {
        records,
        providerTimestamp,
        skipped: skips.total,
        notes,
        ...(records.length === 0
          ? { emptyReason: 'no_results' as const, message: 'adsb.fi returned no aircraft for this area. Coverage depends on volunteer receivers, so an empty result does not mean the sky is empty.' }
          : {}),
      };
    },
  };
}
