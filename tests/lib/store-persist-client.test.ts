import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AlertRule } from '../../src/lib/alerts.ts';
import { CLIENT_LIMITS, describeErrors, fetchCameraStream, fetchEnvelope, fetchLayer, fetchRecordDetail, fetchSearch, layerPath } from '../../src/lib/api-client.ts';
import type { AppState } from '../../src/lib/app-store.ts';
import {
  MAX_WALL,
  allRecords,
  createAppStore,
  emptyLayer,
  findRecord,
  initialState,
  selectRecord,
  setLayer,
  toggleLayer,
  toggleSaved,
  toggleWall,
  withBlocked,
  withDelta,
  withFailure,
  withSnapshot,
} from '../../src/lib/app-store.ts';
import { STORAGE_KEY, applyPrefs, clearPrefs, loadPrefs, prefsFromState, savePrefs } from '../../src/lib/persist.ts';
import type { StorageLike } from '../../src/lib/persist.ts';
import { createStore } from '../../src/lib/store.ts';
import { LAYER_IDS } from '../../src/lib/ui-layers.ts';
import { FakeServer, listBody } from './live-helpers.ts';
import { NOW, NOW_MS, point, rec } from './fixtures.ts';

const r1 = rec({ id: 'x:1', category: 'earthquake', geometry: point(1, 2), meta: { mag: 4 } });
const r2 = rec({ id: 'x:2', category: 'earthquake', geometry: point(3, 4), meta: { mag: 5 } });
const read = (records = [r1, r2]) => ({ records, truncated: false, generatedAt: NOW, sources: [], errors: [] });

describe('store', () => {
  it('tells subscribers only when something changed', () => {
    const s = createStore({ a: 1, b: 'x' });
    let calls = 0;
    const off = s.subscribe(() => calls++);
    s.set({ a: 1 });
    assert.equal(calls, 0);
    s.set({ a: 2 });
    assert.equal(calls, 1);
    s.set((st) => ({ b: `${st.b}y` }));
    assert.equal(calls, 2);
    assert.deepEqual(s.get(), { a: 2, b: 'xy' });
    off();
    s.set({ a: 3 });
    assert.equal(calls, 2);
  });
});

describe('layer state transitions', () => {
  it('replaces records on a snapshot and bumps the version', () => {
    const a = withSnapshot(emptyLayer('loading'), read(), 'poll', NOW_MS, null);
    assert.equal(a.status, 'ready');
    assert.equal(a.records.length, 2);
    assert.equal(a.byId.get('x:2'), r2);
    assert.equal(a.total, 2);
    assert.equal(a.okAtMs, NOW_MS);
    const b = withSnapshot(a, read([r1]), 'stream', NOW_MS + 1, null);
    assert.equal(b.records.length, 1);
    assert.ok(b.version > a.version);
    assert.equal(b.via, 'stream');
  });

  it('says why a layer is empty', () => {
    const e = withSnapshot(emptyLayer(), { ...read([]), emptyReason: 'missing_credentials', emptyDetail: 'No key.' }, 'poll', NOW_MS, null);
    assert.equal(e.emptyReason, 'missing_credentials');
    assert.equal(e.emptyDetail, 'No key.');
    assert.equal(withSnapshot(emptyLayer(), read([]), 'poll', NOW_MS, null).emptyReason, 'no_results');
    assert.equal(withSnapshot(emptyLayer(), read(), 'poll', NOW_MS, null).emptyReason, null);
  });

  it('applies deltas without losing records it was not told about', () => {
    const a = withSnapshot(emptyLayer(), read(), 'stream', NOW_MS, null);
    const r3 = rec({ id: 'x:3', category: 'earthquake', meta: { mag: 3 } });
    const d = withDelta(a, { upserts: [r3], removed: ['x:1'], generatedAt: NOW, sources: [], notes: [], errors: [], truncated: false, total: 2 }, NOW_MS + 5);
    assert.deepEqual(d.records.map((r) => r.id).sort(), ['x:2', 'x:3']);
    assert.equal(d.okAtMs, NOW_MS + 5);
  });

  it('keeps the records on failure', () => {
    const a = withSnapshot(emptyLayer(), read(), 'poll', NOW_MS, null);
    const f = withFailure(a, [{ code: 'provider_timeout', message: 'slow' }]);
    assert.equal(f.status, 'error');
    assert.equal(f.records.length, 2);
    assert.equal(f.okAtMs, NOW_MS, 'the time of the last good read is not moved by a failure');
  });

  it('holds no records when blocked', () => {
    const b = withBlocked('Zoom in.');
    assert.equal(b.status, 'blocked');
    assert.equal(b.records.length, 0);
    assert.equal(b.blockedReason, 'Zoom in.');
  });
});

describe('app actions', () => {
  it('starts with every layer present and nothing loaded', () => {
    const s = initialState();
    assert.deepEqual(Object.keys(s.layers).sort(), [...LAYER_IDS].sort());
    assert.equal(allRecords(s).length, 0);
    assert.equal(s.selectedId, null);
  });

  it('selects a record and keeps its last known state when the layer drops it', () => {
    const store = createAppStore();
    setLayer(store, 'earthquakes', withSnapshot(emptyLayer(), read(), 'poll', NOW_MS, null));
    selectRecord(store, 'x:2');
    assert.equal(store.get().selected, r2);
    assert.equal(findRecord(store.get(), 'x:2'), r2);
    setLayer(store, 'earthquakes', withSnapshot(emptyLayer(), read([r1]), 'poll', NOW_MS, null));
    assert.equal(store.get().selectedId, 'x:2');
    assert.equal(store.get().selected, r2, 'the panel keeps showing what it last knew');
    const newer = { ...r2, title: 'updated' };
    setLayer(store, 'earthquakes', withSnapshot(emptyLayer(), read([r1, newer]), 'poll', NOW_MS, null));
    assert.equal(store.get().selected?.title, 'updated', 'and follows the record when it returns with newer data');
    selectRecord(store, null);
    assert.equal(store.get().selected, null);
    assert.equal(store.get().detail.status, 'idle');
  });

  it('resets the loaded detail when another record is selected', () => {
    const store = createAppStore();
    selectRecord(store, 'x:1');
    store.set({ detail: { id: 'x:1', status: 'ready', data: null, error: null, atMs: 1 } });
    selectRecord(store, 'x:1');
    assert.equal(store.get().detail.status, 'ready', 'selecting the same record again keeps it');
    selectRecord(store, 'x:2');
    assert.equal(store.get().detail.status, 'idle');
    assert.equal(store.get().detail.id, 'x:2');
  });

  it('toggles layers, the camera wall (with a cap) and saved items', () => {
    const store = createAppStore();
    toggleLayer(store, 'fires');
    assert.equal(store.get().enabled.fires, true);
    toggleLayer(store, 'fires', false);
    assert.equal(store.get().enabled.fires, false);
    for (let i = 0; i < MAX_WALL; i++) assert.equal(toggleWall(store, `cam${i}`), 'added');
    assert.equal(toggleWall(store, 'one-too-many'), 'full');
    assert.equal(toggleWall(store, 'cam0'), 'removed');
    assert.equal(store.get().wall.length, MAX_WALL - 1);
    assert.equal(toggleSaved(store, r1, NOW_MS), true);
    assert.equal(store.get().saved[0]?.position?.join(','), '1,2');
    assert.equal(toggleSaved(store, r1, NOW_MS), false);
    assert.equal(store.get().saved.length, 0);
  });
});

describe('persisted preferences', () => {
  const memory = (initial?: string): StorageLike & { data: Map<string, string> } => {
    const data = new Map<string, string>(initial === undefined ? [] : [[STORAGE_KEY, initial]]);
    return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) };
  };
  const rule: AlertRule = { id: 'r1', name: 'Quakes', enabled: true, createdAt: NOW, category: 'earthquake', area: { kind: 'circle', lon: 1, lat: 2, radiusKm: 50, label: 'Here' }, minMagnitude: 5, maxAgeMin: 60 };

  it('round-trips what the person set', () => {
    const store = createAppStore();
    store.set({ settings: { units: 'imperial', projection: 'mercator', darkBasemap: false, useStream: false }, rules: [rule], wall: ['c1', 'c2'] });
    toggleLayer(store, 'fires', true);
    toggleSaved(store, r1, NOW_MS);
    const mem = memory();
    assert.equal(savePrefs(mem, prefsFromState(store.get())), true);
    const back = applyPrefs(initialState(), loadPrefs(mem));
    assert.deepEqual(back.settings, { units: 'imperial', projection: 'mercator', darkBasemap: false, useStream: false });
    assert.equal(back.enabled.fires, true);
    assert.deepEqual(back.rules, [rule]);
    assert.deepEqual(back.wall, ['c1', 'c2']);
    assert.equal(back.saved[0]?.id, 'x:1');
  });

  it('never stores records, secrets or the live data', () => {
    const store = createAppStore();
    setLayer(store, 'earthquakes', withSnapshot(emptyLayer(), read(), 'poll', NOW_MS, null));
    const mem = memory();
    savePrefs(mem, prefsFromState(store.get()));
    const text = mem.data.get(STORAGE_KEY) ?? '';
    assert.doesNotMatch(text, /x:1|"records"|apikey|api_key|secret|token/i);
  });

  it('copes with storage that is missing, throws, or holds rubbish', () => {
    assert.deepEqual(loadPrefs(null), {});
    assert.deepEqual(loadPrefs(memory('{not json')), {});
    assert.deepEqual(loadPrefs(memory('"a string"')), {});
    assert.deepEqual(loadPrefs(memory('[1,2]')), {});
    const throwing: StorageLike = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('full');
      },
      removeItem: () => {
        throw new Error('blocked');
      },
    };
    assert.deepEqual(loadPrefs(throwing), {});
    assert.equal(savePrefs(throwing, prefsFromState(initialState())), false);
    assert.doesNotThrow(() => clearPrefs(throwing));
    assert.equal(savePrefs(null, prefsFromState(initialState())), false);
  });

  it('keeps good fields and drops bad ones', () => {
    const bad = JSON.stringify({
      settings: { units: 'furlongs', projection: 'globe', darkBasemap: 'yes', useStream: false },
      enabled: { fires: true, bogus: true, cameras: 'maybe' },
      rules: [rule, { id: 'x' }, { ...rule, id: 'r2', category: 'astrology' }, { ...rule, id: 'r3', maxAgeMin: 0 }, 5],
      saved: [{ id: 's', title: 't', category: 'camera', savedAt: NOW }, { id: 's2', title: 't', category: 'not-a-category', savedAt: NOW }],
      wall: ['a', 3, 'b'],
      timelineWindowMs: 5,
    });
    const p = loadPrefs(memory(bad));
    assert.equal(p.settings?.projection, 'globe');
    assert.equal(p.settings?.useStream, false);
    assert.equal(p.settings?.units, undefined);
    assert.equal(p.settings?.darkBasemap, undefined);
    assert.deepEqual(p.enabled, { fires: true });
    assert.deepEqual(p.rules?.map((r) => r.id), ['r1']);
    assert.deepEqual(p.saved?.map((s) => s.id), ['s']);
    assert.deepEqual(p.wall, ['a', 'b']);
    assert.equal(p.timelineWindowMs, undefined);
    const merged = applyPrefs(initialState(), p);
    assert.equal(merged.settings.units, 'metric', 'defaults fill the gaps');
    assert.equal(merged.enabled.cameras, true);
  });

  it('can be cleared', () => {
    const mem = memory('{}');
    clearPrefs(mem);
    assert.equal(mem.data.size, 0);
  });

  it('does not let preferences change which layers need a map area', () => {
    const merged: AppState = applyPrefs(initialState(), { enabled: { flights: true } });
    assert.equal(merged.enabled.flights, true);
  });
});

describe('api client', () => {
  const deps = (server: FakeServer) => ({ fetch: server.fetch });

  it('builds layer paths with the area and the limit', () => {
    assert.equal(layerPath('earthquakes'), `/api/earthquakes?limit=${CLIENT_LIMITS.earthquakes}`);
    assert.equal(new URL(`http://x${layerPath('flights', { bbox: [-1.234, 2, 3, 4.5] })}`).searchParams.get('bbox'), '-1.23,2,3,4.5');
    assert.equal(new URL(`http://x${layerPath('news', { limit: 7 })}`).searchParams.get('limit'), '7');
  });

  it('asks for no more than the server allows', async () => {
    const { LAYERS } = await import('../../src/server/layer-specs.ts');
    for (const id of LAYER_IDS) assert.ok(CLIENT_LIMITS[id] <= (LAYERS[id]?.maxLimit ?? 0), `${id}: ${CLIENT_LIMITS[id]} <= ${LAYERS[id]?.maxLimit}`);
  });

  it('reports an unreachable server, a non-JSON answer and a wrong shape as failures', async () => {
    const s = new FakeServer();
    s.script = () => 'network-error';
    const a = await fetchEnvelope(deps(s), '/api/x');
    assert.equal(a.kind, 'failed');
    assert.equal(a.kind === 'failed' && a.error.code, 'server_unreachable');
    const b = await fetchEnvelope({ fetch: async () => new Response('<html>oops</html>', { status: 502 }) }, '/api/x');
    assert.equal(b.kind === 'failed' && b.error.code, 'bad_response');
    const c = await fetchEnvelope({ fetch: async () => new Response(JSON.stringify({ hello: 1 }), { status: 200 }) }, '/api/x');
    assert.equal(c.kind === 'failed' && c.error.code, 'bad_response');
  });

  it('reports an aborted request as aborted, not as an error', async () => {
    const s = new FakeServer();
    const ctl = new AbortController();
    ctl.abort();
    const r = await fetchEnvelope(deps(s), '/api/x', ctl.signal);
    assert.equal(r.kind, 'aborted');
  });

  it('turns a list into records, and an empty list into an empty answer with its reason', async () => {
    const s = new FakeServer();
    s.script = () => ({ body: listBody([r1]) });
    const ok = await fetchLayer(deps(s), 'earthquakes');
    assert.equal(ok.kind, 'ok');
    assert.equal(ok.kind === 'ok' && ok.records.length, 1);
    s.script = () => ({ body: listBody([], { emptyReason: 'no_results' }) });
    const empty = await fetchLayer(deps(s), 'earthquakes');
    assert.equal(empty.kind === 'ok' && empty.meta.emptyReason, 'no_results');
  });

  it('treats an envelope with failures and no data as a failed read, so the caller keeps what it has', async () => {
    const s = new FakeServer();
    s.script = () => ({ status: 502, body: listBody([], { ok: false, errors: [{ code: 'provider_unavailable', message: 'down', sourceId: 'usgs' }] }) });
    const r = await fetchLayer(deps(s), 'earthquakes');
    assert.equal(r.kind, 'failed');
    assert.equal(r.kind === 'failed' && r.errors[0]?.code, 'provider_unavailable');
  });

  it('keeps data that came with some errors (one source down, another answering)', async () => {
    const s = new FakeServer();
    s.script = () => ({ body: listBody([r1], { errors: [{ code: 'provider_unavailable', message: 'one source is down', sourceId: 'b' }] }) });
    const r = await fetchLayer(deps(s), 'cameras');
    assert.equal(r.kind, 'ok');
    assert.equal(r.kind === 'ok' && r.errors.length, 1);
  });

  it('encodes ids, and passes verify and refresh to the camera stream route', async () => {
    const s = new FakeServer();
    s.script = () => ({ body: { ok: true, data: { id: 'a b:c' }, meta: { count: 1, limit: 0, truncated: false, generatedAt: NOW, query: {}, sources: [] }, errors: [] } });
    await fetchCameraStream(deps(s), 'cam:1/2', { verify: true });
    await fetchRecordDetail(deps(s), 'cam:1/2', { refresh: true });
    await fetchSearch(deps(s), 'andhra pradesh');
    assert.deepEqual(s.calls, ['/api/cameras/cam%3A1%2F2/stream?verify=1', '/api/records/cam%3A1%2F2?refresh=1', '/api/search?q=andhra+pradesh&limit=12']);
  });

  it('describes the first error with its hint', () => {
    assert.equal(describeErrors([{ code: 'auth_failed', message: 'Key rejected.', hint: 'Check the key.' }]), 'Key rejected. Check the key.');
    assert.equal(describeErrors([]), 'Something went wrong.');
  });
});
