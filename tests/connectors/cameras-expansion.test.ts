/**
 * Synthetic unit tests for global camera expansion connectors:
 * Public Live Environment Streams, Hong Kong Transport Dept CCTV, Austin TX Traffic Cameras,
 * and cross-provider camera interleaving.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { WtRecord } from '../../src/core/types.ts';
import { AUSTIN_CAMERAS_DEF, createAustinCamerasConnector, normalizeAustinCameras } from '../../src/connectors/cameras/austin.ts';
import { HK_TD_CAMERAS_DEF, createHkTdCamerasConnector, normalizeHkTdCameras } from '../../src/connectors/cameras/hk-td.ts';
import { PUBLIC_LIVE_STREAMS_DEF, createPublicLiveStreamsConnector, normalizePublicLiveStreams } from '../../src/connectors/cameras/public-live-streams.ts';
import { ConnectorError } from '../../src/core/errors.ts';
import { createLimiter } from '../../src/core/limiter.ts';
import type { Lane, Limiter } from '../../src/core/limiter.ts';
import { runSource } from '../../src/core/run-source.ts';
import { CAMERAS } from '../../src/server/layer-specs.ts';
import { layerHandler } from '../../src/server/layers.ts';
import { NOW, json, mockFetch, query, testRuntime, text } from '../helpers.ts';
import { call, defFor, fakeSource, pointRecord, testApp } from '../server/app-helpers.ts';

const isKind = (kind: string) => (e: unknown): boolean => e instanceof ConnectorError && e.kind === kind;

function spyLimiter(): { limiter: Limiter; lanes: (Lane | undefined)[] } {
  const real = createLimiter();
  const lanes: (Lane | undefined)[] = [];
  return {
    lanes,
    limiter: {
      acquire: (host, options) => {
        lanes.push(options?.lane);
        return real.acquire(host, options);
      },
      stats: () => real.stats(),
    },
  };
}

describe('Public Live Environment Streams (DOT HLS index)', () => {
  const geojson = {
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [-77.051256, 38.862897] },
        properties: {
          name: 'Virginia 12th St S at South Clark St',
          url: 'https://media-sfs2.vdotcameras.com:443/rtplive/abc123/playlist.m3u8',
          display_name: 'Arlington, Virginia',
          country_code: 'US',
          source_family: 'vdot',
          url_type: 'hls',
          status: 'active',
          last_verified: '2026-10-29T10:00:00Z',
          attribution: 'VDOT (Virginia Department of Transportation)',
        },
      },
      {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [-122.4, 37.8] },
        properties: {
          name: 'Caltrans Duplicate',
          url: 'https://wzmedia.dot.ca.gov/D4/cam.m3u8',
          source_family: 'caltrans',
          url_type: 'hls',
          status: 'active',
        },
      },
      {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [8.891083, 50.059] },
        properties: {
          name: 'Germany - Hessen - A3 | Hanau',
          url: 'https://verkehrsservice.hessen.de/syncdata/video/k3001.mp4',
          display_name: 'Germany',
          country_code: 'DE',
          source_family: 'hessen_mobil',
          url_type: 'mp4',
          status: 'active',
          attribution: 'Hessen Mobil',
        },
      },
      {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [10.75, 59.91] },
        properties: {
          name: 'Insecure HTTP stream',
          url: 'http://example.org/stream/playlist.m3u8',
          source_family: 'test_http',
          status: 'active',
        },
      },
      {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [121.748, 25.13] },
        properties: {
          name: 'Keelung Junction',
          url: 'https://cctv.klcg.gov.tw/5dc09fe8',
          source_family: 'tdx_city_cctv',
          url_type: 'mjpeg',
          status: 'active',
          attribution: 'Keelung City Government via TDX',
        },
      },
    ],
  };

  test('skips caltrans duplicates, rejects non-HTTPS URLs, classifies HLS strictly and preserves attribution', () => {
    const { records, skips } = normalizePublicLiveStreams(geojson, NOW);
    assert.equal(records.length, 3);
    assert.equal(skips.reasons['caltrans duplicate'], 1);
    assert.equal(skips.reasons['non-https or unsafe url'], 1);

    const vdot = records.find((r) => r.meta.provider === 'vdot');
    assert.equal(vdot?.meta.mediaType, 'live_video');
    assert.equal(vdot?.meta.streamKind, 'hls');
    assert.equal(vdot?.meta.attribution, 'VDOT (Virginia Department of Transportation)');
    assert.equal(vdot?.observedAt, null, 'last_verified is publishedAt, never a live frame time');
    assert.equal(vdot?.publishedAt, '2026-10-29T10:00:00.000Z');

    const hessen = records.find((r) => r.meta.provider === 'hessen_mobil');
    assert.equal(hessen?.meta.mediaType, 'unverified', 'direct .mp4 files stay unverified, never guessed as live HLS');
    assert.equal(hessen?.meta.clipUrl, 'https://verkehrsservice.hessen.de/syncdata/video/k3001.mp4');

    const tdx = records.find((r) => r.meta.provider === 'tdx_city_cctv');
    assert.equal(tdx?.meta.mediaType, 'external_viewer');
    assert.notEqual(PUBLIC_LIVE_STREAMS_DEF.verification.level, 'live-probed');
  });

  test('downloads once through the bulk lane with retries disabled', async () => {
    const spy = spyLimiter();
    const mock = mockFetch(() => new Response('maintenance', { status: 503 }));
    const { rt } = testRuntime({ fetch: mock.fetch });
    const ctx = { ...rt.ctx(), limiter: spy.limiter };
    await assert.rejects(createPublicLiveStreamsConnector().fetch(ctx, query()), isKind('unavailable'));
    assert.equal(mock.calls.length, 1, 'retries: 0');
    assert.deepEqual(spy.lanes, ['bulk']);
  });
});

describe('Hong Kong Transport Dept CCTV', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<image-list>
  <image>
    <key>H429F</key>
    <region>Hong Kong Island</region>
    <district>Southern</district>
    <description>Aberdeen Praya Road [H429F]</description>
    <latitude>22.24845</latitude>
    <longitude>114.1505</longitude>
    <url>https://tdcctv.data.one.gov.hk/H429F.JPG</url>
  </image>
  <image>
    <key>H429F</key>
    <latitude>22.24845</latitude>
    <longitude>114.1505</longitude>
    <url>https://tdcctv.data.one.gov.hk/H429F.JPG</url>
  </image>
</image-list>`;

  test('parses XML camera entries strictly as snapshots', async () => {
    const { records, skips } = normalizeHkTdCameras(xml, NOW);
    assert.equal(records.length, 1);
    assert.equal(skips.reasons['duplicate key'], 1);
    assert.equal(records[0]?.id, 'hk-td-cctv:H429F');
    assert.equal(records[0]?.meta.mediaType, 'snapshot');
    assert.equal(records[0]?.meta.streamUrl, null);
    assert.equal(records[0]?.meta.country, 'HK');
    assert.equal(records[0]?.meta.region, 'Hong Kong Island');
    assert.equal(records[0]?.meta.snapshotUrl, 'https://tdcctv.data.one.gov.hk/H429F.JPG');
    assert.notEqual(HK_TD_CAMERAS_DEF.verification.level, 'live-probed');

    const mock = mockFetch(() => text(xml, { headers: { 'content-type': 'application/xml' } }));
    const { rt } = testRuntime({ fetch: mock.fetch });
    const out = await runSource(rt, createHkTdCamerasConnector(), query());
    assert.equal(out.records.length, 1);
    assert.throws(() => normalizeHkTdCameras('<html>bad</html>', NOW), isKind('bad_response'));
  });
});

describe('Austin TX Traffic Cameras', () => {
  const geojson = {
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [-97.796661, 30.233683] },
        properties: {
          camera_id: '229',
          location_name: ' BEN WHITE BLVD / LAMAR BLVD',
          primary_st: 'BEN WHITE BLVD',
          camera_status: 'TURNED_ON',
          screenshot_address: 'https://cctv.austinmobility.io/image/229.jpg',
          modified_date: '2026-10-29T10:00:00.000Z',
        },
      },
      {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [-97.74, 30.27] },
        properties: { camera_id: '300', location_name: 'Off camera', camera_status: 'TURNED_OFF', screenshot_address: 'https://cctv.austinmobility.io/image/300.jpg' },
      },
      {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [-97.75, 30.28] },
        properties: { camera_id: '301', location_name: 'Planned camera', camera_status: 'DESIRED' },
      },
    ],
  };

  test('skips planned/removed cameras, flags TURNED_OFF as unavailable, and keeps TURNED_ON as snapshot', async () => {
    const { records, skips } = normalizeAustinCameras(geojson, NOW);
    assert.equal(records.length, 2);
    assert.equal(skips.reasons['not active'], 1);
    const on = records.find((r) => r.id === 'austin-cctv:229');
    const off = records.find((r) => r.id === 'austin-cctv:300');
    assert.equal(on?.title, 'BEN WHITE BLVD / LAMAR BLVD');
    assert.equal(on?.meta.mediaType, 'snapshot');
    assert.equal(on?.meta.inService, true);
    assert.equal(off?.meta.mediaType, 'unavailable');
    assert.equal(off?.meta.inService, false);
    assert.notEqual(AUSTIN_CAMERAS_DEF.verification.level, 'live-probed');

    const mock = mockFetch(() => json(geojson));
    const { rt } = testRuntime({ fetch: mock.fetch });
    const out = await runSource(rt, createAustinCamerasConnector(), query());
    assert.equal(out.records.length, 2);
    assert.throws(() => normalizeAustinCameras({}, NOW), isKind('bad_response'));
  });
});

describe('CAMERAS layer interleaves live_video across Caltrans and public-live-streams', () => {
  test('a small limit with mediaType=live_video,youtube_live includes both sources', async () => {
    const calDef = defFor('caltrans-cctv', { category: 'camera' });
    const plsDef = defFor('public-live-streams', { category: 'camera' });
    const calRecs = Array.from({ length: 10 }, (_, i) =>
      pointRecord(calDef, `c${i}`, -122, 37, { title: `AAA Caltrans ${i}`, meta: { mediaType: 'live_video', provider: 'Caltrans CWWP2' } }),
    );
    const plsRecs = Array.from({ length: 10 }, (_, i) =>
      pointRecord(plsDef, `v${i}`, -77, 38, { title: `ZZZ Virginia ${i}`, meta: { mediaType: 'live_video', provider: 'vdot' } }),
    );
    const { app } = testApp([fakeSource(calDef, calRecs), fakeSource(plsDef, plsRecs)]);
    const res = await call<WtRecord[]>(layerHandler(CAMERAS), app, '/api/cameras?mediaType=live_video,youtube_live&limit=6');
    assert.equal(res.status, 200);
    const sources = new Set(res.body.data.map((r) => r.sourceId));
    assert.ok(sources.has('caltrans-cctv'), 'Caltrans present in top 6');
    assert.ok(sources.has('public-live-streams'), 'public-live-streams present in top 6');
  });
});
