import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { ConnectorError } from '../../src/core/errors.ts';
import { DEFAULT_LIMITS, QueueWaitError, createLimiter } from '../../src/core/limiter.ts';

/** Timers the test controls: nothing fires until the test says so. */
function fakeTimers() {
  const pending = new Map<number, { fn: () => void; ms: number }>();
  let next = 1;
  return {
    setTimeout: (fn: () => void, ms: number): unknown => {
      const id = next++;
      pending.set(id, { fn, ms });
      return id;
    },
    clearTimeout: (h: unknown): void => void pending.delete(h as number),
    count: (): number => pending.size,
    /** Fire every pending timer that was set for at most `ms`. */
    fire(ms: number): void {
      for (const [id, t] of [...pending]) {
        if (t.ms <= ms) {
          pending.delete(id);
          t.fn();
        }
      }
    },
  };
}

const tick = (): Promise<void> => new Promise((r) => setImmediate(r));

describe('outbound limiter', () => {
  test('requests start at once up to the total, and the next one waits for a release, oldest first', async () => {
    const lim = createLimiter({ maxTotal: 2, maxPerHost: 10 });
    const a = await lim.acquire('a.test');
    await lim.acquire('b.test');
    const order: string[] = [];
    const c = lim.acquire('c.test').then((r) => (order.push('c'), r));
    const d = lim.acquire('d.test').then((r) => (order.push('d'), r));
    await tick();
    assert.deepEqual(order, [], 'both wait while two are open');
    assert.deepEqual(lim.stats(), { active: 2, activeBulk: 0, queued: 2, hosts: { 'a.test': { active: 1, queued: 0 }, 'b.test': { active: 1, queued: 0 }, 'c.test': { active: 0, queued: 1 }, 'd.test': { active: 0, queued: 1 } } });
    a();
    await tick();
    assert.deepEqual(order, ['c'], 'one place freed, so one waiter starts: the oldest');
    (await c)();
    await tick();
    assert.deepEqual(order, ['c', 'd']);
    (await d)();
  });

  test('a host that has reached its own limit makes its requests wait, and does not hold up other hosts', async () => {
    const lim = createLimiter({ maxTotal: 10, maxPerHost: 2 });
    const a1 = await lim.acquire('slow.test');
    await lim.acquire('slow.test');
    let third = false;
    const pending = lim.acquire('slow.test').then((r) => ((third = true), r));
    // Another host is not stuck behind the queued request of the first.
    const other = await lim.acquire('fast.test');
    assert.equal(third, false);
    other();
    a1();
    await tick();
    assert.equal(third, true);
    (await pending)();
  });

  test('big downloads have a lane of their own: they cannot use the places the small calls need, and the reverse', async () => {
    const lim = createLimiter({ maxTotal: 1, maxPerHost: 10, maxBulk: 1 });
    const small = await lim.acquire('api.test');
    const big = await lim.acquire('files.test', { lane: 'bulk' });
    assert.equal(lim.stats().active, 1);
    assert.equal(lim.stats().activeBulk, 1);
    let secondBig = false;
    let secondSmall = false;
    const b2 = lim.acquire('files2.test', { lane: 'bulk' }).then((r) => ((secondBig = true), r));
    const s2 = lim.acquire('api2.test').then((r) => ((secondSmall = true), r));
    await tick();
    assert.deepEqual([secondBig, secondSmall], [false, false]);
    big(); // frees the bulk lane only
    await tick();
    assert.deepEqual([secondBig, secondSmall], [true, false], 'a finished download does not let a small call past the small-call limit');
    small();
    await tick();
    assert.equal(secondSmall, true);
    (await b2)();
    (await s2)();
  });

  test('the per-host limit counts both lanes together', async () => {
    const lim = createLimiter({ maxTotal: 10, maxPerHost: 1, maxBulk: 10 });
    const first = await lim.acquire('x.test', { lane: 'bulk' });
    let second = false;
    const p = lim.acquire('x.test').then((r) => ((second = true), r));
    await tick();
    assert.equal(second, false);
    first();
    await tick();
    assert.equal(second, true);
    (await p)();
  });

  test('releasing twice frees only one place', async () => {
    const lim = createLimiter({ maxTotal: 1, maxPerHost: 5 });
    const release = await lim.acquire('x.test');
    release();
    release();
    const again = await lim.acquire('y.test');
    let blocked = true;
    const p = lim.acquire('z.test').then((r) => ((blocked = false), r));
    await tick();
    assert.equal(blocked, true, 'one request is open, so the limit of one still holds');
    again();
    (await p)();
  });

  test('a request that waits too long gives up with an error that is not about the provider, and leaves nothing behind', async () => {
    const timers = fakeTimers();
    const lim = createLimiter({ maxTotal: 1, maxPerHost: 5, maxWaitMs: 30_000, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout });
    const held = await lim.acquire('x.test');
    const waiting = lim.acquire('y.test');
    const outcome = waiting.then(
      () => 'started',
      (e: unknown) => e,
    );
    assert.equal(timers.count(), 1);
    timers.fire(30_000);
    const e = await outcome;
    assert.ok(e instanceof QueueWaitError && e instanceof ConnectorError);
    assert.equal(e.kind, 'unavailable');
    assert.equal(e.cancelled, false);
    assert.match(e.message, /Waited 30 s for a free connection to y\.test/);
    assert.equal(lim.stats().queued, 0);
    held();
    assert.equal(lim.stats().active, 0, 'the waiter that gave up did not take the place that was freed');
  });

  test('a request that starts in time clears its wait timer', async () => {
    const timers = fakeTimers();
    const lim = createLimiter({ maxTotal: 1, maxPerHost: 5, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout });
    const held = await lim.acquire('x.test');
    const p = lim.acquire('y.test');
    assert.equal(timers.count(), 1);
    held();
    (await p)();
    assert.equal(timers.count(), 0);
  });

  test('cancelling while waiting ends the wait at once; an already cancelled request never queues', async () => {
    const lim = createLimiter({ maxTotal: 1, maxPerHost: 5 });
    const held = await lim.acquire('x.test');
    const ctl = new AbortController();
    const waiting = lim.acquire('y.test', { signal: ctl.signal });
    const outcome = waiting.then(
      () => 'started',
      (e: unknown) => e,
    );
    ctl.abort();
    const e = await outcome;
    assert.ok(e instanceof QueueWaitError);
    assert.equal(e.cancelled, true);
    assert.equal(lim.stats().queued, 0);
    held();
    assert.equal(lim.stats().active, 0);

    const done = new AbortController();
    done.abort();
    await assert.rejects(lim.acquire('z.test', { signal: done.signal }), (err: unknown) => err instanceof QueueWaitError && err.cancelled);
    assert.equal(lim.stats().queued, 0);
  });

  test('a cancelled request still holding a place is not affected: only waiting is cancellable here', async () => {
    const lim = createLimiter({ maxTotal: 1, maxPerHost: 5 });
    const ctl = new AbortController();
    const release = await lim.acquire('x.test', { signal: ctl.signal });
    ctl.abort();
    assert.equal(lim.stats().active, 1);
    release();
    assert.equal(lim.stats().active, 0);
  });

  test('settings are clamped to at least one, and the defaults are the ones documented', async () => {
    const lim = createLimiter({ maxTotal: 0, maxPerHost: -3, maxBulk: Number.NaN });
    const r = await lim.acquire('x.test');
    let second = false;
    const p = lim.acquire('x.test').then((x) => ((second = true), x));
    await tick();
    assert.equal(second, false, 'a limit of zero would let nothing through, so it means one');
    r();
    (await p)();
    assert.deepEqual(DEFAULT_LIMITS, { maxTotal: 8, maxPerHost: 4, maxBulk: 3, maxWaitMs: 45_000 });
  });
});
