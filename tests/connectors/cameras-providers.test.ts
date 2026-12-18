/**
 * Camera connector tests. Every fixture is SYNTHETIC: it follows the field names documented by (or recalled
 * for) each provider, so these tests prove WORLDTRACE's parsing and honesty rules, not what a live provider
 * returns today. `npm run probe` is the live check, run from a machine with internet access.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { BBox } from '../../src/core/types.ts';
import type { FetchLike } from '../../src/core/http.ts';
import type { MockCall } from '../helpers.ts';
import { ConnectorError } from '../../src/core/errors.ts';
import { splitBbox } from '../../src/core/geo.ts';
import { SkipCounter } from '../../src/core/record.ts';
import { CALTRANS_DEF, caltransUrl, createCaltransConnector, normalizeCaltransDistrict } from '../../src/connectors/cameras/caltrans.ts';
import { DATAGOVSG_DEF, createDataGovSgConnector, normalizeDataGovSg } from '../../src/connectors/cameras/datagovsg.ts';
import { DIGITRAFFIC_CAMS_DEF, createDigitrafficCamerasConnector, normalizeDigitraffic } from '../../src/connectors/cameras/digitraffic.ts';
import { LTA_DEF, createLtaConnector } from '../../src/connectors/cameras/lta.ts';
import { NY511_DEF, createNy511Connector, normalizeNy511 } from '../../src/connectors/cameras/ny511.ts';
import { TFL_DEF, createTflConnector, normalizeTfl } from '../../src/connectors/cameras/tfl.ts';
import { WINDY_DEF, createWindyConnector, normalizeWindyWebcam, windyBboxParam, windyPlan } from '../../src/connectors/cameras/windy.ts';
import { YOUTUBE_DEF, createYoutubeConnector, normalizeYoutubeVideos, pacificDay, secondsUntilPacificMidnight } from '../../src/connectors/cameras/youtube.ts';
import { NOW, NOW_MS, headersOf, json, mockFetch, query, testRuntime } from '../helpers.ts';

type Rec = Record<string, unknown>;
const ctxOf = (env: Record<string, string>, fetch: FetchLike) => testRuntime({ env, fetch }).rt.ctx();
const header = (call: MockCall | undefined, name: string): string | undefined =>
  Object.entries(headersOf(call)).find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1];
const urlOf = (call: MockCall | undefined): URL => new URL(call?.url ?? 'about:blank');
const isKind = (kind: string) => (e: unknown): boolean => e instanceof ConnectorError && e.kind === kind;

/* ───────────────────────── Digitraffic ───────────────────────── */

const DT_STATIONS = {
  type: 'FeatureCollection',
  dataUpdatedTime: '2026-10-29T11:57:00Z',
  features: [
    {
      type: 'Feature',
      id: 'C00450',
      geometry: { type: 'Point', coordinates: [24.9, 60.2, 0] },
      properties: {
        id: 'C00450',
        name: 'vt1_Espoo',
        collectionStatus: 'GATHERING',
        state: 'OK',
        presets: [
          { id: 'C0045001', inCollection: true, presentationName: 'Towards Helsinki' },
          { id: 'C0045002', inCollection: false },
        ],
      },
    },
    {
      type: 'Feature',
      id: 'C00999',
      geometry: { type: 'Point', coordinates: [25.0, 61.0] },
      properties: { id: 'C00999', name: 'Removed station', collectionStatus: 'REMOVED_TEMPORARILY', presets: [{ id: 'C0099901', inCollection: true }] },
    },
    { type: 'Feature', id: 'C00777', geometry: null, properties: { id: 'C00777', name: 'No geometry', presets: [{ id: 'C0077701' }] } },
    { type: 'Feature', id: 'C00888', geometry: { type: 'Point', coordinates: [25, 61] }, properties: { id: 'C00888', name: 'No presets', presets: [] } },
    'junk',
  ],
};
const DT_DATA = { dataUpdatedTime: '2026-10-29T11:58:00Z', stations: [{ id: 'C00450', presets: [{ id: 'C0045001', measuredTime: '2026-10-29T11:50:00Z' }] }] };

describe('Digitraffic road weather cameras', () => {
  test('presets become snapshot records; image time comes only from the data join; removed ones are unavailable', () => {
    const { records, providerTimestamp, skips, withImageTime } = normalizeDigitraffic(DT_STATIONS, DT_DATA, NOW);
    assert.equal(records.length, 3);
    assert.equal(providerTimestamp, '2026-10-29T11:58:00.000Z');
    assert.equal(withImageTime, 1);
    assert.deepEqual(skips.reasons, { 'invalid coordinates': 1, 'station without presets': 1, 'malformed feature': 1 });

    const byId = new Map(records.map((r) => [r.id, r]));
    const a = byId.get('digitraffic-weathercam:C0045001');
    assert.equal(a?.meta.mediaType, 'snapshot');
    assert.equal(a?.meta.snapshotUrl, 'https://weathercam.digitraffic.fi/C0045001.jpg');
    assert.equal(a?.meta.thumbnailUrl, 'https://weathercam.digitraffic.fi/C0045001.jpg?thumbnail=true');
    assert.equal(a?.meta.snapshotRefreshSec, 600);
    assert.equal(a?.observedAt, '2026-10-29T11:50:00.000Z');
    assert.equal(a?.title, 'vt1_Espoo · Towards Helsinki');
    assert.deepEqual(a?.geometry, { type: 'Point', coordinates: [24.9, 60.2] });

    const b = byId.get('digitraffic-weathercam:C0045002');
    assert.equal(b?.meta.mediaType, 'unavailable', 'a preset the provider says is not collected');
    assert.equal(b?.meta.inService, false);
    assert.equal(b?.observedAt, null);
    assert.equal(b?.title, 'vt1_Espoo · view 2');
    assert.equal(byId.get('digitraffic-weathercam:C0099901')?.meta.mediaType, 'unavailable', 'a removed station');
    for (const r of records) assert.notEqual(r.meta.mediaType, 'live_video', 'still images are never live video');
  });

  test('fetch joins the two documented endpoints and identifies itself', async () => {
    const { fetch, calls } = mockFetch((c) => (c.url.endsWith('/stations') ? json(DT_STATIONS) : json(DT_DATA)));
    const out = await createDigitrafficCamerasConnector().fetch(ctxOf({}, fetch), query());
    assert.equal(out.records.length, 3);
    assert.equal(out.records[0]?.observedAt, '2026-10-29T11:50:00.000Z');
    assert.ok(out.notes?.some((n) => /1 of 3 cameras have a provider-supplied image time/.test(n)));
    const stationsCall = calls.find((c) => c.url === 'https://tie.digitraffic.fi/api/weathercam/v1/stations');
    assert.ok(stationsCall);
    assert.ok(calls.some((c) => c.url === 'https://tie.digitraffic.fi/api/weathercam/v1/stations/data'));
    assert.equal(header(stationsCall, 'Digitraffic-User'), 'WORLDTRACE');
  });

  test('a failing /stations/data call does not hide the cameras, and the loss of image times is stated', async () => {
    const { fetch } = mockFetch((c) => (c.url.endsWith('/stations') ? json(DT_STATIONS) : new Response('boom', { status: 500 })));
    const out = await createDigitrafficCamerasConnector().fetch(ctxOf({}, fetch), query());
    assert.equal(out.records.length, 3);
    assert.ok(out.records.every((r) => r.observedAt === null), 'no time is invented');
    assert.ok(out.notes?.some((n) => /stations\/data failed/.test(n)));
  });

  test('a response that is not a feature collection is a bad response, not an empty success', async () => {
    const { fetch } = mockFetch(() => json({ hello: 'world' }));
    await assert.rejects(createDigitrafficCamerasConnector().fetch(ctxOf({}, fetch), query()), isKind('bad_response'));
  });
});

/* ───────────────────────── Windy ───────────────────────── */

const WINDY_ENV = { WINDY_WEBCAMS_API_KEY: 'WINDYSECRET123' };
const WINDY_EXPIRES = '2026-10-29T12:10:00.000Z';
const windyCam = (id: number, lat: number, lon: number, over: Rec = {}): Rec => ({
  webcamId: id,
  status: 'active',
  title: `Cam ${id}`,
  viewCount: 10,
  lastUpdatedOn: '2026-10-29T11:30:00Z',
  images: {
    current: {
      icon: `https://imgproxy.example.org/${id}/icon.jpg?t=tok`,
      thumbnail: `https://imgproxy.example.org/${id}/thumb.jpg?t=tok`,
      preview: `https://imgproxy.example.org/${id}/preview.jpg?t=tok`,
    },
    sizes: {},
  },
  location: { latitude: lat, longitude: lon, city: 'Zermatt', region: 'Valais', region_code: 'CH.VS', country: 'Switzerland', country_code: 'CH', continent: 'Europe', continent_code: 'EU' },
  player: { live: `https://webcams.example.org/embed/${id}/live`, day: `https://webcams.example.org/embed/${id}/day` },
  urls: { detail: `https://www.example.org/webcams/${id}`, edit: 'https://www.example.org/edit' },
  ...over,
});

describe('Windy Webcams v3', () => {
  test('bbox is sent as north latitude, east longitude, south latitude, west longitude', () => {
    assert.equal(windyBboxParam([5, 45, 8, 47]), '47,8,45,5');
    assert.equal(windyBboxParam([-10.123456789, 40, 5, 50]), '50,5,40,-10.12346');
    assert.equal(windyPlan('Professional'), 'professional');
    assert.equal(windyPlan(undefined), 'free');
  });

  test('a webcam with a still image is a snapshot; the embed is kept but never promoted to live video', () => {
    const skips = new SkipCounter();
    const rec = normalizeWindyWebcam(windyCam(1001, 46.02, 7.75), NOW, WINDY_EXPIRES, skips);
    assert.equal(rec?.id, 'windy-webcams:1001');
    assert.equal(rec?.meta.mediaType, 'snapshot');
    assert.equal(rec?.meta.snapshotUrl, 'https://imgproxy.example.org/1001/preview.jpg?t=tok');
    assert.equal(rec?.meta.thumbnailUrl, 'https://imgproxy.example.org/1001/thumb.jpg?t=tok');
    assert.equal(rec?.meta.embedUrl, 'https://webcams.example.org/embed/1001/live');
    assert.equal(rec?.meta.clipUrl, 'https://webcams.example.org/embed/1001/day');
    assert.equal(rec?.meta.viewerUrl, 'https://www.example.org/webcams/1001');
    assert.equal(rec?.sourceUrl, 'https://www.example.org/webcams/1001');
    assert.equal(rec?.meta.streamUrl, null);
    assert.equal(rec?.meta.snapshotExpiresAt, WINDY_EXPIRES);
    assert.equal(rec?.publishedAt, '2026-10-29T11:30:00.000Z');
    assert.equal(rec?.observedAt, null, 'lastUpdatedOn is not claimed to be the image time');
    assert.equal(rec?.meta.country, 'CH');
    assert.equal(rec?.meta.locationName, 'Zermatt, Valais, Switzerland');
    assert.ok(rec?.meta.playbackNotes.some((n) => /embed/.test(n)));
    assert.equal(skips.total, 0);
  });

  test('only an HLS player URL makes a Windy webcam live video; inactive webcams are unavailable', () => {
    const skips = new SkipCounter();
    const hls = normalizeWindyWebcam(windyCam(1002, 46, 7.5, { player: { live: 'https://stream.example.org/x/playlist.m3u8' } }), NOW, WINDY_EXPIRES, skips);
    assert.equal(hls?.meta.mediaType, 'live_video');
    assert.equal(hls?.meta.streamKind, 'hls');
    assert.equal(hls?.meta.embedUrl, null);
    const off = normalizeWindyWebcam(windyCam(1003, 46, 7.5, { status: 'inactive' }), NOW, WINDY_EXPIRES, skips);
    assert.equal(off?.meta.mediaType, 'unavailable');
    assert.equal(off?.meta.inService, false);
  });

  test('an unsafe image link is dropped, and the record then falls back to the embed', () => {
    const rec = normalizeWindyWebcam(windyCam(1004, 46, 7.5, { images: { current: { preview: 'http://127.0.0.1/x.jpg' } } }), NOW, WINDY_EXPIRES, new SkipCounter());
    assert.equal(rec?.meta.snapshotUrl, null);
    assert.equal(rec?.meta.snapshotExpiresAt, null);
    assert.equal(rec?.meta.mediaType, 'external_viewer');
    assert.ok(rec?.transformations?.some((t) => /still image.*safety check/.test(t)));
  });

  test('malformed webcams, missing ids and unusable coordinates are counted, not shown', () => {
    const skips = new SkipCounter();
    assert.equal(normalizeWindyWebcam('x', NOW, WINDY_EXPIRES, skips), null);
    assert.equal(normalizeWindyWebcam({ title: 'no id' }, NOW, WINDY_EXPIRES, skips), null);
    assert.equal(normalizeWindyWebcam(windyCam(1, 0, 0), NOW, WINDY_EXPIRES, skips), null);
    assert.deepEqual(skips.reasons, { 'malformed webcam': 1, 'missing webcamId': 1, 'invalid coordinates': 1 });
  });

  test('requests use the documented bbox order and header, drop out-of-area results and never expose the key', async () => {
    const { fetch, calls } = mockFetch(() => json({ total: 2, webcams: [windyCam(1, 46, 7), windyCam(2, 10, 50)] }));
    const out = await createWindyConnector().fetch(ctxOf(WINDY_ENV, fetch), query({ bbox: [5, 45, 8, 47] }));
    assert.equal(calls.length, 1);
    const u = urlOf(calls[0]);
    assert.equal(u.origin + u.pathname, 'https://api.windy.com/webcams/api/v3/webcams');
    assert.equal(u.searchParams.get('bbox'), '47,8,45,5');
    assert.equal(u.searchParams.get('limit'), '50');
    assert.equal(u.searchParams.get('include'), 'images,location,player,urls');
    assert.equal(header(calls[0], 'x-windy-api-key'), 'WINDYSECRET123');
    assert.ok(!calls[0]?.url.includes('WINDYSECRET123'), 'the key travels in a header only');
    assert.equal(out.records.length, 1);
    assert.equal(out.skipped, 1);
    assert.ok(out.notes?.some((n) => /outside the requested area/.test(n)));
    assert.ok(!JSON.stringify(out).includes('WINDYSECRET123'));
  });

  test('it pages at most twice and says how many webcams were left out', async () => {
    const page = (from: number): Rec[] => Array.from({ length: 50 }, (_, i) => windyCam(from + i, 46 + (i % 5) * 0.1, 6 + (i % 10) * 0.1));
    const { fetch, calls } = mockFetch((_c, n) => json({ total: 120, webcams: page(n === 1 ? 1 : 51) }));
    const out = await createWindyConnector().fetch(ctxOf(WINDY_ENV, fetch), query({ bbox: [5, 45, 8, 47] }));
    assert.equal(calls.length, 2);
    assert.equal(urlOf(calls[1]).searchParams.get('offset'), '50');
    assert.equal(out.records.length, 100);
    assert.ok(out.notes?.some((n) => /100 most popular of 120/.test(n)));
  });

  test('a box that crosses the antimeridian is requested as two boxes', async () => {
    const bbox: BBox = [170, -10, -170, 10];
    const { fetch, calls } = mockFetch((_c, n) => json({ total: 1, webcams: [n === 1 ? windyCam(1, 0.5, 175) : windyCam(2, 0.5, -175)] }));
    const out = await createWindyConnector().fetch(ctxOf(WINDY_ENV, fetch), query({ bbox }));
    assert.equal(calls.length, 2);
    assert.deepEqual(calls.map((c) => urlOf(c).searchParams.get('bbox')).sort(), splitBbox(bbox).map(windyBboxParam).sort());
    assert.equal(out.records.length, 2);
  });

  test('image-token lifetime follows the plan: 10 minutes free, 24 hours professional', async () => {
    const { fetch } = mockFetch(() => json({ total: 1, webcams: [windyCam(1, 46, 7)] }));
    const free = await createWindyConnector().fetch(ctxOf(WINDY_ENV, fetch), query({ bbox: [5, 45, 8, 47] }));
    assert.equal((free.records[0]?.meta as { snapshotExpiresAt: string }).snapshotExpiresAt, '2026-10-29T12:10:00.000Z');
    const pro = await createWindyConnector().fetch(ctxOf({ ...WINDY_ENV, WINDY_WEBCAMS_PLAN: 'professional' }, fetch), query({ bbox: [5, 45, 8, 47] }));
    assert.equal((pro.records[0]?.meta as { snapshotExpiresAt: string }).snapshotExpiresAt, '2026-10-30T12:00:00.000Z');
  });

  test('missing key, missing bbox and rejected keys are reported precisely', async () => {
    const { fetch, calls } = mockFetch(() => new Response('{}', { status: 401 }));
    await assert.rejects(createWindyConnector().fetch(ctxOf({}, fetch), query({ bbox: [5, 45, 8, 47] })), isKind('not_configured'));
    await assert.rejects(createWindyConnector().fetch(ctxOf(WINDY_ENV, fetch), query()), isKind('invalid_request'));
    assert.equal(calls.length, 0, 'neither mistake reaches the provider');
    await assert.rejects(createWindyConnector().fetch(ctxOf(WINDY_ENV, fetch), query({ bbox: [5, 45, 8, 47] })), isKind('auth'));
  });

  test('lookup re-reads one webcam for a fresh image link', async () => {
    const { fetch, calls } = mockFetch(() => json(windyCam(1234, 46, 7)));
    const rec = await createWindyConnector().lookup?.(ctxOf(WINDY_ENV, fetch), '1234');
    assert.equal(rec?.id, 'windy-webcams:1234');
    assert.equal(urlOf(calls[0]).pathname, '/webcams/api/v3/webcams/1234');
    await assert.rejects(createWindyConnector().lookup?.(ctxOf(WINDY_ENV, fetch), '../etc') as Promise<unknown>, isKind('invalid_request'));
  });
});

/* ───────────────────────── 511NY ───────────────────────── */

const NY_ROWS = (): unknown[] => [
  { ID: '101', Name: 'I-87 at Exit 4', RoadwayName: 'I-87', DirectionOfTravel: 'Northbound', Latitude: 42.65, Longitude: -73.76, Url: 'https://511ny.example.org/map/Cctv/101', VideoUrl: 'https://video.example.org/live/101/playlist.m3u8', Disabled: false, Blocked: false },
  { Id: '102', Source: 'NYSDOT', Roadway: 'I-90', Direction: 'Westbound', Name: 'I-90 W', Latitude: '42.7', Longitude: '-73.8', Url: 'https://511ny.example.org/map/Cctv/102', VideoUrl: null, Disabled: true, Blocked: false },
  { Id: '103', Name: 'Viewer only', Latitude: 43, Longitude: -74, Url: null, VideoUrl: 'https://511ny.example.org/video/103', Disabled: false, Blocked: false },
  { Id: '104', Name: 'Blocked', Latitude: 43, Longitude: -74, Url: 'https://511ny.example.org/map/Cctv/104', VideoUrl: null, Disabled: false, Blocked: true },
  { Name: 'no id', Latitude: 43, Longitude: -74 },
  { Id: '105', Name: 'Null island', Latitude: 0, Longitude: 0, Url: 'https://511ny.example.org/x' },
  'junk',
];

describe('511NY cameras', () => {
  test('both field spellings are read; only an HLS VideoUrl is a stream; disabled or blocked cameras are unavailable', () => {
    const { records, skips } = normalizeNy511(NY_ROWS(), NOW);
    assert.equal(records.length, 4);
    assert.deepEqual(skips.reasons, { 'missing id': 1, 'invalid coordinates': 1, 'malformed camera': 1 });
    const by = new Map(records.map((r) => [r.id, r]));

    const a = by.get('511ny-cameras:101');
    assert.equal(a?.meta.mediaType, 'live_video');
    assert.equal(a?.meta.streamKind, 'hls');
    assert.equal(a?.meta.snapshotUrl, 'https://511ny.example.org/map/Cctv/101');
    assert.equal(a?.meta.road, 'I-87');
    assert.equal(a?.meta.direction, 'Northbound');
    assert.equal(a?.summary, 'I-87 · Northbound');
    assert.equal(a?.observedAt, null);

    const b = by.get('511ny-cameras:102');
    assert.equal(b?.meta.mediaType, 'unavailable');
    assert.equal(b?.meta.operator, 'NYSDOT');
    assert.equal(b?.meta.road, 'I-90');
    assert.deepEqual(b?.geometry, { type: 'Point', coordinates: [-73.8, 42.7] }, 'numeric strings are accepted as coordinates');

    const c = by.get('511ny-cameras:103');
    assert.equal(c?.meta.mediaType, 'external_viewer', 'a non-HLS VideoUrl is only a link');
    assert.equal(c?.meta.streamUrl, null);
    assert.equal(c?.sourceUrl, 'https://511ny.example.org/video/103');
    assert.equal(by.get('511ny-cameras:104')?.meta.mediaType, 'unavailable');
  });

  test('anything but an array is a bad response', () => {
    assert.throws(() => normalizeNy511({ error: 'nope' }, NOW), isKind('bad_response'));
  });

  test('the key goes in the query string (as the platform documents), the alias works, and the key never appears in errors', async () => {
    const ok = mockFetch(() => json(NY_ROWS()));
    const out = await createNy511Connector().fetch(ctxOf({ NY511_API_KEY: 'NYSECRETKEY99' }, ok.fetch), query());
    assert.equal(out.records.length, 4);
    const u = urlOf(ok.calls[0]);
    assert.equal(u.origin + u.pathname, 'https://511ny.org/api/getcameras');
    assert.equal(u.searchParams.get('key'), 'NYSECRETKEY99');
    assert.equal(u.searchParams.get('format'), 'json');

    const bad = mockFetch(() => new Response('server error', { status: 500 }));
    await assert.rejects(createNy511Connector().fetch(ctxOf({ '511NY_API_KEY': 'NYSECRETKEY99' }, bad.fetch), query()), (e: unknown) => {
      return e instanceof ConnectorError && e.kind === 'unavailable' && !String(e.message).includes('NYSECRETKEY99');
    });
  });
});

/* ───────────────────────── LTA DataMall ───────────────────────── */

const ltaRow = (id: string, lat: number, lon: number): Rec => ({ CameraID: id, Latitude: lat, Longitude: lon, ImageLink: `https://images.example.org/cam/${id}.jpg?sig=abc` });
const LTA_ENV = { LTA_DATAMALL_ACCOUNT_KEY: 'LTASECRETKEY1' };

describe('LTA DataMall traffic images', () => {
  test('it pages with $skip until a page adds nothing, sends AccountKey, and produces snapshots without invented times', async () => {
    const { fetch, calls } = mockFetch((_c, n) =>
      n === 1
        ? json({ 'odata.metadata': 'x', value: [ltaRow('1001', 1.29, 103.85), ltaRow('1002', 1.3, 103.86)] })
        : n === 2
          ? json({ value: [ltaRow('1003', 1.31, 103.87)] })
          : json({ value: [] }),
    );
    const out = await createLtaConnector().fetch(ctxOf(LTA_ENV, fetch), query());
    assert.equal(calls.length, 3);
    assert.deepEqual(calls.map((c) => urlOf(c).pathname), Array(3).fill('/ltaodataservice/Traffic-Imagesv2'));
    assert.deepEqual(calls.map((c) => urlOf(c).searchParams.get('$skip')), [null, '2', '3']);
    assert.equal(header(calls[0], 'AccountKey'), 'LTASECRETKEY1');
    assert.equal(out.records.length, 3);
    const first = out.records[0];
    assert.equal(first?.meta.mediaType, 'snapshot');
    assert.equal(first?.observedAt, null);
    assert.equal(first?.meta.country, 'SG');
  });

  test('a repeated page stops the loop instead of looping', async () => {
    const { fetch, calls } = mockFetch(() => json({ value: [ltaRow('1001', 1.29, 103.85)] }));
    const out = await createLtaConnector().fetch(ctxOf(LTA_ENV, fetch), query());
    assert.equal(calls.length, 2);
    assert.equal(out.records.length, 1);
  });

  test('when Traffic-Imagesv2 is 404 the older Traffic-Images path is used and the note says so', async () => {
    const { fetch, calls } = mockFetch((c) =>
      c.url.includes('Traffic-Imagesv2') ? new Response('{}', { status: 404 }) : c.url.includes('$skip') ? json({ value: [] }) : json({ value: [ltaRow('1001', 1.29, 103.85)] }),
    );
    const out = await createLtaConnector().fetch(ctxOf(LTA_ENV, fetch), query());
    assert.equal(out.records.length, 1);
    assert.ok(out.notes?.some((n) => /older Traffic-Images path/.test(n)));
    assert.equal(urlOf(calls[1]).pathname, '/ltaodataservice/Traffic-Images');
  });

  test('a body without a value array is a bad response; a rejected key is an auth failure', async () => {
    await assert.rejects(createLtaConnector().fetch(ctxOf(LTA_ENV, mockFetch(() => json({ foo: 1 })).fetch), query()), isKind('bad_response'));
    await assert.rejects(createLtaConnector().fetch(ctxOf(LTA_ENV, mockFetch(() => new Response('{}', { status: 401 })).fetch), query()), isKind('auth'));
  });
});

/* ───────────────────────── data.gov.sg ───────────────────────── */

const SG_CAMS = (): Rec[] => [
  { timestamp: '2026-10-29T19:54:30+08:00', image: 'https://images.example.org/a.jpg', location: { latitude: 1.29, longitude: 103.87 }, camera_id: '1001', image_metadata: { height: 240, width: 320, md5: 'x' } },
  { image: 'https://images.example.org/b.jpg', location: { latitude: 1.3, longitude: 103.8 }, camera_id: '1002' },
  { camera_id: '1003', location: { latitude: 0, longitude: 0 } },
  { location: { latitude: 1.3, longitude: 103.8 } },
];
const SG_V2 = { code: 0, data: { items: [{ timestamp: '2026-10-29T19:55:00+08:00', cameras: SG_CAMS() }] }, errorMsg: '' };
const SG_V1 = { api_info: { status: 'healthy' }, items: [{ timestamp: '2026-10-29T19:55:00+08:00', cameras: SG_CAMS() }] };

describe('data.gov.sg traffic images', () => {
  test('both response shapes are read; timestamps with an offset are converted, a missing one uses the batch time and says so', () => {
    for (const body of [SG_V2, SG_V1]) {
      const { records, providerTimestamp, skips } = normalizeDataGovSg(body, NOW);
      assert.equal(records.length, 2);
      assert.equal(providerTimestamp, '2026-10-29T11:55:00.000Z');
      assert.deepEqual(skips.reasons, { 'invalid coordinates': 1, 'missing camera_id': 1 });
      assert.equal(records[0]?.observedAt, '2026-10-29T11:54:30.000Z');
      assert.equal(records[0]?.meta.mediaType, 'snapshot');
      assert.equal(records[1]?.observedAt, '2026-10-29T11:55:00.000Z');
      assert.ok(records[1]?.transformations?.some((t) => /batch timestamp/.test(t)));
    }
  });

  test('it is a fallback for LTA, asks the v1 endpoint first, and only sends an API key when one is configured', async () => {
    assert.equal(DATAGOVSG_DEF.fallbackFor, LTA_DEF.id);
    const a = mockFetch(() => json(SG_V1));
    await createDataGovSgConnector().fetch(ctxOf({}, a.fetch), query());
    assert.equal(a.calls.length, 1);
    assert.equal(urlOf(a.calls[0]).origin + urlOf(a.calls[0]).pathname, 'https://api.data.gov.sg/v1/transport/traffic-images');
    assert.equal(header(a.calls[0], 'x-api-key'), undefined);
    const b = mockFetch(() => json(SG_V1));
    await createDataGovSgConnector().fetch(ctxOf({ DATA_GOV_SG_API_KEY: 'SGSECRETKEY1' }, b.fetch), query());
    assert.equal(header(b.calls[0], 'x-api-key'), 'SGSECRETKEY1');
  });

  test("the operator's field report: v2 answers 404 \"Route not found\" and v1 answers, so one request is enough and nothing is reported as failed", async () => {
    const m = mockFetch((c) => (c.url.includes('api-open') ? json({ code: 28, name: 'NOT_FOUND', data: {}, errorMsg: 'Route not found' }, { status: 404 }) : json(SG_V1)));
    const out = await createDataGovSgConnector().fetch(ctxOf({}, m.fetch), query());
    assert.equal(out.records.length, 2);
    assert.equal(m.calls.length, 1, 'v1 is asked first, so the dead v2 address costs nothing');
    assert.ok(!out.notes?.some((n) => /endpoint failed/.test(n)), JSON.stringify(out.notes));
  });

  test('when v1 fails the v2 endpoint is tried, the note says so, and the connector then asks v2 first', async () => {
    const connector = createDataGovSgConnector();
    const m = mockFetch((c) => (c.url.includes('api-open') ? json(SG_V2) : new Response('nope', { status: 503 })));
    const out = await connector.fetch(ctxOf({}, m.fetch), query());
    assert.equal(out.records.length, 2);
    assert.ok(out.notes?.some((n) => /The v1 endpoint failed \(.*503.*\), so the v2 endpoint was used\./.test(n)), JSON.stringify(out.notes));
    const before = m.calls.length;
    await connector.fetch(ctxOf({}, m.fetch), query());
    assert.equal(m.calls.length - before, 1, 'the endpoint that answered is asked first next time');
    assert.equal(urlOf(m.calls[before]).host, 'api-open.data.gov.sg');
  });

  test('when both fail, the error carries both messages, keeps the more telling status, and calls two 404s "unavailable"', async () => {
    const m = mockFetch((c) => (c.url.includes('api-open') ? new Response('{}', { status: 404 }) : new Response('nope', { status: 503 })));
    await assert.rejects(createDataGovSgConnector().fetch(ctxOf({}, m.fetch), query()), (e: unknown) => {
      assert.ok(e instanceof ConnectorError);
      assert.equal(e.kind, 'unavailable');
      assert.equal(e.status, 503, "v1's real failure is not replaced by v2's 404");
      assert.match(e.message, /^Both data\.gov\.sg endpoints failed\./);
      assert.match(e.message, /v1: api\.data\.gov\.sg returned HTTP 503/);
      assert.match(e.message, /v2: api-open\.data\.gov\.sg returned HTTP 404/);
      return true;
    });
    const gone = mockFetch(() => new Response('{}', { status: 404 }));
    await assert.rejects(
      createDataGovSgConnector().fetch(ctxOf({}, gone.fetch), query()),
      (e: unknown) => e instanceof ConnectorError && e.kind === 'unavailable' && /v1: .*404.*v2: .*404/.test(e.message),
    );
  });

  test('an error document sent with a success status moves on to the other endpoint', async () => {
    const m = mockFetch((c) => (c.url.includes('api-open') ? json(SG_V2) : json({ code: 28, name: 'NOT_FOUND', errorMsg: 'Route not found' })));
    const out = await createDataGovSgConnector().fetch(ctxOf({}, m.fetch), query());
    assert.equal(out.records.length, 2);
    assert.ok(out.notes?.some((n) => /The v1 endpoint failed/.test(n)), JSON.stringify(out.notes));
  });

  test('a rate limit stops at once: asking the other address as well would only add to it', async () => {
    const m = mockFetch(() => new Response('slow down', { status: 429, headers: { 'retry-after': '120' } }));
    await assert.rejects(createDataGovSgConnector().fetch(ctxOf({}, m.fetch), query()), isKind('rate_limited'));
    assert.equal(m.calls.length, 1);
  });

  test('a provider error document is not mistaken for an empty feed', () => {
    assert.throws(() => normalizeDataGovSg({ code: 5, errorMsg: 'rate limit' }, NOW), isKind('unavailable'));
    assert.throws(() => normalizeDataGovSg({ nope: true }, NOW), isKind('bad_response'));
  });
});

/* ───────────────────────── Caltrans ───────────────────────── */

const calRow = (over: Rec = {}, loc: Rec = {}, img: Rec = {}): Rec => ({
  cctv: {
    index: '1',
    recordTimestamp: { recordDate: '2026-10-29', recordTime: '04:55:00' },
    location: { district: '7', locationName: 'I-5 : at Main St', nearbyPlace: 'Los Angeles', longitude: '-118.25', latitude: '34.05', elevation: '300', direction: 'North', county: 'Los Angeles', route: 'I-5', routeSuffix: '', postmilePrefix: '', postmile: '12.3', alignment: '', milepost: '12.3', ...loc },
    inService: 'true',
    imageData: {
      imageDescription: 'Looking north',
      streamingVideoURL: 'https://wzmedia.example.org/D7/cam1.stream/playlist.m3u8',
      static: { currentImageUpdateFrequency: '2', currentImageURL: 'https://cwwp2.example.org/data/d7/cctv/image/cam1.jpg', referenceImageUpdateFrequency: 'Not Reported' },
      ...img,
    },
    ...over,
  },
});

describe('Caltrans CCTV', () => {
  test('an HLS streaming URL makes live video with the still as fallback; refresh minutes become seconds', () => {
    const skips = new SkipCounter();
    const [rec] = normalizeCaltransDistrict({ data: [calRow()] }, 7, NOW, skips);
    assert.equal(rec?.id, 'caltrans-cctv:D7-1');
    assert.equal(rec?.meta.mediaType, 'live_video');
    assert.equal(rec?.meta.streamKind, 'hls');
    assert.equal(rec?.meta.snapshotUrl, 'https://cwwp2.example.org/data/d7/cctv/image/cam1.jpg');
    assert.equal(rec?.meta.snapshotRefreshSec, 120);
    assert.equal(rec?.meta.road, 'I-5');
    assert.equal(rec?.meta.direction, 'North');
    assert.equal(rec?.title, 'I-5 : at Main St');
    assert.equal(rec?.observedAt, null, 'the Pacific-time record timestamp is not an image time');
    assert.equal(rec?.meta.inService, true);
  });

  test('"Not Reported" is treated as missing, never as a value', () => {
    const skips = new SkipCounter();
    const [rec] = normalizeCaltransDistrict(
      { data: [calRow({ inService: 'Not Reported' }, {}, { streamingVideoURL: 'Not Reported', static: { currentImageUpdateFrequency: 'Not Reported', currentImageURL: 'Not Reported' } })] },
      7,
      NOW,
      skips,
    );
    assert.equal(rec?.meta.mediaType, 'unverified');
    assert.equal(rec?.meta.snapshotUrl, null);
    assert.equal(rec?.meta.snapshotRefreshSec, null);
    assert.equal(rec?.meta.inService, null);
  });

  test('a camera marked out of service is unavailable; a non-HLS stream URL is only a link; stills alone are snapshots', () => {
    const skips = new SkipCounter();
    const recs = normalizeCaltransDistrict(
      {
        data: [
          calRow({ index: '1', inService: 'false' }),
          calRow({ index: '2' }, {}, { streamingVideoURL: 'https://stream.example.org/watch?id=2' }),
          calRow({ index: '3' }, {}, { streamingVideoURL: 'Not Reported' }),
          calRow({ index: '4' }, { latitude: 'Not Reported' }),
          { cctv: { nothing: true } },
        ],
      },
      7,
      NOW,
      skips,
    );
    assert.equal(recs.length, 3);
    assert.deepEqual(skips.reasons, { 'invalid coordinates': 1, 'malformed camera': 1 });
    assert.equal(recs[0]?.meta.mediaType, 'unavailable');
    assert.equal(recs[1]?.meta.mediaType, 'snapshot');
    assert.equal(recs[1]?.meta.viewerUrl, 'https://stream.example.org/watch?id=2');
    assert.equal(recs[1]?.meta.streamUrl, null);
    assert.equal(recs[2]?.meta.mediaType, 'snapshot');
  });

  test('the per-district JSON URL follows the documented CSV naming (unconfirmed for JSON)', () => {
    assert.equal(caltransUrl(7), 'https://cwwp2.dot.ca.gov/data/d7/cctv/cctvStatusD07.json');
    assert.equal(caltransUrl(10), 'https://cwwp2.dot.ca.gov/data/d10/cctv/cctvStatusD10.json');
  });

  test('a failing district is reported by number and does not hide the others; total failure is an error', async () => {
    const district = (c: MockCall): number => Number(/\/d(\d+)\//.exec(c.url)?.[1]);
    const some = mockFetch((c) => (district(c) === 3 ? new Response('boom', { status: 500 }) : json({ data: [calRow({ index: '1' }, { district: String(district(c)) })] })));
    const out = await createCaltransConnector().fetch(ctxOf({}, some.fetch), query());
    assert.equal(out.records.length, 11);
    assert.ok(out.notes?.some((n) => /1 of 12 districts returned no data: 3 \(/.test(n)));
    assert.ok(some.calls.some((c) => c.url === 'https://cwwp2.dot.ca.gov/data/d7/cctv/cctvStatusD07.json'));
    const none = mockFetch(() => new Response('boom', { status: 500 }));
    await assert.rejects(createCaltransConnector().fetch(ctxOf({}, none.fetch), query()), isKind('unavailable'));
  });
});

/* ───────────────────────── TfL JamCams ───────────────────────── */

const tflPlace = (id: string, props: Record<string, string>, lat = 51.5, lon = -0.12): Rec => ({
  $type: 'Tfl.Api.Presentation.Entities.Place, Tfl.Api.Presentation.Entities',
  id,
  url: `/Place/${id}`,
  commonName: 'Wellington Rd/Lodge Rd',
  placeType: 'JamCam',
  additionalProperties: Object.entries(props).map(([key, value]) => ({ category: 'payload', key, sourceSystemKey: 'JamCams', value, modified: '2026-10-29T11:40:00.000Z' })),
  lat,
  lon,
});

describe('TfL JamCams', () => {
  test('a JamCam is a snapshot with a separate clip: never live video; the property time is publishedAt, not an image time', () => {
    const { records, skips } = normalizeTfl(
      [
        tflPlace('JamCams_00001.01251', { available: 'true', imageUrl: 'https://cams.example.org/00001.01251.jpg', videoUrl: 'https://cams.example.org/00001.01251.mp4', view: 'Westbound' }),
        tflPlace('JamCams_00002', { available: 'false', imageUrl: 'https://cams.example.org/2.jpg' }),
        tflPlace('JamCams_00003', { available: 'true' }),
        { id: 'JamCams_bad', lat: 0, lon: 0 },
        { commonName: 'no id' },
        'junk',
      ],
      NOW,
    );
    assert.equal(records.length, 3);
    assert.deepEqual(skips.reasons, { 'invalid coordinates': 1, 'missing id': 1, 'malformed place': 1 });
    const [a, b, c] = records;
    assert.equal(a?.meta.mediaType, 'snapshot');
    assert.equal(a?.meta.clipUrl, 'https://cams.example.org/00001.01251.mp4');
    assert.equal(a?.meta.streamUrl, null);
    assert.equal(a?.meta.direction, 'Westbound');
    assert.equal(a?.publishedAt, '2026-10-29T11:40:00.000Z');
    assert.equal(a?.observedAt, null);
    assert.equal(b?.meta.mediaType, 'unavailable');
    assert.equal(c?.meta.mediaType, 'unverified', 'no imageUrl, so it is not presented as a working camera');
  });

  test('the optional app key is only sent when configured, and a feed without images is called out', async () => {
    const a = mockFetch(() => json([tflPlace('JamCams_1', { available: 'true' })]));
    const out = await createTflConnector().fetch(ctxOf({}, a.fetch), query());
    assert.equal(a.calls[0]?.url, 'https://api.tfl.gov.uk/Place/Type/JamCam');
    assert.ok(out.notes?.some((n) => /none carried an imageUrl/.test(n)));
    const b = mockFetch(() => json([]));
    await createTflConnector().fetch(ctxOf({ TFL_APP_KEY: 'TFLSECRETKEY1' }, b.fetch), query());
    assert.equal(urlOf(b.calls[0]).searchParams.get('app_key'), 'TFLSECRETKEY1');
    assert.throws(() => normalizeTfl({ not: 'an array' }, NOW), isKind('bad_response'));
  });
});

/* ───────────────────────── YouTube discovery ───────────────────────── */

const YT_ENV = { YOUTUBE_DATA_API_KEY: 'YTSECRETKEY123' };
const ytVideo = (id: string, over: Rec = {}): Rec => ({
  id,
  snippet: { title: `Stream ${id}`, channelTitle: 'Port Authority', liveBroadcastContent: 'live', thumbnails: { medium: { url: `https://i.ytimg.com/vi/${id}/mqdefault_live.jpg` } } },
  status: { embeddable: true, privacyStatus: 'public' },
  liveStreamingDetails: { actualStartTime: '2026-10-29T08:00:00Z', concurrentViewers: '123' },
  ...over,
});
const YT_SEARCH = {
  items: ['aaaaaaaaaaa', 'bbbbbbbbbbb', 'ccccccccccc', 'ddddddddddd', 'not-an-id'].map((videoId) => ({ id: { kind: 'youtube#video', videoId } })),
};
const YT_VIDEOS = {
  items: [
    ytVideo('aaaaaaaaaaa', { recordingDetails: { location: { latitude: 35.68, longitude: 139.76 }, locationDescription: 'Tokyo Bay' } }),
    ytVideo('bbbbbbbbbbb', { status: { embeddable: false } }),
    ytVideo('ccccccccccc', {
      snippet: { title: 'ended', liveBroadcastContent: 'none' },
      liveStreamingDetails: { actualStartTime: '2026-10-29T08:00:00Z', actualEndTime: '2026-10-29T10:00:00Z' },
    }),
    ytVideo('ddddddddddd'),
  ],
};

describe('YouTube live discovery', () => {
  test('only broadcasts that YouTube reports as live AND embeddable AND not ended become youtube_live', () => {
    const { records, skips } = normalizeYoutubeVideos(YT_VIDEOS, NOW);
    assert.equal(records.length, 2);
    assert.deepEqual(skips.reasons, { 'not a live, embeddable broadcast': 2 });
    const [a, d] = records;
    assert.equal(a?.meta.mediaType, 'youtube_live');
    assert.equal(a?.meta.embedUrl, 'https://www.youtube.com/embed/aaaaaaaaaaa');
    assert.equal(a?.meta.youtubeVideoId, 'aaaaaaaaaaa');
    assert.equal(a?.meta.operator, 'Port Authority');
    assert.equal(a?.meta.locationName, 'Tokyo Bay');
    assert.equal(a?.meta.thumbnailUrl, 'https://i.ytimg.com/vi/aaaaaaaaaaa/mqdefault_live.jpg');
    assert.equal(a?.locationBasis, 'approximate', 'an uploader-entered location is never "exact"');
    assert.equal(a?.confidence?.level, 'low');
    assert.deepEqual(a?.geometry, { type: 'Point', coordinates: [139.76, 35.68] });
    assert.equal(a?.publishedAt, '2026-10-29T08:00:00.000Z');
    assert.equal(a?.trust, 'directly_observed');
    assert.equal(d?.geometry, null, 'no uploader location: listed, not mapped, never guessed');
    assert.equal(d?.locationBasis, 'none');
    assert.equal(d?.meta.mediaType, 'youtube_live');
  });

  test('it searches for live, embeddable videos, then verifies the candidates with videos.list', async () => {
    const { fetch, calls } = mockFetch((c) => (c.url.includes('/search?') ? json(YT_SEARCH) : json(YT_VIDEOS)));
    const out = await createYoutubeConnector().fetch(ctxOf(YT_ENV, fetch), query({ q: 'harbour', params: { lat: '35.68', lon: '139.76', radiusKm: '25' } }));
    assert.equal(calls.length, 2);
    const s = urlOf(calls[0]);
    assert.equal(s.pathname, '/youtube/v3/search');
    assert.equal(s.searchParams.get('eventType'), 'live');
    assert.equal(s.searchParams.get('type'), 'video');
    assert.equal(s.searchParams.get('videoEmbeddable'), 'true');
    assert.equal(s.searchParams.get('q'), 'harbour');
    assert.equal(s.searchParams.get('maxResults'), '25');
    assert.equal(s.searchParams.get('location'), '35.68,139.76');
    assert.equal(s.searchParams.get('locationRadius'), '25km');
    const v = urlOf(calls[1]);
    assert.equal(v.pathname, '/youtube/v3/videos');
    assert.equal(v.searchParams.get('id'), 'aaaaaaaaaaa,bbbbbbbbbbb,ccccccccccc,ddddddddddd', 'the malformed id never reaches videos.list');
    assert.equal(v.searchParams.get('part'), 'snippet,status,liveStreamingDetails,recordingDetails');
    assert.equal(out.records.length, 2);
    assert.equal(out.skipped, 2);
    assert.ok(out.notes?.some((n) => /2 of 4 search results were confirmed live and embeddable/.test(n)));
    assert.ok(out.notes?.some((n) => /101 YouTube quota units/.test(n)));
    assert.ok(!JSON.stringify(out).includes('YTSECRETKEY123'));
  });

  test('it needs a search term, and lat/lon only as a pair, before spending any quota', async () => {
    const { fetch, calls } = mockFetch(() => json(YT_SEARCH));
    const c = createYoutubeConnector();
    await assert.rejects(c.fetch(ctxOf(YT_ENV, fetch), query()), isKind('invalid_request'));
    await assert.rejects(c.fetch(ctxOf(YT_ENV, fetch), query({ q: 'x', params: { lat: '10' } })), isKind('invalid_request'));
    await assert.rejects(c.fetch(ctxOf({}, fetch), query({ q: 'x' })), isKind('not_configured'));
    assert.equal(calls.length, 0);
  });

  test('"no live results" is an empty result with a reason, not an error', async () => {
    const { fetch, calls } = mockFetch(() => json({ items: [] }));
    const out = await createYoutubeConnector().fetch(ctxOf(YT_ENV, fetch), query({ q: 'nothing here' }));
    assert.equal(out.records.length, 0);
    assert.equal(out.emptyReason, 'no_results');
    assert.equal(calls.length, 1, 'videos.list is skipped when there is nothing to verify');
  });

  test('exhausted quota is rate_limited with a wait until midnight Pacific; a bad key is an auth failure; neither is retried', async () => {
    const quota = mockFetch(() => json({ error: { code: 403, message: 'quota', errors: [{ reason: 'quotaExceeded' }] } }, { status: 403 }));
    await assert.rejects(createYoutubeConnector().fetch(ctxOf(YT_ENV, quota.fetch), query({ q: 'x' })), (e: unknown) => {
      return e instanceof ConnectorError && e.kind === 'rate_limited' && e.retryAfterSec === 68_400;
    });
    assert.equal(quota.calls.length, 1);
    const badKey = mockFetch(() => json({ error: { code: 400, message: 'API key not valid. Please pass a valid API key.' } }, { status: 400 }));
    await assert.rejects(createYoutubeConnector().fetch(ctxOf(YT_ENV, badKey.fetch), query({ q: 'x' })), (e: unknown) => {
      return e instanceof ConnectorError && e.kind === 'auth' && !e.message.includes('YTSECRETKEY123');
    });
    assert.equal(badKey.calls.length, 1);
  });

  test('a local daily search budget protects the quota', async () => {
    const { fetch, calls } = mockFetch(() => json({ items: [] }));
    const c = createYoutubeConnector();
    const ctx = ctxOf({ ...YT_ENV, YOUTUBE_DAILY_SEARCH_BUDGET: '1' }, fetch);
    await c.fetch(ctx, query({ q: 'one' }));
    await assert.rejects(c.fetch(ctx, query({ q: 'two' })), (e: unknown) => e instanceof ConnectorError && e.kind === 'rate_limited' && /budget/.test(e.message));
    assert.equal(calls.length, 1);
  });

  test('Pacific-time helpers', () => {
    assert.equal(pacificDay(NOW_MS), '2026-10-29');
    assert.equal(secondsUntilPacificMidnight(NOW_MS), 68_400, '12:00 UTC is 05:00 PDT, 19 hours before midnight');
  });
});

/* ───────────────────────── Cross-cutting ───────────────────────── */

describe('camera source definitions', () => {
  test('every source states how it was verified, never claims a live probe, and carries attribution', () => {
    const defs = [DIGITRAFFIC_CAMS_DEF, WINDY_DEF, NY511_DEF, LTA_DEF, DATAGOVSG_DEF, CALTRANS_DEF, TFL_DEF, YOUTUBE_DEF];
    const ids = new Set<string>();
    for (const d of defs) {
      assert.equal(d.category, 'camera', d.id);
      assert.ok(!ids.has(d.id), `duplicate id ${d.id}`);
      ids.add(d.id);
      assert.notEqual(d.verification.level, 'live-probed', `${d.id}: a live probe cannot have happened at build time`);
      assert.ok((d.verification.detail ?? '').length > 40, `${d.id}: verification detail`);
      assert.ok((d.attribution ?? '').length > 5, `${d.id}: attribution`);
      assert.ok(d.documentationUrl.startsWith('https://'), d.id);
      assert.ok(d.baseUrl.startsWith('https://'), d.id);
      if (d.authType === 'api_key_header' || d.authType === 'api_key_query') assert.ok(d.requiredEnvVars.length > 0, `${d.id}: key variable`);
    }
  });
});
