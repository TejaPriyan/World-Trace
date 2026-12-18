/**
 * runSource with a soft deadline: a source that is slow to answer is reported as "still loading", not as failed, and
 * keeps loading in the background. Also: a request that never started because this server was busy is not a failure of
 * the provider. Real timers with millisecond deadlines; the data clock is fake.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { ConnectorError } from '../../src/core/errors.ts';
import { QueueWaitError } from '../../src/core/limiter.ts';
import { runSource } from '../../src/core/run-source.ts';
import { deferred, query, testConnector, testRecord, testRuntime } from '../helpers.ts';

/** Real milliseconds a test is willing to wait before giving up on a slow source. */
const SOON = 25;
const settle = (ms = 15): Promise<void> => new Promise((r) => setTimeout(r, ms));
const unavailable = (): ConnectorError => new ConnectorError('unavailable', 'provider.test returned HTTP 503.', { sourceId: 'test-source' });
const busy = (): QueueWaitError => new QueueWaitError('Waited 45 s for a free connection to provider.test (this server limits how many requests it has open at once) and gave up.', false);

describe('runSource: a slow source is "still loading", never "failed"', () => {
  test('past the deadline: no records, no error, no health failure, no back-off, and the load carries on', async () => {
    const { rt } = testRuntime();
    const gate = deferred();
    let calls = 0;
    const c = testConnector({
      fetch: async () => {
        calls++;
        await gate.promise;
        return { records: [testRecord('a')] };
      },
    });

    const first = await runSource(rt, c, query(), { softDeadlineMs: SOON });
    assert.equal(first.report.pending, true);
    assert.equal(first.records.length, 0);
    assert.equal(first.error, undefined, 'nothing went wrong');
    assert.equal(first.emptyReason, 'loading');
    assert.match(first.report.message ?? '', /Test source is still loading/);
    assert.equal(first.report.cache, 'none');
    assert.equal(rt.health.get('test-source')?.consecutiveFailures, 0);
    assert.equal(rt.backoff.failures('test-source'), 0);

    // Asking again while it is still running joins the same load instead of starting another.
    const again = await runSource(rt, c, query(), { softDeadlineMs: SOON });
    assert.equal(again.report.pending, true);
    assert.equal(calls, 1);

    gate.resolve();
    await settle();
    const done = await runSource(rt, c, query(), { softDeadlineMs: SOON });
    assert.equal(done.report.pending, undefined, 'it is no longer loading');
    assert.equal(done.records.length, 1);
    assert.equal(done.report.cache, 'hit', 'the background load filled the cache');
    assert.equal(done.report.status, 'working');
    assert.equal(calls, 1, 'the provider was asked once in all');
  });

  test('without a deadline, or with 0, the caller waits for the answer', async () => {
    const { rt } = testRuntime();
    const c = testConnector({
      fetch: async () => {
        await settle(60);
        return { records: [testRecord('a')] };
      },
    });
    const none = await runSource(rt, c, query());
    assert.equal(none.records.length, 1);
    assert.equal(none.report.pending, undefined);

    const { rt: rt2 } = testRuntime();
    const zero = await runSource(rt2, c, query(), { softDeadlineMs: 0 });
    assert.equal(zero.records.length, 1);
    assert.equal(zero.report.pending, undefined);
  });

  test('an answer that arrives inside the deadline is an ordinary answer', async () => {
    const { rt } = testRuntime();
    const c = testConnector({ fetch: async () => ({ records: [testRecord('a'), testRecord('b')] }) });
    const r = await runSource(rt, c, query(), { softDeadlineMs: 5000 });
    assert.equal(r.records.length, 2);
    assert.equal(r.report.pending, undefined);
    assert.equal(r.report.cache, 'miss');
    assert.equal(r.emptyReason, undefined);
  });

  test('when an older copy of the same answer exists it is shown while the refresh runs, and the report says so', async () => {
    const { rt, clock } = testRuntime();
    const gate = deferred();
    let slow = false;
    const c = testConnector({
      fetch: async () => {
        if (slow) await gate.promise;
        return { records: [testRecord(slow ? 'new' : 'old')], providerTimestamp: new Date(clock.now()).toISOString() };
      },
    });
    await runSource(rt, c, query());
    slow = true;
    clock.advance(120_000); // the 60 s cache time has passed; the 600 s stale window has not

    const r = await runSource(rt, c, query(), { softDeadlineMs: SOON });
    assert.deepEqual(r.records.map((x) => x.title), ['Record old']);
    assert.equal(r.report.pending, true);
    assert.equal(r.report.stale, true);
    assert.equal(r.report.cache, 'stale');
    assert.equal(r.report.status, 'working', 'the provider did not fail');
    assert.equal(r.error, undefined);
    assert.match(r.report.message ?? '', /slow to answer.*cached 2 min ago while it refreshes/);

    gate.resolve();
    await settle();
    const after = await runSource(rt, c, query());
    assert.deepEqual(after.records.map((x) => x.title), ['Record new']);
    assert.equal(after.report.cache, 'hit');
    assert.equal(after.report.pending, undefined);
  });

  test('an older copy beyond the stale window is not shown: the source is simply still loading', async () => {
    const { rt, clock } = testRuntime();
    const gate = deferred();
    let slow = false;
    const c = testConnector({
      fetch: async () => {
        if (slow) await gate.promise;
        return { records: [testRecord('old')] };
      },
    });
    await runSource(rt, c, query());
    slow = true;
    clock.advance(700_000); // beyond the cache time (60 s) plus the stale window (600 s)
    const r = await runSource(rt, c, query(), { softDeadlineMs: SOON });
    assert.equal(r.records.length, 0);
    assert.equal(r.report.pending, true);
    assert.equal(r.report.stale, false);
    assert.equal(r.emptyReason, 'loading');
    gate.resolve();
    await settle();
  });

  test('a slow source that then fails: the failure is recorded once, nothing is left unhandled, and the next read reports it', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown): void => void unhandled.push(e);
    process.on('unhandledRejection', onUnhandled);
    try {
      const { rt } = testRuntime();
      const gate = deferred();
      const c = testConnector({
        fetch: async () => {
          await gate.promise;
          throw unavailable();
        },
      });
      const first = await runSource(rt, c, query(), { softDeadlineMs: SOON });
      assert.equal(first.report.pending, true);
      gate.resolve();
      await settle(30);
      assert.deepEqual(unhandled, []);
      assert.equal(rt.health.get('test-source')?.consecutiveFailures, 1);
      assert.equal(rt.health.get('test-source')?.status, 'unavailable');

      const next = await runSource(rt, c, query(), { softDeadlineMs: SOON });
      assert.equal(next.report.pending, undefined);
      assert.equal(next.error?.code, 'provider_unavailable');
      assert.equal(next.report.status, 'unavailable');
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  test('a retry after an earlier failure says so while it is loading, and keeps the last known status', async () => {
    const { rt, clock } = testRuntime();
    const gate = deferred();
    let slow = false;
    const c = testConnector({
      fetch: async () => {
        if (!slow) throw unavailable();
        await gate.promise;
        return { records: [] };
      },
    });
    await runSource(rt, c, query());
    slow = true;
    clock.advance(20_000); // the 15 s back-off is over
    const r = await runSource(rt, c, query(), { softDeadlineMs: SOON });
    assert.equal(r.report.pending, true);
    assert.equal(r.report.status, 'unavailable', 'what is known is that the last attempt failed');
    assert.match(r.report.message ?? '', /The previous attempt failed: provider\.test returned HTTP 503/);
    assert.equal(r.error, undefined);
    gate.resolve();
    await settle();
  });
});

describe('runSource: a request that never started is not the provider\'s fault', () => {
  test('giving up the wait for a free connection records no failure and no back-off, and the next read tries again', async () => {
    const { rt } = testRuntime();
    let calls = 0;
    const c = testConnector({
      fetch: async () => {
        calls++;
        if (calls === 1) throw busy();
        return { records: [testRecord('a')] };
      },
    });
    const first = await runSource(rt, c, query());
    assert.equal(first.report.pending, true);
    assert.equal(first.emptyReason, 'loading');
    assert.equal(first.error, undefined);
    assert.match(first.report.message ?? '', /busy with other requests/);
    assert.equal(rt.health.get('test-source')?.consecutiveFailures, 0);
    assert.equal(rt.health.get('test-source')?.status, 'idle', 'nothing is known about the provider yet');
    assert.equal(rt.backoff.failures('test-source'), 0);

    const second = await runSource(rt, c, query()); // no back-off, so it asks at once
    assert.equal(second.records.length, 1);
    assert.equal(second.report.status, 'working');
    assert.equal(calls, 2);
  });

  test('with an older copy to show, the copy is shown as stale and pending, with no error and no health change', async () => {
    const { rt, clock } = testRuntime();
    let mode: 'ok' | 'busy' = 'ok';
    const c = testConnector({
      fetch: async () => {
        if (mode === 'busy') throw busy();
        return { records: [testRecord('a')] };
      },
    });
    await runSource(rt, c, query());
    mode = 'busy';
    clock.advance(120_000);
    const r = await runSource(rt, c, query());
    assert.equal(r.records.length, 1);
    assert.equal(r.report.cache, 'stale');
    assert.equal(r.report.stale, true);
    assert.equal(r.report.pending, true);
    assert.equal(r.report.status, 'working');
    assert.equal(r.error, undefined);
    assert.match(r.report.message ?? '', /busy with other requests.*cached 2 min ago/);
    assert.equal(rt.health.get('test-source')?.consecutiveFailures, 0);
    assert.equal(rt.backoff.failures('test-source'), 0);
  });

  test('a genuine provider failure is still a failure (the exemption is only for the wait)', async () => {
    const { rt } = testRuntime();
    const c = testConnector({
      fetch: async () => {
        throw unavailable();
      },
    });
    const r = await runSource(rt, c, query());
    assert.equal(r.report.pending, undefined);
    assert.equal(r.error?.code, 'provider_unavailable');
    assert.equal(rt.health.get('test-source')?.consecutiveFailures, 1);
    assert.equal(rt.backoff.failures('test-source'), 1);
  });
});
