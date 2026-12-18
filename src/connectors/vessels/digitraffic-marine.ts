import type { Connector } from '../../core/connector.ts';
import type { VesselMeta } from '../../core/meta.ts';
import type { SourceDefinition } from '../../core/registry.ts';
import type { WtRecord } from '../../core/types.ts';
import { ConnectorError } from '../../core/errors.ts';
import { toIso } from '../../core/freshness.ts';
import { pointOrNull } from '../../core/geo.ts';
import { asArray, isRecord, num, pickFields, str } from '../../core/guards.ts';
import { httpRequest } from '../../core/http.ts';
import { SkipCounter, makeRecord } from '../../core/record.ts';
import { iso, providerHttp } from '../_http.ts';
import { navStatusLabel, shipTypeLabel } from './ais-codes.ts';

const MAX_AGE_MS = 6 * 3600 * 1000;
const STATIC_CACHE_MS = 15 * 60_000;

export const DIGITRAFFIC_MARINE_DEF: SourceDefinition = {
  id: 'digitraffic-marine',
  name: 'Digitraffic marine AIS (Finland / Baltic Sea)',
  category: 'vessel',
  baseUrl: 'https://meri.digitraffic.fi/api/ais/v1/',
  documentationUrl: 'https://meri.digitraffic.fi/swagger/',
  authType: 'none',
  requiredEnvVars: [],
  fallbackFor: 'aisstream',
  dataMode: 'near_realtime',
  coverage:
    'Baltic Sea, Gulf of Finland, Gulf of Bothnia and Finnish inland waterways: vessels within range of the Finnish Transport Infrastructure Agency and Fintraffic coastal AIS network.',
  expectedUpdateInterval: 'Positions update every few seconds to a few minutes depending on vessel speed and AIS class; vessel metadata updates every few minutes.',
  licence: 'CC-BY-4.0 (as stated by Fintraffic; not re-verified)',
  attribution: 'Source: Fintraffic / digitraffic.fi, license CC 4.0 BY',
  commercialUse: 'unknown',
  commercialNote: 'Fintraffic publishes marine AIS open data under Creative Commons Attribution 4.0 (CC BY 4.0); confirm current operator terms before commercial use.',
  enabled: true,
  trust: 'directly_observed',
  freshness: { basis: 'observed', policy: { liveWithinSec: 5 * 60, staleAfterSec: 30 * 60, expireAfterSec: 6 * 3600 } },
  ttlSec: 5,
  staleIfErrorSec: 60,
  minIntervalMs: 2500,
  verification: {
    level: 'docs-read',
    checkedOn: '2026-12-07',
    detail:
      'Endpoint paths (/api/ais/v1/locations GeoJSON FeatureCollection and /api/ais/v1/vessels metadata array), the Digitraffic-User header convention and AIS sentinel values (heading 511, course 360, speed 102.3, rate of turn -128) follow the Fintraffic marine AIS documentation. Live responses are recorded separately by npm run probe.',
  },
  notes: [
    'Backup source for the ships layer: used automatically when AISSTREAM_API_KEY is not configured, when AISstream cannot answer, or when AISstream holds no vessels in the requested area.',
    'Covers the Baltic Sea and Finnish coastal receiver range only; areas outside Northern Europe legitimately return zero vessels from this source.',
    'Each vessel is placed at its last AIS-reported position with its real observation time (timestampExternal); WORLDTRACE never invents or extrapolates future positions.',
  ],
};

interface StaticVessel {
  name: string | null;
  callSign: string | null;
  imo: string | null;
  shipType: number | null;
  lengthM: number | null;
  beamM: number | null;
  draughtM: number | null;
  destination: string | null;
  etaText: string | null;
  raw: Record<string, unknown>;
}

function cleanText(v: unknown, max = 120): string | null {
  const s = str(v, 400);
  if (s === null) return null;
  const out = s.replace(/@+/g, ' ').replace(/\s+/g, ' ').trim();
  return out === '' ? null : out.slice(0, max);
}

function formatMmsi(v: unknown): string | null {
  if (typeof v === 'string' && /^\d{1,9}$/.test(v.trim())) {
    const n = Number(v.trim());
    return n > 0 ? v.trim().padStart(9, '0') : null;
  }
  const n = num(v);
  if (n === null || !Number.isInteger(n) || n <= 0 || n > 999_999_999) return null;
  return String(n).padStart(9, '0');
}

const inRange = (n: number | null, min: number, max: number): number | null => (n !== null && n >= min && n < max ? n : null);

function shipTypeOf(v: unknown): number | null {
  const n = num(v);
  return n !== null && Number.isInteger(n) && n >= 20 && n <= 99 ? n : null;
}

/** ITU-R M.1371 packs ETA into 20 bits: month (19..16), day (15..11), hour (10..6), minute (5..0). */
export function decodePackedEta(v: unknown): string | null {
  const n = num(v);
  if (n === null || !Number.isInteger(n) || n <= 0 || n > 0xfffff) return null;
  const mo = (n >> 16) & 0x0f;
  const day = (n >> 11) & 0x1f;
  const hour = (n >> 6) & 0x1f;
  const min = n & 0x3f;
  if (mo < 1 || mo > 12 || day < 1 || day > 31) return null;
  const date = `${String(mo).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  if (hour > 23 || min > 59) return date;
  return `${date} ${String(hour).padStart(2, '0')}:${String(min).padStart(2, '0')} UTC`;
}

function parseTimestampMs(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v) && v > 946_684_800_000) return Math.trunc(v);
  const isoStr = toIso(v);
  if (isoStr) {
    const ms = Date.parse(isoStr);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function indexStaticVessels(vessels: unknown): Map<string, StaticVessel> {
  const map = new Map<string, StaticVessel>();
  for (const item of asArray(vessels)) {
    if (!isRecord(item)) continue;
    const mmsi = formatMmsi(item.mmsi);
    if (!mmsi) continue;
    const [a, b, c, d] = [num(item.referencePointA), num(item.referencePointB), num(item.referencePointC), num(item.referencePointD)];
    const length = a !== null && b !== null && a + b > 0 ? a + b : null;
    const beam = c !== null && d !== null && c + d > 0 ? c + d : null;
    const draughtTenths = num(item.draught);
    const draughtM = draughtTenths !== null && draughtTenths > 0 && draughtTenths <= 255 ? Number((draughtTenths / 10).toFixed(1)) : null;
    const imo = num(item.imo);
    map.set(mmsi, {
      name: cleanText(item.name),
      callSign: cleanText(item.callSign, 20),
      imo: imo !== null && Number.isInteger(imo) && imo > 0 ? String(imo) : null,
      shipType: shipTypeOf(item.shipType),
      lengthM: length,
      beamM: beam,
      draughtM,
      destination: cleanText(item.destination, 60),
      etaText: decodePackedEta(item.eta),
      raw: pickFields(item, ['mmsi', 'name', 'callSign', 'imo', 'shipType', 'destination', 'draught', 'eta', 'posType', 'referencePointA', 'referencePointB', 'referencePointC', 'referencePointD', 'timestamp']),
    });
  }
  return map;
}

export interface DigitrafficMarineNormalized {
  records: WtRecord<VesselMeta>[];
  providerTimestamp: string | null;
  skips: SkipCounter;
  withStaticMeta: number;
}

export function normalizeDigitrafficMarine(locations: unknown, vessels: unknown, fetchedAt: string, nowMs: number): DigitrafficMarineNormalized {
  if (!isRecord(locations) || !Array.isArray(locations.features)) {
    throw new ConnectorError('bad_response', 'Digitraffic marine AIS response did not contain a GeoJSON features array.', {
      sourceId: DIGITRAFFIC_MARINE_DEF.id,
    });
  }
  const statics = indexStaticVessels(vessels);
  const skips = new SkipCounter();
  const byMmsi = new Map<string, { observedAtMs: number; rec: WtRecord<VesselMeta>; hasStatic: boolean }>();

  for (const f of locations.features as unknown[]) {
    if (!isRecord(f) || !isRecord(f.properties) || !isRecord(f.geometry)) {
      skips.add('malformed feature');
      continue;
    }
    const p = f.properties;
    const mmsi = formatMmsi(f.mmsi ?? p.mmsi);
    if (!mmsi) {
      skips.add('invalid mmsi');
      continue;
    }
    const coords = f.geometry.type === 'Point' && Array.isArray(f.geometry.coordinates) ? f.geometry.coordinates : null;
    const geometry = coords ? pointOrNull(coords[0], coords[1]) : null;
    if (!geometry) {
      skips.add('invalid coordinates');
      continue;
    }
    const rawMs = parseTimestampMs(p.timestampExternal);
    if (rawMs === null) {
      skips.add('missing timestamp');
      continue;
    }
    const future = rawMs > nowMs + 5 * 60_000;
    const observedAtMs = future ? nowMs : rawMs;
    if (nowMs - observedAtMs > MAX_AGE_MS) {
      skips.add('expired report');
      continue;
    }
    const prev = byMmsi.get(mmsi);
    if (prev && prev.observedAtMs >= observedAtMs) continue;

    const st = statics.get(mmsi);
    const status = num(p.navStat);
    const navStatus = status !== null && Number.isInteger(status) && status >= 0 && status <= 15 ? status : null;
    const rot = num(p.rot);
    const meta: VesselMeta = {
      mmsi,
      name: st?.name ?? null,
      callSign: st?.callSign ?? null,
      imo: st?.imo ?? null,
      shipType: st?.shipType ?? null,
      shipTypeLabel: shipTypeLabel(st?.shipType ?? null),
      navStatus,
      navStatusLabel: navStatusLabel(navStatus),
      sogKnots: inRange(num(p.sog), 0, 102.3),
      cogDeg: inRange(num(p.cog), 0, 360),
      headingDeg: inRange(num(p.heading), 0, 360),
      rateOfTurn: rot !== null && rot > -128 && rot < 128 ? rot : null,
      lengthM: st?.lengthM ?? null,
      beamM: st?.beamM ?? null,
      draughtM: st?.draughtM ?? null,
      destination: st?.destination ?? null,
      etaText: st?.etaText ?? null,
      messageType: 'AIS position',
      positionAgeSec: Math.max(0, Math.round((nowMs - observedAtMs) / 1000)),
    };
    const rec = makeRecord<VesselMeta>(DIGITRAFFIC_MARINE_DEF, fetchedAt, {
      nativeId: mmsi,
      title: meta.name ?? `MMSI ${mmsi}`,
      summary: [meta.shipTypeLabel, meta.navStatusLabel].filter((x): x is string => x !== null).join(' · ') || null,
      geometry,
      locationBasis: 'exact',
      observedAt: new Date(observedAtMs).toISOString(),
      meta,
      original: {
        location: pickFields(p, ['mmsi', 'sog', 'cog', 'navStat', 'rot', 'heading', 'posAcc', 'raim', 'timestamp', 'timestampExternal']),
        ...(st ? { vessel: st.raw } : {}),
      },
      transformations: [
        'Ship type and navigation status labels come from the ITU-R M.1371 code tables; draught is converted from 1/10 m.',
        'Speed, course, heading and rate-of-turn values that AIS marks "not available" are shown as missing.',
        ...(future ? ['The report timestamp was more than five minutes ahead of the server clock, so receipt time is used instead.'] : []),
      ],
    });
    byMmsi.set(mmsi, { observedAtMs, rec, hasStatic: Boolean(st) });
  }

  const sorted = [...byMmsi.values()].sort((a, b) => b.observedAtMs - a.observedAtMs);
  const records = sorted.map((e) => e.rec);
  const withStaticMeta = sorted.filter((e) => e.hasStatic).length;
  const providerTimestamp = toIso(locations.dataUpdatedTime);
  return { records, providerTimestamp, skips, withStaticMeta };
}

export function createDigitrafficMarineConnector(): Connector {
  let staticCache: { atMs: number; json: unknown } | null = null;

  return {
    def: DIGITRAFFIC_MARINE_DEF,
    bboxMode: 'none',
    async fetch(ctx) {
      const nowMs = ctx.now();
      const opts = providerHttp(ctx, DIGITRAFFIC_MARINE_DEF, {
        maxBytes: 12 * 1024 * 1024,
        timeoutMs: 20_000,
        lane: 'bulk',
        retries: 0,
        headers: { 'Digitraffic-User': 'WORLDTRACE' },
      });
      const locationsReq = httpRequest(`${DIGITRAFFIC_MARINE_DEF.baseUrl}locations`, opts);
      const needVessels = !staticCache || nowMs - staticCache.atMs >= STATIC_CACHE_MS;
      const vesselsReq = needVessels
        ? httpRequest(`${DIGITRAFFIC_MARINE_DEF.baseUrl}vessels`, opts).then(
            (r) => ({ ok: true as const, json: r.json() as unknown }),
            (e: unknown) => ({ ok: false as const, message: e instanceof Error ? e.message : 'request failed' }),
          )
        : Promise.resolve({ ok: true as const, json: staticCache?.json ?? null });

      const [locationsRes, vesselsRes] = await Promise.all([locationsReq, vesselsReq]);
      if (needVessels && vesselsRes.ok && vesselsRes.json !== null) {
        staticCache = { atMs: nowMs, json: vesselsRes.json };
      }
      const vesselsJson = vesselsRes.ok ? vesselsRes.json : (staticCache?.json ?? null);
      const { records, providerTimestamp, skips, withStaticMeta } = normalizeDigitrafficMarine(locationsRes.json(), vesselsJson, iso(ctx), nowMs);
      const notes: string[] = [];
      const skipNote = skips.summary();
      if (skipNote) notes.push(skipNote);
      if (!vesselsRes.ok) {
        notes.push(
          staticCache
            ? `Cached vessel metadata was used because /vessels failed: ${vesselsRes.message}`
            : `Vessel names and dimensions are unavailable because /vessels failed: ${vesselsRes.message}`,
        );
      } else {
        notes.push(`${withStaticMeta} of ${records.length} vessels matched static metadata from /vessels.`);
      }
      return { records, providerTimestamp, skipped: skips.total, notes };
    },
  };
}
