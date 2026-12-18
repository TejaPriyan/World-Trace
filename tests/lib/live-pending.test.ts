/**
 * Polled layers and a source that is still loading: the layer is read again after a few seconds (a little less often
 * each time) instead of after its usual interval, goes back to the usual interval when nothing is loading, and gives up
 * the quick re-reads after a while. Plus how the layer card words it. Every record and server answer is SYNTHETIC.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ApiError, SourceReport, WtRecord } from '../../src/core/types.ts';
import { PENDING_POLL_LIMIT, PENDING_POLL_MAX_MS, PENDING_POLL_MS, createLive, pendingPollDelayMs } from '../../src/lib/live.ts';
import { errorsNotInLine, layerLine } from '../../src/lib/status.ts';
import { listBody, rig } from './live-helpers.ts';
import { point, rec } from './fixtures.ts';

const quake = (id: string): WtRecord => rec({ id, category: 'earthquake', geometry: point(10, 20), meta: { mag: 5 } });
const report = (over: Partial<SourceReport> = {}): SourceReport => ({
  sourceId: 'slow',
  name: 'Slow source',
  status: 'idle',
  recordCount: 0,
  fetchedAt: null,
  lastSuccessfulAt: null,
  cache: 'none',
  stale: false,
  pending: true,
  licence: 'synthetic',
  docsUrl: 'https://example.test/docs',
  ...over,
});
/** What the server answers while a source has not finished: 200, ok, nothing yet, reason "loading". */
function loadingBody(records: WtRecord[] = [], sourceOver: Partial<SourceReport> = {}): unknown {
  const body = listBody(records) as { meta: Record<string, unknown> };
  body.meta.sources = [report(sourceOver)];
  if (records.length === 0) {
    body.meta.emptyReason = 'loading';
    body.meta.emptyDetail = 'Waiting for: Slow source. It will appear as soon as it answers.';
  }
  return body;
}

describe('pendingPollDelayMs', () => {
  it('starts at three seconds, grows by half each time, and stops at ten', () => {
    assert.deepEqual([1, 2, 3, 4, 5, 9].map(pendingPollDelayMs), [3000, 4500, 6750, PENDING_POLL_MAX_MS, PENDING_POLL_MAX_MS, PENDING_POLL_MAX_MS]);
    assert.equal(pendingPollDelayMs(1), PENDING_POLL_MS);
    assert.equal(pendingPollDelayMs(0), PENDING_POLL_MS, 'nonsense input is the first wait');
  });
});

describe('polling a layer with a source that is still loading', () => {
  it('reads again after 3 s, 4.5 s, 6.75 s, then goes back to the usual interval once the records have arrived', async () => {
    const r = rig({ only: ['earthquakes'] });
    let answers = 0;
    r.server.script = () => ({ body: ++answers <= 3 ? loadingBody() : listBody([quake('q1'), quake('q2')]) });
    const live = createLive(r.store, r.env);
    live.start();
    await r.clock.advance(0);
    const calls = (): number => r.server.callsTo('earthquakes').length;
    assert.equal(calls(), 1);
    let l = r.store.get().layers.earthquakes;
    assert.equal(l.status, 'ready', 'loading is not an error');
    assert.equal(l.emptyReason, 'loading');
    assert.equal(l.sources[0]?.pending, true);
    assert.deepEqual(l.errors, []);

    // The reads happen at 0 s, 3 s, 7.5 s and 14.25 s: each wait is counted from the read before it.
    await r.clock.advance(2900); // 2.9 s
    assert.equal(calls(), 1, 'not before three seconds');
    await r.clock.advance(200); // 3.1 s
    assert.equal(calls(), 2);
    await r.clock.advance(4300); // 7.4 s
    assert.equal(calls(), 2, 'the second wait is longer');
    await r.clock.advance(200); // 7.6 s
    assert.equal(calls(), 3);
    await r.clock.advance(6600); // 14.2 s
    assert.equal(calls(), 3);
    await r.clock.advance(200); // 14.4 s
    assert.equal(calls(), 4, 'the third wait is 6.75 s');

    l = r.store.get().layers.earthquakes;
    assert.deepEqual(l.records.map((x) => x.id), ['q1', 'q2']);
    assert.equal(l.emptyReason, null);
    assert.ok(l.sources.every((s) => s.pending !== true));

    await r.clock.advance(50_000);
    assert.equal(calls(), 4, 'back to the layer\'s own 60 s cadence: nothing sooner');
    await r.clock.advance(11_000);
    assert.equal(calls(), 5);
    live.stop();
  });

  it('a source that is slow but has an older copy to show: the records are on the map and the layer is still read again soon', async () => {
    const r = rig({ only: ['earthquakes'] });
    let answers = 0;
    r.server.script = () => ({ body: ++answers === 1 ? loadingBody([quake('old')], { stale: true, recordCount: 1, cache: 'stale', status: 'working' }) : listBody([quake('new')]) });
    const live = createLive(r.store, r.env);
    live.start();
    await r.clock.advance(0);
    assert.deepEqual(r.store.get().layers.earthquakes.records.map((x) => x.id), ['old']);
    await r.clock.advance(3100);
    assert.equal(r.server.callsTo('earthquakes').length, 2);
    assert.deepEqual(r.store.get().layers.earthquakes.records.map((x) => x.id), ['new']);
    live.stop();
  });

  it('gives up the quick re-reads after a while and falls back to the layer\'s own interval', async () => {
    const r = rig({ only: ['earthquakes'] });
    r.server.script = () => ({ body: loadingBody() });
    const live = createLive(r.store, r.env);
    live.start();
    await r.clock.advance(0);
    const calls = (): number => r.server.callsTo('earthquakes').length;
    // One read at the start and PENDING_POLL_LIMIT quick re-reads; the waits (3, 4.5, 6.75 and then 10 s each) add up to
    // 184.25 s. The next read is a minute after the last quick one, at 244.25 s.
    await r.clock.advance(190_000);
    assert.equal(calls(), PENDING_POLL_LIMIT + 1);
    await r.clock.advance(50_000); // 240 s
    assert.equal(calls(), PENDING_POLL_LIMIT + 1, 'now it waits the usual minute');
    await r.clock.advance(6_000); // 246 s
    assert.equal(calls(), PENDING_POLL_LIMIT + 2);
    live.stop();
  });

  it('a read that failed is not "loading": it backs off as before', async () => {
    const r = rig({ only: ['earthquakes'] });
    r.server.script = () => 'network-error';
    const live = createLive(r.store, r.env);
    live.start();
    await r.clock.advance(0);
    await r.clock.advance(10_000);
    assert.equal(r.server.callsTo('earthquakes').length, 1, 'no quick re-read after a failure');
    assert.equal(r.store.get().layers.earthquakes.status, 'error');
    live.stop();
  });

  it('switching the layer off stops the quick re-reads', async () => {
    const r = rig({ only: ['earthquakes'] });
    r.server.script = () => ({ body: loadingBody() });
    const live = createLive(r.store, r.env);
    live.start();
    await r.clock.advance(0);
    r.store.set((s) => ({ enabled: { ...s.enabled, earthquakes: false } }));
    await r.clock.advance(600);
    await r.clock.advance(30_000);
    assert.equal(r.server.callsTo('earthquakes').length, 1);
    live.stop();
  });
});

describe('how the layer card words it', () => {
  it('nothing has arrived: "Still loading." plus what it waits for, in a calm tone', async () => {
    const r = rig({ only: ['earthquakes'] });
    r.server.script = () => ({ body: loadingBody() });
    const live = createLive(r.store, r.env);
    live.start();
    await r.clock.advance(0);
    const line = layerLine(r.store.get().layers.earthquakes, r.clock.nowMs);
    assert.equal(line.text, 'Still loading. Waiting for: Slow source. It will appear as soon as it answers.');
    assert.equal(line.tone, 'idle');
    live.stop();
  });

  it('records are shown and one source is still loading: the count says so and the tone is not a warning', async () => {
    const r = rig({ only: ['earthquakes'] });
    r.server.script = () => ({ body: loadingBody([quake('q1')], { recordCount: 0 }) });
    const live = createLive(r.store, r.env);
    live.start();
    await r.clock.advance(0);
    const line = layerLine(r.store.get().layers.earthquakes, r.clock.nowMs);
    assert.match(line.text, /^1 shown · updated .* · polled · 1 source still loading$/);
    assert.equal(line.tone, 'idle');
    live.stop();
  });
});

describe('errorsNotInLine', () => {
  const err = (message: string, hint?: string): ApiError => ({ code: 'provider_unavailable', message, ...(hint ? { hint } : {}) });

  it('drops the error the status line already says in full, keeps the others', () => {
    const first = err('GDELT is being left alone after 3 failed attempt(s); retrying in 44 s.');
    const second = err('Another source failed too.', 'Try later.');
    assert.deepEqual(errorsNotInLine([first, second], first.message), [second]);
  });

  it('knows an error with a hint is said in full only when the hint is in the line as well', () => {
    const e = err('LTA DataMall needs LTA_DATAMALL_ACCOUNT_KEY to be set.', 'Set it in .env.local.');
    assert.deepEqual(errorsNotInLine([e], `${e.message} ${e.hint}`), []);
    assert.deepEqual(errorsNotInLine([e], e.message), [e], 'the hint would be lost, so the box stays');
  });

  it('with a line that says something else, every error stays', () => {
    const e = err('x failed.');
    assert.deepEqual(errorsNotInLine([e], '3 shown · polled'), [e]);
    assert.deepEqual(errorsNotInLine([], 'anything'), []);
  });
});
