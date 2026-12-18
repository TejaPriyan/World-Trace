/**
 * A slow source must not hold a layer back. The layer answers with what is ready within a soft deadline, marks the slow
 * source as still loading (never as failed), and the slow source's own request carries on in the background so that the
 * next read finds it in the cache. Sources are fakes with a gate the test opens by hand; they prove WORLDTRACE's own rules.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Connector } from '../../src/core/connector.ts';
import type { SourceDefinition } from '../../src/core/registry.ts';
import type { WtRecord } from '../../src/core/types.ts';
import { ConnectorError } from '../../src/core/errors.ts';
import { envelopeResponse } from '../../src/core/envelope.ts';
import { EARTHQUAKES, FLIGHTS } from '../../src/server/layer-specs.ts';
import { layerHandler, runLayer } from '../../src/server/layers.ts';
import { deferred } from '../helpers.ts';
import { call, defFor, fakeSource, idsOf, pointRecord, sleepMs, testApp } from './app-helpers.ts';

const BOX = '70,5,90,30';
const SOON = 25;

/** A source whose answer the test releases (or fails) by hand. */
function gatedSource(id: string, over: Partial<SourceDefinition>, records: (def: SourceDefinition) => WtRecord[]) {
  const def = defFor(id, over);
  const gate = deferred();
  const state = { calls: 0, failure: null as ConnectorError | null };
  const connector: Connector = {
    def,
    bboxMode: 'none',
    async fetch() {
      state.calls++;
      await gate.promise;
      if (state.failure) throw state.failure;
      return { records: records(def) };
    },
  };
  return { connector, state, release: gate.resolve };
}

const run = (app: Parameters<typeof runLayer>[0], spec: Parameters<typeof runLayer>[1], query = '', ms = SOON) =>
  runLayer(app, spec, new URLSearchParams(query), { softDeadlineMs: ms });

describe('layer engine: a slow source does not hold the layer back', () => {
  test('the layer answers with what is ready, the slow source is marked pending, and a note says so', async () => {
    const fastDef = defFor('fast', { category: 'earthquake' });
    const fast = fakeSource(fastDef, [pointRecord(fastDef, 'quick', 78, 17)]);
    const slow = gatedSource('slow', { category: 'earthquake' }, (d) => [pointRecord(d, 'late', 79, 18)]);
    const { app } = testApp([fast, slow.connector]);

    const started = Date.now();
    const out = await run(app, EARTHQUAKES);
    assert.ok(Date.now() - started < 1500, 'it did not wait for the slow source');
    assert.ok(out.ok);
    if (!out.ok) return;
    const env = out.run.envelope;
    assert.equal(env.ok, true);
    assert.deepEqual(env.data.map((r) => r.id), ['fast:quick']);
    assert.deepEqual(env.errors, [], 'a source that is still loading has not failed');
    const slowReport = env.meta.sources.find((s) => s.sourceId === 'slow');
    assert.equal(slowReport?.pending, true);
    assert.equal(env.meta.sources.find((s) => s.sourceId === 'fast')?.pending, undefined);
    assert.ok(env.meta.notes?.some((n) => /Source slow is still loading and is not included yet/.test(n)));
    assert.equal(env.meta.emptyReason, undefined, 'there are records, so the answer is not "empty"');

    // The slow source's own request was not abandoned: once it answers, the next read has everything.
    slow.release();
    await sleepMs(20);
    const next = await run(app, EARTHQUAKES);
    assert.ok(next.ok);
    if (!next.ok) return;
    assert.deepEqual(next.run.envelope.data.map((r) => r.id).sort(), ['fast:quick', 'slow:late']);
    assert.ok(next.run.envelope.meta.sources.every((s) => s.pending !== true));
    assert.equal(slow.state.calls, 1, 'the slow provider was asked once, not once per read');
  });

  test('while nothing has arrived the answer is "loading": HTTP 200, ok, no errors, and a detail that names what it waits for', async () => {
    const slow = gatedSource('slow', { category: 'earthquake' }, (d) => [pointRecord(d, 'late', 79, 18)]);
    const { app } = testApp([slow.connector]);
    const out = await run(app, EARTHQUAKES);
    assert.ok(out.ok);
    if (!out.ok) return;
    const env = out.run.envelope;
    assert.equal(env.ok, true);
    assert.equal(env.data.length, 0);
    assert.deepEqual(env.errors, []);
    assert.equal(env.meta.emptyReason, 'loading');
    assert.match(env.meta.emptyDetail ?? '', /Waiting for: Source slow\. It will appear as soon as it answers\./);
    assert.equal(envelopeResponse(env).status, 200);
    slow.release();
    await sleepMs(20);
  });

  test('a source that failed and one that is still loading: the request is not reported as failed, and the failure is not hidden', async () => {
    const downDef = defFor('down', { category: 'earthquake' });
    const down = fakeSource(downDef, []);
    down.failure = new ConnectorError('unavailable', 'down.test returned HTTP 503.', { sourceId: 'down' });
    const slow = gatedSource('slow', { category: 'earthquake' }, (d) => [pointRecord(d, 'late', 79, 18)]);
    const { app } = testApp([down, slow.connector]);
    const out = await run(app, EARTHQUAKES);
    assert.ok(out.ok);
    if (!out.ok) return;
    const env = out.run.envelope;
    assert.equal(env.ok, true, 'something is still on its way');
    assert.equal(env.meta.emptyReason, 'loading');
    assert.equal(env.errors.length, 1);
    assert.equal(env.errors[0]?.code, 'provider_unavailable');
    assert.equal(envelopeResponse(env).status, 200);
    slow.release();
    await sleepMs(20);
  });

  test('records of the other sources lying outside the map area do not turn "loading" into "no coverage"', async () => {
    const farDef = defFor('far', { category: 'earthquake' });
    const far = fakeSource(farDef, [pointRecord(farDef, 'out', -120, 35)]);
    const slow = gatedSource('slow', { category: 'earthquake' }, (d) => [pointRecord(d, 'late', 79, 18)]);
    const { app } = testApp([far, slow.connector]);
    const out = await run(app, EARTHQUAKES, `bbox=${BOX}`);
    assert.ok(out.ok);
    if (!out.ok) return;
    assert.equal(out.run.envelope.data.length, 0);
    assert.equal(out.run.envelope.meta.emptyReason, 'loading');
    slow.release();
    await sleepMs(20);
    // Once it has answered, the honest reason is the area: its record is inside, so there is something to show.
    const next = await run(app, EARTHQUAKES, `bbox=${BOX}`);
    assert.ok(next.ok);
    if (!next.ok) return;
    assert.deepEqual(next.run.envelope.data.map((r) => r.id), ['slow:late']);
  });

  test('without a deadline (0) the layer waits for every source, as before', async () => {
    const slow = gatedSource('slow', { category: 'earthquake' }, (d) => [pointRecord(d, 'late', 79, 18)]);
    const { app } = testApp([slow.connector]);
    const pending = run(app, EARTHQUAKES, '', 0);
    let settled = false;
    void pending.then(() => (settled = true));
    await sleepMs(80);
    assert.equal(settled, false, 'still waiting');
    slow.release();
    const out = await pending;
    assert.ok(out.ok);
    if (!out.ok) return;
    assert.deepEqual(out.run.envelope.data.map((r) => r.id), ['slow:late']);
    assert.ok(out.run.envelope.meta.sources.every((s) => s.pending !== true));
  });

  test('a slow primary also gets its backup asked, and the answer says why', async () => {
    const slow = gatedSource('primary', { category: 'aircraft' }, (d) => [pointRecord(d, 'p', 75, 10)]);
    const backupDef = defFor('backup', { category: 'aircraft', fallbackFor: 'primary' });
    const backup = fakeSource(backupDef, [pointRecord(backupDef, 'b', 76, 11)]);
    const { app } = testApp([slow.connector, backup]);
    const out = await run(app, FLIGHTS, 'bbox=70,5,80,15');
    assert.ok(out.ok);
    if (!out.ok) return;
    const env = out.run.envelope;
    assert.deepEqual(env.data.map((r) => r.id), ['backup:b']);
    assert.ok(env.meta.notes?.some((n) => /Source primary is slow to answer, so the backup source Source backup was asked as well\./.test(n)), JSON.stringify(env.meta.notes));
    assert.equal(env.meta.sources.find((s) => s.sourceId === 'primary')?.pending, true);
    assert.equal(env.errors.length, 0);
    slow.release();
    await sleepMs(20);
  });

  test('a primary that answers inside the deadline never triggers the backup', async () => {
    const primaryDef = defFor('primary', { category: 'aircraft' });
    const primary = fakeSource(primaryDef, [pointRecord(primaryDef, 'p', 75, 10)]);
    const backupDef = defFor('backup', { category: 'aircraft', fallbackFor: 'primary' });
    const backup = fakeSource(backupDef, [pointRecord(backupDef, 'b', 76, 11)]);
    const { app } = testApp([primary, backup]);
    const out = await run(app, FLIGHTS, 'bbox=70,5,80,15');
    assert.ok(out.ok);
    if (!out.ok) return;
    assert.equal(backup.calls.length, 0);
    assert.deepEqual(out.run.envelope.data.map((r) => r.id), ['primary:p']);
  });
});

describe('the data routes use the soft deadline from the environment', () => {
  test('LAYER_SOFT_DEADLINE_SEC sets how long a reply waits, and the reply is a normal 200 with "loading"', async () => {
    const slow = gatedSource('slow', { category: 'earthquake' }, (d) => [pointRecord(d, 'late', 79, 18)]);
    const { app } = testApp([slow.connector], { env: { LAYER_SOFT_DEADLINE_SEC: '1' } });
    const started = Date.now();
    const r = await call<WtRecord[]>(layerHandler(EARTHQUAKES), app, '/api/earthquakes');
    const took = Date.now() - started;
    assert.ok(took >= 800 && took < 4000, `waited about a second, not the default six (${took} ms)`);
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.equal(r.body.meta.emptyReason, 'loading');
    assert.equal(r.body.meta.sources[0]?.pending, true);
    slow.release();
    await sleepMs(20);
    const again = await call<WtRecord[]>(layerHandler(EARTHQUAKES), app, '/api/earthquakes');
    assert.deepEqual(idsOf(again), ['slow:late']);
    assert.equal(slow.state.calls, 1);
  });
});
