import type { Connector, ParamDef } from '../../core/connector.ts';
import type { WeatherMeta } from '../../core/meta.ts';
import type { SourceDefinition } from '../../core/registry.ts';
import type { BBox, WtRecord } from '../../core/types.ts';
import { ConnectorError } from '../../core/errors.ts';
import { toIso } from '../../core/freshness.ts';
import { bboxHeightDeg, bboxKey, bboxWidthDeg, isValidLat, isValidLon, pointOrNull, wrapLon } from '../../core/geo.ts';
import { isRecord, num, pickFields } from '../../core/guards.ts';
import { httpRequest } from '../../core/http.ts';
import { numberInRange } from '../../core/params.ts';
import { SkipCounter, makeRecord } from '../../core/record.ts';
import { iso, providerHttp } from '../_http.ts';

export const OPEN_METEO_DEF: SourceDefinition = {
  id: 'open-meteo',
  name: 'Open-Meteo (current conditions)',
  category: 'weather',
  baseUrl: 'https://api.open-meteo.com/v1/forecast',
  documentationUrl: 'https://open-meteo.com/en/docs',
  registrationUrl: 'https://open-meteo.com/en/pricing',
  authType: 'none',
  requiredEnvVars: [],
  optionalEnvVars: ['OPEN_METEO_API_KEY'],
  dataMode: 'near_realtime',
  coverage: 'Global, model grid (roughly 2–25 km depending on region)',
  expectedUpdateInterval: 'Current conditions in 15-minute steps (model-based)',
  licence: 'Data CC BY 4.0. The free hosted API is for NON-COMMERCIAL use only.',
  attribution: 'Weather data by Open-Meteo.com (CC BY 4.0)',
  commercialUse: 'conditional',
  commercialNote:
    'Free API: non-commercial only. For ads, subscriptions or other commercial use, buy an Open-Meteo plan and set OPEN_METEO_API_KEY (switches to the customer API host) or use another licensed source.',
  enabled: true,
  trust: 'estimated',
  freshness: { basis: 'observed', policy: { liveWithinSec: 30 * 60, staleAfterSec: 2 * 3600, expireAfterSec: 6 * 3600 } },
  ttlSec: 900,
  staleIfErrorSec: 3600,
  minIntervalMs: 1500,
  verification: {
    level: 'unverified',
    checkedOn: '2026-10-29',
    detail:
      'Implemented from the endpoint and `current=` variables given in the project brief plus prior knowledge of the multi-location response (array); not re-read in this build.',
  },
  notes: [
    'Values are model-based current conditions on a grid, NOT readings from a weather station. They are labelled "estimated".',
    'Free-tier limits (about 600/min, 5,000/h, 10,000/day) are from prior knowledge; the viewport grid is capped and cached to stay far below them.',
  ],
};

export const CURRENT_VARS = [
  'temperature_2m',
  'relative_humidity_2m',
  'apparent_temperature',
  'precipitation',
  'weather_code',
  'cloud_cover',
  'pressure_msl',
  'wind_speed_10m',
  'wind_direction_10m',
  'wind_gusts_10m',
] as const;

export const OPEN_METEO_PARAMS: readonly ParamDef[] = [
  { name: 'lat', description: 'latitude -90..90 (use with lon for a single point)', example: '13.0827', validate: numberInRange(-90, 90) },
  { name: 'lon', description: 'longitude -180..180 (use with lat for a single point)', example: '80.2707', validate: numberInRange(-180, 180) },
];

const WMO: Record<number, string> = {
  0: 'Clear sky', 1: 'Mainly clear', 2: 'Partly cloudy', 3: 'Overcast', 45: 'Fog', 48: 'Depositing rime fog',
  51: 'Light drizzle', 53: 'Moderate drizzle', 55: 'Dense drizzle', 56: 'Light freezing drizzle', 57: 'Dense freezing drizzle',
  61: 'Slight rain', 63: 'Moderate rain', 65: 'Heavy rain', 66: 'Light freezing rain', 67: 'Heavy freezing rain',
  71: 'Slight snow', 73: 'Moderate snow', 75: 'Heavy snow', 77: 'Snow grains',
  80: 'Slight rain showers', 81: 'Moderate rain showers', 82: 'Violent rain showers', 85: 'Slight snow showers', 86: 'Heavy snow showers',
  95: 'Thunderstorm', 96: 'Thunderstorm with slight hail', 99: 'Thunderstorm with heavy hail',
};

export function describeWeatherCode(code: number | null): string | null {
  return code === null ? null : (WMO[code] ?? `WMO weather code ${code}`);
}

/** Centres of an N×N grid inside a bbox (antimeridian-safe). */
export function gridPoints(bbox: BBox, perSide: number): Array<{ lat: number; lon: number }> {
  const n = Math.max(1, Math.min(6, Math.floor(perSide)));
  const w = bboxWidthDeg(bbox);
  const h = bboxHeightDeg(bbox);
  const out: Array<{ lat: number; lon: number }> = [];
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      const lat = Math.round((bbox[1] + ((i + 0.5) * h) / n) * 100) / 100;
      const lon = Math.round(wrapLon(bbox[0] + ((j + 0.5) * w) / n) * 100) / 100;
      if (isValidLat(lat) && isValidLon(lon)) out.push({ lat, lon });
    }
  }
  return out;
}

export function normalizeOpenMeteo(json: unknown, fetchedAt: string): { records: WtRecord<WeatherMeta>[]; skips: SkipCounter } {
  const items = Array.isArray(json) ? json : [json];
  const skips = new SkipCounter();
  const records: WtRecord<WeatherMeta>[] = [];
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
    const code = num(cur.weather_code);
    const temp = num(cur.temperature_2m);
    const conditions = describeWeatherCode(code);
    const [lon, lat] = geometry.type === 'Point' ? geometry.coordinates : [0, 0];
    const meta: WeatherMeta = {
      temperatureC: temp,
      apparentTemperatureC: num(cur.apparent_temperature),
      humidityPct: num(cur.relative_humidity_2m),
      precipitationMm: num(cur.precipitation),
      cloudCoverPct: num(cur.cloud_cover),
      pressureHpa: num(cur.pressure_msl),
      windSpeedKmh: num(cur.wind_speed_10m),
      windDirectionDeg: num(cur.wind_direction_10m),
      windGustKmh: num(cur.wind_gusts_10m),
      weatherCode: code,
      conditions,
      intervalSec: num(cur.interval),
      elevationM: num(it.elevation),
    };
    records.push(
      makeRecord(OPEN_METEO_DEF, fetchedAt, {
        nativeId: `${lat.toFixed(2)}_${lon.toFixed(2)}`,
        title: `${conditions ?? 'Current conditions'}${temp !== null ? ` · ${temp.toFixed(1)} °C` : ''}`,
        summary: 'Model-based current conditions for the grid cell nearest this point (not a station observation).',
        geometry,
        locationBasis: 'approximate',
        observedAt,
        sourceUrl: 'https://open-meteo.com/',
        meta,
        original: pickFields(cur, [...CURRENT_VARS, 'time', 'interval']),
        transformations: [
          'Timestamp requested with timezone=UTC and interpreted as UTC.',
          'Wind speed requested in km/h; WMO weather code translated to text.',
        ],
      }),
    );
  }
  return { records, skips };
}

export function createOpenMeteoConnector(): Connector {
  return {
    def: OPEN_METEO_DEF,
    bboxMode: 'native',
    params: OPEN_METEO_PARAMS,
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
      else if (q.bbox) points = gridPoints(q.bbox, 4);
      else throw new ConnectorError('invalid_request', 'Provide bbox=west,south,east,north or lat and lon.', { sourceId: OPEN_METEO_DEF.id });
      const key = ctx.env.get('OPEN_METEO_API_KEY');
      const host = key ? 'https://customer-api.open-meteo.com/v1/forecast' : OPEN_METEO_DEF.baseUrl;
      const url =
        `${host}?latitude=${points.map((p) => p.lat).join(',')}&longitude=${points.map((p) => p.lon).join(',')}` +
        `&current=${CURRENT_VARS.join(',')}&timezone=UTC&wind_speed_unit=kmh${key ? `&apikey=${encodeURIComponent(key)}` : ''}`;
      const res = await httpRequest(url, providerHttp(ctx, OPEN_METEO_DEF, { authenticated: Boolean(key), timeoutMs: 15_000 }));
      const { records, skips } = normalizeOpenMeteo(res.json(), iso(ctx));
      const note = skips.summary();
      // No limit applied here: the cache key does not include the caller's limit, so one response serves all callers.
      return { records, providerTimestamp: null, skipped: skips.total, notes: note ? [note] : [] };
    },
  };
}
