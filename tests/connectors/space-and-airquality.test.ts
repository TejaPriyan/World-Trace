/**
 * Synthetic unit tests for Space (orbit propagation, WhereTheISS, CelesTrak, Launch Library 2)
 * and Air Quality (Sensor.Community, Open-Meteo AQI) connectors and layer specs.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { WtRecord } from '../../src/core/types.ts';
import { OPEN_METEO_AQI_DEF, createOpenMeteoAqiConnector, normalizeOpenMeteoAqi } from '../../src/connectors/airquality/open-meteo-aqi.ts';
import { SENSOR_COMMUNITY_DEF, createSensorCommunityConnector, normalizeSensorCommunity } from '../../src/connectors/airquality/sensor-community.ts';
import { CELESTRAK_DEF, createCelesTrakConnector, normalizeCelesTrak } from '../../src/connectors/space/celestrak.ts';
import { LAUNCH_LIBRARY_DEF, createLaunchLibraryConnector, normalizeLaunchLibrary } from '../../src/connectors/space/launch-library.ts';
import { propagateOmm } from '../../src/connectors/space/orbit.ts';
import { WHERETHEISS_DEF, createWhereTheIssConnector, normalizeWhereTheIss } from '../../src/connectors/space/wheretheiss.ts';
import { ConnectorError } from '../../src/core/errors.ts';
import { runSource } from '../../src/core/run-source.ts';
import { AIRQUALITY, LAUNCHES, SATELLITES } from '../../src/server/layer-specs.ts';
import { layerHandler } from '../../src/server/layers.ts';
import { NOW, NOW_MS, json, mockFetch, query, testRuntime } from '../helpers.ts';
import { call, fakeSource, testApp } from '../server/app-helpers.ts';

const isKind = (kind: string) => (e: unknown): boolean => e instanceof ConnectorError && e.kind === kind;

describe('Keplerian + J2 OMM orbital propagation', () => {
  test('propagates ISS OMM elements accurately over ~14 hours and returns physical LEO altitude & velocity', () => {
    const pt = propagateOmm(
      {
        epochMs: Date.parse('2026-12-17T20:04:38.680320Z'),
        meanMotionRevPerDay: 15.4991044,
        eccentricity: 0.0006976,
        inclinationDeg: 51.6313,
        raanDeg: 111.1537,
        argPericenterDeg: 139.6865,
        meanAnomalyDeg: 220.4642,
        meanMotionDot: 0.00003743,
      },
      1_797_587_631 * 1000,
    );
    assert.ok(pt);
    assert.ok(Math.abs(pt.lat - -19.33) < 1.0, `lat ${pt.lat} within 1 deg`);
    assert.ok(Math.abs(pt.lon - -143.22) < 1.0, `lon ${pt.lon} within 1 deg`);
    assert.ok(pt.altKm > 400 && pt.altKm < 450, `LEO altitude ${pt.altKm}`);
    assert.ok(pt.velocityKmh > 27_000 && pt.velocityKmh < 28_000, `LEO speed ${pt.velocityKmh}`);
    assert.ok(pt.periodMin > 90 && pt.periodMin < 95, `period ${pt.periodMin}`);
  });

  test('rejects invalid or non-physical element sets', () => {
    assert.equal(
      propagateOmm({ epochMs: NOW_MS, meanMotionRevPerDay: 0, eccentricity: 0, inclinationDeg: 51, raanDeg: 0, argPericenterDeg: 0, meanAnomalyDeg: 0 }, NOW_MS),
      null,
    );
    assert.equal(
      propagateOmm({ epochMs: NOW_MS, meanMotionRevPerDay: 15, eccentricity: 1.1, inclinationDeg: 51, raanDeg: 0, argPericenterDeg: 0, meanAnomalyDeg: 0 }, NOW_MS),
      null,
    );
  });
});

describe('Space connectors (WhereTheISS, CelesTrak, Launch Library 2)', () => {
  const issPayload = {
    name: 'iss',
    id: 25544,
    latitude: -19.3265,
    longitude: -143.2234,
    altitude: 426.8,
    velocity: 27550.7,
    visibility: 'eclipsed',
    footprint: 4541.9,
    timestamp: Math.floor(NOW_MS / 1000),
    units: 'kilometers',
  };

  const celestrakPayload = [
    {
      OBJECT_NAME: 'ISS (ZARYA)',
      OBJECT_ID: '1998-067A',
      EPOCH: '2026-10-29T08:00:00.000000',
      MEAN_MOTION: 15.5,
      ECCENTRICITY: 0.0007,
      INCLINATION: 51.64,
      RA_OF_ASC_NODE: 111.15,
      ARG_OF_PERICENTER: 139.68,
      MEAN_ANOMALY: 220.46,
      NORAD_CAT_ID: 25544,
      MEAN_MOTION_DOT: 0.00003,
    },
    {
      OBJECT_NAME: 'CSS (TIANHE)',
      OBJECT_ID: '2021-035A',
      EPOCH: '2026-10-29T09:00:00.000000',
      MEAN_MOTION: 15.6,
      ECCENTRICITY: 0.0005,
      INCLINATION: 41.47,
      RA_OF_ASC_NODE: 45.2,
      ARG_OF_PERICENTER: 90.0,
      MEAN_ANOMALY: 10.0,
      NORAD_CAT_ID: 48274,
    },
  ];

  test('WhereTheISS normalises live telemetry with metre Z coordinate and km meta', async () => {
    const mock = mockFetch(() => json(issPayload));
    const { rt } = testRuntime({ fetch: mock.fetch });
    const out = await runSource(rt, createWhereTheIssConnector(), query());
    assert.equal(out.records.length, 1);
    const rec = out.records[0];
    assert.equal(rec?.id, 'wheretheiss:25544');
    assert.equal(rec?.trust, 'provider_reported');
    assert.equal(rec?.locationBasis, 'reported');
    assert.equal(rec?.meta['altitudeKm'], 426.8);
    assert.equal(rec?.meta['velocityKmh'], 27551);
    assert.notEqual(WHERETHEISS_DEF.verification.level, 'live-probed');
    assert.throws(() => normalizeWhereTheIss({}, NOW), isKind('bad_response'));
  });

  test('CelesTrak strictly labels propagated stations trust=calculated and locationBasis=calculated with 1h TTL and 10m minInterval', async () => {
    assert.equal(CELESTRAK_DEF.ttlSec, 3600);
    assert.equal(CELESTRAK_DEF.minIntervalMs, 600_000);
    assert.equal(CELESTRAK_DEF.trust, 'calculated');
    assert.notEqual(CELESTRAK_DEF.verification.level, 'live-probed');

    const mock = mockFetch(() => json(celestrakPayload));
    const { rt } = testRuntime({ fetch: mock.fetch });
    const out = await runSource(rt, createCelesTrakConnector(), query());
    assert.equal(out.records.length, 2);
    for (const r of out.records) {
      assert.equal(r.trust, 'calculated');
      assert.equal(r.locationBasis, 'calculated');
      assert.equal(r.observedAt, null);
      assert.ok(r.transformations?.some((t) => /Keplerian/.test(t)));
    }
    assert.throws(() => normalizeCelesTrak({}, NOW_MS), isKind('bad_response'));
  });

  test('SATELLITES layer prefers WhereTheISS telemetry over duplicate CelesTrak ISS while keeping all other stations', async () => {
    const issRecs = normalizeWhereTheIss(issPayload, NOW).records;
    const ctRecs = normalizeCelesTrak(celestrakPayload, NOW_MS).records;
    const { app } = testApp([fakeSource(WHERETHEISS_DEF, issRecs), fakeSource(CELESTRAK_DEF, ctRecs)]);
    const res = await call<WtRecord[]>(layerHandler(SATELLITES), app, '/api/satellites');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.data.map((r) => r.id), ['wheretheiss:25544', 'celestrak:48274']);
  });

  test('Launch Library 2 parses upcoming launches with pad coordinates and respects rate-limit caching', async () => {
    const llPayload = {
      count: 2,
      results: [
        {
          id: 'launch-2',
          url: 'https://ll.thespacedevs.com/2.3.0/launches/launch-2/',
          name: 'Later Rocket | Sat B',
          slug: 'later-rocket-sat-b',
          status: { name: 'To Be Confirmed', abbrev: 'TBC', description: 'Window pending.' },
          last_updated: '2026-10-29T10:00:00Z',
          net: '2026-11-05T14:00:00Z',
          net_precision: { name: 'Day' },
          launch_service_provider: { name: 'Space Agency B', type: { name: 'Commercial' } },
          rocket: { configuration: { name: 'Later Rocket' } },
          mission: { name: 'Sat B', type: 'Communications', description: 'Relay satellite.', orbit: { name: 'LEO' } },
          pad: { name: 'Pad 2', latitude: 28.562, longitude: -80.577, country: { alpha_2_code: 'US' }, location: { name: 'Cape Canaveral' } },
          webcast_live: false,
        },
        {
          id: 'launch-1',
          url: 'https://ll.thespacedevs.com/2.3.0/launches/launch-1/',
          name: 'Earlier Rocket | Sat A',
          status: { name: 'Go for Launch', abbrev: 'Go' },
          last_updated: '2026-10-29T11:00:00Z',
          net: '2026-10-30T06:00:00Z',
          pad: { name: 'LC-9A', latitude: 38.8583, longitude: 111.5802, country: { alpha_2_code: 'CN' }, location: { name: 'Taiyuan' } },
        },
      ],
    };
    assert.equal(LAUNCH_LIBRARY_DEF.ttlSec, 900);
    assert.equal(LAUNCH_LIBRARY_DEF.minIntervalMs, 300_000);
    assert.equal(LAUNCH_LIBRARY_DEF.licence, 'Apache-2.0');
    assert.notEqual(LAUNCH_LIBRARY_DEF.verification.level, 'live-probed');

    const mock = mockFetch(() => json(llPayload));
    const { rt } = testRuntime({ fetch: mock.fetch });
    const out = await runSource(rt, createLaunchLibraryConnector(), query());
    assert.equal(out.records.length, 2);
    assert.deepEqual(out.records[1]?.geometry, { type: 'Point', coordinates: [111.5802, 38.8583] });
    assert.equal(out.records[1]?.locationBasis, 'reported');

    // LAUNCHES layer sorts earliest NET first
    const { app } = testApp([fakeSource(LAUNCH_LIBRARY_DEF, normalizeLaunchLibrary(llPayload, NOW).records)]);
    const res = await call<WtRecord[]>(layerHandler(LAUNCHES), app, '/api/launches');
    assert.deepEqual(res.body.data.map((r) => r.id), ['launch-library-2:launch-1', 'launch-library-2:launch-2']);
    assert.throws(() => normalizeLaunchLibrary({}, NOW), isKind('bad_response'));
  });
});

describe('Air Quality (Sensor.Community + Open-Meteo CAMS fallback)', () => {
  const scPayload = [
    {
      id: 1,
      timestamp: '2026-10-29 11:55:00',
      sensor: { id: 1001, sensor_type: { name: 'SDS011' } },
      location: { id: 50, latitude: '51.507', longitude: '-0.128', altitude: '20', country: 'GB', indoor: 0, exact_location: 0 },
      sensordatavalues: [{ value_type: 'P1', value: '18.4' }, { value_type: 'P2', value: '9.2' }],
    },
    {
      id: 2,
      timestamp: '2026-10-29 11:55:00',
      sensor: { id: 1002, sensor_type: { name: 'DHT22' } },
      location: { id: 51, latitude: '51.51', longitude: '-0.12', country: 'GB', indoor: 0, exact_location: 1 },
      sensordatavalues: [{ value_type: 'temperature', value: '15.0' }],
    },
  ];

  const omPayload = {
    latitude: 51.5,
    longitude: -0.1,
    elevation: 12,
    current: {
      time: '2026-10-29T11:00',
      interval: 3600,
      european_aqi: 42,
      us_aqi: 28,
      pm10: 14.2,
      pm2_5: 8.1,
      carbon_monoxide: 190,
      nitrogen_dioxide: 24.5,
      sulphur_dioxide: 1.8,
      ozone: 38.0,
      dust: 0,
      uv_index: 1.2,
    },
  };

  test('Sensor.Community requests box=south,west,north,east, skips non-particulate sensors, and marks privacy-rounded coords approximate', async () => {
    const direct = mockFetch(() => json(scPayload));
    const directOut = await createSensorCommunityConnector().fetch(testRuntime({ fetch: direct.fetch }).rt.ctx(), query({ bbox: [-0.6, 51.3, 0.3, 51.7] }));
    assert.equal(direct.calls[0]?.url, 'https://data.sensor.community/airrohr/v1/filter/box=51.300,-0.600,51.700,0.300');
    assert.equal(directOut.records.length, 1);

    const mock = mockFetch(() => json(scPayload));
    const { rt } = testRuntime({ fetch: mock.fetch });
    const out = await runSource(rt, createSensorCommunityConnector(), query({ bbox: [-0.6, 51.3, 0.3, 51.7] }));
    assert.equal(mock.calls[0]?.url, 'https://data.sensor.community/airrohr/v1/filter/box=51.250,-0.750,51.750,0.500', 'runSource quantizes native bbox for cache reuse');
    assert.equal(out.records.length, 1);
    assert.equal(out.records[0]?.trust, 'directly_observed');
    assert.equal(out.records[0]?.locationBasis, 'approximate');
    assert.equal(out.records[0]?.meta['pm25'], 9.2);
    assert.equal(out.records[0]?.meta['pm10'], 18.4);
    assert.notEqual(SENSOR_COMMUNITY_DEF.verification.level, 'live-probed');
    assert.throws(() => normalizeSensorCommunity({}, NOW), isKind('bad_response'));
  });

  test('Open-Meteo Air Quality marks CAMS model values estimated and non-commercial', async () => {
    assert.equal(OPEN_METEO_AQI_DEF.fallbackFor, 'sensor-community');
    assert.equal(OPEN_METEO_AQI_DEF.trust, 'estimated');
    assert.equal(OPEN_METEO_AQI_DEF.commercialUse, 'no');
    assert.notEqual(OPEN_METEO_AQI_DEF.verification.level, 'live-probed');

    const mock = mockFetch(() => json([omPayload]));
    const { rt } = testRuntime({ fetch: mock.fetch });
    const out = await runSource(rt, createOpenMeteoAqiConnector(), query({ bbox: [-0.6, 51.3, 0.3, 51.7] }));
    assert.equal(out.records.length, 1);
    assert.equal(out.records[0]?.trust, 'estimated');
    assert.equal(out.records[0]?.locationBasis, 'approximate');
    assert.equal(out.records[0]?.meta['europeanAqi'], 42);
    assert.equal(normalizeOpenMeteoAqi(omPayload, NOW).records.length, 1);
  });

  test('AIRQUALITY layer falls back to Open-Meteo CAMS when Sensor.Community returns empty in an uncovered area', async () => {
    const sc = fakeSource(SENSOR_COMMUNITY_DEF, [], { bboxMode: 'native' });
    const om = fakeSource(OPEN_METEO_AQI_DEF, normalizeOpenMeteoAqi(omPayload, NOW).records, { bboxMode: 'native' });
    const { app } = testApp([sc, om]);
    const res = await call<WtRecord[]>(layerHandler(AIRQUALITY), app, '/api/airquality?bbox=-0.6,51.3,0.3,51.7');
    assert.equal(res.status, 200);
    assert.equal(om.calls.length, 1);
    assert.equal(res.body.data.length, 1);
    assert.equal(res.body.data[0]?.sourceId, 'open-meteo-aqi');
  });
});
