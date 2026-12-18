/**
 * The live stream and a slow source. The layer is sent at once with what is ready; the slow source is marked pending;
 * and the layer is read again after a few seconds (here: a fraction of one) instead of after its usual interval, so the
 * slow source's records arrive as soon as it answers. Once nothing is pending the usual interval applies again.
 * Real timers with millisecond values, a fake data clock, fake sources.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Connector } from '../../src/core/connector.ts';
import type { StreamLayerEvent } from '../../src/server/handlers/stream.ts';
import { ConnectorError } from '../../src/core/errors.ts';
import { createStreamHandler } from '../../src/server/handlers/stream.ts';
import { deferred } from '../helpers.ts';
import { defFor, fakeSource, pointRecord, sleepMs, sseReader, testApp, until } from './app-helpers.ts';

type Handler = ReturnType<typeof createStreamHandler>;

/** A stream whose usual interval is a minute (so a fast re-read can only be the "still loading" one). */
const stream = (over: Parameters<typeof createStreamHandler>[0] = {}): Handler =>
  createStreamHandler({ minIntervalMs: 5, intervalMs: () => 60_000, heartbeatMs: 5000, maxSeconds: 30, softDeadlineMs: 30, pendingRetickMs: 250, ...over });

async function nextLayer(sse: ReturnType<typeof sseReader>, timeoutMs = 3000): Promise<StreamLayerEvent> {
  const e = await sse.nextNamed('layer', timeoutMs);
  assert.ok(e, 'a layer event should have arrived in time');
  return e.data as StreamLayerEvent;
}

function gated(id: string, nativeId: string) {
  const def = defFor(id, { category: 'earthquake' });
  const gate = deferred();
  const state = { calls: 0, failure: null as ConnectorError | null };
  const connector: Connector = {
    def,
    bboxMode: 'none',
    async fetch() {
      state.calls++;
      await gate.promise;
      if (state.failure) throw state.failure;
      return { records: [pointRecord(def, nativeId, 79, 18)] };
    },
  };
  return { connector, state, release: gate.resolve };
}

describe('live stream: a slow source', () => {
  test('the layer is sent at once without it, and its records follow as soon as it answers, not after the usual interval', async () => {
    const quickDef = defFor('quick', { category: 'earthquake' });
    const slow = gated('slow', 'late');
    const { app } = testApp([fakeSource(quickDef, [pointRecord(quickDef, 'now', 78, 17)]), slow.connector]);
    const res = await stream()(new Request('http://wt.test/api/stream?layers=earthquakes'), app);
    const sse = sseReader(res);
    try {
      const first = await nextLayer(sse);
      assert.equal(first.mode, 'snapshot');
      assert.deepEqual(first.upserts.map((r) => r.id), ['quick:now']);
      assert.equal(first.sources.find((s) => s.sourceId === 'slow')?.pending, true);
      assert.deepEqual(first.errors, []);
      assert.ok(first.notes.some((n) => /Source slow is still loading/.test(n)));
      assert.equal(first.emptyReason, undefined);

      slow.release();
      const second = await nextLayer(sse, 2500); // the usual interval is 60 s; only the quick re-read can be this fast
      assert.equal(second.mode, 'delta');
      assert.deepEqual(second.upserts.map((r) => r.id), ['slow:late']);
      assert.equal(second.count, 2);
      assert.ok(second.sources.every((s) => s.pending !== true));
      assert.equal(slow.state.calls, 1, 'one request to the slow provider, however many reads');
    } finally {
      await sse.cancel();
    }
  });

  test('while nothing has arrived the layer event says "loading", not "error" and not "empty"', async () => {
    const slow = gated('slow', 'late');
    const { app } = testApp([slow.connector]);
    const res = await stream()(new Request('http://wt.test/api/stream?layers=earthquakes'), app);
    const sse = sseReader(res);
    try {
      const first = await nextLayer(sse);
      assert.equal(first.count, 0);
      assert.equal(first.emptyReason, 'loading');
      assert.match(first.emptyDetail ?? '', /Waiting for: Source slow/);
      slow.release();
      const second = await nextLayer(sse, 2500);
      assert.deepEqual(second.upserts.map((r) => r.id), ['slow:late']);
    } finally {
      await sse.cancel();
    }
  });

  test('a failed source next to a loading one is still a layer event, because something is on its way', async () => {
    const downDef = defFor('down', { category: 'earthquake' });
    const down = fakeSource(downDef, []);
    down.failure = new ConnectorError('unavailable', 'down.test returned HTTP 503.', { sourceId: 'down' });
    const slow = gated('slow', 'late');
    const { app } = testApp([down, slow.connector]);
    const res = await stream()(new Request('http://wt.test/api/stream?layers=earthquakes'), app);
    const sse = sseReader(res);
    try {
      const e = await sse.nextNamed('layer', 3000);
      assert.ok(e, 'a "layer" event, not "layer_error"');
      const ev = e.data as StreamLayerEvent;
      assert.equal(ev.emptyReason, 'loading');
      assert.equal(ev.errors[0]?.code, 'provider_unavailable');
    } finally {
      slow.release();
      await sse.cancel();
    }
  });

  test('when nothing is pending any more, the usual interval applies again', async () => {
    const slow = gated('slow', 'late');
    const { app } = testApp([slow.connector]);
    const res = await stream()(new Request('http://wt.test/api/stream?layers=earthquakes'), app);
    const sse = sseReader(res);
    try {
      await nextLayer(sse); // loading
      slow.release();
      const arrived = await nextLayer(sse, 2500);
      assert.equal(arrived.upserts.length, 1);
      // The next read is a minute away. A quick re-read would arrive within a few hundred milliseconds.
      assert.equal(await sse.nextNamed('layer', 900), null, 'no further layer event until the usual interval');
    } finally {
      await sse.cancel();
    }
    await until(() => app.streams.open === 0, 2000, 'the stream slot to be returned');
  });

  test('closing the stream stops the quick re-reads', async () => {
    const slow = gated('slow', 'late');
    const { app } = testApp([slow.connector]);
    const res = await stream()(new Request('http://wt.test/api/stream?layers=earthquakes'), app);
    const sse = sseReader(res);
    await nextLayer(sse);
    await sse.cancel();
    await until(() => app.streams.open === 0, 2000, 'the stream slot to be returned');
    const calls = slow.state.calls;
    await sleepMs(600);
    assert.equal(slow.state.calls, calls, 'nothing asks the provider again for a closed stream');
    slow.release();
  });
});
