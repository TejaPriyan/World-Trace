/**
 * One outage is one failure. A page asks the same provider several things at the same moment (different map areas,
 * different search texts); when the provider is down they all fail within seconds of each other, and counting each would
 * run the back-off up to its cap after a single bad moment.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { ConnectorError } from '../../src/core/errors.ts';
import { FailureBackoff } from '../../src/core/gate.ts';
import { runSource } from '../../src/core/run-source.ts';
import { deferred, fakeClock, query, testConnector, testRuntime } from '../helpers.ts';

const unavailable = (): ConnectorError => new ConnectorError('unavailable', 'provider.test returned HTTP 503.', { sourceId: 'test-source' });

describe('FailureBackoff: failures of requests that were already under way are the same outage', () => {
  test('a failure of an attempt that began before the previous failure was recorded does not add to the count', () => {
    const clock = fakeClock();
    const b = new FailureBackoff({ baseMs: 1000, maxMs: 60_000, now: clock.now });
    const t0 = clock.now();
    clock.advance(2000);
    assert.equal(b.recordFailure('s', undefined, t0), t0 + 2000 + 1000);
    clock.advance(500);
    // Two more requests that started together with the first one, and one that started a moment after it began.
    b.recordFailure('s', undefined, t0);
    b.recordFailure('s', undefined, t0 + 100);
    assert.equal(b.failures('s'), 1);
    assert.equal(b.blockedUntil('s'), t0 + 3000, 'the wait is the one the first failure set');
  });

  test('an attempt that began after the previous failure counts, and the wait grows as usual', () => {
    const clock = fakeClock();
    const b = new FailureBackoff({ baseMs: 1000, maxMs: 60_000, now: clock.now });
    const t0 = clock.now();
    clock.advance(2000);
    b.recordFailure('s', undefined, t0);
    clock.advance(1500); // the wait is over
    const second = clock.now();
    clock.advance(500);
    assert.equal(b.recordFailure('s', undefined, second), clock.now() + 2000);
    assert.equal(b.failures('s'), 2);
  });

  test('a provider\'s own Retry-After on a same-outage failure can lengthen the wait, never the count', () => {
    const clock = fakeClock();
    const b = new FailureBackoff({ baseMs: 1000, maxMs: 60_000, now: clock.now });
    const t0 = clock.now();
    clock.advance(1000);
    b.recordFailure('s', undefined, t0);
    clock.advance(100);
    const until = b.recordFailure('s', 30, t0);
    assert.equal(b.failures('s'), 1);
    assert.equal(until, clock.now() + 30_000);
    assert.equal(b.blockedUntil('s'), until);
    // A shorter one never shortens it.
    assert.equal(b.recordFailure('s', 2, t0), until);
  });

  test('without a start time every failure counts (the old behaviour)', () => {
    const clock = fakeClock();
    const b = new FailureBackoff({ baseMs: 1000, maxMs: 60_000, now: clock.now });
    b.recordFailure('s');
    b.recordFailure('s');
    assert.equal(b.failures('s'), 2);
  });

  test('a success clears the outage, so the next failure starts from one again', () => {
    const clock = fakeClock();
    const b = new FailureBackoff({ baseMs: 1000, maxMs: 60_000, now: clock.now });
    const t0 = clock.now();
    clock.advance(1000);
    b.recordFailure('s', undefined, t0);
    b.recordSuccess('s');
    clock.advance(10);
    b.recordFailure('s', undefined, t0); // an old request failing after the recovery: a new outage as far as the count goes
    assert.equal(b.failures('s'), 1);
  });
});

describe('runSource: several requests for one provider failing together count once', () => {
  test('two map areas that fail in the same moment are one failed attempt, and the provider is left alone for the first wait only', async () => {
    const { rt, clock } = testRuntime();
    const gate = deferred();
    let calls = 0;
    const c = testConnector({
      fetch: async () => {
        calls++;
        await gate.promise;
        throw unavailable();
      },
    });
    const t0 = clock.now();
    const a = runSource(rt, c, query({ params: { area: 'one' } }));
    const b = runSource(rt, c, query({ params: { area: 'two' } }));
    const third = runSource(rt, c, query({ params: { area: 'three' } }));
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(calls, 3, 'three different cache entries, so three requests');
    clock.advance(5000); // they have been running for five seconds when the provider's answer arrives
    gate.resolve();
    const results = await Promise.all([a, b, third]);
    assert.ok(results.every((r) => r.error?.code === 'provider_unavailable'));
    assert.equal(rt.backoff.failures('test-source'), 1, 'one outage');
    assert.equal(rt.backoff.blockedUntil('test-source'), t0 + 5000 + 15_000);
    assert.equal(rt.health.get('test-source')?.consecutiveFailures, 3, 'the health record still shows what happened: three attempts failed');

    // Once the wait is over a new attempt that fails is a second failure, and the wait doubles.
    clock.advance(20_000);
    const retry = runSource(rt, c, query({ params: { area: 'one' } }));
    await new Promise((r) => setTimeout(r, 5));
    clock.advance(1000);
    await retry;
    assert.equal(rt.backoff.failures('test-source'), 2);
  });
});
