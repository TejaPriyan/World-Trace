import type { Connector, ParamDef } from '../../core/connector.ts';
import type { EarthquakeMeta } from '../../core/meta.ts';
import type { SourceDefinition } from '../../core/registry.ts';
import type { WtRecord } from '../../core/types.ts';
import { ConnectorError } from '../../core/errors.ts';
import { toIso } from '../../core/freshness.ts';
import { parseGeometry } from '../../core/geometry.ts';
import { httpUrlOrNull, isRecord, num, pickFields, str } from '../../core/guards.ts';
import { httpRequest } from '../../core/http.ts';
import { numberInRange, oneOf } from '../../core/params.ts';
import { SkipCounter, makeRecord } from '../../core/record.ts';
import { iso, providerHttp } from '../_http.ts';

export const USGS_DEF: SourceDefinition = {
  id: 'usgs-earthquakes',
  name: 'USGS Earthquake Hazards Program',
  category: 'earthquake',
  baseUrl: 'https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/',
  documentationUrl: 'https://earthquake.usgs.gov/earthquakes/feed/v1.0/geojson.php',
  authType: 'none',
  requiredEnvVars: [],
  dataMode: 'near_realtime',
  coverage: 'Global (completeness varies by region; best for the US and neighbouring areas)',
  expectedUpdateInterval: 'Summary feeds are regenerated every minute',
  licence: 'US Government work (public domain); USGS requests attribution',
  attribution: 'Earthquake data: U.S. Geological Survey',
  commercialUse: 'yes',
  enabled: true,
  trust: 'directly_observed',
  freshness: { basis: 'feed', policy: { liveWithinSec: 15 * 60, staleAfterSec: 2 * 3600, expireAfterSec: 24 * 3600 } },
  ttlSec: 60,
  staleIfErrorSec: 3600,
  minIntervalMs: 2000,
  verification: {
    level: 'sample-seen',
    checkedOn: '2026-10-29',
    detail:
      'all_hour.geojson sample payload seen via WebFetch (structure and property names confirmed; the sample was a cached copy ~2 h old, so liveness is not proven).',
  },
  notes: ['Magnitude/depth are the network solution; "automatic" events may be revised. Depth is km below the surface, not altitude.'],
};

const WINDOWS = ['hour', 'day', 'week', 'month'] as const;
type Windowed = (typeof WINDOWS)[number];
const isWindow = (v: string | undefined): v is Windowed => WINDOWS.includes(v as Windowed);

export const USGS_PARAMS: readonly ParamDef[] = [
  { name: 'window', description: 'one of hour, day, week, month', example: 'day', validate: oneOf(WINDOWS) },
  { name: 'minmag', description: 'minimum magnitude, 0 to 10', example: '4.5', validate: numberInRange(0, 10) },
];

const ORIGINAL_KEYS = ['mag', 'place', 'time', 'updated', 'status', 'tsunami', 'sig', 'net', 'code', 'magType', 'type', 'alert', 'felt', 'cdi', 'mmi', 'nst', 'gap', 'dmin', 'rms'] as const;

export function normalizeUsgs(
  json: unknown,
  fetchedAt: string,
): { records: WtRecord<EarthquakeMeta>[]; providerTimestamp: string | null; skips: SkipCounter } {
  if (!isRecord(json) || !Array.isArray(json.features)) {
    throw new ConnectorError('bad_response', 'USGS response did not contain a GeoJSON features array.', { sourceId: USGS_DEF.id });
  }
  const skips = new SkipCounter();
  const records: WtRecord<EarthquakeMeta>[] = [];
  for (const f of json.features as unknown[]) {
    if (!isRecord(f) || !isRecord(f.properties)) {
      skips.add('malformed feature');
      continue;
    }
    const p = f.properties;
    const geom = isRecord(f.geometry) ? f.geometry : null;
    const geometry = parseGeometry(geom, { dropZ: true });
    if (!geometry) {
      skips.add('invalid coordinates');
      continue;
    }
    const id = str(f.id) ?? str(p.code);
    if (!id) {
      skips.add('missing id');
      continue;
    }
    const coords = geom && Array.isArray(geom.coordinates) ? (geom.coordinates as unknown[]) : [];
    const mag = num(p.mag);
    const place = str(p.place);
    const status = str(p.status);
    const tsunami = num(p.tsunami);
    const meta: EarthquakeMeta = {
      mag,
      magType: str(p.magType),
      place,
      depthKm: num(coords[2]),
      status,
      alert: str(p.alert),
      tsunami: tsunami === null ? null : tsunami === 1,
      significance: num(p.sig),
      feltReports: num(p.felt),
      cdi: num(p.cdi),
      mmi: num(p.mmi),
      network: str(p.net),
      stationCount: num(p.nst),
      eventType: str(p.type),
      detailUrl: httpUrlOrNull(p.detail),
      updatedAt: toIso(p.updated),
    };
    records.push(
      makeRecord(USGS_DEF, fetchedAt, {
        nativeId: id,
        title: str(p.title) ?? `M ${mag ?? '?'} - ${place ?? 'unknown location'}`,
        geometry,
        locationBasis: 'reported',
        observedAt: toIso(p.time),
        publishedAt: toIso(p.updated),
        sourceUrl: httpUrlOrNull(p.url),
        confidence:
          status === 'reviewed'
            ? { level: 'high', note: 'Reviewed by a USGS analyst.' }
            : status === 'automatic'
              ? { level: 'medium', note: 'Automatic network solution; may be revised.' }
              : null,
        meta,
        original: { ...pickFields(p, ORIGINAL_KEYS), coordinates: coords },
        transformations: [
          'Epoch-millisecond timestamps converted to ISO-8601 UTC.',
          'Depth taken from the third GeoJSON coordinate (km below surface) and stored as meta.depthKm; it is not used as altitude.',
        ],
      }),
    );
  }
  const providerTimestamp = isRecord(json.metadata) ? toIso(json.metadata.generated) : null;
  return { records, providerTimestamp, skips };
}

export function createUsgsConnector(): Connector {
  return {
    def: USGS_DEF,
    bboxMode: 'none',
    params: USGS_PARAMS,
    ttlFor: (q) => (q.params['window'] === 'week' || q.params['window'] === 'month' ? 300 : 60),
    async fetch(ctx, q) {
      const w = q.params['window'];
      const window: Windowed = isWindow(w) ? w : 'day';
      const minMag = Number(q.params['minmag'] ?? 0) || 0;
      const tier = minMag >= 4.5 ? '4.5' : minMag >= 2.5 ? '2.5' : minMag >= 1 ? '1.0' : 'all';
      const res = await httpRequest(
        `${USGS_DEF.baseUrl}${tier}_${window}.geojson`,
        providerHttp(ctx, USGS_DEF, { maxBytes: 16 * 1024 * 1024, timeoutMs: 20_000 }),
      );
      const { records, providerTimestamp, skips } = normalizeUsgs(res.json(), iso(ctx));
      const kept = minMag > 0 ? records.filter((r) => (r.meta.mag ?? -Infinity) >= minMag) : records;
      const note = skips.summary();
      return { records: kept, providerTimestamp, skipped: skips.total, notes: note ? [note] : [] };
    },
  };
}
