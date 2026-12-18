/**
 * Connector normalisation tests.
 *
 * Every fixture here is SYNTHETIC. It follows the field names documented by (or seen in a sample from) each
 * provider, so these tests prove WORLDTRACE's parsing and honesty rules. They prove nothing about what a live
 * provider is returning today — that is what `npm run probe` is for, run from a machine with internet access.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { SourceResult } from '../../src/core/run-source.ts';
import { ConnectorError, connectorErrorToApiCode } from '../../src/core/errors.ts';
import { bboxContains } from '../../src/core/geo.ts';
import { runSource } from '../../src/core/run-source.ts';
import { createEonetConnector, normalizeEonet } from '../../src/connectors/hazards/eonet.ts';
import { createGdacsConnector, normalizeGdacs } from '../../src/connectors/hazards/gdacs.ts';
import { createNwsConnector, normalizeNws } from '../../src/connectors/hazards/nws.ts';
import { createUsgsConnector, normalizeUsgs } from '../../src/connectors/hazards/usgs.ts';
import { createGdeltConnector, dedupeNews, normalizeGdelt } from '../../src/connectors/news/gdelt.ts';
import { createOpenMeteoConnector, describeWeatherCode, gridPoints, normalizeOpenMeteo } from '../../src/connectors/weather/open-meteo.ts';
import { NOW, headersOf, json, mockFetch, query, testRuntime, text } from '../helpers.ts';

const ms = (iso: string): number => Date.parse(iso);
const isBadResponse = (e: unknown): boolean => e instanceof ConnectorError && e.kind === 'bad_response';

/* ───────────────────────────── USGS ───────────────────────────── */

function usgsFeature(id: string, mag: number | null, status: string, coords: unknown, timeIso: string, extra: Record<string, unknown> = {}) {
  return {
    type: 'Feature',
    id,
    properties: {
      mag,
      place: `Place of ${id}`,
      time: ms(timeIso),
      updated: ms(timeIso) + 60_000,
      tz: null,
      url: `https://earthquake.usgs.gov/earthquakes/eventpage/${id}`,
      detail: `https://earthquake.usgs.gov/earthquakes/feed/v1.0/detail/${id}.geojson`,
      felt: null,
      cdi: null,
      mmi: null,
      alert: null,
      status,
      tsunami: 0,
      sig: 100,
      net: 'ak',
      code: id.slice(2),
      nst: null,
      dmin: null,
      rms: 0.4,
      gap: null,
      magType: 'ml',
      type: 'earthquake',
      title: `M ${mag} - Place of ${id}`,
      ...extra,
    },
    geometry: { type: 'Point', coordinates: coords },
  };
}

function usgsFeed(features: unknown[], generatedIso: string) {
  return {
    type: 'FeatureCollection',
    metadata: { generated: ms(generatedIso), url: 'https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/all_day.geojson', title: 'USGS All Earthquakes, Past Day', status: 200, api: '1.14.1', count: features.length },
    features,
  };
}

const USGS_FEATURES = (): unknown[] => [
  usgsFeature('ak0000test1', 4.6, 'reviewed', [-151.948, 60.341, 29.7], '2026-10-29T11:40:00Z'),
  usgsFeature('us0000test2', 2.0, 'automatic', [140.1, 35.2, 10], '2026-10-29T11:50:00Z', { tsunami: 1 }),
  usgsFeature('bad-geometry', 3.0, 'reviewed', null, '2026-10-29T11:51:00Z'),
  usgsFeature('null-island', 3.0, 'reviewed', [0, 0, 5], '2026-10-29T11:52:00Z'),
  'not-a-feature',
];

describe('USGS earthquakes', () => {
  test('normalises a feed: depth stays depth, bad items are counted, nothing is invented', () => {
    const { records, providerTimestamp, skips } = normalizeUsgs(usgsFeed(USGS_FEATURES(), '2026-10-29T11:59:30Z'), NOW);
    assert.equal(records.length, 2);
    assert.equal(providerTimestamp, '2026-10-29T11:59:30.000Z');
    assert.equal(skips.total, 3);
    assert.deepEqual(skips.reasons, { 'invalid coordinates': 2, 'malformed feature': 1 });

    const [a, b] = records;
    assert.equal(a?.id, 'usgs-earthquakes:ak0000test1');
    assert.deepEqual(a?.geometry, { type: 'Point', coordinates: [-151.948, 60.341] }, 'depth must not become altitude');
    assert.equal(a?.meta.depthKm, 29.7);
    assert.equal(a?.observedAt, '2026-10-29T11:40:00.000Z');
    assert.equal(a?.publishedAt, '2026-10-29T11:41:00.000Z');
    assert.equal(a?.locationBasis, 'reported');
    assert.equal(a?.trust, 'directly_observed');
    assert.equal(a?.confidence?.level, 'high');
    assert.equal(b?.confidence?.level, 'medium');
    assert.equal(a?.meta.tsunami, false);
    assert.equal(b?.meta.tsunami, true);
    assert.equal(a?.freshness, 'unknown', 'freshness is stamped by the runner, not guessed here');
    assert.ok(a?.transformations?.some((t) => /Depth/.test(t)));
  });

  test('a body that is not a GeoJSON feature collection is a bad_response', () => {
    assert.throws(() => normalizeUsgs({ nope: 1 }, NOW), isBadResponse);
    assert.throws(() => normalizeUsgs(null, NOW), isBadResponse);
  });

  test('end to end: requests the documented feed URL, stamps feed freshness, reports skipped items', async () => {
    const mock = mockFetch(() => json(usgsFeed(USGS_FEATURES(), '2026-10-29T11:59:30Z')));
    const { rt } = testRuntime({ fetch: mock.fetch });
    const r = await runSource(rt, createUsgsConnector(), query());
    assert.equal(mock.calls[0]?.url, 'https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/all_day.geojson');
    assert.equal(r.records.length, 2);
    assert.ok(r.records.every((x) => x.freshness === 'live' && x.freshnessBasis === 'feed'));
    assert.equal(r.report.status, 'working');
    assert.match(r.report.notes?.[0] ?? '', /3 item\(s\) skipped/);
    assert.equal(rt.health.get('usgs-earthquakes')?.lastSkipped, 3);
  });

  test('window and minmag choose the right summary feed and filter below the threshold', async () => {
    const mock = mockFetch(() => json(usgsFeed(USGS_FEATURES(), '2026-10-29T11:59:30Z')));
    const { rt } = testRuntime({ fetch: mock.fetch });
    const r = await runSource(rt, createUsgsConnector(), query({ params: { window: 'hour', minmag: '4.5' } }));
    assert.equal(mock.calls[0]?.url, 'https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/4.5_hour.geojson');
    assert.deepEqual(r.records.map((x) => x.meta['mag']), [4.6]);
  });

  test('a feed generated hours ago is reported stale even though the request succeeded', async () => {
    const mock = mockFetch(() => json(usgsFeed(USGS_FEATURES(), '2026-10-29T08:00:00Z')));
    const { rt } = testRuntime({ fetch: mock.fetch });
    const r = await runSource(rt, createUsgsConnector(), query());
    assert.equal(r.report.status, 'stale');
    assert.ok(r.records.every((x) => x.freshness === 'stale'));
    assert.match(r.report.message ?? '', /generated 4\.0 h ago/);
  });

  test('HTTP failure and captive-portal HTML are reported as unavailable with no records', async () => {
    const down = testRuntime({ fetch: mockFetch(() => json({}, { status: 503 })).fetch });
    const a = await runSource(down.rt, createUsgsConnector(), query());
    assert.equal(a.report.status, 'unavailable');
    assert.equal(a.records.length, 0);
    assert.match(a.error?.message ?? '', /earthquake\.usgs\.gov/);

    const html = testRuntime({ fetch: mockFetch(() => new Response('<html>Sign in to continue</html>', { headers: { 'content-type': 'text/html' } })).fetch });
    const b = await runSource(html.rt, createUsgsConnector(), query());
    assert.equal(b.report.status, 'unavailable');
    assert.match(b.error?.message ?? '', /HTML page/);
  });
});

/* ───────────────────────────── EONET ───────────────────────────── */

const EONET_FIXTURE = {
  title: 'EONET Events',
  description: 'synthetic fixture',
  link: 'https://eonet.gsfc.nasa.gov/api/v3/events',
  events: [
    {
      id: 'EONET_T1',
      title: 'Test Wildfire A',
      description: null,
      link: 'https://eonet.gsfc.nasa.gov/api/v3/events/EONET_T1',
      closed: null,
      categories: [{ id: 'wildfires', title: 'Wildfires' }],
      sources: [{ id: 'IRWIN', url: 'https://provider.test/irwin/1' }],
      geometry: [
        { magnitudeValue: 250, magnitudeUnit: 'acres', date: '2026-10-29T06:00:00Z', type: 'Point', coordinates: [-120.6, 38.3] },
        { magnitudeValue: 100, magnitudeUnit: 'acres', date: '2026-10-28T00:00:00Z', type: 'Point', coordinates: [-120.5, 38.2] },
      ],
    },
    {
      id: 'EONET_T2',
      title: 'Closed storm',
      closed: '2026-10-20T00:00:00Z',
      categories: [{ id: 'severeStorms', title: 'Severe Storms' }],
      sources: [],
      geometry: [{ date: '2026-10-19T00:00:00Z', type: 'Point', coordinates: [140.0, 20.0] }],
    },
    { id: 'EONET_T3', title: 'No valid geometry', categories: [], sources: [], geometry: [{ date: '2026-10-19T00:00:00Z', type: 'Point', coordinates: [999, 999] }] },
    {
      id: 'EONET_T4',
      title: 'Polygon event',
      categories: [],
      sources: [],
      geometry: [{ date: '2026-10-27T00:00:00Z', type: 'Polygon', coordinates: [[[10, 10], [11, 10], [11, 11], [10, 11], [10, 10]]] }],
    },
    { title: 'event without an id' },
  ],
};

describe('NASA EONET', () => {
  test('uses the most recent observation with valid geometry, regardless of array order', () => {
    const { records, skips } = normalizeEonet(EONET_FIXTURE, NOW);
    assert.equal(records.length, 3);
    assert.deepEqual(skips.reasons, { 'no valid geometry': 1, 'missing id or title': 1 });
    const t1 = records.find((r) => r.id === 'nasa-eonet:EONET_T1');
    assert.deepEqual(t1?.geometry, { type: 'Point', coordinates: [-120.6, 38.3] });
    assert.equal(t1?.observedAt, '2026-10-29T06:00:00.000Z');
    assert.equal(t1?.meta.magnitudeValue, 250);
    assert.equal(t1?.meta.magnitudeUnit, 'acres');
    assert.equal(t1?.meta.observationCount, 2);
    assert.equal(t1?.meta.status, 'open');
    assert.equal(t1?.meta.closedAt, null);
    assert.equal(t1?.sourceUrl, 'https://provider.test/irwin/1');
    assert.deepEqual(t1?.meta.eventCategories, [{ id: 'wildfires', title: 'Wildfires' }]);
  });

  test('closed events say so, polygons are kept, missing links stay null', () => {
    const { records } = normalizeEonet(EONET_FIXTURE, NOW);
    const t2 = records.find((r) => r.id === 'nasa-eonet:EONET_T2');
    assert.equal(t2?.meta.status, 'closed');
    assert.equal(t2?.meta.closedAt, '2026-10-20T00:00:00.000Z');
    assert.equal(t2?.sourceUrl, null);
    assert.equal(records.find((r) => r.id === 'nasa-eonet:EONET_T4')?.geometry?.type, 'Polygon');
  });

  test('rejects a body without an events array; the connector asks for open events with a fixed limit', async () => {
    assert.throws(() => normalizeEonet({ events: 'no' }, NOW), isBadResponse);
    const mock = mockFetch(() => json(EONET_FIXTURE));
    const { rt } = testRuntime({ fetch: mock.fetch });
    await runSource(rt, createEonetConnector(), query());
    await runSource(rt, createEonetConnector(), query({ params: { status: 'all', days: '30' } }));
    assert.equal(mock.calls[0]?.url, 'https://eonet.gsfc.nasa.gov/api/v3/events?status=open&limit=500');
    assert.equal(mock.calls[1]?.url, 'https://eonet.gsfc.nasa.gov/api/v3/events?status=all&limit=500&days=30');
  });
});

/* ───────────────────────────── NWS ───────────────────────────── */

const NWS_FIXTURE = {
  type: 'FeatureCollection',
  title: 'current watches, warnings, and advisories',
  updated: '2026-10-29T11:58:00+00:00',
  features: [
    {
      id: 'https://api.weather.gov/alerts/urn:oid:test1',
      type: 'Feature',
      geometry: { type: 'Polygon', coordinates: [[[-97.5, 35.0], [-97.0, 35.0], [-97.0, 35.5], [-97.5, 35.5], [-97.5, 35.0]]] },
      properties: {
        id: 'urn:oid:test1',
        areaDesc: 'Cleveland; Oklahoma',
        sent: '2026-10-29T06:30:00-05:00',
        effective: '2026-10-29T06:30:00-05:00',
        onset: '2026-10-29T06:30:00-05:00',
        expires: '2026-10-29T07:30:00-05:00',
        ends: null,
        status: 'Actual',
        messageType: 'Alert',
        severity: 'Severe',
        certainty: 'Observed',
        urgency: 'Immediate',
        event: 'Tornado Warning',
        senderName: 'NWS Norman OK',
        headline: 'Tornado Warning issued October 29 at 6:30AM CDT',
        description: 'TORNADO WARNING <b>for</b> Cleveland County.',
        instruction: 'Take cover now.',
        response: 'Shelter',
      },
    },
    {
      id: 'https://api.weather.gov/alerts/urn:oid:test2',
      type: 'Feature',
      geometry: null,
      properties: { id: 'urn:oid:test2', areaDesc: 'Some zones', sent: '2026-10-29T05:00:00-05:00', event: 'Flood Watch', severity: 'Moderate', status: 'Actual' },
    },
    'junk',
  ],
};

describe('NWS alerts', () => {
  test('polygon alerts are mappable, zone-based alerts are kept but have no geometry', () => {
    const { records, providerTimestamp, skips } = normalizeNws(NWS_FIXTURE, NOW);
    assert.equal(records.length, 2);
    assert.equal(providerTimestamp, '2026-10-29T11:58:00.000Z');
    assert.deepEqual(skips.reasons, { 'malformed feature': 1 });

    const [a, b] = records;
    assert.equal(a?.geometry?.type, 'Polygon');
    assert.equal(a?.meta.hasGeometry, true);
    assert.equal(a?.locationBasis, 'reported');
    assert.equal(a?.title, 'Tornado Warning issued October 29 at 6:30AM CDT');
    assert.equal(a?.observedAt, '2026-10-29T11:30:00.000Z');
    assert.ok(!(a?.summary ?? '').includes('<b>'), 'HTML must be stripped from alert text');
    assert.equal(a?.meta.severity, 'Severe');
    assert.equal(a?.meta.issuer, 'US National Weather Service');

    assert.equal(b?.geometry, null);
    assert.equal(b?.locationBasis, 'none');
    assert.equal(b?.meta.hasGeometry, false);
    assert.match(b?.title ?? '', /^Flood Watch/);
    assert.match(b?.title ?? '', /Some zones/);
  });

  test('end to end: severe/extreme actual alerts, geo+json, an identifying User-Agent, and a note about zone-based alerts', async () => {
    const mock = mockFetch(() => json(NWS_FIXTURE));
    const { rt } = testRuntime({ fetch: mock.fetch, env: { WORLDTRACE_USER_AGENT: 'WORLDTRACE-test/1.0 (+https://example.test)' } });
    const r = await runSource(rt, createNwsConnector(), query());
    assert.equal(mock.calls[0]?.url, 'https://api.weather.gov/alerts/active?status=actual&severity=Severe%2CExtreme');
    assert.equal(headersOf(mock.calls[0])['accept'], 'application/geo+json');
    assert.equal(headersOf(mock.calls[0])['user-agent'], 'WORLDTRACE-test/1.0 (+https://example.test)');
    assert.ok(r.report.notes?.some((n) => /1 of 2 alert\(s\) are zone-based/.test(n)));
    assert.ok(r.records.every((x) => x.freshnessBasis === 'feed'));
  });
});

/* ───────────────────────────── GDELT ───────────────────────────── */

const GDELT_FIXTURE = {
  articles: [
    { url: 'https://news-a.example/story-1', title: 'Magnitude 6.1 earthquake strikes off coast of Testland', seendate: '20261029T101500Z', socialimage: 'https://news-a.example/img1.jpg', domain: 'news-a.example', language: 'English', sourcecountry: 'United States' },
    { url: 'https://news-b.example/world/quake', title: 'Magnitude 6.1 earthquake strikes off coast of Testland - News B', seendate: '20261029T100500Z', domain: 'news-b.example', language: 'English', sourcecountry: 'India' },
    { url: 'https://news-c.example/x', title: 'Flood', seendate: '20261029T090000Z', domain: 'news-c.example', language: 'English', sourcecountry: 'Kenya' },
    { title: 'Article without a URL', seendate: '20261029T090000Z' },
    { url: 'ftp://bad.example/x', title: 'Not an http URL' },
  ],
};

describe('GDELT news', () => {
  test('folds syndicated copies of a headline, keeps the earliest, and never invents a location', () => {
    const { records, skips } = normalizeGdelt(GDELT_FIXTURE, NOW, 'q');
    assert.equal(records.length, 2);
    assert.equal(skips.total, 2);
    const first = records[0];
    assert.equal(first?.meta.domain, 'news-b.example', 'the earliest-seen copy represents the group');
    assert.equal(first?.meta.duplicates, 1);
    assert.deepEqual(first?.meta.alsoReportedBy, ['news-a.example']);
    assert.equal(first?.publishedAt, '2026-10-29T10:05:00.000Z');
    assert.equal(first?.geometry, null);
    assert.equal(first?.locationBasis, 'none');
    assert.equal(first?.meta.publisherCountry, 'India', 'kept as publisher information only');
    assert.equal(records[1]?.meta.duplicates, 0, 'short titles are never merged');
    assert.ok(first?.transformations?.some((t) => /seendate/.test(t)));
  });

  test('dedupeNews leaves distinct headlines alone', () => {
    const { records } = normalizeGdelt(
      { articles: [
        { url: 'https://a.example/1', title: 'Wildfire spreads across northern hills overnight', seendate: '20261029T100000Z', domain: 'a.example' },
        { url: 'https://b.example/2', title: 'Cyclone warning issued for eastern coastline today', seendate: '20261029T100000Z', domain: 'b.example' },
      ] },
      NOW,
      'q',
    );
    assert.equal(dedupeNews(records).length, 2);
  });

  test('an empty body is "no articles", not an error; a plain-text error page with HTTP 200 is a bad response', async () => {
    const empty = testRuntime({ fetch: mockFetch(() => text('')).fetch });
    const a = await runSource(empty.rt, createGdeltConnector(), query());
    assert.equal(a.report.status, 'working');
    assert.equal(a.records.length, 0);

    const bad = testRuntime({ fetch: mockFetch(() => text('Your query was too short or too long.')).fetch });
    const b = await runSource(bad.rt, createGdeltConnector(), query());
    assert.equal(b.report.status, 'unavailable');
    assert.equal(b.error?.code, connectorErrorToApiCode('bad_response'));
  });

  test('asks the DOC API for an article list in JSON, newest first', async () => {
    const mock = mockFetch(() => json(GDELT_FIXTURE));
    const { rt } = testRuntime({ fetch: mock.fetch });
    await runSource(rt, createGdeltConnector(), query({ params: { timespan: '6h' } }));
    const url = mock.calls[0]?.url ?? '';
    assert.ok(url.startsWith('https://api.gdeltproject.org/api/v2/doc/doc?query='));
    for (const part of ['mode=artlist', 'format=json', 'sort=datedesc', 'timespan=6h', 'maxrecords=100']) assert.ok(url.includes(part), part);
  });
});

/* ───────────────────────────── Open-Meteo ───────────────────────────── */

const omItem = (lat: number, lon: number, time: string, code: number, temp: number) => ({
  latitude: lat,
  longitude: lon,
  elevation: 6,
  generationtime_ms: 0.05,
  utc_offset_seconds: 0,
  timezone: 'GMT',
  current: {
    time,
    interval: 900,
    temperature_2m: temp,
    relative_humidity_2m: 80,
    apparent_temperature: temp + 2,
    precipitation: 0.2,
    weather_code: code,
    cloud_cover: 75,
    pressure_msl: 1008.1,
    wind_speed_10m: 12.5,
    wind_direction_10m: 200,
    wind_gusts_10m: 25.4,
  },
});

describe('Open-Meteo', () => {
  test('normalises single and multi-location responses and labels them as model estimates', () => {
    const multi = normalizeOpenMeteo([omItem(13.08, 80.27, '2026-10-29T11:45', 61, 24.5), omItem(12.97, 77.59, '2026-10-29T11:45', 3, 22), { latitude: 1, longitude: 1 }], NOW);
    assert.equal(multi.records.length, 2);
    assert.deepEqual(multi.skips.reasons, { 'malformed location': 1 });
    const a = multi.records[0];
    assert.equal(a?.title, 'Slight rain · 24.5 °C');
    assert.equal(a?.observedAt, '2026-10-29T11:45:00.000Z');
    assert.equal(a?.trust, 'estimated');
    assert.equal(a?.locationBasis, 'approximate');
    assert.equal(a?.meta.windSpeedKmh, 12.5);
    assert.equal(a?.meta.conditions, 'Slight rain');
    assert.equal(a?.id, 'open-meteo:13.08_80.27');
    assert.equal(normalizeOpenMeteo(omItem(13.08, 80.27, '2026-10-29T11:45', 0, 30), NOW).records.length, 1);
  });

  test('weather codes are translated without inventing anything for unknown codes', () => {
    assert.equal(describeWeatherCode(61), 'Slight rain');
    assert.equal(describeWeatherCode(null), null);
    assert.equal(describeWeatherCode(123), 'WMO weather code 123');
  });

  test('gridPoints covers the box, including across the antimeridian', () => {
    const plain = gridPoints([76, 12, 80, 16], 4);
    assert.equal(plain.length, 16);
    assert.ok(plain.every((p) => bboxContains([76, 12, 80, 16], p.lon, p.lat)));
    const across = gridPoints([170, -10, -170, 10], 4);
    assert.equal(across.length, 16);
    assert.ok(across.every((p) => bboxContains([170, -10, -170, 10], p.lon, p.lat)));
  });

  const gridHandler = (call: { url: string }): Response => {
    const u = new URL(call.url);
    const lats = (u.searchParams.get('latitude') ?? '').split(',').map(Number);
    const lons = (u.searchParams.get('longitude') ?? '').split(',').map(Number);
    return json(lats.map((lat, i) => omItem(lat, lons[i] ?? 0, '2026-10-29T11:45', 61, 24.5)));
  };

  test('a viewport becomes one request for a 4×4 grid; records are current by their own observation time', async () => {
    const mock = mockFetch(gridHandler);
    const { rt } = testRuntime({ fetch: mock.fetch });
    const r = await runSource(rt, createOpenMeteoConnector(), query({ bbox: [76, 12, 80, 16] }));
    assert.equal(mock.calls.length, 1);
    const u = new URL(mock.calls[0]?.url ?? '');
    assert.equal(u.searchParams.get('timezone'), 'UTC');
    assert.ok((u.searchParams.get('current') ?? '').includes('temperature_2m'));
    assert.equal(r.records.length, 16);
    assert.ok(r.records.every((x) => x.freshness === 'live' && x.freshnessBasis === 'observed'));
  });

  test('a single point request, and a paid key switches host without leaking the key', async () => {
    const single = mockFetch(() => json(omItem(13.0827, 80.2707, '2026-10-29T11:45', 61, 24.5)));
    const a = testRuntime({ fetch: single.fetch });
    const r = await runSource(a.rt, createOpenMeteoConnector(), query({ params: { lat: '13.0827', lon: '80.2707' } }));
    assert.ok((single.calls[0]?.url ?? '').includes('latitude=13.0827&longitude=80.2707'));
    assert.equal(r.records.length, 1);

    const keyed = mockFetch(gridHandler);
    const b = testRuntime({ fetch: keyed.fetch, env: { OPEN_METEO_API_KEY: 'omkey-123456' } });
    const rk: SourceResult = await runSource(b.rt, createOpenMeteoConnector(), query({ bbox: [76, 12, 80, 16] }));
    assert.ok((keyed.calls[0]?.url ?? '').startsWith('https://customer-api.open-meteo.com/v1/forecast?'));
    assert.ok((keyed.calls[0]?.url ?? '').includes('apikey=omkey-123456'));
    assert.ok(!JSON.stringify({ rk, health: b.rt.health.all() }).includes('omkey-123456'));
  });

  test('a request with neither bbox nor point is rejected without touching the provider or its health', async () => {
    const mock = mockFetch(() => json({}));
    const { rt } = testRuntime({ fetch: mock.fetch });
    const r = await runSource(rt, createOpenMeteoConnector(), query());
    assert.equal(mock.calls.length, 0);
    assert.equal(r.error?.code, connectorErrorToApiCode('invalid_request'));
    assert.equal(rt.backoff.failures('open-meteo'), 0);
  });
});

/* ───────────────────────────── GDACS ───────────────────────────── */

const gdacsEvent = (type: string, id: unknown, geometry: unknown, over: Record<string, unknown> = {}) => ({
  type: 'Feature',
  geometry,
  properties: {
    eventtype: type,
    eventid: id,
    episodeid: 1,
    name: `${type} test event ${String(id)}`,
    description: `Synthetic ${type} event`,
    alertlevel: 'Green',
    alertscore: 1,
    country: 'Testland',
    iso3: 'TST',
    fromdate: '2026-10-29T08:00:00',
    todate: '2026-10-29T09:00:00',
    datemodified: '2026-10-29T09:30:00',
    iscurrent: 'true',
    severitydata: { severity: 5.1, severitytext: 'Magnitude 5.1M, Depth:10km', severityunit: 'M' },
    url: {
      report: `https://www.gdacs.org/report.aspx?eventtype=${type}&eventid=${String(id)}`,
      details: `https://www.gdacs.org/gdacsapi/api/events/geteventdata?eventtype=${type}&eventid=${String(id)}`,
    },
    ...over,
  },
});

const GDACS_FIXTURE = {
  type: 'FeatureCollection',
  features: [
    gdacsEvent('EQ', 1000001, { type: 'Point', coordinates: [140.5, 36.2] }),
    gdacsEvent('TC', '1000002', { type: 'Point', coordinates: [-60.1, 15.2] }, { alertlevel: 'Red', alertscore: 3 }),
    gdacsEvent('FL', 1000003, { type: 'Point', coordinates: [80.2, 13.1] }, { alertlevel: 'Orange', alertscore: 2 }),
    gdacsEvent('VO', 1000004, null),
    { type: 'Feature', geometry: { type: 'Point', coordinates: [1, 2] }, properties: { name: 'no type or id' } },
  ],
};

describe('GDACS', () => {
  test('accepts numeric or string event ids, interprets zone-less dates as UTC, and skips unusable items', () => {
    const { records, skips } = normalizeGdacs(GDACS_FIXTURE, NOW);
    assert.equal(records.length, 3);
    assert.deepEqual(skips.reasons, { 'invalid coordinates': 1, 'missing event type or id': 1 });
    const eq = records.find((r) => r.id === 'gdacs:EQ-1000001');
    assert.ok(eq, 'numeric event ids must not be dropped');
    assert.equal(eq?.meta.eventTypeName, 'Earthquake');
    assert.equal(eq?.meta.alertLevel, 'Green');
    assert.equal(eq?.meta.fromDate, '2026-10-29T08:00:00.000Z');
    assert.equal(eq?.meta.isCurrent, true, 'GDACS sends "true" as a string');
    assert.equal(eq?.observedAt, '2026-10-29T08:00:00.000Z');
    assert.equal(eq?.publishedAt, '2026-10-29T09:30:00.000Z');
    assert.equal(eq?.sourceUrl, 'https://www.gdacs.org/report.aspx?eventtype=EQ&eventid=1000001');
    assert.equal(eq?.confidence?.level, 'medium');
    assert.equal(eq?.trust, 'provider_reported');
    assert.ok(records.some((r) => r.id === 'gdacs:TC-1000002'));
  });

  test('the alertlevel filter keeps only the requested levels', async () => {
    const mock = mockFetch(() => json(GDACS_FIXTURE));
    const { rt } = testRuntime({ fetch: mock.fetch });
    const r = await runSource(rt, createGdacsConnector(), query({ params: { alertlevel: 'Orange,Red' } }));
    assert.deepEqual(r.records.map((x) => x.meta['alertLevel']).sort(), ['Orange', 'Red']);
    assert.equal(mock.calls[0]?.url, 'https://www.gdacs.org/gdacsapi/api/Events/geteventlist/events4app');
  });
});
