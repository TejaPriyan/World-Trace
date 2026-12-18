/**
 * How the server uses the optional record store (PostgreSQL in production, a stand-in here).
 *
 * The sources and every stored copy below are SYNTHETIC. These tests prove WORLDTRACE's own rules:
 *  - what the server indexes is queued for the store, and a store that fails never fails a request;
 *  - a stored copy is the LAST resort for one record: memory first, then the provider, and only then the database;
 *  - a copy is always labelled as a copy, keeps the time it was fetched, only ever gets older, and is never
 *    put back into the in-memory index (so a search never lists it as if it were fresh);
 *  - a camera copy supplies a link and nothing more: "LIVE" is still earned by a check made now.
 * How PostgreSQL itself behaves is covered by pg-store.test.ts, migrations.test.ts and verify/db-check.mjs.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { WtRecord } from '../../src/core/types.ts';
import type { HealthData } from '../../src/server/handlers/health.ts';
import type { CameraStreamData, RecordDetail } from '../../src/server/handlers/records.ts';
import type { SearchData } from '../../src/server/handlers/search.ts';
import type { StoreStatus } from '../../src/server/store.ts';
import { buildCameraRecord } from '../../src/connectors/cameras/common.ts';
import { ConnectorError } from '../../src/core/errors.ts';
import { silentLogger } from '../../src/core/log.ts';
import { SkipCounter, makeRecord } from '../../src/core/record.ts';
import { createApp } from '../../src/server/app.ts';
import { describeDatabase, healthHandler } from '../../src/server/handlers/health.ts';
import { cameraHandler, cameraStreamHandler, recordHandler, storedCopyNote } from '../../src/server/handlers/records.ts';
import { searchHandler } from '../../src/server/handlers/search.ts';
import { CAMERAS, EARTHQUAKES } from '../../src/server/layer-specs.ts';
import { layerHandler } from '../../src/server/layers.ts';
import { NOW, NOW_MS } from '../helpers.ts';
import { call, defFor, fakeSource, fakeStore, testApp } from './app-helpers.ts';

const isoAgo = (sec: number): string => new Date(NOW_MS - sec * 1000).toISOString();
const must = <T>(v: T | null | undefined, what = 'value'): T => {
  assert.ok(v !== null && v !== undefined, `${what} should exist`);
  return v;
};

const quakeDef = defFor('quakes', { category: 'earthquake' });
const camDef = defFor('cams', { category: 'camera' });

/** A quake as the server would have judged it when it was fetched `ageSec` ago: "live" then, so any ageing is visible. */
function quakeCopy(nativeId: string, ageSec: number): WtRecord {
  const at = isoAgo(ageSec);
  return {
    ...makeRecord(quakeDef, at, { nativeId, title: `M 4.0 - ${nativeId}`, geometry: { type: 'Point', coordinates: [78.5, 17.4] }, observedAt: at, meta: {} }),
    freshness: 'live',
    freshnessBasis: 'feed',
  };
}

function cameraCopy(nativeId: string, ageSec: number, media: Parameters<typeof buildCameraRecord>[2]['media'], extra: { snapshotExpiresAt?: string } = {}): WtRecord {
  const rec = must(
    buildCameraRecord(camDef, isoAgo(ageSec), { nativeId, title: `Camera ${nativeId}`, lon: 78, lat: 17, media, provider: 'test', ...extra }, new SkipCounter()),
  );
  return { ...rec, freshness: 'live', freshnessBasis: 'feed' };
}

const detail = (app: Parameters<typeof call>[1], id: string, query = '') =>
  call<RecordDetail>(recordHandler, app, `/api/records/${encodeURIComponent(id)}${query}`, { params: { id } });

const unavailable = (): ConnectorError => new ConnectorError('unavailable', 'quakes.test returned HTTP 503.', { sourceId: 'quakes' });

describe('the store is fed by what the server indexes', () => {
  test('records a layer brings in are queued for the store', async () => {
    const store = fakeStore();
    const src = fakeSource(quakeDef, [quakeCopy('a', 0), quakeCopy('b', 0)]);
    const { app } = testApp([src], { store });
    const r = await call<WtRecord[]>(layerHandler(EARTHQUAKES), app, '/api/earthquakes');
    assert.equal(r.status, 200);
    assert.deepEqual(store.enqueued.flat().map((x) => x.id).sort(), ['quakes:a', 'quakes:b']);
    assert.equal(store.gets.length, 0, 'writing a record never reads the store');
  });

  test('a record renewed by a provider lookup is queued too', async () => {
    const store = fakeStore();
    const renewed = quakeCopy('a', 0);
    const src = fakeSource(quakeDef, [], { bboxMode: 'native', lookup: () => renewed });
    const { app } = testApp([src], { store });
    const r = await detail(app, 'quakes:a');
    assert.equal(r.status, 200);
    assert.equal(r.body.data?.refreshed, true);
    assert.deepEqual(store.enqueued.flat().map((x) => x.id), ['quakes:a']);
  });

  test('a store that throws when records are queued never fails the request', async () => {
    const store = fakeStore();
    store.throwOnEnqueue = new Error('queue exploded');
    const { app } = testApp([fakeSource(quakeDef, [quakeCopy('a', 0)])], { store });
    const r = await call<WtRecord[]>(layerHandler(EARTHQUAKES), app, '/api/earthquakes');
    assert.equal(r.status, 200);
    assert.equal(r.body.data?.length, 1);
    assert.equal(app.index.size, 1, 'the in-memory index still holds the record');
  });

  test('DATABASE_URL makes a store without connecting; without it, or with store:null, there is none', async () => {
    const url = 'postgres://wt:hunter22pass@127.0.0.1:1/wt';
    const withUrl = createApp({ env: { DATABASE_URL: url }, connectors: [], log: silentLogger });
    try {
      const store = must(withUrl.store, 'a store');
      assert.equal(store.status().connected, null, 'creating the app must not open a connection');
      assert.equal(store.status().queued, 0);
    } finally {
      await withUrl.store?.close();
    }
    assert.equal(createApp({ env: {}, connectors: [], log: silentLogger }).store, null);
    assert.equal(createApp({ env: { DATABASE_URL: url }, connectors: [], log: silentLogger, store: null }).store, null);
  });
});

describe('a stored copy is the last resort for one record', () => {
  test('a record held in memory is served from memory and the store is never read', async () => {
    const store = fakeStore();
    store.saved.set('quakes:a', quakeCopy('a', 7200));
    const { app } = testApp([fakeSource(quakeDef, [quakeCopy('a', 0)])], { store });
    await call(layerHandler(EARTHQUAKES), app, '/api/earthquakes');
    const r = await detail(app, 'quakes:a');
    assert.equal(r.status, 200);
    assert.equal(r.body.data?.fromStorage, false);
    assert.equal(r.body.data?.record.fetchedAt, NOW, 'the fresh copy, not the stored one');
    assert.deepEqual(store.gets, []);
    assert.equal(r.body.meta.notes?.length ?? 0, 0);
  });

  test('when the provider cannot be asked, the copy is shown as a copy: its own fetch time, aged, and not put back in the index', async () => {
    const store = fakeStore();
    const old = quakeCopy('old', 7200);
    assert.equal(old.freshness, 'live', 'the copy was "live" when it was fetched');
    store.saved.set('quakes:old', old);
    const src = fakeSource(quakeDef, [], { lookup: () => unavailable() });
    const { app } = testApp([src], { store });

    const r = await detail(app, 'quakes:old');
    assert.equal(r.status, 200);
    const d = must(r.body.data);
    assert.equal(d.fromStorage, true);
    assert.equal(d.refreshed, false);
    assert.equal(d.record.id, 'quakes:old');
    assert.equal(d.record.fetchedAt, isoAgo(7200), 'it keeps the time it was fetched');
    assert.equal(d.record.freshness, 'expired', 'two hours old against a one-hour rule: no longer "live"');
    assert.ok(r.body.meta.notes?.includes(storedCopyNote(isoAgo(7200))), 'the response says it is a copy and when it was fetched');
    assert.equal(r.body.meta.sources[0]?.fetchedAt, isoAgo(7200), 'the source report quotes the copy, not now');
    assert.equal(r.body.meta.sources[0]?.status, 'unavailable', 'the provider failure is still on record');
    assert.equal(app.rt.health.get('quakes')?.status, 'unavailable');
    assert.equal(app.index.get('quakes:old'), undefined, 'a stored copy is not re-indexed as if it were just seen');
    assert.deepEqual(store.enqueued, [], 'and it is not written back as if it were new');
    assert.deepEqual(src.lookups, ['old']);
  });

  test('without a copy, the provider failure is the answer', async () => {
    const store = fakeStore();
    const { app } = testApp([fakeSource(quakeDef, [], { lookup: () => unavailable() })], { store });
    const r = await detail(app, 'quakes:nothing');
    assert.equal(r.status, 502);
    assert.equal(r.body.errors[0]?.code, 'provider_unavailable');
    assert.deepEqual(store.gets, ['quakes:nothing']);
  });

  test('a provider that says outright it no longer has the record is believed, not second-guessed by an old copy', async () => {
    const store = fakeStore();
    store.saved.set('quakes:gone', quakeCopy('gone', 600));
    const { app } = testApp([fakeSource(quakeDef, [], { lookup: () => null })], { store });
    const r = await detail(app, 'quakes:gone');
    assert.equal(r.status, 404);
    assert.match(r.body.errors[0]?.message ?? '', /no longer lists/);
    assert.deepEqual(store.gets, []);
  });

  test('a list-style source that is down falls back to the copy, and the store is asked once', async () => {
    const store = fakeStore();
    store.saved.set('quakes:old', quakeCopy('old', 1800));
    const src = fakeSource(quakeDef, []);
    src.failure = unavailable();
    const { app } = testApp([src], { store });
    const r = await detail(app, 'quakes:old');
    assert.equal(r.status, 200);
    assert.equal(r.body.data?.fromStorage, true);
    assert.equal(r.body.data?.record.freshness, 'stale', 'half an hour against a ten-minute / one-hour rule');
    assert.deepEqual(store.gets, ['quakes:old'], 'one read, not one per fallback step');
    assert.equal(app.index.size, 0);
  });

  test('a list-style source that answers without the record still yields the copy, labelled as one', async () => {
    const store = fakeStore();
    store.saved.set('quakes:old', quakeCopy('old', 5000));
    const { app } = testApp([fakeSource(quakeDef, [quakeCopy('other', 0)])], { store });
    const r = await detail(app, 'quakes:old');
    assert.equal(r.status, 200);
    assert.equal(r.body.data?.fromStorage, true);
    assert.equal(r.body.data?.record.freshness, 'expired');
    assert.deepEqual(store.gets, ['quakes:old']);
    assert.equal(app.index.get('quakes:old'), undefined);
    assert.ok(app.index.get('quakes:other'), 'what the source did list is indexed as usual');
  });

  test('an area-based source that has not been asked about this place can still open a stored record, without calling the provider', async () => {
    const store = fakeStore();
    store.saved.set('planes:abc123', { ...quakeCopy('abc123', 900), id: 'planes:abc123', sourceId: 'planes', category: 'aircraft' });
    const area = fakeSource(defFor('planes', { category: 'aircraft' }), [], { bboxMode: 'native' });
    const { app } = testApp([area], { store });
    const r = await detail(app, 'planes:abc123');
    assert.equal(r.status, 200);
    assert.equal(r.body.data?.fromStorage, true);
    assert.equal(area.calls.length, 0);
  });

  test('with no store, "not found" stays "not found"', async () => {
    const area = fakeSource(defFor('planes', { category: 'aircraft' }), [], { bboxMode: 'native' });
    const { app } = testApp([area]);
    const r = await detail(app, 'planes:abc123');
    assert.equal(r.status, 404);
    assert.equal(app.store, null);
  });

  test('a row that belongs to another source is not this record', async () => {
    const store = fakeStore();
    const area = fakeSource(quakeDef, [], { bboxMode: 'native' });
    const { app } = testApp([area], { store });
    store.saved.set('quakes:x', { ...quakeCopy('x', 100), sourceId: 'somebody-else' });
    assert.equal((await detail(app, 'quakes:x')).status, 404, 'wrong source id inside the row');
    store.saved.set('quakes:y', quakeCopy('z', 100));
    assert.equal((await detail(app, 'quakes:y')).status, 404, 'a row whose own id is not the id asked for');
  });

  test('a store that throws when read is treated as having no copy, never as a server error', async () => {
    const store = fakeStore();
    store.throwOnGet = new Error('connection refused to db.internal');
    const area = fakeSource(quakeDef, [], { bboxMode: 'native' });
    const { app } = testApp([area], { store });
    const r = await detail(app, 'quakes:x');
    assert.equal(r.status, 404);
    assert.ok(!r.text.includes('db.internal'), 'nothing about the database leaks into the response');
  });
});

describe('cameras read back from the store', () => {
  const streamOf = (app: Parameters<typeof call>[1], id: string, query = '') =>
    call<CameraStreamData>(cameraStreamHandler, app, `/api/cameras/${encodeURIComponent(id)}/stream${query}`, { params: { id } });
  const cameraOf = (app: Parameters<typeof call>[1], id: string) =>
    call<RecordDetail>(cameraHandler, app, `/api/cameras/${encodeURIComponent(id)}`, { params: { id } });
  const area = () => fakeSource(camDef, [], { bboxMode: 'native' });

  test('a stored stream is still only a STREAM: the copy supplies a link, not proof that it is live', async () => {
    const store = fakeStore();
    store.saved.set('cams:hls', cameraCopy('hls', 7200, { hlsUrl: 'https://video.test/live.m3u8' }));
    const { app } = testApp([area()], { store });
    const r = await cameraOf(app, 'cams:hls');
    assert.equal(r.status, 200);
    assert.equal(r.body.data?.fromStorage, true);
    assert.equal(r.body.data?.playback?.badge, 'STREAM');
    assert.equal(r.body.data?.record.freshness, 'expired');
    assert.ok(r.body.meta.notes?.some((n) => /copy that this server saved earlier/.test(n)));
    const s = await streamOf(app, 'cams:hls');
    assert.equal(s.body.data?.fromStorage, true);
    assert.equal(s.body.data?.playback.badge, 'STREAM');
  });

  test('a stored stream becomes LIVE only when the playlist is checked now, whatever the age of the copy', async () => {
    const store = fakeStore();
    store.saved.set('cams:hls', cameraCopy('hls', 7200, { hlsUrl: 'https://video.test/live.m3u8' }));
    const playlist = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:6', '#EXT-X-MEDIA-SEQUENCE:1', `#EXT-X-PROGRAM-DATE-TIME:${isoAgo(20)}`, '#EXTINF:6.0,', 'a.ts', '#EXTINF:6.0,', 'b.ts'].join('\n');
    const { app } = testApp([area()], {
      store,
      safeFetch: async () => ({
        finalUrl: 'https://video.test/live.m3u8',
        status: 200,
        ok: true,
        contentType: 'application/vnd.apple.mpegurl',
        headers: {},
        bytes: playlist.length,
        text: playlist,
        redirects: 0,
        address: '203.0.113.9',
      }),
    });
    const s = await streamOf(app, 'cams:hls', '?verify=1');
    assert.equal(s.status, 200);
    assert.equal(s.body.data?.fromStorage, true);
    assert.equal(s.body.data?.playback.badge, 'LIVE');
    assert.equal(s.body.data?.playback.verification?.verdict, 'live_confirmed');
  });

  test('a stored snapshot is still a still image, and an expired link is called expired', async () => {
    const store = fakeStore();
    store.saved.set('cams:snap', cameraCopy('snap', 7200, { imageUrl: 'https://img.test/a.jpg' }, { snapshotExpiresAt: isoAgo(3600) }));
    const { app } = testApp([area()], { store });
    const r = await cameraOf(app, 'cams:snap');
    assert.equal(r.status, 200);
    assert.equal(r.body.data?.playback?.badge, 'SNAPSHOT');
    assert.equal(r.body.data?.playback?.expired, true);
    assert.match(r.body.data?.playback?.label ?? '', /Its link has expired/);
    assert.equal(r.body.data?.fromStorage, true);
  });

  test('the camera route does not hand out a stored record of another kind', async () => {
    const store = fakeStore();
    store.saved.set('quakes:old', quakeCopy('old', 100));
    const { app } = testApp([fakeSource(quakeDef, [], { bboxMode: 'native' }), area()], { store });
    const r = await cameraOf(app, 'quakes:old');
    assert.equal(r.status, 404);
    assert.match(r.body.errors[0]?.message ?? '', /not a camera record/);
    assert.deepEqual(store.gets, [], 'the category is checked before the store is read');
  });

  test('a camera layer still lists only what the provider returned now', async () => {
    const store = fakeStore();
    store.saved.set('cams:old', cameraCopy('old', 100, { hlsUrl: 'https://video.test/old.m3u8' }));
    const now = cameraCopy('now', 0, { imageUrl: 'https://img.test/now.jpg' });
    const src = fakeSource(camDef, [now]);
    const { app } = testApp([src], { store });
    const r = await call<WtRecord[]>(layerHandler(CAMERAS), app, '/api/cameras');
    assert.deepEqual(r.body.data.map((x) => x.id), ['cams:now'], 'a layer is never padded with stored copies');
    assert.deepEqual(store.gets, []);
  });
});

describe('search and the store', () => {
  test('a stored copy that was opened is not found by search, because it is not in the index', async () => {
    const store = fakeStore();
    store.saved.set('quakes:old', quakeCopy('old', 7200));
    const { app } = testApp([fakeSource(quakeDef, [], { lookup: () => unavailable() })], { store });
    assert.equal((await detail(app, 'quakes:old')).body.data?.fromStorage, true);
    const s = await call<SearchData>(searchHandler, app, '/api/search?q=old');
    assert.equal(s.status, 200);
    assert.deepEqual(s.body.data?.hits.map((h) => h.record.id), []);
    assert.equal(s.body.data?.coverage.indexedRecords, 0);
    assert.deepEqual(store.gets, ['quakes:old'], 'search itself never reads the store');
  });
});

describe('what health says about the store', () => {
  test('with a store, health passes its counts through and says what it is', async () => {
    const store = fakeStore({ written: 12, queued: 3, skipped: 5, lastWriteAt: isoAgo(30) });
    const { app } = testApp([fakeSource(quakeDef, [])], { store });
    const r = await call<HealthData>(healthHandler, app, '/api/health');
    assert.equal(r.status, 200);
    const db = must(r.body.data?.database);
    assert.equal(db.configured, true);
    assert.equal(db.mode, 'postgres');
    assert.ok(db.configured && db.store.written === 12 && db.store.queued === 3 && db.store.skipped === 5);
    assert.match(db.note, /12 rows written, 3 waiting/);
    assert.deepEqual(store.gets, [], 'health never reads records');
  });

  test('every state is described in words, and a failure is named without an address or a password', () => {
    const status = (over: Partial<StoreStatus>): StoreStatus => must(fakeStore(over).status());
    assert.deepEqual(describeDatabase(null).mode, 'memory');
    assert.match(describeDatabase(null).note, /forgotten when it restarts/);
    assert.match(describeDatabase(status({ connected: null })).note, /Nothing has been written yet/);
    assert.match(describeDatabase(status({ connected: true, written: 40, queued: 2 })).note, /40 rows written, 2 waiting/);
    const down = describeDatabase(status({ connected: false, queued: 77, lastError: 'The database refused the connection (code ECONNREFUSED).' }));
    assert.match(down.note, /last attempt failed\. The database refused the connection/);
    assert.match(down.note, /77 records are waiting/);
    const lossy = describeDatabase(status({ connected: true, dropped: 9, rejected: 4 }));
    assert.match(lossy.note, /9 records were dropped/);
    assert.match(lossy.note, /4 records were refused/);
    for (const d of [down, lossy]) assert.ok(!/postgres:\/\/|password|@/.test(d.note), d.note);
  });
});
