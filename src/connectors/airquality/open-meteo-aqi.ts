import type { Connector, ParamDef } from '../../core/connector.ts';
import type { AirQualityMeta } from '../../core/meta.ts';
import type { SourceDefinition } from '../../core/registry.ts';
import type { WtRecord } from '../../core/types.ts';
import { ConnectorError } from '../../core/errors.ts';
import { toIso } from '../../core/freshness.ts';
import { bboxKey, pointOrNull } from '../../core/geo.ts';
import { isRecord, num, pickFields } from '../../core/guards.ts';
import { httpRequest } from '../../core/http.ts';
import { numberInRange } from '../../core/params.ts';
import { SkipCounter, makeRecord } from '../../core/record.ts';
import { iso, providerHttp } from '../_http.ts';
import { gridPoints } from '../weather/open-meteo.ts';

export const OPEN_METEO_AQI_URL = 'https://air-quality-api.open-meteo.com/v1/air-quality';

export const OPEN_METEO_AQI_DEF: SourceDefinition = {
  id: 'open-meteo-aqi',
  name: 'Open-Meteo Air Quality (CAMS model fallback)',
  category: 'air_quality',
  baseUrl: OPEN_METEO_AQI_URL,
  documentationUrl: 'https://open-meteo.com/en/docs/air-quality-api',
  registrationUrl: 'https://open-meteo.com/en/pricing',
  authType: 'none',
  requiredEnvVars: [],
  fallbackFor: 'sensor-community',
  dataMode: 'near_realtime',
  coverage: 'Global atmospheric model grid (Copernicus CAMS: ~11 km Europe, ~40 km global).',
  expectedUpdateInterval: 'Hourly CAMS atmospheric model outputs.',
  licence: 'CC-BY-4.0 (data); free hosted API is for NON-COMMERCIAL use only',
  attribution: 'Air quality model data: Open-Meteo & Copernicus CAMS (CC BY 4.0)',
  commercialUse: 'no',
  commercialNote:
    'The free Open-Meteo Air Quality API is restricted to non-commercial use only; commercial deployments require a paid Open-Meteo plan.',
  enabled: true,
  trust: 'estimated',
  freshness: { basis: 'observed', policy: { liveWithinSec: 90 * 60, staleAfterSec: 4 * 3600, expireAfterSec: 12 * 3600 } },
  ttlSec: 900,
  staleIfErrorSec: 3600,
  minIntervalMs: 1500,
  verification: {
    level: 'sample-seen',
    checkedOn: '2026-12-18',
    detail:
      'Open-Meteo Air Quality JSON response confirmed from air-quality-api.open-meteo.com/v1/air-quality: latitude, longitude, elevation, current (time, interval, european_aqi, us_aqi, pm10, pm2_5, carbon_monoxide, nitrogen_dioxide, sulphur_dioxide, ozone, dust, uv_index). Live probe outcomes are recorded separately by npm run probe.',
  },
  notes: [
    'Backup source for the air-quality layer: asked automatically when Sensor.Community is unavailable or has no sensors in the requested area.',
    'Values are Copernicus CAMS atmospheric model estimates on a grid, NOT ground sensor readings, and are strictly labelled "estimated".',
  ],
};

export const AQI_CURRENT_VARS = [
  'european_aqi',
  'us_aqi',
  'pm10',
  'pm2_5',
  'carbon_monoxide',
  'nitrogen_dioxide',
  'sulphur_dioxide',
  'ozone',
  'dust',
  'uv_index',
] as const;

export const OPEN_METEO_AQI_PARAMS: readonly ParamDef[] = [
  { name: 'lat', description: 'latitude -90..90 (use with lon for a single point)', example: '51.5074', validate: numberInRange(-90, 90) },
  { name: 'lon', description: 'longitude -180..180 (use with lat for a single point)', example: '-0.1278', validate: numberInRange(-180, 180) },
];

export function normalizeOpenMeteoAqi(
  json: unknown,
  fetchedAt: string,
): { records: WtRecord<AirQualityMeta>[]; skips: SkipCounter } {
  const items = Array.isArray(json) ? json : [json];
  const skips = new SkipCounter();
  const records: WtRecord<AirQualityMeta>[] = [];

  for (const it of items as unknown[]) {
    if (!isRecord(it) || !isRecord(it.current)) {
      skips.add('malformed location');
      continue;
    }
    const cur = it.current;
    const geometry = pointOrNull(num(it.longitude), num(it.latitude));
    const observedAt = toIso(cur.time, { assumeUtc: true });
    if (!geometry || !observedAt) {
      skips.add('missing position or time');
      continue;
    }
    const [lon, lat] = geometry.type === 'Point' ? geometry.coordinates : [0, 0];
    const eaqi = num(cur.european_aqi);
    const usaqi = num(cur.us_aqi);
    const pm25 = num(cur.pm2_5);
    const pm10 = num(cur.pm10);

    const meta: AirQualityMeta = {
      measurementKind: 'model',
      pm25,
      pm10,
      europeanAqi: eaqi,
      usAqi: usaqi,
      no2: num(cur.nitrogen_dioxide),
      o3: num(cur.ozone),
      so2: num(cur.sulphur_dioxide),
      co: num(cur.carbon_monoxide),
      dust: num(cur.dust),
      uvIndex: num(cur.uv_index),
      sensorId: null,
      sensorType: 'Copernicus CAMS model',
      indoor: null,
      country: null,
      elevationM: num(it.elevation),
      provider: 'Open-Meteo (CAMS)',
    };

    const labelParts = [
      eaqi !== null ? `EAQI ${Math.round(eaqi)}` : usaqi !== null ? `US AQI ${Math.round(usaqi)}` : 'Air quality (model)',
      pm25 !== null ? `PM2.5 ${pm25.toFixed(1)} µg/m³` : null,
    ].filter((x): x is string => Boolean(x));

    records.push(
      makeRecord<AirQualityMeta>(OPEN_METEO_AQI_DEF, fetchedAt, {
        nativeId: `${lat.toFixed(2)}_${lon.toFixed(2)}`,
        title: labelParts.join(' · '),
        summary: 'Copernicus CAMS atmospheric model estimate for the nearest grid cell (not a ground sensor reading).',
        geometry,
        locationBasis: 'approximate',
        trust: 'estimated',
        observedAt,
        sourceUrl: 'https://open-meteo.com/en/docs/air-quality-api',
        meta,
        original: pickFields(cur, [...AQI_CURRENT_VARS, 'time', 'interval']),
        transformations: [
          'Timestamp requested with timezone=UTC and interpreted as UTC.',
          'Values are CAMS model grid estimates (not direct sensor observations).',
        ],
      }),
    );
  }
  return { records, skips };
}

export function createOpenMeteoAqiConnector(): Connector {
  return {
    def: OPEN_METEO_AQI_DEF,
    bboxMode: 'native',
    params: OPEN_METEO_AQI_PARAMS,
    cacheKey: (q) => {
      const lat = q.params['lat'];
      const lon = q.params['lon'];
      if (lat && lon) return `pt:${Number(lat).toFixed(2)},${Number(lon).toFixed(2)}`;
      return q.bbox ? `grid:${bboxKey(q.bbox)}` : 'none';
    },
    async fetch(ctx, q) {
      let points: Array<{ lat: number; lon: number }>;
      const lat = q.params['lat'];
      const lon = q.params['lon'];
      if (lat && lon) points = [{ lat: Number(lat), lon: Number(lon) }];
      else if (q.bbox) points = gridPoints(q.bbox, 3);
      else {
        throw new ConnectorError('invalid_request', 'Provide bbox=west,south,east,north or lat and lon.', {
          sourceId: OPEN_METEO_AQI_DEF.id,
        });
      }
      const url =
        `${OPEN_METEO_AQI_URL}?latitude=${points.map((p) => p.lat).join(',')}&longitude=${points.map((p) => p.lon).join(',')}` +
        `&current=${AQI_CURRENT_VARS.join(',')}&timezone=UTC`;
      const res = await httpRequest(url, providerHttp(ctx, OPEN_METEO_AQI_DEF, { timeoutMs: 12_000, ...(q.signal ? { signal: q.signal } : {}) }));
      const { records, skips } = normalizeOpenMeteoAqi(res.json(), iso(ctx));
      const note = skips.summary();
      return { records, providerTimestamp: null, skipped: skips.total, notes: note ? [note] : [] };
    },
  };
}
