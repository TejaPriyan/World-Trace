import type { Connector } from '../../core/connector.ts';
import type { AirQualityMeta } from '../../core/meta.ts';
import type { SourceDefinition } from '../../core/registry.ts';
import type { WtRecord } from '../../core/types.ts';
import { ConnectorError } from '../../core/errors.ts';
import { toIso } from '../../core/freshness.ts';
import { bboxContains, pointOrNull, splitBbox } from '../../core/geo.ts';
import { asArray, bool, isRecord, num, pickFields, str } from '../../core/guards.ts';
import { httpRequest } from '../../core/http.ts';
import { SkipCounter, makeRecord } from '../../core/record.ts';
import { iso, providerHttp } from '../_http.ts';

export const SENSOR_COMMUNITY_BASE = 'https://data.sensor.community/airrohr/v1/filter/';

export const SENSOR_COMMUNITY_DEF: SourceDefinition = {
  id: 'sensor-community',
  name: 'Sensor.Community (PM2.5 / PM10 ground sensors)',
  category: 'air_quality',
  baseUrl: SENSOR_COMMUNITY_BASE,
  documentationUrl: 'https://github.com/opendata-stuttgart/meta/wiki/EN-APIs',
  authType: 'none',
  requiredEnvVars: [],
  dataMode: 'near_realtime',
  coverage: 'Citizen-operated particulate-matter sensors worldwide (densest in Europe; sparse or absent in other regions).',
  expectedUpdateInterval: 'Sensors submit readings roughly every 2.5 to 5 minutes.',
  licence: 'DbCL-1.0 / ODbL-1.0',
  attribution: 'Air quality sensor observations: Sensor.Community contributors (DbCL / ODbL)',
  commercialUse: 'conditional',
  commercialNote: 'Data is published under DbCL-1.0 / ODbL-1.0 (attribution and share-alike obligations apply to derived databases).',
  enabled: true,
  trust: 'directly_observed',
  freshness: { basis: 'observed', policy: { liveWithinSec: 15 * 60, staleAfterSec: 2 * 3600, expireAfterSec: 6 * 3600 } },
  ttlSec: 180,
  staleIfErrorSec: 1800,
  minIntervalMs: 5000,
  verification: {
    level: 'sample-seen',
    checkedOn: '2026-12-18',
    detail:
      'Sensor.Community v1 box filter schema confirmed from data.sensor.community/airrohr/v1/filter/box=lat1,lon1,lat2,lon2: array of readings with id, timestamp (UTC), sensor { id, sensor_type { name, manufacturer } }, location { id, latitude, longitude, altitude, country, indoor, exact_location }, sensordatavalues [{ value_type, value }] where P1=PM10 and P2=PM2.5. Live probe outcomes are recorded separately by npm run probe.',
  },
  notes: [
    'Only sensors reporting particulate matter (P2 = PM2.5 or P1 = PM10 in µg/m³) are kept; temperature-only or noise-only sensors are skipped.',
    'Unless exact_location is 1, Sensor.Community rounds coordinates to an approximate ~100 m privacy grid and WORLDTRACE marks locationBasis as "approximate".',
    'Sensor.Community stations are citizen-operated low-cost optical counters and are not calibrated regulatory monitors.',
  ],
};

function readParticulates(values: unknown): { pm25: number | null; pm10: number | null } {
  let pm25: number | null = null;
  let pm10: number | null = null;
  for (const entry of asArray(values)) {
    if (!isRecord(entry)) continue;
    const kind = str(entry.value_type, 20)?.toUpperCase();
    const val = num(entry.value);
    if (val === null || val < 0 || val > 5000) continue;
    if (kind === 'P2' || kind === 'PM2.5' || kind === 'PM25') pm25 = Math.round(val * 10) / 10;
    else if (kind === 'P1' || kind === 'PM10') pm10 = Math.round(val * 10) / 10;
  }
  return { pm25, pm10 };
}

export function normalizeSensorCommunity(
  json: unknown,
  fetchedAt: string,
): { records: WtRecord<AirQualityMeta>[]; providerTimestamp: string | null; skips: SkipCounter } {
  if (!Array.isArray(json)) {
    throw new ConnectorError('bad_response', 'Sensor.Community response did not contain a JSON array of sensor readings.', {
      sourceId: SENSOR_COMMUNITY_DEF.id,
    });
  }
  const skips = new SkipCounter();
  const bySensor = new Map<string, { observedAt: string | null; rec: WtRecord<AirQualityMeta> }>();
  let newest: string | null = null;

  for (const item of json as unknown[]) {
    if (!isRecord(item) || !isRecord(item.location) || !isRecord(item.sensor)) {
      skips.add('malformed reading');
      continue;
    }
    const { pm25, pm10 } = readParticulates(item.sensordatavalues);
    if (pm25 === null && pm10 === null) {
      skips.add('no particulate data');
      continue;
    }
    const loc = item.location;
    const sensor = item.sensor;
    const sensorId = str(sensor.id, 40) ?? str(item.id, 40);
    if (!sensorId) {
      skips.add('missing sensor id');
      continue;
    }
    const lat = num(loc.latitude);
    const lon = num(loc.longitude);
    const geometry = pointOrNull(lon, lat);
    if (!geometry) {
      skips.add('invalid coordinates');
      continue;
    }
    const observedAt = toIso(item.timestamp, { assumeUtc: true });
    if (observedAt && (newest === null || observedAt > newest)) newest = observedAt;
    const prev = bySensor.get(sensorId);
    if (prev && (prev.observedAt ?? '') >= (observedAt ?? '')) {
      skips.add('older duplicate reading');
      continue;
    }

    const sensorTypeObj = isRecord(sensor.sensor_type) ? sensor.sensor_type : null;
    const sensorType = sensorTypeObj ? str(sensorTypeObj.name, 60) : null;
    const country = str(loc.country, 8)?.toUpperCase() ?? null;
    const indoor = bool(loc.indoor);
    const exactLoc = bool(loc.exact_location) === true;
    const elevationM = num(loc.altitude);

    const meta: AirQualityMeta = {
      measurementKind: 'sensor',
      pm25,
      pm10,
      europeanAqi: null,
      usAqi: null,
      no2: null,
      o3: null,
      so2: null,
      co: null,
      dust: null,
      uvIndex: null,
      sensorId,
      sensorType,
      indoor,
      country,
      elevationM,
      provider: 'Sensor.Community',
    };

    const parts = [
      pm25 !== null ? `PM2.5 ${pm25} µg/m³` : null,
      pm10 !== null ? `PM10 ${pm10} µg/m³` : null,
    ].filter((x): x is string => Boolean(x));

    const rec = makeRecord<AirQualityMeta>(SENSOR_COMMUNITY_DEF, fetchedAt, {
      nativeId: sensorId,
      title: `Sensor #${sensorId} · ${parts.join(' · ')}`,
      summary: [sensorType, country, indoor === true ? 'indoor' : indoor === false ? 'outdoor' : null].filter(Boolean).join(' · ') || null,
      geometry,
      locationBasis: exactLoc ? 'reported' : 'approximate',
      observedAt,
      publishedAt: observedAt,
      sourceUrl: 'https://sensor.community/',
      meta,
      original: {
        id: item.id,
        timestamp: item.timestamp,
        sensor_id: sensor.id,
        sensor_type: sensorType,
        location: pickFields(loc, ['id', 'country', 'indoor', 'exact_location', 'altitude']),
      },
      transformations: [
        'Sensor.Community timestamp without a zone offset was interpreted as UTC.',
        ...(exactLoc ? [] : ['Sensor coordinates are rounded by Sensor.Community for privacy and marked approximate.']),
      ],
    });
    bySensor.set(sensorId, { observedAt, rec });
  }
  return { records: [...bySensor.values()].map((v) => v.rec), providerTimestamp: newest, skips };
}

export function createSensorCommunityConnector(): Connector {
  return {
    def: SENSOR_COMMUNITY_DEF,
    bboxMode: 'native',
    async fetch(ctx, q) {
      if (!q.bbox) {
        throw new ConnectorError('invalid_request', 'The air quality layer needs a map area (bbox).', {
          sourceId: SENSOR_COMMUNITY_DEF.id,
          hint: 'bbox=west,south,east,north',
        });
      }
      const bbox = q.bbox;
      const merged = new Map<string, WtRecord<AirQualityMeta>>();
      const skips = new SkipCounter();
      let newest: string | null = null;

      for (const part of splitBbox(bbox)) {
        // Sensor.Community box filter uses lat1,lon1,lat2,lon2 (south,west,north,east).
        const boxParam = `${part[1].toFixed(3)},${part[0].toFixed(3)},${part[3].toFixed(3)},${part[2].toFixed(3)}`;
        const url = `${SENSOR_COMMUNITY_BASE}box=${boxParam}`;
        const res = await httpRequest(
          url,
          providerHttp(ctx, SENSOR_COMMUNITY_DEF, {
            timeoutMs: 10_000,
            maxBytes: 12 * 1024 * 1024,
            ...(q.signal ? { signal: q.signal } : {}),
          }),
        );
        const out = normalizeSensorCommunity(res.json(), iso(ctx));
        if (out.providerTimestamp && (newest === null || out.providerTimestamp > newest)) newest = out.providerTimestamp;
        for (const [reason, count] of Object.entries(out.skips.reasons)) for (let i = 0; i < count; i++) skips.add(reason);
        for (const r of out.records) {
          const pt = r.geometry?.type === 'Point' ? r.geometry.coordinates : null;
          if (pt && bboxContains(bbox, pt[0], pt[1]) && !merged.has(r.id)) merged.set(r.id, r);
        }
      }

      const records = [...merged.values()];
      const note = skips.summary();
      return {
        records,
        providerTimestamp: newest,
        skipped: skips.total,
        notes: note ? [note] : [],
        ...(records.length === 0
          ? { emptyReason: 'no_results' as const, message: 'No Sensor.Community particulate sensors reported in this map area.' }
          : {}),
      };
    },
  };
}
