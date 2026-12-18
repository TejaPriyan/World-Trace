import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { BBox } from '../../src/core/types.ts';
import { ConnectorError, connectorErrorToApiCode } from '../../src/core/errors.ts';
import { runSource } from '../../src/core/run-source.ts';
import { deferred, query, testConnector, testRecord, testRuntime } from '../helpers.ts';

const POLICY = { liveWithinSec: 60, staleAfterSec: 600, expireAfterSec: 3600 };
const ago = (nowMs: number, sec: number): string => new Date(nowMs - sec * 1000).toISOString();
const unavailable = (): ConnectorError => new ConnectorError('unavailable', 'provider.test returned HTTP 503.', { sourceId: 'test-source' });

describe('runSource: configuration gates', () => {
  test('missing or placeholder credentials give not_configured with the variable names, and never call the provider', async () => {
    const { rt } = testRuntime({ env: { TEST_API_KEY: 'YOUR_KEY_HERE' } });
    let called = 0;
    const c = testConnector({
      def: { requiredEnvVars: ['TEST_API_KEY'], registrationUrl: 'https://provider.test/register' },
      fetch: async () => {
        called++;
        return { records: [] };
      },
    });
    const r = await runSource(rt, c, query());
    assert.equal(called, 0);
    assert.equal(r.report.status, 'not_configured');
    assert.equal(r.error?.code, 'not_configured');
    assert.match(r.error?.hint ?? '', /TEST_API_KEY/);
    assert.match(r.error?.hint ?? '', /provider\.test\/register/);
    assert.equal(r.records.length, 0);
    assert.equal(rt.health.get('test-source')?.status, 'not_configured');
    assert.equal(rt.health.get('test-source')?.attempts, 0);
  });

  test('a configured key lets the connector run', async () => {
    const { rt } = testRuntime({ env: { TEST_API_KEY: 'a-real-looking-key-1234' } });
    const c = testConnector({ def: { requiredEnvVars: ['TEST_API_KEY'] }, fetch: async () => ({ records: [testRecord('a')] }) });
    const r = await runSource(rt, c, query());
    assert.equal(r.report.status, 'working');
    assert.equal(r.records.length, 1);
  });

  test('DISABLED_SOURCES and enabled:false both disable a source', async () => {
    const fetchFn = async () => ({ records: [testRecord('a')] });
    const a = await runSource(testRuntime({ env: { DISABLED_SOURCES: 'other,test-source' } }).rt, testConnector({ fetch: fetchFn }), query());
    assert.equal(a.report.status, 'disabled');
    assert.equal(a.error?.code, 'disabled');
    assert.equal(a.records.length, 0);
    const b = await runSource(testRuntime().rt, testConnector({ def: { enabled: false }, fetch: fetchFn }), query());
    assert.equal(b.report.status, 'disabled');
  });
});

describe('runSource: freshness is judged from timestamps, not from HTTP success', () => {
  test('an old feed that fetched fine is reported stale', async () => {
    const { rt, clock } = testRuntime();
    const generated = ago(clock.now(), 30 * 60);
    const c = testConnector({ fetch: async () => ({ records: [testRecord('a')], providerTimestamp: generated }) });
    const r = await runSource(rt, c, query());
    assert.equal(r.records[0]?.freshness, 'stale');
    assert.equal(r.records[0]?.freshnessBasis, 'feed');
    assert.equal(r.report.status, 'stale');
    assert.match(r.report.message ?? '', /feed was generated 30 min ago/);
    assert.equal(rt.health.get('test-source')?.status, 'stale');
  });

  test('a current feed is live; with no provider timestamp the fetch time is used and the basis says so', async () => {
    const { rt, clock } = testRuntime();
    const withTs = testConnector({ fetch: async () => ({ records: [testRecord('a')], providerTimestamp: ago(clock.now(), 20) }) });
    const r1 = await runSource(rt, withTs, query());
    assert.equal(r1.records[0]?.freshness, 'live');
    assert.equal(r1.report.status, 'working');

    const noTs = testConnector({ def: { id: 'no-ts' }, fetch: async () => ({ records: [testRecord('a')] }) });
    const r2 = await runSource(rt, noTs, query());
    assert.equal(r2.records[0]?.freshness, 'live');
    assert.equal(r2.records[0]?.freshnessBasis, 'feed');
  });

  test('"observed" sources are classified per record from their own observation time', async () => {
    const { rt, clock } = testRuntime();
    const now = clock.now();
    const c = testConnector({
      def: { freshness: { basis: 'observed', policy: POLICY } },
      fetch: async () => ({
        records: [testRecord('live', ago(now, 30)), testRecord('recent', ago(now, 300)), testRecord('expired', ago(now, 7200)), testRecord('none', null)],
      }),
    });
    const r = await runSource(rt, c, query());
    const byId = Object.fromEntries(r.records.map((x) => [x.title, x.freshness]));
    assert.deepEqual(byId, { 'Record live': 'live', 'Record recent': 'recent', 'Record expired': 'expired', 'Record none': 'unknown' });
    assert.ok(r.records.every((x) => x.freshnessBasis === 'observed'));
    assert.equal(r.report.status, 'working', 'the newest observation is 30 s old');
  });

  test('an "observed" source whose newest observation is old is reported stale even though the request succeeded', async () => {
    const { rt, clock } = testRuntime();
    const old = ago(clock.now(), 3 * 3600);
    const c = testConnector({ def: { freshness: { basis: 'observed', policy: POLICY } }, fetch: async () => ({ records: [testRecord('a', old)] }) });
    const r = await runSource(rt, c, query());
    assert.equal(r.records[0]?.freshness, 'expired');
    assert.equal(r.report.status, 'stale');
    assert.match(r.report.message ?? '', /newest observation is 3\.0 h old/);
  });
});

describe('runSource: caching, de-duplication and failure handling', () => {
  test('a second identical request is a cache hit and does not call the provider again', async () => {
    const { rt } = testRuntime();
    let calls = 0;
    const c = testConnector({
      fetch: async () => {
        calls++;
        return { records: [testRecord('a')] };
      },
    });
    const a = await runSource(rt, c, query());
    const b = await runSource(rt, c, query());
    assert.deepEqual([a.report.cache, b.report.cache, calls], ['miss', 'hit', 1]);
    assert.equal(rt.health.get('test-source')?.attempts, 1, 'cache hits are not upstream attempts');
  });

  test('concurrent identical requests share one upstream call', async () => {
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
    const p1 = runSource(rt, c, query());
    const p2 = runSource(rt, c, query());
    gate.resolve();
    const [a, b] = await Promise.all([p1, p2]);
    assert.equal(calls, 1);
    assert.deepEqual([a.report.cache, b.report.cache], ['miss', 'deduped']);
  });

  test('stale-if-error: serves the cached copy, says so, backs off, and recovers when the provider returns', async () => {
    const { rt, clock } = testRuntime();
    let mode: 'ok' | 'down' = 'ok';
    let calls = 0;
    const c = testConnector({
      fetch: async () => {
        calls++;
        if (mode === 'down') throw unavailable();
        return { records: [testRecord('a')], providerTimestamp: new Date(clock.now()).toISOString() };
      },
    });
    const first = await runSource(rt, c, query());
    assert.equal(first.report.cache, 'miss');

    mode = 'down';
    clock.advance(120_000); // cache (60 s TTL) has expired, still inside the 600 s stale window
    const second = await runSource(rt, c, query());
    assert.equal(second.report.cache, 'stale');
    assert.equal(second.report.stale, true);
    assert.equal(second.report.status, 'unavailable');
    assert.equal(second.records.length, 1);
    assert.match(second.error?.message ?? '', /Showing data cached 2 min ago/);
    assert.equal(calls, 2);

    const third = await runSource(rt, c, query()); // inside the 15 s back-off: provider is left alone
    assert.equal(third.report.cache, 'stale');
    assert.equal(calls, 2, 'no upstream call while backing off');
    assert.match(third.error?.message ?? '', /left alone/);

    mode = 'ok';
    clock.advance(20_000);
    const fourth = await runSource(rt, c, query());
    assert.equal(fourth.report.cache, 'miss');
    assert.equal(fourth.report.status, 'working');
    assert.equal(fourth.report.stale, false);
    assert.equal(rt.backoff.failures('test-source'), 0);
  });

  test('once the stale window has passed, a failing provider yields no records and an error', async () => {
    const { rt, clock } = testRuntime();
    let down = false;
    const c = testConnector({
      fetch: async () => {
        if (down) throw unavailable();
        return { records: [testRecord('a')] };
      },
    });
    await runSource(rt, c, query());
    down = true;
    clock.advance(700_000); // beyond ttl (60 s) + staleIfError (600 s)
    const r = await runSource(rt, c, query());
    assert.equal(r.records.length, 0);
    assert.equal(r.report.status, 'unavailable');
    assert.ok(r.error);
    assert.equal(r.report.fetchedAt, null);
  });

  test('rate limiting is surfaced with its Retry-After and the provider is not hit again during the wait', async () => {
    const { rt, clock } = testRuntime();
    let calls = 0;
    const c = testConnector({
      fetch: async () => {
        calls++;
        throw new ConnectorError('rate_limited', 'provider.test is rate limiting requests (HTTP 429).', { sourceId: 'test-source', retryAfterSec: 120 });
      },
    });
    const a = await runSource(rt, c, query());
    assert.equal(a.report.status, 'rate_limited');
    assert.equal(a.error?.retryAfterSec, 120);
    assert.equal(rt.backoff.blockedUntil('test-source'), clock.now() + 120_000);
    clock.advance(10_000);
    const b = await runSource(rt, c, query());
    assert.equal(calls, 1);
    assert.equal(b.report.status, 'rate_limited');
    assert.ok(b.error);
  });

  test('rejected credentials show as misconfigured', async () => {
    const { rt } = testRuntime();
    const c = testConnector({
      fetch: async () => {
        throw new ConnectorError('auth', 'provider.test rejected the configured credentials (HTTP 401).', { sourceId: 'test-source' });
      },
    });
    const r = await runSource(rt, c, query());
    assert.equal(r.report.status, 'misconfigured');
    assert.equal(r.error?.code, connectorErrorToApiCode('auth'));
  });

  test('an invalid request is the caller’s fault: it neither marks the source unavailable nor starts a back-off', async () => {
    const { rt } = testRuntime();
    const c = testConnector({
      fetch: async () => {
        throw new ConnectorError('invalid_request', 'Provide a bbox.', { sourceId: 'test-source' });
      },
    });
    const r = await runSource(rt, c, query());
    assert.equal(r.error?.code, connectorErrorToApiCode('invalid_request'));
    assert.notEqual(r.report.status, 'unavailable');
    assert.equal(rt.backoff.failures('test-source'), 0);
    assert.equal(rt.health.get('test-source')?.consecutiveFailures, 0);
  });

  test('an unexpected crash becomes a generic error that leaks neither the message nor the secret', async () => {
    const secret = 'SECRET_VALUE_XYZ123';
    const { rt } = testRuntime({ env: { TEST_API_KEY: secret } });
    const c = testConnector({
      fetch: async () => {
        throw new Error(`boom: https://provider.test/?key=${secret}`);
      },
    });
    const r = await runSource(rt, c, query());
    assert.equal(r.report.status, 'unavailable');
    assert.equal(r.error?.code, connectorErrorToApiCode('internal'));
    const dump = JSON.stringify({ r, health: rt.health.all() });
    assert.ok(!dump.includes(secret), 'secret must not appear in results or health state');
    assert.ok(!dump.includes('boom'), 'raw exception text must not reach the API response');
  });

  test('a connector that returns garbage is an internal error, not a crash', async () => {
    const { rt } = testRuntime();
    const c = testConnector({ fetch: (async () => ({ nope: true })) as never });
    const r = await runSource(rt, c, query());
    assert.equal(r.report.status, 'unavailable');
    assert.equal(r.records.length, 0);
  });

  test('emptyReason from the connector is passed through', async () => {
    const { rt } = testRuntime();
    const c = testConnector({ fetch: async () => ({ records: [], emptyReason: 'no_coverage' as const }) });
    const r = await runSource(rt, c, query());
    assert.equal(r.emptyReason, 'no_coverage');
  });
});

describe('runSource: viewports and pacing', () => {
  test('native-bbox connectors receive a quantised box, and nearby viewports share one cache entry', async () => {
    const { rt } = testRuntime();
    const seen: Array<BBox | null> = [];
    const c = testConnector({
      bboxMode: 'native',
      fetch: async (_ctx, q) => {
        seen.push(q.bbox);
        return { records: [] };
      },
    });
    await runSource(rt, c, query({ bbox: [76.3, 12.1, 78.9, 14.7] }));
    await runSource(rt, c, query({ bbox: [76.4, 12.2, 78.8, 14.6] }));
    assert.equal(seen.length, 1);
    assert.deepEqual(seen[0], [76, 12, 79, 15]);
  });

  test('global connectors never see a bbox and one cache entry serves every viewport', async () => {
    const { rt } = testRuntime();
    const seen: Array<BBox | null> = [];
    const c = testConnector({
      bboxMode: 'none',
      fetch: async (_ctx, q) => {
        seen.push(q.bbox);
        return { records: [] };
      },
    });
    await runSource(rt, c, query({ bbox: [76, 12, 79, 15] }));
    await runSource(rt, c, query({ bbox: [-10, -10, 10, 10] }));
    assert.deepEqual(seen, [null]);
  });

  test('different parameters are cached separately, and outbound calls are spaced by minIntervalMs', async () => {
    const { rt, clock } = testRuntime();
    const times: number[] = [];
    const c = testConnector({
      def: { minIntervalMs: 2000 },
      fetch: async () => {
        times.push(clock.now());
        return { records: [] };
      },
    });
    await runSource(rt, c, query({ params: { window: 'hour' } }));
    await runSource(rt, c, query({ params: { window: 'day' } }));
    await runSource(rt, c, query({ params: { window: 'day' } })); // cache hit
    assert.equal(times.length, 2);
    assert.ok((times[1] ?? 0) - (times[0] ?? 0) >= 2000);
  });
});
