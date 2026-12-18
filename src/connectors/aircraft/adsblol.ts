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

export const ADSBLOL_DEF: SourceDefinition = {
  id: 'adsb-lol',
  name: 'adsb.lol (community ADS-B network)',
  category: 'aircraft',
  baseUrl: 'https://api.adsb.lol/',
  documentationUrl: 'https://api.adsb.lol/docs',
  registrationUrl: 'https://adsb.lol/',
  authType: 'none',
  requiredEnvVars: [],
  dataMode: 'near_realtime',
  coverage: 'Worldwide wherever volunteer receivers feed adsb.lol. Coverage is uneven; an empty area does not mean there is no air traffic.',
  expectedUpdateInterval: 'Positions are typically seconds old; each aircraft carries seen_pos (seconds since its last position)',
  licence: 'ODbL-1.0',
  attribution: 'Aircraft data: adsb.lol contributors (ODbL 1.0)',
  commercialUse: 'conditional',
  commercialNote: 'Data is ODbL 1.0 (attribution and share-alike apply to derived databases). The API itself has dynamic rate limits.',
  enabled: true,
  trust: 'directly_observed',
  freshness: { basis: 'observed', policy: { liveWithinSec: 60, staleAfterSec: 5 * 60, expireAfterSec: 30 * 60 } },
  ttlSec: 8,
  staleIfErrorSec: 30,
  minIntervalMs: 1000,
  verification: {
    level: 'unverified',
    checkedOn: '2026-10-31',
    detail:
      'The repository README was read: host api.adsb.lol, interactive docs at /docs, "rate limits are dynamic based on the environment load", an API key "will be required" in future, API compatible with the ADSBExchange Rapid API v2. The interactive docs page itself returned no text, so the endpoint /v2/point/{lat}/{lon}/{radius_nm}, its 250 nm maximum and the response fields (ac, now, hex, flight, r, t, alt_baro, gs, track, baro_rate, seen_pos, dbFlags ...) are from memory of the ADSBExchange/readsb v2 format and are unconfirmed.',
  },
  notes: [
    'The point query covers a circle of at most 250 nautical miles, so very wide map views are refused here and answered by OpenSky instead.',
    'Altitudes (feet), speeds (knots) and vertical rates (feet per minute) are converted to metres and metres per second; the conversion is listed on every record.',
    'Aircraft that report "ground" have an unknown altitude, not zero. seen_pos gives the position age; the observation time is the response time minus seen_pos.',
    'The README says an API key will be required in future; if requests start failing with 401/403, check the adsb.lol repository.',
    'Requests time out at 8 s so the aircraft layer can switch to the adsb.fi backup promptly if one of the upstream DNS hosts stalls.',
  ],
};

export const ADSBLOL_MAX_RADIUS_NM = 250;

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

export function normalizeAdsbLol(
  json: unknown,
  fetchedAt: string,
): { records: WtRecord<AircraftMeta>[]; providerTimestamp: string | null; skips: SkipCounter } {
  if (!isRecord(json) || !Array.isArray(json.ac)) {
    throw new ConnectorError('bad_response', 'adsb.lol response did not contain an "ac" array.', { sourceId: ADSBLOL_DEF.id });
  }
  const nowIso = toIso(json.now);
  const nowMs = nowIso ? Date.parse(nowIso) : null;
  const skips = new SkipCounter();
  const records: WtRecord<AircraftMeta>[] = [];
  const seen = new Set<string>();
  for (const a of asArray(json.ac)) {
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
      provider: 'adsb.lol',
    };
    const rec = buildAircraftRecord(ADSBLOL_DEF, fetchedAt, {
      meta,
      lon,
      lat,
      observedAt: nowMs !== null && seenPos !== null && seenPos >= 0 ? new Date(nowMs - seenPos * 1000).toISOString() : null,
      transformations: [
        'Altitude (feet) converted to metres, speed (knots) to m/s and vertical rate (feet per minute) to m/s.',
        'Observation time = the provider response time minus seen_pos (seconds since the last position).',
        ...(altBaro === 'ground' ? ['The aircraft reports "ground"; its altitude is unknown, not zero.'] : []),
      ],
      original: pickFields(a, ['hex', 'type', 'flight', 'r', 't', 'alt_baro', 'alt_geom', 'gs', 'track', 'baro_rate', 'squawk', 'emergency', 'category', 'seen', 'seen_pos', 'rssi', 'dbFlags', 'messages']),
    });
    if (rec) records.push(rec);
    else skips.add('invalid coordinates');
  }
  return { records, providerTimestamp: nowIso, skips };
}

export function createAdsbLolConnector(): Connector {
  return {
    def: ADSBLOL_DEF,
    bboxMode: 'native',
    async fetch(ctx, q) {
      if (!q.bbox) {
        throw new ConnectorError('invalid_request', 'The aircraft layer needs a map area (bbox).', { sourceId: ADSBLOL_DEF.id, hint: 'bbox=west,south,east,north' });
      }
      const bbox = q.bbox;
      const calls = splitBbox(bbox).map((part) => {
        const c = bboxToCircle(part);
        return { lat: c.lat, lon: c.lon, radiusNm: Math.max(1, Math.ceil(c.radiusKm / KM_PER_NM)) };
      });
      const widest = Math.max(...calls.map((c) => c.radiusNm));
      if (widest > ADSBLOL_MAX_RADIUS_NM) {
        throw new ConnectorError('invalid_request', `This view needs a ${widest} nm search radius; adsb.lol serves at most ${ADSBLOL_MAX_RADIUS_NM} nm. Zoom in.`, {
          sourceId: ADSBLOL_DEF.id,
        });
      }
      const merged: WtRecord<AircraftMeta>[] = [];
      let providerTimestamp: string | null = null;
      const skips = new SkipCounter();
      const seen = new Set<string>();
      for (const c of calls) {
        const url = `${ADSBLOL_DEF.baseUrl}v2/point/${c.lat.toFixed(4)}/${c.lon.toFixed(4)}/${c.radiusNm}`;
        const res = await httpRequest(url, providerHttp(ctx, ADSBLOL_DEF, { timeoutMs: 8_000, ...(q.signal ? { signal: q.signal } : {}) }));
        const out = normalizeAdsbLol(res.json(), iso(ctx));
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
          ? { emptyReason: 'no_results' as const, message: 'adsb.lol returned no aircraft for this area. Coverage depends on volunteer receivers, so an empty result does not mean the sky is empty.' }
          : {}),
      };
    },
  };
}
