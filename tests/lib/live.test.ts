import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { WtRecord } from '../../src/core/types.ts';
import { CLIENT_LIMITS } from '../../src/lib/api-client.ts';
import { createLive } from '../../src/lib/live.ts';
import { STREAM_CONNECT_TIMEOUT_MS, STREAM_RETRY_MS } from '../../src/lib/live.ts';
import { rig, listBody, view } from './live-helpers.ts';
import { NOW, point, rec } from './fixtures.ts';

const quake = (id: string, mag = 5): WtRecord => rec({ id, category: 'earthquake', geometry: point(10, 20), meta: { mag } });
const plane = (id: string): WtRecord => rec({ id, category: 'aircraft', geometry: point(5, 5), meta: { icao24: 'abc123' } });

describe('polling', () => {
  it('reads an enabled layer at once and again on the layer\'s own cadence', async () => {
    const r = rig({ only: ['earthquakes'] });
    r.server.script = () => ({ body: listBody([quake('q1'), quake('q2')]) });
    const live = createLive(r.store, r.env);
    live.start();
    await r.clock.advance(0);
    assert.equal(r.server.callsTo('earthquakes').length, 1);
    const l = r.store.get().layers.earthquakes;
    assert.equal(l.status, 'ready');
    assert.equal(l.records.length, 2);
    assert.equal(l.via, 'poll');
    assert.equal(l.okAtMs, r.clock.nowMs);
    await r.clock.advance(59_000);
    assert.equal(r.server.callsTo('earthquakes').length, 1, 'not before the cadence');
    await r.clock.advance(2_000);
    assert.equal(r.server.callsTo('earthquakes').length, 2);
    live.stop();
  });

  it('does not ask for layers that are switched off', async () => {
    const r = rig({ only: [] });
    createLive(r.store, r.env).start();
    await r.clock.advance(120_000);
    assert.equal(r.server.calls.length, 0);
  });

  it('keeps the last good records when a read fails, marks the layer, and backs off', async () => {
    const r = rig({ only: ['earthquakes'] });
    r.server.script = () => ({ body: listBody([quake('q1'), quake('q2')]) });
    const live = createLive(r.store, r.env);
    live.start();
    await r.clock.advance(0);
    r.server.script = () => 'network-error';
    await r.clock.advance(60_000);
    const l = r.store.get().layers.earthquakes;
    assert.equal(l.status, 'error');
    assert.equal(l.records.length, 2, 'the map keeps what it had');
    assert.equal(l.errors[0]?.code, 'server_unreachable');
    const callsAfterFailure = r.server.callsTo('earthquakes').length;
    await r.clock.advance(119_000);
    assert.equal(r.server.callsTo('earthquakes').length, callsAfterFailure, 'the next try waits twice as long');
    await r.clock.advance(2_000);
    assert.equal(r.server.callsTo('earthquakes').length, callsAfterFailure + 1);
    r.server.script = () => ({ body: listBody([quake('q3')]) });
    await r.clock.advance(300_000);
    assert.equal(r.store.get().layers.earthquakes.status, 'ready', 'recovers by itself');
    assert.deepEqual(r.store.get().layers.earthquakes.records.map((x) => x.id), ['q3']);
    live.stop();
  });

  it('honours a provider\'s retry-after when it is longer than the backoff', async () => {
    const r = rig({ only: ['earthquakes'] });
    r.server.script = () => ({ status: 429, body: listBody([], { ok: false, errors: [{ code: 'rate_limited', message: 'Slow down.', retryAfterSec: 600 }] }) });
    createLive(r.store, r.env).start();
    await r.clock.advance(0);
    assert.equal(r.server.callsTo('earthquakes').length, 1);
    await r.clock.advance(599_000);
    assert.equal(r.server.callsTo('earthquakes').length, 1);
    await r.clock.advance(2_000);
    assert.equal(r.server.callsTo('earthquakes').length, 2);
  });

  it('shows a layer that is "not configured" as ready and empty with the reason, not as an error', async () => {
    const r = rig({ only: ['earthquakes'] });
    r.server.script = () => ({
      body: listBody([], { emptyReason: 'missing_credentials', errors: [{ code: 'not_configured', message: 'No key set.' }] }),
    });
    createLive(r.store, r.env).start();
    await r.clock.advance(0);
    const l = r.store.get().layers.earthquakes;
    assert.equal(l.status, 'ready');
    assert.equal(l.emptyReason, 'missing_credentials');
    assert.equal(l.records.length, 0);
  });

  it('remembers that a list was cut short', async () => {
    const r = rig({ only: ['earthquakes'] });
    r.server.script = () => ({ body: listBody([quake('q1')], { truncated: true }) });
    createLive(r.store, r.env).start();
    await r.clock.advance(0);
    const l = r.store.get().layers.earthquakes;
    assert.equal(l.truncated, true);
    assert.equal(l.total, null, 'the true total is unknown over the plain API');
  });

  it('switching a layer off empties it, and switching it on reads it again', async () => {
    const r = rig({ only: ['earthquakes'] });
    r.server.script = () => ({ body: listBody([quake('q1')]) });
    createLive(r.store, r.env).start();
    await r.clock.advance(0);
    r.store.set((s) => ({ enabled: { ...s.enabled, earthquakes: false } }));
    await r.clock.advance(500);
    assert.equal(r.store.get().layers.earthquakes.status, 'off');
    assert.equal(r.store.get().layers.earthquakes.records.length, 0);
    const calls = r.server.calls.length;
    await r.clock.advance(300_000);
    assert.equal(r.server.calls.length, calls, 'no reads while off');
    r.store.set((s) => ({ enabled: { ...s.enabled, earthquakes: true } }));
    await r.clock.advance(500);
    assert.equal(r.server.calls.length, calls + 1);
    assert.equal(r.store.get().layers.earthquakes.records.length, 1);
  });

  it('refresh reads a layer now', async () => {
    const r = rig({ only: ['earthquakes'] });
    const live = createLive(r.store, r.env);
    live.start();
    await r.clock.advance(0);
    live.refresh('earthquakes');
    await r.clock.advance(0);
    assert.equal(r.server.callsTo('earthquakes').length, 2);
  });

  it('stop cancels everything', async () => {
    const r = rig({ only: ['earthquakes'] });
    const live = createLive(r.store, r.env);
    live.start();
    await r.clock.advance(0);
    live.stop();
    const calls = r.server.calls.length;
    await r.clock.advance(600_000);
    assert.equal(r.server.calls.length, calls);
  });
});

describe('the map area', () => {
  it('does not ask for a layer when the view is too wide, and says why', async () => {
    const r = rig({ only: ['flights'], mutate: () => ({ view: view([-180, -60, 180, 70], 1) }) });
    createLive(r.store, r.env).start();
    await r.clock.advance(1000);
    assert.equal(r.server.calls.length, 0);
    const l = r.store.get().layers.flights;
    assert.equal(l.status, 'blocked');
    assert.match(l.blockedReason ?? '', /^Zoom in to load aircraft\./);
    assert.equal(l.records.length, 0);
  });

  it('asks for the padded area once the view is small enough, and clears the message', async () => {
    const r = rig({ only: ['flights'], mutate: () => ({ view: view([-180, -60, 180, 70], 1) }) });
    r.server.script = () => ({ body: listBody([plane('p1')]) });
    createLive(r.store, r.env).start();
    await r.clock.advance(1000);
    r.store.set({ view: view([0, 0, 10, 10], 6) });
    await r.clock.advance(500);
    const calls = r.server.callsTo('flights');
    assert.equal(calls.length, 1);
    assert.equal(r.server.param(calls[0] ?? '', 'bbox'), '-2,-2,12,12');
    const l = r.store.get().layers.flights;
    assert.equal(l.status, 'ready');
    assert.equal(l.blockedReason, null);
    assert.deepEqual(l.requestBox, [-2, -2, 12, 12]);
  });

  it('zooming back out clears the records instead of leaving old aircraft on screen', async () => {
    const r = rig({ only: ['flights'], mutate: () => ({ view: view([0, 0, 10, 10], 6) }) });
    r.server.script = () => ({ body: listBody([plane('p1')]) });
    createLive(r.store, r.env).start();
    await r.clock.advance(500);
    assert.equal(r.store.get().layers.flights.records.length, 1);
    r.store.set({ view: view([-170, -70, 170, 70], 1) });
    await r.clock.advance(500);
    assert.equal(r.store.get().layers.flights.records.length, 0);
    assert.equal(r.store.get().layers.flights.status, 'blocked');
  });

  it('waits for the map before asking for an area layer', async () => {
    const r = rig({ only: ['flights'] });
    createLive(r.store, r.env).start();
    await r.clock.advance(1000);
    assert.equal(r.server.calls.length, 0);
    assert.equal(r.store.get().layers.flights.status, 'idle');
  });

  it('does not read again for a small pan, and does for a big one', async () => {
    const r = rig({ only: ['flights'], mutate: () => ({ view: view([0, 0, 10, 10], 6) }) });
    r.server.script = () => ({ body: listBody([plane('p1')]) });
    createLive(r.store, r.env).start();
    await r.clock.advance(500);
    assert.equal(r.server.callsTo('flights').length, 1);
    r.store.set({ view: view([0.5, 0.5, 10.5, 10.5], 6) });
    await r.clock.advance(500);
    assert.equal(r.server.callsTo('flights').length, 1, 'still inside the area already loaded');
    r.store.set({ view: view([20, 20, 30, 30], 6) });
    await r.clock.advance(500);
    const calls = r.server.callsTo('flights');
    assert.equal(calls.length, 2);
    assert.equal(r.server.param(calls[1] ?? '', 'bbox'), '18,18,32,32');
  });

  it('refuses to load airports below the minimum zoom', async () => {
    const r = rig({ only: ['infrastructure'], mutate: () => ({ view: view([0, 0, 40, 30], 3) }) });
    createLive(r.store, r.env).start();
    await r.clock.advance(500);
    assert.equal(r.server.calls.length, 0);
    assert.equal(r.store.get().layers.infrastructure.blockedReason, 'Zoom in to load airports.');
  });

  it('leaves a layer that ignores the area alone when the view moves', async () => {
    const r = rig({ only: ['news'], mutate: () => ({ view: view([0, 0, 10, 10], 6) }) });
    createLive(r.store, r.env).start();
    await r.clock.advance(500);
    assert.equal(r.server.callsTo('news').length, 1);
    assert.equal(r.server.param(r.server.callsTo('news')[0] ?? '', 'bbox'), null);
    r.store.set({ view: view([50, 50, 60, 60], 6) });
    await r.clock.advance(1000);
    assert.equal(r.server.callsTo('news').length, 1);
  });
});

describe('hidden tabs', () => {
  it('stops reading while hidden and catches up when the tab returns', async () => {
    const r = rig({ only: ['earthquakes'] });
    r.server.script = () => ({ body: listBody([quake('q1')]) });
    createLive(r.store, r.env).start();
    await r.clock.advance(0);
    r.hidden.value = true;
    r.fireVisibility();
    const calls = r.server.callsTo('earthquakes').length;
    await r.clock.advance(600_000);
    assert.equal(r.server.callsTo('earthquakes').length, calls, 'nothing is requested for a hidden tab');
    r.hidden.value = false;
    r.fireVisibility();
    await r.clock.advance(0);
    assert.equal(r.server.callsTo('earthquakes').length, calls + 1, 'the data is older than its cadence, so it is read at once');
  });

  it('does not re-read data that is still fresh when the tab returns', async () => {
    const r = rig({ only: ['earthquakes'] });
    createLive(r.store, r.env).start();
    await r.clock.advance(0);
    r.hidden.value = true;
    r.fireVisibility();
    await r.clock.advance(10_000);
    r.hidden.value = false;
    r.fireVisibility();
    await r.clock.advance(0);
    assert.equal(r.server.callsTo('earthquakes').length, 1);
    await r.clock.advance(51_000);
    assert.equal(r.server.callsTo('earthquakes').length, 2, 'it is read when its time comes');
  });
});

describe('the live stream', () => {
  const snapshot = (layer: string, records: WtRecord[], extra: Record<string, unknown> = {}) => ({
    layer,
    mode: 'snapshot',
    generatedAt: NOW,
    total: records.length,
    count: records.length,
    upserts: records,
    removed: [],
    sources: [],
    notes: [],
    errors: [],
    truncated: false,
    ...extra,
  });

  it('opens one stream for the fast layers only, and polls the rest', async () => {
    const r = rig({ streams: true, only: ['earthquakes', 'events', 'cameras'], mutate: () => ({ view: view([0, 0, 10, 10], 5) }) });
    const live = createLive(r.store, r.env);
    live.start();
    await r.clock.advance(0);
    assert.equal(r.streams.length, 1);
    const url = new URL(`http://x${r.streams[0]?.url ?? ''}`);
    assert.equal(url.pathname, '/api/stream');
    assert.deepEqual(url.searchParams.get('layers')?.split(',').sort(), ['earthquakes', 'events']);
    assert.equal(url.searchParams.get('limits'), `events:${CLIENT_LIMITS.events},earthquakes:${CLIENT_LIMITS.earthquakes}`);
    assert.equal(url.searchParams.get('bbox'), null, 'layers that ignore the area do not send one');
    assert.equal(r.server.callsTo('cameras').length, 1, 'cameras are polled');
    assert.equal(r.server.callsTo('earthquakes').length, 0, 'streamed layers are not also polled');
    assert.equal(r.store.get().stream, 'connecting');
    r.streams[0]?.hello(['earthquakes', 'events']);
    assert.equal(r.store.get().stream, 'open');
    live.stop();
  });

  it('sends the map area and CLIENT_LIMITS when a streamed layer needs one', async () => {
    const r = rig({ streams: true, only: ['flights'], mutate: () => ({ view: view([0, 0, 10, 10], 6) }) });
    createLive(r.store, r.env).start();
    await r.clock.advance(0);
    const u = new URL(`http://x${r.streams[0]?.url ?? ''}`);
    assert.equal(u.searchParams.get('bbox'), '-2,-2,12,12');
    assert.equal(u.searchParams.get('limit'), String(CLIENT_LIMITS.flights));
  });

  it('applies a snapshot, then a delta that adds, changes and removes records', async () => {
    const r = rig({ streams: true, only: ['earthquakes'] });
    createLive(r.store, r.env).start();
    await r.clock.advance(0);
    const s = r.streams[0];
    assert.ok(s);
    s.hello(['earthquakes']);
    s.emit('layer', snapshot('earthquakes', [quake('a', 4), quake('b', 5)]));
    let l = r.store.get().layers.earthquakes;
    assert.equal(l.status, 'ready');
    assert.equal(l.via, 'stream');
    assert.deepEqual(l.records.map((x) => x.id).sort(), ['a', 'b']);
    const v1 = l.version;
    s.emit('layer', { ...snapshot('earthquakes', [quake('b', 5.5), quake('c', 3)]), mode: 'delta', removed: ['a'] });
    l = r.store.get().layers.earthquakes;
    assert.deepEqual(l.records.map((x) => x.id).sort(), ['b', 'c']);
    assert.equal((l.byId.get('b')?.meta as { mag: number }).mag, 5.5);
    assert.ok(l.version > v1, 'the map is told to redraw');
  });

  it('keeps the records and shows the error when the stream reports a layer error', async () => {
    const r = rig({ streams: true, only: ['earthquakes'] });
    createLive(r.store, r.env).start();
    await r.clock.advance(0);
    const s = r.streams[0];
    s?.hello(['earthquakes']);
    s?.emit('layer', snapshot('earthquakes', [quake('a')]));
    s?.emit('layer_error', { layer: 'earthquakes', errors: [{ code: 'provider_unavailable', message: 'USGS did not answer.' }] });
    const l = r.store.get().layers.earthquakes;
    assert.equal(l.status, 'error');
    assert.equal(l.records.length, 1);
    assert.equal(l.errors[0]?.code, 'provider_unavailable');
    s?.emit('layer', snapshot('earthquakes', [quake('a'), quake('z')]));
    assert.equal(r.store.get().layers.earthquakes.status, 'ready', 'the next good event clears the error');
  });

  it('ignores events for layers it did not ask for, and garbage', async () => {
    const r = rig({ streams: true, only: ['earthquakes'] });
    createLive(r.store, r.env).start();
    await r.clock.advance(0);
    const s = r.streams[0];
    s?.hello(['earthquakes']);
    s?.emit('layer', snapshot('fires', [quake('x')]));
    s?.emit('layer', { nonsense: true });
    s?.emit('layer');
    assert.equal(r.store.get().layers.fires.records.length, 0);
    assert.equal(r.store.get().layers.earthquakes.records.length, 0);
  });

  it('falls back to polling when the stream is closed, and tries the stream again later', async () => {
    const r = rig({ streams: true, only: ['earthquakes'] });
    r.server.script = () => ({ body: listBody([quake('p1')]) });
    createLive(r.store, r.env).start();
    await r.clock.advance(0);
    const first = r.streams[0];
    first?.hello(['earthquakes']);
    if (first) first.readyState = 2;
    first?.emit('error');
    await r.clock.advance(0);
    assert.equal(r.store.get().stream, 'failed');
    assert.equal(r.server.callsTo('earthquakes').length, 1, 'the layer is polled instead');
    assert.equal(r.store.get().layers.earthquakes.via, 'poll');
    await r.clock.advance(STREAM_RETRY_MS + 1000);
    assert.equal(r.streams.length, 2, 'a new stream is tried after the pause');
  });

  it('gives up on a stream that keeps erroring while the browser retries', async () => {
    const r = rig({ streams: true, only: ['earthquakes'] });
    createLive(r.store, r.env).start();
    await r.clock.advance(0);
    const s = r.streams[0];
    s?.emit('error');
    assert.equal(r.store.get().stream, 'connecting');
    s?.emit('error');
    s?.emit('error');
    await r.clock.advance(0);
    assert.equal(r.store.get().stream, 'failed');
    assert.equal(s?.closed, true);
  });

  it('falls back when the stream never says hello', async () => {
    const r = rig({ streams: true, only: ['earthquakes'] });
    createLive(r.store, r.env).start();
    await r.clock.advance(STREAM_CONNECT_TIMEOUT_MS + 500);
    assert.equal(r.store.get().stream, 'failed');
    assert.ok(r.server.callsTo('earthquakes').length >= 1);
  });

  it('does not use the stream when the person turned it off, or the browser has none', async () => {
    const off = rig({ streams: true, only: ['earthquakes'], mutate: (s) => ({ settings: { ...s.settings, useStream: false } }) });
    createLive(off.store, off.env).start();
    await off.clock.advance(0);
    assert.equal(off.streams.length, 0);
    assert.equal(off.server.callsTo('earthquakes').length, 1);
    const none = rig({ streams: false, only: ['earthquakes'] });
    createLive(none.store, none.env).start();
    await none.clock.advance(0);
    assert.equal(none.server.callsTo('earthquakes').length, 1);
    assert.equal(none.store.get().stream, 'off');
  });

  it('opens a new stream when a layer is added, and closes it when none are left', async () => {
    const r = rig({ streams: true, only: ['earthquakes'] });
    createLive(r.store, r.env).start();
    await r.clock.advance(0);
    r.store.set((s) => ({ enabled: { ...s.enabled, events: true } }));
    await r.clock.advance(500);
    assert.equal(r.streams.length, 2);
    assert.equal(r.streams[0]?.closed, true);
    assert.deepEqual(new URL(`http://x${r.streams[1]?.url ?? ''}`).searchParams.get('layers')?.split(',').sort(), ['earthquakes', 'events']);
    r.store.set((s) => ({ enabled: { ...s.enabled, events: false, earthquakes: false } }));
    await r.clock.advance(500);
    assert.equal(r.streams[1]?.closed, true);
    assert.equal(r.store.get().stream, 'off');
  });

  it('closes the stream for a hidden tab and reopens it on return', async () => {
    const r = rig({ streams: true, only: ['earthquakes'] });
    createLive(r.store, r.env).start();
    await r.clock.advance(0);
    r.hidden.value = true;
    r.fireVisibility();
    assert.equal(r.streams[0]?.closed, true);
    assert.equal(r.store.get().stream, 'off');
    r.hidden.value = false;
    r.fireVisibility();
    assert.equal(r.streams.length, 2);
  });

  it('reopens the stream with a new area when the view leaves the old one', async () => {
    const r = rig({ streams: true, only: ['flights'], mutate: () => ({ view: view([0, 0, 10, 10], 6) }) });
    createLive(r.store, r.env).start();
    await r.clock.advance(0);
    r.store.set({ view: view([0.5, 0.5, 10.5, 10.5], 6) });
    await r.clock.advance(500);
    assert.equal(r.streams.length, 1, 'a small pan keeps the stream');
    r.store.set({ view: view([40, 40, 50, 50], 6) });
    await r.clock.advance(500);
    assert.equal(r.streams.length, 2);
    assert.equal(new URL(`http://x${r.streams[1]?.url ?? ''}`).searchParams.get('bbox'), '38,38,52,52');
  });
});
