import type { Connector, ParamDef } from '../../core/connector.ts';
import type { EarthquakeMeta } from '../../core/meta.ts';
import type { SourceDefinition } from '../../core/registry.ts';
import type { WtRecord } from '../../core/types.ts';
import { ConnectorError } from '../../core/errors.ts';
import { toIso } from '../../core/freshness.ts';
import { parseGeometry } from '../../core/geometry.ts';
import { isRecord, num, pickFields, str } from '../../core/guards.ts';
import { httpRequest } from '../../core/http.ts';
import { numberInRange, oneOf } from '../../core/params.ts';
import { SkipCounter, makeRecord } from '../../core/record.ts';
import { iso, providerHttp } from '../_http.ts';

export const EMSC_DEF: SourceDefinition = {
  id: 'emsc-earthquakes',
  name: 'EMSC SeismicPortal (earthquakes backup)',
  category: 'earthquake',
  baseUrl: 'https://www.seismicportal.eu/fdsnws/event/1/query',
  documentationUrl: 'https://www.seismicportal.eu/fdsn-wsevent.html',
  authType: 'none',
  requiredEnvVars: [],
  fallbackFor: 'usgs-earthquakes',
  dataMode: 'near_realtime',
  coverage: 'Global seismic events curated by the Euro-Mediterranean Seismological Centre (strongest in Europe and Mediterranean, global coverage for moderate and large events).',
  expectedUpdateInterval: 'Near real-time seismic catalogue updates (minutes)',
  licence: 'CC-BY-4.0',
  attribution: 'EMSC SeismicPortal fdsnws-event API (CC BY 4.0)',
  commercialUse: 'yes',
  enabled: true,
  trust: 'directly_observed',
  freshness: { basis: 'feed', policy: { liveWithinSec: 15 * 60, staleAfterSec: 2 * 3600, expireAfterSec: 24 * 3600 } },
  ttlSec: 60,
  staleIfErrorSec: 3600,
  minIntervalMs: 2000,
  verification: {
    level: 'sample-seen',
    checkedOn: '2026-12-18',
    detail:
      'FDSNWS event GeoJSON format and OpenAPI licence (CC-BY-4.0) confirmed from SeismicPortal response fields: type, geometry, id, properties (unid, source_id, source_catalog, time, lastupdate, flynn_region, lat, lon, depth, evtype, auth, mag, magtype). Live probe outcomes are recorded separately by npm run probe.',
  },
  notes: [
    'Backup source for the earthquakes layer: asked automatically when USGS Earthquake Hazards Program cannot answer.',
    'Depth is stored in kilometres below the surface (from properties.depth or the magnitude of the negative third GeoJSON coordinate); it is not altitude.',
  ],
};

const WINDOWS = ['hour', 'day', 'week', 'month'] as const;
const WINDOW_MS: Readonly<Record<(typeof WINDOWS)[number], number>> = {
  hour: 3_600_000,
  day: 24 * 3_600_000,
  week: 7 * 24 * 3_600_000,
  month: 30 * 24 * 3_600_000,
};

export const EMSC_PARAMS: readonly ParamDef[] = [
  { name: 'window', description: 'one of hour, day, week, month', example: 'day', validate: oneOf(WINDOWS) },
  { name: 'minmag', description: 'minimum magnitude, 0 to 10', example: '4.5', validate: numberInRange(0, 10) },
];

const ORIGINAL_KEYS = ['unid', 'source_id', 'source_catalog', 'time', 'lastupdate', 'flynn_region', 'lat', 'lon', 'depth', 'evtype', 'auth', 'mag', 'magtype'] as const;

export function normalizeEmsc(
  json: unknown,
  fetchedAt: string,
): { records: WtRecord<EarthquakeMeta>[]; providerTimestamp: string | null; skips: SkipCounter } {
  if (!isRecord(json) || !Array.isArray(json.features)) {
    throw new ConnectorError('bad_response', 'EMSC SeismicPortal response did not contain a GeoJSON features array.', { sourceId: EMSC_DEF.id });
  }
  const skips = new SkipCounter();
  const records: WtRecord<EarthquakeMeta>[] = [];
  let newestUpdate: string | null = null;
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
    const id = str(p.unid) ?? str(f.id) ?? str(p.source_id);
    if (!id) {
      skips.add('missing id');
      continue;
    }
    const coords = geom && Array.isArray(geom.coordinates) ? (geom.coordinates as unknown[]) : [];
    const mag = num(p.mag);
    const place = str(p.flynn_region, 200);
    const zCoord = num(coords[2]);
    const depthKm = num(p.depth) ?? (zCoord !== null ? Math.abs(zCoord) : null);
    const observedAt = toIso(p.time);
    const updatedAt = toIso(p.lastupdate);
    if (updatedAt && (newestUpdate === null || updatedAt > newestUpdate)) newestUpdate = updatedAt;
    const detailUrl = `${EMSC_DEF.baseUrl}?eventid=${encodeURIComponent(id)}&format=json`;
    const meta: EarthquakeMeta = {
      mag,
      magType: str(p.magtype, 20),
      place,
      depthKm,
      status: str(p.source_catalog, 40),
      alert: null,
      tsunami: null,
      significance: null,
      feltReports: null,
      cdi: null,
      mmi: null,
      network: str(p.auth, 40),
      stationCount: null,
      eventType: str(p.evtype, 40),
      detailUrl,
      updatedAt,
    };
    records.push(
      makeRecord(EMSC_DEF, fetchedAt, {
        nativeId: id,
        title: `M ${mag !== null ? mag.toFixed(1) : '?'} - ${place ?? 'unknown location'}`,
        geometry,
        locationBasis: 'reported',
        observedAt,
        publishedAt: updatedAt ?? observedAt,
        sourceUrl: detailUrl,
        confidence: null,
        meta,
        original: { ...pickFields(p, ORIGINAL_KEYS), coordinates: coords },
        transformations: [
          'Depth stored as positive kilometres below the surface (meta.depthKm); the GeoJSON elevation coordinate is not used as altitude.',
        ],
      }),
    );
  }
  return { records, providerTimestamp: newestUpdate, skips };
}

export function createEmscConnector(): Connector {
  return {
    def: EMSC_DEF,
    bboxMode: 'none',
    params: EMSC_PARAMS,
    async fetch(ctx, q) {
      const sp = new URLSearchParams({ format: 'json', limit: '150' });
      const minMag = Number(q.params['minmag'] ?? 0) || 0;
      if (minMag > 0) sp.set('minmag', String(minMag));
      const w = q.params['window'] as (typeof WINDOWS)[number] | undefined;
      if (w && Object.hasOwn(WINDOW_MS, w)) {
        sp.set('start', new Date(ctx.now() - WINDOW_MS[w]).toISOString());
      }
      const url = `${EMSC_DEF.baseUrl}?${sp.toString()}`;
      const res = await httpRequest(url, providerHttp(ctx, EMSC_DEF, { maxBytes: 8 * 1024 * 1024, timeoutMs: 15_000, ...(q.signal ? { signal: q.signal } : {}) }));
      const { records, providerTimestamp, skips } = normalizeEmsc(res.json(), iso(ctx));
      const kept = minMag > 0 ? records.filter((r) => (r.meta.mag ?? -Infinity) >= minMag) : records;
      const note = skips.summary();
      return { records: kept, providerTimestamp, skipped: skips.total, notes: note ? [note] : [] };
    },
  };
}
