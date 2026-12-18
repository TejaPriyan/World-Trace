/**
 * The API handlers other than the plain data layers: health, sources, record and camera detail, camera playback
 * checks, search, rate limiting and crash handling. Sources are fakes and every playlist is SYNTHETIC, so these tests
 * prove WORLDTRACE's behaviour, not what any real provider serves.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { SafeFetchOptions, SafeFetchResult } from '../../src/server/safe-fetch.ts';
import type { CameraPlayback } from '../../src/core/playback.ts';
import type { SourceDescriptor } from '../../src/core/registry.ts';
import type { WtRecord } from '../../src/core/types.ts';
import type { HealthData } from '../../src/server/handlers/health.ts';
import type { CameraStreamData, RecordDetail } from '../../src/server/handlers/records.ts';
import type { SearchData } from '../../src/server/handlers/search.ts';
import type { SourcesData } from '../../src/server/handlers/sources.ts';
import { buildCameraRecord } from '../../src/connectors/cameras/common.ts';
import { ConnectorError } from '../../src/core/errors.ts';
import { createLogger } from '../../src/core/log.ts';
import { SkipCounter } from '../../src/core/record.ts';
import { handlers } from '../../src/server/handlers/index.ts';
import { healthHandler } from '../../src/server/handlers/health.ts';
import { cameraHandler, cameraStreamHandler, recordHandler } from '../../src/server/handlers/records.ts';
import { searchHandler } from '../../src/server/handlers/search.ts';
import { sourcesHandler } from '../../src/server/handlers/sources.ts';
import { safely } from '../../src/server/http-util.ts';
import { CAMERAS, EARTHQUAKES } from '../../src/server/layer-specs.ts';
import { layerHandler } from '../../src/server/layers.ts';
import { NOW, NOW_MS } from '../helpers.ts';
import { call, defFor, fakeSource, pointRecord, testApp } from './app-helpers.ts';

const isoAgo = (sec: number): string => new Date(NOW_MS - sec * 1000).toISOString();
const must = <T>(v: T | null | undefined, what = 'value'): T => {
  assert.ok(v !== null && v !== undefined, `${what} should exist`);
  return v;
};

const quakeDef = defFor('quakes', { category: 'earthquake' });
const quake = (id: string, extra: Parameters<typeof pointRecord>[4] = {}): WtRecord => pointRecord(quakeDef, id, 78.5, 17.4, { title: `M 4.0 - ${id}`, ...extra });

describe('health', () => {
  test('reports this process and what the sources really did, and never calls a provider', async () => {
    const q = fakeSource(quakeDef, [quake('a')]);
    const keyed = fakeSource(defFor('keyed', { category: 'news', requiredEnvVars: ['KEYED_API_KEY'] }), []);
    const { app } = testApp([q, keyed], { env: { DATABASE_URL: 'postgres://wt:hunter22pass@db.internal/wt' } });

    const before = await call<HealthData>(healthHandler, app, '/api/health');
    assert.equal(before.status, 200);
    assert.equal(before.body.data?.status, 'ok');
    assert.equal(before.body.data?.sources.total, 2);
    assert.equal(before.body.data?.sources.byStatus.idle, 1, 'a source nobody has asked for is idle, not working');
    assert.equal(before.body.data?.sources.byStatus.working, 0);
    assert.equal(before.body.data?.sources.byStatus.not_configured, 1);
    assert.equal(q.calls.length, 0, 'health must not call a provider');
    assert.equal(before.body.data?.database.configured, false, 'testApp gives no store unless a test passes one, whatever the env says');
    assert.equal(before.body.data?.database.mode, 'memory');
    assert.equal(before.body.data?.vesselStream, null);
    assert.ok(!before.text.includes('hunter22pass') && !before.text.includes('db.internal'), 'the database address never appears');

    await call(layerHandler(EARTHQUAKES), app, '/api/earthquakes');
    const after = await call<HealthData>(healthHandler, app, '/api/health');
    assert.equal(after.body.data?.sources.byStatus.working, 1);
    assert.equal(after.body.data?.app.name, 'WORLDTRACE');
    assert.equal(after.body.data?.recordIndex.size, 1);
  });

  test('a failing source makes the app "degraded" and is named, with its last error', async () => {
    const q = fakeSource(quakeDef, []);
    q.failure = new ConnectorError('unavailable', 'quakes.test returned HTTP 503.', { sourceId: 'quakes' });
    const { app } = testApp([q]);
    await call(layerHandler(EARTHQUAKES), app, '/api/earthquakes');
    const r = await call<HealthData>(healthHandler, app, '/api/health');
    assert.equal(r.status, 200, 'the process itself is fine');
    assert.equal(r.body.data?.status, 'degraded');
    assert.equal(r.body.data?.sources.byStatus.unavailable, 1);
    const p = r.body.data?.sources.problems[0];
    assert.equal(p?.id, 'quakes');
    assert.equal(p?.status, 'unavailable');
    assert.match(p?.message ?? '', /503/);
    assert.equal(p?.lastSuccessAt, null);
  });
});

describe('sources', () => {
  const keyed = () => fakeSource(defFor('keyed', { category: 'news', requiredEnvVars: ['KEYED_API_KEY'], registrationUrl: 'https://keys.test/' }), []);

  test('lists every source with its configuration state, layers and the documented-but-unread sources, and no secret values', async () => {
    const { app } = testApp([fakeSource(quakeDef, []), keyed()], { env: { OTHER_SECRET_TOKEN: 'super-secret-value-1' } });
    const r = await call<SourcesData>(sourcesHandler, app, '/api/sources');
    assert.equal(r.status, 200);
    const data = must(r.body.data);
    assert.equal(r.body.meta.count, 2);
    const k = must(data.sources.find((s: SourceDescriptor) => s.id === 'keyed'));
    assert.equal(k.configured, false);
    assert.deepEqual(k.missingEnvVars, ['KEYED_API_KEY']);
    assert.equal(k.healthStatus, 'not_configured');
    assert.equal(data.verification['live-probed'], 0, 'nothing is claimed as live-probed at build time');
    assert.ok(data.layers.some((l) => l.name === 'cameras'));
    assert.deepEqual(must(data.layers.find((l) => l.name === 'earthquakes')).sources, ['quakes']);
    const opencctv = must(data.documented.find((d) => d.id === 'opencctv-directory'));
    assert.equal(opencctv.status, 'manual_only');
    assert.equal(must(data.documented.find((d) => d.id === 'andhra-pradesh-cctv')).status, 'none_found');
    assert.ok(!r.text.includes('super-secret-value-1'));
  });

  test('filters by category and refuses a made-up one', async () => {
    const { app } = testApp([fakeSource(quakeDef, []), keyed()]);
    const only = await call<SourcesData>(sourcesHandler, app, '/api/sources?category=news');
    assert.deepEqual(only.body.data?.sources.map((s) => s.id), ['keyed']);
    assert.equal(only.body.meta.count, 1);
    assert.equal((await call(sourcesHandler, app, '/api/sources?category=nonsense')).status, 400);
  });

  test('a source that was switched off says so', async () => {
    const { app } = testApp([fakeSource(quakeDef, [])], { env: { DISABLED_SOURCES: 'quakes' } });
    const r = await call<SourcesData>(sourcesHandler, app, '/api/sources');
    assert.equal(r.body.data?.sources[0]?.enabled, false);
    assert.equal(r.body.data?.sources[0]?.healthStatus, 'disabled');
  });
});

describe('record detail', () => {
  const detail = (app: Parameters<typeof call>[1], id: string, query = '') => call<RecordDetail>(recordHandler, app, `/api/records/${encodeURIComponent(id)}${query}`, { params: { id } });

  test('a record the server has served can be fetched again with the provider\'s own fields and its source', async () => {
    const { app } = testApp([fakeSource(quakeDef, [quake('a', { original: { mag: 4.0 } })])]);
    await call(layerHandler(EARTHQUAKES), app, '/api/earthquakes');
    const r = await detail(app, 'quakes:a');
    assert.equal(r.status, 200);
    const d = must(r.body.data);
    assert.equal(d.record.id, 'quakes:a');
    assert.deepEqual(d.record.original, { mag: 4.0 });
    assert.equal(d.source.id, 'quakes');
    assert.equal(d.playback, null, 'only cameras have a playback description');
    assert.equal(r.body.meta.sources[0]?.sourceId, 'quakes');
  });

  test('the id may arrive percent-encoded', async () => {
    const { app } = testApp([fakeSource(quakeDef, [quake('a')])]);
    await call(layerHandler(EARTHQUAKES), app, '/api/earthquakes');
    const r = await call<RecordDetail>(recordHandler, app, '/api/records/quakes%3Aa', { params: { id: 'quakes%3Aa' } });
    assert.equal(r.status, 200);
    assert.equal(r.body.data?.record.id, 'quakes:a');
  });

  test('a missing, malformed or unknown id is refused with the right status', async () => {
    const { app } = testApp([fakeSource(quakeDef, [quake('a')])]);
    assert.equal((await call(recordHandler, app, '/api/records/')).status, 400);
    assert.equal((await detail(app, 'nocolon')).status, 400);
    const unknownSource = await detail(app, 'ghost:1');
    assert.equal(unknownSource.status, 404);
    assert.match(unknownSource.body.errors[0]?.message ?? '', /no source called "ghost"/);
    const missing = await detail(app, 'quakes:never-existed');
    assert.equal(missing.status, 404, 'a source that lists everything is asked, and does not have it');
  });

  test('a record is never invented: an area-based source with nothing seen says so and how to proceed', async () => {
    const area = fakeSource(defFor('planes', { category: 'aircraft' }), [], { bboxMode: 'native' });
    const { app } = testApp([area]);
    const r = await detail(app, 'planes:abc123');
    assert.equal(r.status, 404);
    assert.match(r.body.errors[0]?.hint ?? '', /Open it from the map/);
    assert.equal(area.calls.length, 0, 'without a map area there is nothing to ask');
  });

  test('a disabled or unconfigured source is reported as such, not as "not found"', async () => {
    const off = testApp([fakeSource(quakeDef, [])], { env: { DISABLED_SOURCES: 'quakes' } });
    assert.equal((await detail(off.app, 'quakes:a')).body.errors[0]?.code, 'disabled');
    const keyed = testApp([fakeSource(defFor('keyed', { category: 'news', requiredEnvVars: ['KEYED_API_KEY'] }), [])]);
    const r = await detail(keyed.app, 'keyed:a');
    assert.equal(r.body.errors[0]?.code, 'not_configured');
    assert.match(r.body.errors[0]?.hint ?? '', /KEYED_API_KEY/);
  });

  test('a record from another layer is not a camera', async () => {
    const { app } = testApp([fakeSource(quakeDef, [quake('a')])]);
    const r = await call(cameraHandler, app, '/api/cameras/quakes%3Aa', { params: { id: 'quakes:a' } });
    assert.equal(r.status, 404);
    assert.match(r.body.errors[0]?.message ?? '', /not a camera record/);
  });
});

describe('records whose links expire (a provider that can look one record up)', () => {
  const camDef = defFor('windy-like', { category: 'camera', requiredEnvVars: ['WINDY_LIKE_API_KEY'] });
  const env = { WINDY_LIKE_API_KEY: 'windy-secret-key-1' };
  const snap = (token: string, expiresInSec: number | null): WtRecord =>
    must(
      buildCameraRecord(
        camDef,
        NOW,
        {
          nativeId: '1',
          title: 'Harbour',
          lon: 78,
          lat: 17,
          media: { imageUrl: `https://img.test/h.jpg?t=${token}` },
          provider: 'test',
          snapshotExpiresAt: expiresInSec === null ? null : new Date(NOW_MS + expiresInSec * 1000).toISOString(),
        },
        new SkipCounter(),
      ),
    );
  const get = (app: Parameters<typeof call>[1], query = '') => call<RecordDetail>(cameraHandler, app, `/api/cameras/windy-like%3A1${query}`, { params: { id: 'windy-like:1' } });

  test('a link about to expire is renewed from the provider before the camera is shown', async () => {
    const src = fakeSource(camDef, [snap('old', 30)], { lookup: () => snap('new', 600) });
    const { app } = testApp([src], { env });
    await call(layerHandler(CAMERAS), app, '/api/cameras');
    const r = await get(app);
    assert.equal(r.status, 200);
    assert.deepEqual(src.lookups, ['1']);
    assert.equal(r.body.data?.refreshed, true);
    assert.match(r.body.data?.playback?.url ?? '', /t=new/);
  });

  test('a link with plenty of time left is not renewed, unless asked', async () => {
    const src = fakeSource(camDef, [snap('old', 3000)], { lookup: () => snap('new', 600) });
    const { app } = testApp([src], { env });
    await call(layerHandler(CAMERAS), app, '/api/cameras');
    assert.match((await get(app)).body.data?.playback?.url ?? '', /t=old/);
    assert.equal(src.lookups.length, 0);
    assert.match((await get(app, '?refresh=1')).body.data?.playback?.url ?? '', /t=new/);
  });

  test('when the provider no longer knows the camera, that is the answer', async () => {
    const src = fakeSource(camDef, [snap('old', 30)], { lookup: () => null });
    const { app } = testApp([src], { env });
    await call(layerHandler(CAMERAS), app, '/api/cameras');
    const r = await get(app);
    assert.equal(r.status, 404);
    assert.match(r.body.errors[0]?.message ?? '', /no longer lists/);
  });

  test('when the provider cannot be reached, the copy already held is shown and the failure is recorded', async () => {
    const src = fakeSource(camDef, [snap('old', 30)], { lookup: () => new ConnectorError('unavailable', 'windy.test returned HTTP 503.', { sourceId: 'windy-like' }) });
    const { app } = testApp([src], { env });
    await call(layerHandler(CAMERAS), app, '/api/cameras');
    const r = await get(app);
    assert.equal(r.status, 200);
    assert.equal(r.body.data?.refreshed, false);
    assert.match(r.body.data?.playback?.url ?? '', /t=old/);
    assert.equal(app.rt.health.get('windy-like')?.status, 'unavailable');
  });

  test('with no copy held, a failed lookup is an error, and the key a provider echoed is scrubbed', async () => {
    const src = fakeSource(camDef, [], {
      lookup: () => new ConnectorError('unavailable', `Provider said: invalid key ${env.WINDY_LIKE_API_KEY}`, { sourceId: 'windy-like', hint: `Check ${env.WINDY_LIKE_API_KEY}` }),
    });
    const { app } = testApp([src], { env });
    const r = await get(app);
    assert.equal(r.status, 502);
    assert.equal(r.body.errors[0]?.code, 'provider_unavailable');
    assert.ok(!r.text.includes(env.WINDY_LIKE_API_KEY), 'the key must not appear in the response');
    assert.match(r.body.errors[0]?.message ?? '', /invalid key/);
  });
});

describe('camera playback', () => {
  const camDef = defFor('cams', { category: 'camera' });
  const build = (id: string, media: Parameters<typeof buildCameraRecord>[2]['media']): WtRecord =>
    must(buildCameraRecord(camDef, NOW, { nativeId: id, title: `Camera ${id}`, lon: 78, lat: 17, media, provider: 'test' }, new SkipCounter()));

  const reply = (status: number, text: string, headers: Record<string, string> = {}): SafeFetchResult => ({
    finalUrl: 'https://video.test/live.m3u8',
    status,
    ok: status >= 200 && status < 300,
    contentType: 'application/vnd.apple.mpegurl',
    headers,
    bytes: text.length,
    text,
    redirects: 0,
    address: '203.0.113.9',
  });
  const playlist = (...lines: string[]): string => ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:6', '#EXT-X-MEDIA-SEQUENCE:1', ...lines].join('\n');
  const LIVE = playlist(`#EXT-X-PROGRAM-DATE-TIME:${isoAgo(20)}`, '#EXTINF:6.0,', 'a.ts', '#EXTINF:6.0,', 'b.ts');
  const ENDED = playlist('#EXTINF:6.0,', 'a.ts', '#EXT-X-ENDLIST');

  function setup(answer: (url: string) => SafeFetchResult | Error, env: Record<string, string> = {}) {
    const fetched: { url: string; opts: SafeFetchOptions | undefined }[] = [];
    const src = fakeSource(camDef, [build('hls', { hlsUrl: 'https://video.test/live.m3u8' }), build('snap', { imageUrl: 'https://img.test/a.jpg' }), build('dash', { dashUrl: 'https://video.test/live.mpd' })]);
    const t = testApp([src], {
      env,
      safeFetch: async (url, opts) => {
        fetched.push({ url, opts });
        const r = answer(url);
        if (r instanceof Error) throw r;
        return r;
      },
    });
    return { ...t, fetched };
  }
  const stream = (app: Parameters<typeof call>[1], id: string, query = '', headers: Record<string, string> = {}) =>
    call<CameraStreamData>(cameraStreamHandler, app, `/api/cameras/${encodeURIComponent(id)}/stream${query}`, { params: { id }, headers });

  test('without ?verify nothing is fetched and a provider stream is only a STREAM', async () => {
    const { app, fetched } = setup(() => reply(200, LIVE));
    const r = await stream(app, 'cams:hls');
    assert.equal(r.body.data?.playback.badge, 'STREAM');
    assert.equal(r.body.data?.playback.verification, null);
    assert.equal(fetched.length, 0);
  });

  test('a playlist with a recent segment earns LIVE, and the server sends the page origin to read the CORS answer', async () => {
    const { app, fetched } = setup(() => reply(200, LIVE, { 'access-control-allow-origin': 'https://wt.example' }));
    const r = await stream(app, 'cams:hls', '?verify=1', { origin: 'https://wt.example' });
    const p = must(r.body.data).playback;
    assert.equal(p.badge, 'LIVE');
    assert.equal(p.verification?.verdict, 'live_confirmed');
    assert.equal(p.verification?.browserPlayable, 'likely');
    assert.equal(fetched.length, 1);
    assert.equal(fetched[0]?.url, 'https://video.test/live.m3u8');
    assert.equal(fetched[0]?.opts?.origin, 'https://wt.example');
    assert.ok((fetched[0]?.opts?.maxBytes ?? Infinity) <= 256 * 1024, 'only the small playlist is read, never video');
  });

  test('a recording is NOT LIVE; a 404 is NOT LIVE too', async () => {
    const ended = await stream(setup(() => reply(200, ENDED)).app, 'cams:hls', '?verify=1');
    assert.equal(ended.body.data?.playback.badge, 'NOT LIVE');
    const gone = await stream(setup(() => reply(404, 'nope')).app, 'cams:hls', '?verify=1');
    assert.equal(gone.body.data?.playback.badge, 'NOT LIVE');
    assert.match(gone.body.data?.playback.label ?? '', /HTTP 404/);
  });

  test('a refusal or a network failure of OUR check is not evidence that the stream is down', async () => {
    const forbidden = await stream(setup(() => reply(403, 'forbidden')).app, 'cams:hls', '?verify=1');
    assert.equal(forbidden.body.data?.playback.badge, 'STREAM');
    assert.equal(forbidden.body.data?.playback.verification?.verdict, 'check_failed');
    assert.match(forbidden.body.data?.playback.label ?? '', /HTTP 403/);
    const refused = await stream(setup(() => new ConnectorError('invalid_request', 'URL rejected: video.test resolves to a non-public address.')).app, 'cams:hls', '?verify=1');
    assert.equal(refused.body.data?.playback.badge, 'STREAM');
    assert.match(refused.body.data?.playback.label ?? '', /could not complete/);
    const crashed = await stream(setup(() => new Error('socket exploded')).app, 'cams:hls', '?verify=1');
    assert.equal(crashed.body.data?.playback.badge, 'STREAM');
    assert.ok(!crashed.text.includes('socket exploded'), 'an unexpected failure does not leak its message');
  });

  test('a master playlist whose variant is open-ended without timestamps stays STREAM first, then earns LIVE once mediaSequence advances', async () => {
    let seq = 8914;
    const master = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-STREAM-INF:BANDWIDTH=121811,RESOLUTION=1280x720', 'chunklist.m3u8'].join('\n');
    const chunklist = () => ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:10', `#EXT-X-MEDIA-SEQUENCE:${seq}`, '#EXTINF:10.0,', `seg_${seq}.ts`].join('\n');
    const { app, clock, fetched } = setup((u) =>
      u.endsWith('chunklist.m3u8') ? reply(200, chunklist(), { 'access-control-allow-origin': '*' }) : reply(200, master, { 'access-control-allow-origin': '*' }),
    );
    const first = await stream(app, 'cams:hls', '?verify=1');
    assert.equal(first.body.data?.playback.badge, 'STREAM', 'one timeless snapshot cannot prove segments are advancing');
    assert.equal(first.body.data?.playback.verification?.verdict, 'live_likely');
    assert.equal(fetched.length, 2, 'master playlist + first variant playlist');

    clock.advance(11_000);
    seq = 8915;
    const second = await stream(app, 'cams:hls', '?verify=1');
    assert.equal(second.body.data?.playback.badge, 'LIVE', 'advancing EXT-X-MEDIA-SEQUENCE proves live segment production');
    assert.equal(second.body.data?.playback.verification?.verdict, 'live_confirmed');
    assert.match(second.body.data?.playback.verification?.reason ?? '', /advanced from 8914 to 8915/);
  });

  test('repeated checks within a minute reuse the answer, then ask again', async () => {
    const { app, clock, fetched } = setup(() => reply(200, LIVE));
    await stream(app, 'cams:hls', '?verify=1');
    await stream(app, 'cams:hls', '?verify=1');
    assert.equal(fetched.length, 1);
    clock.advance(61_000);
    await stream(app, 'cams:hls', '?verify=1');
    assert.equal(fetched.length, 2);
  });

  test('a snapshot and a DASH stream are not fetched, and the answer says why', async () => {
    const { app, fetched } = setup(() => reply(200, LIVE));
    const snap = await stream(app, 'cams:snap', '?verify=1');
    assert.equal(snap.body.data?.playback.badge, 'SNAPSHOT');
    assert.ok(snap.body.data?.playback.notes.some((n) => /Nothing to verify/.test(n)));
    const dash = await stream(app, 'cams:dash', '?verify=1');
    assert.equal(dash.body.data?.playback.mode, 'dash');
    assert.ok(dash.body.data?.playback.notes.some((n) => /DASH streams are not checked/.test(n)));
    assert.equal(fetched.length, 0);
  });

  test('the page origin comes from configuration first, ignores nonsense, and is never taken from forwarding headers', async () => {
    const a = setup(() => reply(200, LIVE), { PUBLIC_ORIGIN: 'https://configured.example/some/path' });
    await stream(a.app, 'cams:hls', '?verify=1', { origin: 'https://other.example' });
    assert.equal(a.fetched[0]?.opts?.origin, 'https://configured.example');
    const b = setup(() => reply(200, LIVE));
    await stream(b.app, 'cams:hls', '?verify=1', { origin: 'null', 'x-forwarded-host': 'evil.example', referer: 'https://wt.example/page?x=1' });
    assert.equal(b.fetched[0]?.opts?.origin, 'https://wt.example');
    const c = setup(() => reply(200, LIVE));
    await stream(c.app, 'cams:hls', '?verify=1', { 'x-forwarded-host': 'evil.example' });
    assert.equal(c.fetched[0]?.opts?.origin, undefined);
    assert.equal((await stream(c.app, 'cams:hls', '?verify=1')).body.data?.playback.verification?.browserPlayable, 'unknown');
  });

  test('a verify costs more of the caller\'s allowance than a plain read', async () => {
    const { app } = setup(() => reply(200, LIVE), { API_RATE_BURST: '5', API_RATE_PER_SEC: '0.1' });
    assert.equal((await stream(app, 'cams:hls', '?verify=1')).status, 200);
    const second = await stream(app, 'cams:hls', '?verify=1');
    assert.equal(second.status, 429);
    assert.equal((await stream(app, 'cams:hls')).status, 200, 'a plain read still fits in what is left');
  });

  test('the camera detail route carries the same honest playback description', async () => {
    const { app } = setup(() => reply(200, LIVE));
    const r = await call<RecordDetail>(cameraHandler, app, '/api/cameras/cams%3Asnap', { params: { id: 'cams:snap' } });
    const p = must(r.body.data?.playback) as CameraPlayback;
    assert.equal(p.badge, 'SNAPSHOT');
    assert.equal(p.proxied, false);
  });
});

describe('search', () => {
  const airportDef = defFor('ourairports', { category: 'infrastructure', dataMode: 'static_reference', freshness: null });
  const airport = (ident: string, iata: string | null, name: string): WtRecord =>
    pointRecord(airportDef, ident, 78.4, 17.2, { title: name, meta: { kind: 'airport', ident, iataCode: iata, icaoCode: ident, municipality: 'Hyderabad' } });
  const planeDef = defFor('adsb', { category: 'aircraft' });
  const plane = (id: string, callsign: string): WtRecord => pointRecord(planeDef, id, 77, 18, { title: callsign, meta: { callsign, icao24: id } });
  const search = (app: Parameters<typeof call>[1], q: string) => call<SearchData>(searchHandler, app, `/api/search?${q}`);

  function setup() {
    const airports = fakeSource(airportDef, [airport('VOHS', 'HYD', 'Rajiv Gandhi International Airport')], {
      bboxMode: 'native',
      searchable: true,
      // like the real OurAirports connector, apply the text to names and codes
      filterQ: (r, q) => JSON.stringify([r.title, r.meta]).toLowerCase().includes(q.toLowerCase()),
    });
    const t = testApp([airports]);
    t.app.index.put([plane('ab12cd', 'UAL123'), plane('ef34aa', 'UAL1234')], NOW_MS);
    return { ...t, airports };
  }

  test('finds places, loaded records by identifier, and airports, best match first', async () => {
    const { app, airports } = setup();
    const places = await search(app, 'q=andhra');
    assert.equal(places.body.data?.places[0]?.id, 'region:IN-AP');
    assert.deepEqual(places.body.data?.places[0]?.centre && Object.keys(places.body.data.places[0].centre), ['lon', 'lat']);

    const callsBefore = airports.calls.length;
    const flights = await search(app, 'q=ual123');
    assert.deepEqual(flights.body.data?.hits.map((h) => [h.record.title, h.matchedOn]), [['UAL123', 'identifier'], ['UAL1234', 'identifier']]);
    assert.equal(flights.body.data?.hits[0]?.record.original, undefined);
    assert.equal(airports.calls.length, callsBefore + 1, 'the airport index is asked too, and had nothing for this text');

    const hyd = await search(app, 'q=hyd');
    assert.equal(hyd.body.data?.hits[0]?.record.id, 'ourairports:VOHS');
    assert.equal(hyd.body.data?.hits[0]?.matchedOn, 'identifier');
    assert.equal(airports.calls.at(-1)?.q, 'hyd');
    assert.equal(airports.calls.at(-1)?.bbox, null);
    assert.equal(hyd.body.data?.coverage.airportsSearched, true);
    assert.equal(hyd.body.meta.sources[0]?.sourceId, 'ourairports');
  });

  test('an airport found once can then be opened by id', async () => {
    const { app } = setup();
    await search(app, 'q=hyd');
    const r = await call<RecordDetail>(recordHandler, app, '/api/records/ourairports%3AVOHS', { params: { id: 'ourairports:VOHS' } });
    assert.equal(r.status, 200);
    assert.equal(r.body.data?.record.title, 'Rajiv Gandhi International Airport');
  });

  test('a source that ignores the text cannot add unrelated records to the answer', async () => {
    // No filterQ: this stand-in returns everything it has, whatever it is asked, as a faulty provider might.
    const careless = fakeSource(airportDef, [airport('VOHS', 'HYD', 'Rajiv Gandhi International Airport'), airport('VIDP', 'DEL', 'Indira Gandhi International Airport')], { bboxMode: 'native', searchable: true });
    const { app } = testApp([careless]);
    const none = await search(app, 'q=zzqqxx');
    assert.equal(none.status, 200);
    assert.deepEqual(none.body.data?.hits, [], 'nothing mentions the text, so nothing is listed');
    assert.equal(none.body.data?.coverage.airportsSearched, true, 'the source was asked');
    // Text that one record really mentions lists that record and not the other.
    const gandhi = await search(app, 'q=rajiv');
    assert.deepEqual(gandhi.body.data?.hits.map((h) => h.record.id), ['ourairports:VOHS']);
  });

  test('airports are asked only when they could matter', async () => {
    const { app, airports } = setup();
    await search(app, 'q=hy'); // too short for a provider-side search
    await search(app, 'q=hyd&categories=aircraft'); // the caller wants only aircraft
    assert.equal(airports.calls.length, 0);
    const off = testApp([fakeSource(airportDef, [airport('VOHS', 'HYD', 'Airport')], { searchable: true })], { env: { DISABLED_SOURCES: 'ourairports' } });
    const r = await search(off.app, 'q=hyd');
    assert.equal(r.body.data?.coverage.airportsSearched, false);
  });

  test('when airports cannot be searched the rest of the answer still comes back, with the reason', async () => {
    const { app, airports } = setup();
    airports.failure = new ConnectorError('unavailable', 'ourairports.test returned HTTP 503.', { sourceId: 'ourairports' });
    const r = await search(app, 'q=ual123');
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.equal(r.body.data?.hits.length, 2);
    assert.equal(r.body.errors[0]?.code, 'provider_unavailable');
    assert.ok(r.body.data?.coverage.notes.some((n) => /could not be searched/.test(n)));
  });

  test('it says plainly what it does not cover', async () => {
    const { app } = setup();
    const r = await search(app, 'q=anything');
    const notes = must(r.body.data).coverage.notes.join(' ');
    assert.match(notes, /not been opened yet is not searched/);
    assert.match(notes, /Street, town and landmark search is not available/);
    assert.equal(r.body.data?.coverage.indexedRecords, app.index.size);
  });

  test('bad input is refused, and a too-short query is an empty answer, not an error', async () => {
    const { app } = setup();
    assert.equal((await call(searchHandler, app, '/api/search')).status, 400);
    assert.equal((await search(app, 'q=ual&limit=0')).status, 400);
    assert.equal((await search(app, 'q=ual&limit=51')).status, 400);
    assert.equal((await search(app, 'q=ual&categories=aircraft,nonsense')).status, 400);
    const short = await search(app, 'q=a');
    assert.equal(short.status, 200);
    assert.deepEqual(short.body.data?.hits, []);
    assert.ok(short.body.data?.coverage.notes.some((n) => /at least 2 characters/.test(n)));
  });
});

describe('inbound rate limit', () => {
  test('a caller who exceeds the burst gets a 429 with a Retry-After, and the body says when to retry', async () => {
    const { app } = testApp([fakeSource(quakeDef, [])], { env: { API_RATE_BURST: '3', API_RATE_PER_SEC: '0.1' } });
    for (let i = 0; i < 3; i++) assert.equal((await call(healthHandler, app, '/api/health')).status, 200);
    const r = await call(healthHandler, app, '/api/health');
    assert.equal(r.status, 429);
    assert.equal(r.body.errors[0]?.code, 'rate_limited');
    assert.ok(Number(r.res.headers.get('retry-after')) >= 1);
    assert.ok((r.body.errors[0]?.retryAfterSec ?? 0) >= 1);
  });

  test('X-Forwarded-For cannot be used to get extra allowance unless the deployment trusts its proxy', async () => {
    const hit = async (env: Record<string, string>) => {
      const { app } = testApp([fakeSource(quakeDef, [])], { env: { API_RATE_BURST: '1', API_RATE_PER_SEC: '0.1', ...env } });
      const a = await call(healthHandler, app, '/api/health', { headers: { 'x-forwarded-for': '203.0.113.1' } });
      const b = await call(healthHandler, app, '/api/health', { headers: { 'x-forwarded-for': '203.0.113.2' } });
      return [a.status, b.status];
    };
    assert.deepEqual(await hit({}), [200, 429], 'spoofed addresses share one bucket');
    assert.deepEqual(await hit({ TRUST_PROXY: '1' }), [200, 200], 'behind a trusted proxy each address has its own');
  });
});

describe('crash handling and the route table', () => {
  test('an unexpected exception becomes a generic 500 that leaks nothing, and the log is scrubbed', async () => {
    const lines: string[] = [];
    const password = 'hunter2hunter2';
    const log = createLogger({ secrets: [password], sink: (l) => lines.push(l) });
    const { app } = testApp([], { log });
    const boom = safely(async () => {
      throw new Error(`connection to postgres://wt:${password}@db failed`);
    });
    const r = await call(boom, app, '/api/anything');
    assert.equal(r.status, 500);
    assert.equal(r.body.errors[0]?.code, 'internal_error');
    assert.ok(!r.text.includes(password) && !r.text.includes('postgres'));
    assert.ok(lines.some((l) => l.includes('route crashed')), 'the failure is logged');
    assert.ok(!lines.join('\n').includes(password), 'and the log does not hold the password');
  });

  test('every route the specification requires has a handler', () => {
    for (const name of ['health', 'sources', 'cameras', 'camera', 'cameraStream', 'flights', 'vessels', 'news', 'events', 'earthquakes', 'fires', 'weather', 'infrastructure', 'search'] as const) {
      assert.equal(typeof handlers[name], 'function', name);
    }
  });
});
