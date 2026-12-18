/**
 * The live stream (Server-Sent Events). Real timers with millisecond intervals, a fake data clock, and fake sources.
 * What matters: a snapshot first and only changes after it, a failed read never deletes what the client holds, and
 * every way a connection can end (client leaves, server limit, slow client) returns the stream slot and stops the work.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { WtRecord } from '../../src/core/types.ts';
import type { StreamErrorEvent, StreamHello, StreamLayerEvent } from '../../src/server/handlers/stream.ts';
import { ConnectorError } from '../../src/core/errors.ts';
import { createStreamHandler } from '../../src/server/handlers/stream.ts';
import { defFor, fakeSource, pointRecord, sleepMs, sseReader, testApp, until } from './app-helpers.ts';

const quakeDef = defFor('quakes', { category: 'earthquake', ttlSec: 60, staleIfErrorSec: 600 });
const quake = (id: string, title = `M 4.0 - ${id}`): WtRecord => pointRecord(quakeDef, id, 78.5, 17.4, { title });

type Handler = ReturnType<typeof createStreamHandler>;
type App = Parameters<Handler>[1];

/** A fast stream: layers are re-read every few milliseconds of real time; the DATA clock only moves when a test says so. */
const fast = (over: Parameters<typeof createStreamHandler>[0] = {}): Handler =>
  createStreamHandler({ minIntervalMs: 5, intervalMs: () => 15, heartbeatMs: 1000, maxSeconds: 30, ...over });
const open = (handler: Handler, app: App, path: string, signal?: AbortSignal): Promise<Response> =>
  handler(new Request(`http://wt.test${path}`, signal ? { signal } : {}), app);

/** The next `layer` event that satisfies `where`. Events that arrived earlier and do not are skipped. */
async function nextLayer(sse: ReturnType<typeof sseReader>, where: (e: StreamLayerEvent) => boolean = () => true, timeoutMs = 4000): Promise<StreamLayerEvent> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const e = await sse.nextNamed('layer', Math.max(1, deadline - Date.now()));
    assert.ok(e, 'a matching layer event should have arrived in time');
    const data = e.data as StreamLayerEvent;
    if (where(data)) return data;
  }
}
const changed = (e: StreamLayerEvent): boolean => e.upserts.length > 0 || e.removed.length > 0;

describe('live stream: requests are validated before anything opens', () => {
  test('missing, unknown and too many layers', async () => {
    const { app } = testApp([fakeSource(quakeDef, [])]);
    const h = fast();
    for (const path of [
      '/api/stream',
      '/api/stream?layers=',
      '/api/stream?layers=nonsense',
      '/api/stream?layers=constructor', // an Object.prototype name is not a layer
      '/api/stream?layers=cameras,flights,vessels,news,events,earthquakes,fires', // more than six
    ]) {
      const res = await open(h, app, path);
      assert.equal(res.status, 400, path);
      assert.equal(res.headers.get('content-type')?.startsWith('application/json'), true, path);
    }
    assert.equal(app.streams.open, 0, 'nothing was opened');
  });

  test("a layer's own rules apply: flights need a map area, and the error names the layer", async () => {
    const { app } = testApp([fakeSource(quakeDef, [])]);
    const res = await open(fast(), app, '/api/stream?layers=earthquakes,flights');
    assert.equal(res.status, 400);
    const body = (await res.json()) as { errors: { message: string }[] };
    assert.match(body.errors[0]?.message ?? '', /^flights: bbox is required/);
    assert.equal(app.streams.open, 0);
  });

  test("a limit above a layer's maximum is clamped, but a malformed one is refused", async () => {
    const { app } = testApp([fakeSource(quakeDef, [quake('a')])]);
    const ok = await open(fast(), app, '/api/stream?layers=earthquakes&limit=999999');
    assert.equal(ok.status, 200);
    await ok.body?.cancel();
    await until(() => app.streams.open === 0, 2000, 'the stream slot to be returned');
    assert.equal((await open(fast(), app, '/api/stream?layers=earthquakes&limit=abc')).status, 400);
    assert.equal((await open(fast(), app, '/api/stream?layers=earthquakes&limits=earthquakes:abc')).status, 400);
    assert.equal((await open(fast(), app, '/api/stream?layers=earthquakes&limits=nope:50')).status, 400);
  });

  test('per-layer limits align each streamed layer to its requested limit', async () => {
    const src = fakeSource(quakeDef, [quake('a'), quake('b'), quake('c')]);
    const { app } = testApp([src]);
    const res = await open(fast(), app, '/api/stream?layers=earthquakes&limits=earthquakes:2');
    assert.equal(res.status, 200);
    const sse = sseReader(res);
    const snap = await nextLayer(sse);
    assert.equal(snap.count, 2);
    assert.equal(snap.total, 3);
    assert.equal(snap.truncated, true);
    await sse.cancel();
    await until(() => app.streams.open === 0, 2000, 'the stream slot to be returned');
  });
});

describe('live stream: snapshot, then only changes', () => {
  test('hello, a full snapshot, then deltas with upserts and removals', async () => {
    const src = fakeSource(quakeDef, [quake('a'), quake('b'), quake('c')]);
    const { app, clock } = testApp([src]);
    const res = await open(fast(), app, '/api/stream?layers=earthquakes');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /^text\/event-stream/);
    assert.match(res.headers.get('cache-control') ?? '', /no-store/);
    const sse = sseReader(res);

    const hello = (await sse.next())?.data as StreamHello;
    assert.equal(hello.protocol, 1);
    assert.deepEqual(hello.layers.map((l) => l.name), ['earthquakes']);

    const snap = await nextLayer(sse);
    assert.equal(snap.layer, 'earthquakes');
    assert.equal(snap.mode, 'snapshot');
    assert.deepEqual(snap.upserts.map((r) => r.id).sort(), ['quakes:a', 'quakes:b', 'quakes:c']);
    assert.deepEqual(snap.removed, []);
    assert.equal(snap.count, 3);
    assert.equal(snap.sources[0]?.sourceId, 'quakes');
    assert.equal(snap.upserts[0]?.original, undefined, 'no provider fields in a push');

    // Unchanged data: a delta that says so.
    clock.advance(61_000);
    const same = await nextLayer(sse);
    assert.equal(same.mode, 'delta');
    assert.deepEqual(same.upserts, []);
    assert.deepEqual(same.removed, []);
    assert.equal(same.count, 3, 'the view still has all three');

    // b changes, a disappears, d appears. Events that were already queued before this change are skipped.
    src.records = [quake('b', 'M 5.1 - revised'), quake('c'), quake('d')];
    clock.advance(61_000);
    const delta = await nextLayer(sse, changed);
    assert.equal(delta.mode, 'delta');
    assert.deepEqual(delta.upserts.map((r) => r.id).sort(), ['quakes:b', 'quakes:d']);
    assert.equal(delta.upserts.find((r) => r.id === 'quakes:b')?.title, 'M 5.1 - revised');
    assert.deepEqual(delta.removed, ['quakes:a']);
    assert.equal(delta.count, 3);

    await sse.cancel();
    await until(() => app.streams.open === 0, 2000, 'the stream slot to be returned');
  });

  test('several layers on one connection each get their own snapshot', async () => {
    const newsDef = defFor('gdelt', { category: 'news' });
    const { app } = testApp([fakeSource(quakeDef, [quake('a')]), fakeSource(newsDef, [pointRecord(newsDef, 'n1', 0, 0, { title: 'A story' })])]);
    const sse = sseReader(await open(fast(), app, '/api/stream?layers=earthquakes,news'));
    const snapshots = new Map<string, StreamLayerEvent>();
    while (snapshots.size < 2) {
      const e = await nextLayer(sse);
      if (e.mode === 'snapshot') snapshots.set(e.layer, e);
    }
    assert.deepEqual([...snapshots.keys()].sort(), ['earthquakes', 'news']);
    await sse.cancel();
  });
});

describe('live stream: a failed read never takes data away', () => {
  test('when nothing can be read the client is told, keeps what it has, and the next good read is a delta against what it held', async () => {
    const src = fakeSource(quakeDef, [quake('a'), quake('b')]);
    const { app, clock } = testApp([src]);
    const sse = sseReader(await open(fast(), app, '/api/stream?layers=earthquakes'));
    assert.equal((await nextLayer(sse)).mode, 'snapshot');

    // The provider fails, and the cached copy is older than the stale-if-error window: there is nothing to show.
    src.failure = new ConnectorError('unavailable', 'quakes.test returned HTTP 503.', { sourceId: 'quakes' });
    clock.advance(2 * 3600_000);
    const err = (await sse.nextNamed('layer_error'))?.data as StreamErrorEvent;
    assert.equal(err.layer, 'earthquakes');
    assert.equal(err.errors[0]?.code, 'provider_unavailable');

    // It recovers with one record changed and one gone: only the difference is sent.
    src.failure = null;
    src.records = [quake('a', 'M 4.4 - revised')];
    clock.advance(2 * 3600_000);
    const back = await nextLayer(sse, changed);
    assert.equal(back.mode, 'delta', "the earlier snapshot is still the client's baseline");
    assert.deepEqual(back.upserts.map((r) => r.id), ['quakes:a']);
    assert.deepEqual(back.removed, ['quakes:b']);
    await sse.cancel();
  });

  test('while a provider fails but a recent copy is cached, the stale copy keeps flowing, marked stale, with the error', async () => {
    const src = fakeSource(quakeDef, [quake('a')]);
    const { app, clock } = testApp([src]);
    const sse = sseReader(await open(fast(), app, '/api/stream?layers=earthquakes'));
    await nextLayer(sse);
    src.failure = new ConnectorError('unavailable', 'quakes.test returned HTTP 503.', { sourceId: 'quakes' });
    clock.advance(120_000); // past the 60 s TTL, inside the 600 s stale window
    const e = await nextLayer(sse, (x) => x.sources[0]?.stale === true);
    assert.equal(e.mode, 'delta');
    assert.equal(e.count, 1, 'the cached record is still there');
    assert.deepEqual(e.removed, []);
    assert.ok(e.errors.length > 0, 'and the failure is reported alongside it');
    await sse.cancel();
  });
});

describe('live stream: every way a connection ends returns its slot and stops the work', () => {
  test('the client disconnecting (abort) stops the reads', async () => {
    const src = fakeSource(quakeDef, [quake('a')]);
    const { app, clock } = testApp([src]);
    const ac = new AbortController();
    const sse = sseReader(await open(fast(), app, '/api/stream?layers=earthquakes', ac.signal));
    await nextLayer(sse);
    assert.equal(app.streams.open, 1);

    ac.abort();
    await until(() => app.streams.open === 0, 2000, 'the stream slot to be returned');
    clock.advance(61_000); // so that a still-running loop WOULD ask the source again
    const callsAtAbort = src.calls.length;
    await sleepMs(80);
    assert.equal(src.calls.length, callsAtAbort, 'no reads after the client left');
  });

  test('cancelling the response body does the same', async () => {
    const { app } = testApp([fakeSource(quakeDef, [quake('a')])]);
    const sse = sseReader(await open(fast(), app, '/api/stream?layers=earthquakes'));
    await nextLayer(sse);
    await sse.cancel();
    await until(() => app.streams.open === 0, 2000, 'the stream slot to be returned');
  });

  test('the server closes a connection after its maximum time, with a goodbye', async () => {
    const { app } = testApp([fakeSource(quakeDef, [quake('a')])]);
    const sse = sseReader(await open(fast({ maxSeconds: 0.15 }), app, '/api/stream?layers=earthquakes'));
    const bye = await sse.nextNamed('bye', 3000);
    assert.deepEqual(bye?.data, { reason: 'max_duration' });
    assert.equal(await sse.next(1000), null, 'and then the stream ends');
    assert.equal(sse.ended, true);
    await until(() => app.streams.open === 0, 2000, 'the stream slot to be returned');
  });

  test('a client that stops reading is dropped instead of piling up memory', async () => {
    const { app } = testApp([fakeSource(quakeDef, [quake('a')])]);
    // Never read the body. Each read of the layer queues one message; past the stall limit the server gives up.
    const res = await open(fast({ intervalMs: () => 5 }), app, '/api/stream?layers=earthquakes');
    assert.equal(res.status, 200);
    assert.equal(app.streams.open, 1);
    await until(() => app.streams.open === 0, 5000, 'the stalled client to be dropped');
  });

  test('a heartbeat comment keeps quiet connections open, and is not mistaken for an event', async () => {
    const { app } = testApp([fakeSource(quakeDef, [quake('a')])]);
    const sse = sseReader(await open(fast({ heartbeatMs: 20, intervalMs: () => 60_000, minIntervalMs: 60_000 }), app, '/api/stream?layers=earthquakes'));
    await nextLayer(sse);
    const deadline = Date.now() + 2000;
    while (!sse.comments.includes(': ping') && Date.now() < deadline) await sse.next(50); // reading is what parses
    assert.ok(sse.comments.includes(': ping'), 'a heartbeat arrived');
    assert.equal(await sse.next(30), null, 'and it produced no event');
    await sse.cancel();
  });
});

describe('live stream: capacity', () => {
  test('past the configured number of open streams a new one is refused with a 429 and a retry time', async () => {
    const { app } = testApp([fakeSource(quakeDef, [quake('a')])], { env: { MAX_STREAMS: '1' } });
    const first = await open(fast(), app, '/api/stream?layers=earthquakes');
    assert.equal(first.status, 200);
    const second = await open(fast(), app, '/api/stream?layers=earthquakes');
    assert.equal(second.status, 429);
    assert.equal(second.headers.get('retry-after'), '30');
    await first.body?.cancel();
    await until(() => app.streams.open === 0, 2000, 'the slot to be returned');
    const third = await open(fast(), app, '/api/stream?layers=earthquakes');
    assert.equal(third.status, 200, 'the slot is reusable');
    await third.body?.cancel();
    await until(() => app.streams.open === 0, 2000, 'the slot to be returned again');
  });

  test('many viewers share one upstream read', async () => {
    const src = fakeSource(quakeDef, [quake('a')]);
    const { app } = testApp([src]);
    const readers = await Promise.all(
      [1, 2, 3].map(async () => sseReader(await open(fast({ intervalMs: () => 60_000, minIntervalMs: 60_000 }), app, '/api/stream?layers=earthquakes'))),
    );
    for (const r of readers) assert.equal((await nextLayer(r)).mode, 'snapshot');
    assert.equal(src.calls.length, 1, 'three streams, one request to the provider');
    await Promise.all(readers.map((r) => r.cancel()));
  });
});
