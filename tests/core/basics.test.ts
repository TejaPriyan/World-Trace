import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { FetchLike } from '../../src/core/http.ts';
import type { BBox, Geometry } from '../../src/core/types.ts';
import { TtlCache } from '../../src/core/cache.ts';
import { createEnvReader } from '../../src/core/env.ts';
import { ConnectorError, connectorErrorToApiCode } from '../../src/core/errors.ts';
import { ageSeconds, classifyFreshness, toIso } from '../../src/core/freshness.ts';
import { FailureBackoff, IntervalGate } from '../../src/core/gate.ts';
import {
  bboxContains,
  bboxCrossesAntimeridian,
  bboxKey,
  bboxToCircle,
  bboxWidthDeg,
  geometryCenter,
  geometryIntersectsBbox,
  haversineKm,
  parseBbox,
  pointOrNull,
  quantizeForCache,
  splitBbox,
  wrapLon,
} from '../../src/core/geo.ts';
import { HealthStore, statusForError } from '../../src/core/health.ts';
import { DEFAULT_USER_AGENT, httpRequest, parseRetryAfter } from '../../src/core/http.ts';
import { cleanText, csvOneOf, numberInRange, oneOf, parseListQuery, safeIdParam } from '../../src/core/params.ts';
import { TokenBucketLimiter, clientKey } from '../../src/core/rate-limit.ts';
import { SkipCounter, makeRecord, parseRecordId, recordId } from '../../src/core/record.ts';
import { redactObject, redactText, redactUrl } from '../../src/core/redact.ts';
import { NOW, NOW_MS, TEST_DEF, deferred, fakeClock, headersOf, json, mockFetch, text } from '../helpers.ts';

const isKind = (kind: string) => (e: unknown) => e instanceof ConnectorError && e.kind === kind;
const fast = { sleep: async () => {}, random: () => 0 };

describe('redaction', () => {
  test('redactUrl masks sensitive query parameters and user-info but keeps the rest readable', () => {
    assert.equal(
      redactUrl('https://api.example.com/v1/x?key=SECRET123&q=hello&apikey=abc'),
      'https://api.example.com/v1/x?key=[REDACTED]&q=hello&apikey=[REDACTED]',
    );
    assert.equal(redactUrl('https://user:pw@host.example/p?token=t1'), 'https://[REDACTED]@host.example/p?token=[REDACTED]');
    assert.equal(redactUrl('https://host.example/p#frag'), 'https://host.example/p');
    assert.equal(redactUrl(new URL('https://h.example/p?AccountKey=zzz')), 'https://h.example/p?AccountKey=[REDACTED]');
  });

  test('redactText scrubs key=… patterns, bearer tokens and known secret values', () => {
    assert.equal(
      redactText('GET https://x.example/a?api_key=abcdef12345&z=1 failed'),
      'GET https://x.example/a?api_key=[REDACTED]&z=1 failed',
    );
    assert.equal(redactText('Authorization: Bearer abc.def.ghi-123456'), 'Authorization: Bearer [REDACTED]');
    const out = redactText('upstream said: invalid key super-secret-9 here', ['super-secret-9']);
    assert.ok(!out.includes('super-secret-9'));
    assert.equal(redactText('abc and abc', ['abc']), 'abc and abc', 'secrets shorter than 6 chars are ignored');
  });

  test('redactObject masks sensitive property names, handles cycles and Errors', () => {
    const out = redactObject({
      apiKey: 'k',
      nested: { password: 'p', ok: 'fine', list: [{ token: 't', n: 1 }] },
      msg: 'see ?key=abcd1234',
    }) as { apiKey: string; nested: { password: string; ok: string; list: Array<{ token: string; n: number }> }; msg: string };
    assert.equal(out.apiKey, '[REDACTED]');
    assert.equal(out.nested.password, '[REDACTED]');
    assert.equal(out.nested.ok, 'fine');
    assert.equal(out.nested.list[0]?.token, '[REDACTED]');
    assert.equal(out.nested.list[0]?.n, 1);
    assert.equal(out.msg, 'see ?key=[REDACTED]');

    const loop: Record<string, unknown> = { name: 'x' };
    loop['self'] = loop;
    assert.deepEqual(redactObject(loop), { name: 'x', self: '[Circular]' });
    assert.deepEqual(redactObject(new Error('boom ?token=abc123')), { name: 'Error', message: 'boom ?token=[REDACTED]' });
  });
});

describe('environment reader', () => {
  test('placeholders and blanks count as missing, so copying .env.example never looks configured', () => {
    const env = createEnvReader({ A: 'YOUR_KEY_HERE', B: 'changeme', C: '<token>', D: '   ', E: 'xxxx', F: 'real-value-123' });
    assert.deepEqual(env.missing(['A', 'B', 'C', 'D', 'E', 'F', 'G']), ['A', 'B', 'C', 'D', 'E', 'G']);
    assert.equal(env.get('F'), 'real-value-123');
    assert.equal(env.has('A'), false);
  });

  test('511NY_API_KEY is also read from the NY511_API_KEY alias', () => {
    assert.equal(createEnvReader({ NY511_API_KEY: 'abc12345' }).get('511NY_API_KEY'), 'abc12345');
    assert.equal(createEnvReader({ '511NY_API_KEY': 'primary1', NY511_API_KEY: 'alias123' }).get('511NY_API_KEY'), 'primary1');
    assert.deepEqual(createEnvReader({}).missing(['511NY_API_KEY']), ['511NY_API_KEY']);
  });

  test('flag, number and list parse defensively', () => {
    const env = createEnvReader({ F1: 'true', F2: 'no', N1: 'abc', N2: '99', N3: '0', L: ' a, b ,,c' });
    assert.equal(env.flag('F1'), true);
    assert.equal(env.flag('F2', true), false);
    assert.equal(env.flag('NOPE', true), true);
    assert.equal(env.number('N1', 5), 5);
    assert.equal(env.number('N2', 5, { min: 1, max: 10 }), 10);
    assert.equal(env.number('N3', 5, { min: 1, max: 10 }), 1);
    assert.deepEqual(env.list('L'), ['a', 'b', 'c']);
    assert.deepEqual(env.list('NOPE'), []);
  });

  test('secretValues returns secret-looking values and never NEXT_PUBLIC_ ones', () => {
    const env = createEnvReader({
      AISSTREAM_API_KEY: 'abcdef123456',
      NEXT_PUBLIC_MAP_STYLE_URL: 'https://tiles.example/style.json',
      NEXT_PUBLIC_SOME_KEY: 'publicpublic',
      OTHER: 'zzzzzzzzzz',
      SHORT_KEY: 'abc',
    });
    assert.deepEqual(env.secretValues(), ['abcdef123456']);
  });

  test('the password inside a connection string is a secret on its own, decoded', () => {
    const env = createEnvReader({
      DATABASE_URL: 'postgres://wt_user:p%40ss%2Fw0rd-123@db.internal:5432/worldtrace',
      OTHER_URL: 'postgres://u:notasecretname@h/db',
      SOME_TOKEN: 'not a url at all but long',
      PLAIN_KEY: 'https://example.org/no-credentials-here',
    });
    const secrets = env.secretValues();
    assert.ok(secrets.includes('postgres://wt_user:p%40ss%2Fw0rd-123@db.internal:5432/worldtrace'), 'the whole string');
    assert.ok(secrets.includes('p@ss/w0rd-123'), 'the decoded password');
    assert.ok(!secrets.includes('notasecretname'), 'only variables whose names look secret are read');
    assert.ok(!secrets.includes(''), 'a URL without a password adds nothing');
    assert.equal(secrets.length, 4, JSON.stringify(secrets));
  });
});

describe('geography', () => {
  test('parseBbox accepts valid boxes (including antimeridian) and rejects bad input with a reason', () => {
    assert.deepEqual(parseBbox('-10,-5,10,5'), { ok: true, bbox: [-10, -5, 10, 5] });
    assert.deepEqual(parseBbox(' 170 , -10 , -170 , 10 '), { ok: true, bbox: [170, -10, -170, 10] });
    for (const bad of ['', 'a,b,c,d', '1,2,3', '1,2,3,4,5', '0,10,5,5', '0,0,0,5', '200,0,10,5', '0,-95,10,5', '0,,10,5']) {
      assert.equal(parseBbox(bad).ok, false, `should reject "${bad}"`);
    }
    assert.equal(parseBbox(null).ok, false);
  });

  test('antimeridian-crossing boxes are handled by width, split and containment', () => {
    const b: BBox = [170, -10, -170, 10];
    assert.equal(bboxCrossesAntimeridian(b), true);
    assert.equal(bboxWidthDeg(b), 20);
    assert.deepEqual(splitBbox(b), [
      [170, -10, 180, 10],
      [-180, -10, -170, 10],
    ]);
    assert.equal(bboxContains(b, 175, 0), true);
    assert.equal(bboxContains(b, -175, 0), true);
    assert.equal(bboxContains(b, 0, 0), false);
    assert.equal(bboxContains(b, 175, 20), false);
  });

  test('wrapLon, haversine and bboxToCircle give sensible numbers', () => {
    assert.equal(wrapLon(190), -170);
    assert.equal(wrapLon(-190), 170);
    assert.equal(wrapLon(45), 45);
    const london = haversineKm(51.5074, -0.1278, 48.8566, 2.3522); // London to Paris, about 344 km
    assert.ok(london > 340 && london < 348, `London-Paris was ${london}`);
    const c = bboxToCircle([-1, -1, 1, 1]);
    assert.ok(Math.abs(c.lat) < 1e-9 && Math.abs(c.lon) < 1e-9);
    assert.ok(c.radiusKm > 155 && c.radiusKm < 160, `radius was ${c.radiusKm}`);
  });

  test('pointOrNull validates ranges, rejects Null Island and keeps altitude only when given', () => {
    assert.equal(pointOrNull(0, 0), null);
    assert.equal(pointOrNull(200, 10), null);
    assert.equal(pointOrNull(10, 95), null);
    assert.equal(pointOrNull(null, 10), null);
    assert.equal(pointOrNull(Number.NaN, 10), null);
    assert.deepEqual(pointOrNull('80.27', '13.08'), { type: 'Point', coordinates: [80.27, 13.08] });
    assert.deepEqual(pointOrNull(10, 20, 1000), { type: 'Point', coordinates: [10, 20, 1000] });
    assert.deepEqual(pointOrNull(10, 20, null), { type: 'Point', coordinates: [10, 20] });
  });

  test('quantizeForCache expands a viewport outward to a stable grid', () => {
    assert.deepEqual(quantizeForCache([76.3, 12.1, 78.9, 14.7]), [76, 12, 79, 15]);
    assert.deepEqual(quantizeForCache([76.4, 12.2, 78.8, 14.6]), [76, 12, 79, 15], 'small pans hit the same cell');
    assert.deepEqual(quantizeForCache([-180, -90, 180, 90]), [-180, -90, 180, 90]);
    assert.deepEqual(quantizeForCache([170, -10, -170, 10]), [170, -10, -170, 10]);
    assert.equal(bboxKey([76, 12, 79, 15]), '76,12,79,15');
  });

  test('geometry helpers work for points and polygons', () => {
    const poly: Geometry = {
      type: 'Polygon',
      coordinates: [
        [
          [10, 10],
          [12, 10],
          [12, 12],
          [10, 12],
          [10, 10],
        ],
      ],
    };
    assert.equal(geometryIntersectsBbox({ type: 'Point', coordinates: [77.5, 13] }, [76, 12, 79, 15]), true);
    assert.equal(geometryIntersectsBbox({ type: 'Point', coordinates: [90, 13] }, [76, 12, 79, 15]), false);
    assert.equal(geometryIntersectsBbox(poly, [11, 11, 20, 20]), true);
    assert.equal(geometryIntersectsBbox(poly, [20, 20, 30, 30]), false);
    assert.deepEqual(geometryCenter(poly), { lon: 11, lat: 11 });
  });
});

describe('freshness and timestamps', () => {
  const policy = { liveWithinSec: 60, staleAfterSec: 600, expireAfterSec: 3600 };
  const ago = (sec: number): string => new Date(NOW_MS - sec * 1000).toISOString();

  test('classifyFreshness is driven by the observation time, never by "the request succeeded"', () => {
    assert.equal(classifyFreshness(ago(30), NOW_MS, policy), 'live');
    assert.equal(classifyFreshness(ago(300), NOW_MS, policy), 'recent');
    assert.equal(classifyFreshness(ago(1800), NOW_MS, policy), 'stale');
    assert.equal(classifyFreshness(ago(7200), NOW_MS, policy), 'expired');
    assert.equal(classifyFreshness(null, NOW_MS, policy), 'unknown');
    assert.equal(classifyFreshness('garbage', NOW_MS, policy), 'unknown');
    assert.equal(classifyFreshness(ago(-30), NOW_MS, policy), 'live', 'small clock skew is tolerated');
    assert.equal(classifyFreshness(ago(-3600), NOW_MS, policy), 'unknown', 'a timestamp an hour in the future is suspect');
    assert.equal(ageSeconds(ago(90), NOW_MS), 90);
    assert.equal(ageSeconds(null, NOW_MS), null);
  });

  test('toIso normalises epochs and ISO strings and refuses to guess time zones', () => {
    assert.equal(toIso(1761739200000), '2025-10-29T12:00:00.000Z');
    assert.equal(toIso(1761739200), '2025-10-29T12:00:00.000Z');
    assert.equal(toIso('1761739200'), '2025-10-29T12:00:00.000Z');
    assert.equal(toIso('2026-10-29T10:00:00+05:30'), '2026-10-29T04:30:00.000Z');
    assert.equal(toIso('2026-10-29'), '2026-10-29T00:00:00.000Z');
    assert.equal(toIso('20261029T101500Z'), '2026-10-29T10:15:00.000Z');
    assert.equal(toIso('2026-10-29T08:00:00'), null, 'zone-less date-times are ambiguous');
    assert.equal(toIso('2026-10-29T08:00:00', { assumeUtc: true }), '2026-10-29T08:00:00.000Z');
    assert.equal(toIso('2026-10-29 08:00', { assumeUtc: true }), '2026-10-29T08:00:00.000Z');
    for (const bad of [null, undefined, '', '  ', 'not a date', 0, -5, Number.NaN, {}]) {
      assert.equal(toIso(bad), null, `should reject ${String(bad)}`);
    }
  });
});

describe('TtlCache', () => {
  test('entries expire but stay peekable; LRU eviction drops the least recently used', () => {
    const clock = fakeClock();
    const cache = new TtlCache<number>({ now: clock.now, maxEntries: 2 });
    cache.set('a', 1, 1000);
    assert.equal(cache.get('a')?.value, 1);
    clock.advance(1000);
    assert.equal(cache.get('a'), undefined);
    assert.equal(cache.peek('a')?.value, 1);

    const lru = new TtlCache<number>({ now: clock.now, maxEntries: 2 });
    lru.set('a', 1, 10_000);
    lru.set('b', 2, 10_000);
    lru.get('a'); // touch a
    lru.set('c', 3, 10_000); // evicts b
    assert.equal(lru.peek('b'), undefined);
    assert.equal(lru.peek('a')?.value, 1);
    assert.equal(lru.peek('c')?.value, 3);
  });

  test('getOrLoad caches, then serves hits without calling the loader', async () => {
    const cache = new TtlCache<number>({ now: fakeClock().now });
    let calls = 0;
    const loader = async (): Promise<number> => ++calls;
    const r1 = await cache.getOrLoad('k', loader, { ttlMs: 1000 });
    const r2 = await cache.getOrLoad('k', loader, { ttlMs: 1000 });
    assert.deepEqual([r1.value, r1.outcome, r2.value, r2.outcome, calls], [1, 'miss', 1, 'hit', 1]);
  });

  test('concurrent callers share one in-flight load', async () => {
    const cache = new TtlCache<number>({ now: fakeClock().now });
    const gate = deferred();
    let calls = 0;
    const slow = async (): Promise<number> => {
      calls++;
      await gate.promise;
      return 42;
    };
    const p1 = cache.getOrLoad('k', slow, { ttlMs: 1000 });
    const p2 = cache.getOrLoad('k', slow, { ttlMs: 1000 });
    gate.resolve();
    const [a, b] = await Promise.all([p1, p2]);
    assert.equal(calls, 1);
    assert.deepEqual([a.outcome, b.outcome, a.value, b.value], ['miss', 'deduped', 42, 42]);
  });

  test('stale-if-error serves the old value for a bounded time, then gives up', async () => {
    const clock = fakeClock();
    const cache = new TtlCache<string>({ now: clock.now });
    const opts = { ttlMs: 1000, staleIfErrorMs: 5000 };
    await cache.getOrLoad('k', async () => 'v1', opts);
    clock.advance(2000);
    const down = async (): Promise<string> => {
      throw new Error('down');
    };
    const r = await cache.getOrLoad('k', down, opts);
    assert.equal(r.outcome, 'stale');
    assert.equal(r.value, 'v1');
    assert.ok(r.error instanceof Error);
    clock.advance(10_000);
    await assert.rejects(cache.getOrLoad('k', down, opts), /down/);
  });
});

describe('httpRequest', () => {
  const URL_ = 'https://api.example.test/v1';

  test('returns parsed JSON, masks the key in the reported URL, and still sends the real one', async () => {
    const { fetch, calls } = mockFetch(() => json({ ok: true }));
    const res = await httpRequest(`${URL_}?key=TOPSECRET99&x=1`, { fetch, retries: 0, ...fast });
    assert.deepEqual(res.json(), { ok: true });
    assert.equal(res.status, 200);
    assert.equal(res.url, `${URL_}?key=[REDACTED]&x=1`);
    assert.equal(calls[0]?.url, `${URL_}?key=TOPSECRET99&x=1`);
    assert.match(headersOf(calls[0])['user-agent'] ?? '', /WORLDTRACE/);
    assert.equal(headersOf(calls[0])['user-agent'], DEFAULT_USER_AGENT);
  });

  test('caller headers are lower-cased and override defaults', async () => {
    const { fetch, calls } = mockFetch(() => json({}));
    await httpRequest(URL_, { fetch, retries: 0, headers: { 'X-Api-Key': 'k', Accept: 'application/geo+json' }, userAgent: 'UA/1' });
    const h = headersOf(calls[0]);
    assert.equal(h['x-api-key'], 'k');
    assert.equal(h['accept'], 'application/geo+json');
    assert.equal(h['user-agent'], 'UA/1');
  });

  test('retries a 5xx once with jittered back-off and then succeeds', async () => {
    const sleeps: number[] = [];
    const { fetch, calls } = mockFetch((_c, n) => (n === 1 ? json({}, { status: 503 }) : json({ ok: 1 })));
    const res = await httpRequest(URL_, { fetch, retries: 1, sleep: async (ms) => void sleeps.push(ms), random: () => 0.5 });
    assert.equal(res.attempts, 2);
    assert.equal(calls.length, 2);
    assert.deepEqual(sleeps, [200]);
  });

  test('does not retry client errors and classifies statuses', async () => {
    const cases: Array<[number, string, boolean]> = [
      [404, 'not_found', false],
      [400, 'bad_response', false],
      [401, 'auth', false],
      [403, 'unavailable', false],
      [403, 'auth', true],
      [500, 'unavailable', false],
    ];
    for (const [status, kind, authenticated] of cases) {
      const { fetch, calls } = mockFetch(() => json({}, { status }));
      await assert.rejects(
        httpRequest(URL_, { fetch, retries: status >= 500 ? 0 : 3, authenticated, ...fast }),
        isKind(kind),
        `HTTP ${status} (authenticated=${authenticated}) should be ${kind}`,
      );
      assert.equal(calls.length, 1);
    }
  });

  test('429: a short Retry-After is waited out once, a long one surfaces as rate_limited without retrying', async () => {
    const sleeps: number[] = [];
    const first = mockFetch((_c, n) => (n === 1 ? new Response('', { status: 429, headers: { 'retry-after': '2' } }) : json({ ok: 1 })));
    const res = await httpRequest(URL_, { fetch: first.fetch, retries: 1, sleep: async (ms) => void sleeps.push(ms), random: () => 0 });
    assert.equal(res.attempts, 2);
    assert.deepEqual(sleeps, [2000]);

    const long = mockFetch(() => new Response('', { status: 429, headers: { 'retry-after': '120' } }));
    await assert.rejects(httpRequest(URL_, { fetch: long.fetch, retries: 3, ...fast }), (e) => {
      return e instanceof ConnectorError && e.kind === 'rate_limited' && e.retryAfterSec === 120;
    });
    assert.equal(long.calls.length, 1);
  });

  test('an HTML page or invalid JSON where JSON was expected is a bad_response with a useful message', async () => {
    const html = mockFetch(() => new Response('<html><body>Sign in</body></html>', { headers: { 'content-type': 'text/html' } }));
    const res = await httpRequest(URL_, { fetch: html.fetch, retries: 0 });
    assert.throws(() => res.json(), (e) => e instanceof ConnectorError && e.kind === 'bad_response' && /HTML page/.test(e.message));
    const plain = mockFetch(() => text('nope'));
    const res2 = await httpRequest(URL_, { fetch: plain.fetch, retries: 0 });
    assert.throws(() => res2.json(), (e) => e instanceof ConnectorError && /not valid JSON/.test(e.message));
  });

  test('enforces the body-size cap whether or not content-length is declared', async () => {
    const big = mockFetch(() => text('x'.repeat(5000)));
    await assert.rejects(httpRequest(URL_, { fetch: big.fetch, maxBytes: 1000, retries: 0 }), (e) => {
      return e instanceof ConnectorError && e.kind === 'bad_response' && /too large/i.test(e.message);
    });
    const declared = mockFetch(() => new Response('ok', { headers: { 'content-length': '999999' } }));
    await assert.rejects(httpRequest(URL_, { fetch: declared.fetch, maxBytes: 1000, retries: 0 }), isKind('bad_response'));
  });

  test('times out (including a hanging connection) and reports network errors without leaking the key', async () => {
    const hang: FetchLike = (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new Error('aborted')));
      });
    await assert.rejects(httpRequest(URL_, { fetch: hang, timeoutMs: 25, retries: 0 }), isKind('timeout'));

    const dns = mockFetch(() => new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } }));
    await assert.rejects(httpRequest(URL_, { fetch: dns.fetch, retries: 0 }), (e) => {
      return e instanceof ConnectorError && e.kind === 'unavailable' && /ENOTFOUND/.test(e.message);
    });

    const leaky = mockFetch(() => new Error('connect failed for https://x.test/?key=TOPSECRET99'));
    await assert.rejects(httpRequest('https://x.test/?key=TOPSECRET99', { fetch: leaky.fetch, retries: 0 }), (e) => {
      return e instanceof ConnectorError && !e.message.includes('TOPSECRET99');
    });
  });

  test('POST is never retried', async () => {
    const { fetch, calls } = mockFetch(() => json({}, { status: 503 }));
    await assert.rejects(httpRequest(URL_, { fetch, method: 'POST', body: '{}', retries: 3, ...fast }), isKind('unavailable'));
    assert.equal(calls.length, 1);
  });

  test('parseRetryAfter understands seconds and HTTP dates', () => {
    assert.equal(parseRetryAfter('120', NOW_MS), 120);
    assert.equal(parseRetryAfter(new Date(NOW_MS + 30_000).toUTCString(), NOW_MS), 30);
    assert.equal(parseRetryAfter('abc', NOW_MS), undefined);
    assert.equal(parseRetryAfter(null, NOW_MS), undefined);
  });
});

describe('pacing and back-off', () => {
  test('IntervalGate spaces concurrent callers by the minimum interval and queues them in order', async () => {
    const clock = fakeClock();
    const sleeps: number[] = [];
    const gate = new IntervalGate(1000, { now: clock.now, sleep: async (ms) => void sleeps.push(ms) });
    await Promise.all([gate.wait(), gate.wait(), gate.wait()]);
    assert.deepEqual(sleeps, [1000, 2000]);
  });

  test('IntervalGate fails fast with rate_limited when the queue is too long', async () => {
    const clock = fakeClock();
    const gate = new IntervalGate(1000, { now: clock.now, sleep: async () => {}, maxWaitMs: 1500 });
    await gate.wait(); // no wait
    await gate.wait(); // 1000 ms
    await assert.rejects(gate.wait(), isKind('rate_limited')); // would be 2000 ms
  });

  test('FailureBackoff grows exponentially, honours Retry-After up to the cap, and resets on success', () => {
    const clock = fakeClock();
    const b = new FailureBackoff({ baseMs: 1000, maxMs: 8000, now: clock.now });
    const t0 = clock.now();
    assert.equal(b.recordFailure('s'), t0 + 1000);
    assert.equal(b.recordFailure('s'), t0 + 2000);
    assert.equal(b.recordFailure('s'), t0 + 4000);
    assert.equal(b.recordFailure('s'), t0 + 8000);
    assert.equal(b.recordFailure('s'), t0 + 8000, 'capped');
    assert.equal(b.failures('s'), 5);
    assert.equal(b.blockedUntil('s'), t0 + 8000);
    clock.advance(8000);
    assert.equal(b.blockedUntil('s'), 0);
    b.recordSuccess('s');
    assert.equal(b.failures('s'), 0);
    assert.equal(b.recordFailure('s', 5), t0 + 8000 + 5000, 'Retry-After longer than the base wins');
    assert.equal(b.recordFailure('other', 999), t0 + 8000 + 8000, 'Retry-After is capped');
  });
});

describe('inbound rate limiting', () => {
  test('token bucket allows a burst, then refuses, then refills over time; keys are independent', () => {
    const clock = fakeClock();
    const lim = new TokenBucketLimiter({ capacity: 3, refillPerSec: 1, now: clock.now });
    const first = [1, 2, 3, 4].map(() => lim.take('a'));
    assert.deepEqual(first.map((r) => r.allowed), [true, true, true, false]);
    assert.equal(first[0]?.remaining, 2);
    assert.equal(first[3]?.retryAfterSec, 1);
    assert.equal(lim.take('b').allowed, true);
    clock.advance(2000);
    assert.deepEqual([lim.take('a').allowed, lim.take('a').allowed, lim.take('a').allowed], [true, true, false]);
  });

  test('clientKey ignores forwarding headers unless a trusted proxy is declared, and rejects junk', () => {
    const h = new Headers({ 'x-forwarded-for': '203.0.113.7, 10.0.0.1' });
    assert.equal(clientKey(h, false), 'shared');
    assert.equal(clientKey(h, true), '203.0.113.7');
    assert.equal(clientKey(new Headers({ 'x-forwarded-for': '<script>' }), true), 'shared');
    assert.equal(clientKey(new Headers({ 'x-real-ip': '2001:db8::1' }), true), '2001:db8::1');
  });
});

describe('query parameters', () => {
  const opts = { defaultLimit: 100, maxLimit: 500 };
  const parse = (qs: string, o = opts) => parseListQuery(new URLSearchParams(qs), o);

  test('defaults', () => {
    assert.deepEqual(parse(''), { ok: true, value: { limit: 100, bbox: null, q: null, category: null, sources: null, params: {} } });
  });

  test('limit must be an integer within range', () => {
    for (const bad of ['0', '501', 'abc', '10.5', '-1']) assert.equal(parse(`limit=${bad}`).ok, false, `limit=${bad}`);
    const ok = parse('limit=250');
    assert.ok(ok.ok && ok.value.limit === 250);
  });

  test('bbox: invalid, required, and too large are all reported as invalid_parameter', () => {
    const bad = parse('bbox=nope');
    assert.ok(!bad.ok && bad.errors[0]?.code === 'invalid_parameter');
    const missing = parse('', { ...opts, requireBbox: true } as typeof opts);
    assert.ok(!missing.ok);
    const big = parse('bbox=0,0,40,20', { ...opts, maxBboxSpanDeg: 10 } as typeof opts);
    assert.ok(!big.ok && /too large/.test(big.errors[0]?.message ?? ''));
    const good = parse('bbox=76,12,79,15');
    assert.ok(good.ok && good.value.bbox?.join(',') === '76,12,79,15');
  });

  test('q is sanitised; category and sources are validated', () => {
    const q = parse('q=%00hello%0Aworld');
    assert.ok(q.ok && q.value.q === 'hello world');
    assert.ok(!parse('category=nope', { ...opts, categories: ['a', 'b'] } as typeof opts).ok);
    const s = parse('sources=usgs-earthquakes,gdacs');
    assert.ok(s.ok && s.value.sources?.join('|') === 'usgs-earthquakes|gdacs');
    assert.ok(!parse('sources=Bad_ID').ok);
  });

  test('connector-specific parameters are validated and normalised', () => {
    const extra = [
      { name: 'window', description: 'hour or day', example: 'day', validate: oneOf(['hour', 'day']) },
      { name: 'minmag', description: '0 to 10', example: '4.5', validate: numberInRange(0, 10) },
    ];
    const ok = parse('window=hour&minmag=4.50', { ...opts, extra } as typeof opts);
    assert.ok(ok.ok && ok.value.params['window'] === 'hour' && ok.value.params['minmag'] === '4.5');
    const bad = parse('window=year', { ...opts, extra } as typeof opts);
    assert.ok(!bad.ok && bad.errors[0]?.hint === 'window=day');
  });

  test('validators: csvOneOf, cleanText, safeIdParam', () => {
    const v = csvOneOf(['Green', 'Orange', 'Red']);
    assert.equal(v('orange,RED,red'), 'Orange,Red');
    assert.equal(v('Purple'), null);
    assert.equal(v(''), null);
    assert.equal(cleanText('  a\u0000b\n c  '), 'a b c');
    assert.equal(safeIdParam('usgs-earthquakes:ak0000test1'), 'usgs-earthquakes:ak0000test1');
    assert.equal(safeIdParam('../etc/passwd'), null);
    assert.equal(safeIdParam('a b'), null);
  });
});

describe('records, errors and health', () => {
  test('record ids round-trip, including awkward native ids', () => {
    const id = recordId('src', 'a:b/c d');
    assert.equal(id, 'src:a%3Ab%2Fc%20d');
    assert.deepEqual(parseRecordId(id), { sourceId: 'src', nativeId: 'a:b/c d' });
    assert.equal(parseRecordId('nocolon'), null);
    assert.equal(parseRecordId('src:'), null);
    assert.equal(parseRecordId('src:%E0%A4%A'), null);
  });

  test('makeRecord leaves unknowns null and never claims a location it was not given', () => {
    const r = makeRecord(TEST_DEF, NOW, { nativeId: 1, title: 't', meta: {} });
    assert.equal(r.geometry, null);
    assert.equal(r.locationBasis, 'none');
    assert.equal(r.observedAt, null);
    assert.equal(r.publishedAt, null);
    assert.equal(r.freshness, 'unknown');
    assert.equal(r.fetchedAt, NOW);
    assert.equal(r.trust, 'provider_reported');
    const located = makeRecord(TEST_DEF, NOW, { nativeId: 2, title: 't', meta: {}, geometry: { type: 'Point', coordinates: [1, 2] } });
    assert.equal(located.locationBasis, 'exact');
  });

  test('SkipCounter summarises what was rejected', () => {
    const s = new SkipCounter();
    assert.equal(s.summary(), null);
    s.add('invalid coordinates');
    s.add('invalid coordinates');
    s.add('missing id');
    assert.equal(s.total, 3);
    assert.equal(s.summary(), '3 item(s) skipped: invalid coordinates ×2, missing id ×1.');
  });

  test('error kinds map to API codes and health statuses', () => {
    assert.equal(statusForError('not_configured'), 'not_configured');
    assert.equal(statusForError('auth'), 'misconfigured');
    assert.equal(statusForError('rate_limited'), 'rate_limited');
    assert.equal(statusForError('timeout'), 'unavailable');
    assert.equal(statusForError('bad_response'), 'unavailable');
    assert.equal(typeof connectorErrorToApiCode('invalid_request'), 'string');
  });

  test('HealthStore counts real attempts and redacts secrets in stored errors', () => {
    const clock = fakeClock();
    const hs = new HealthStore(clock.now);
    assert.equal(hs.get('s'), undefined);
    hs.markAttempt('s');
    hs.recordFailure('s', new ConnectorError('unavailable', 'GET https://x.test/?key=ABCDEFGH1 failed', { sourceId: 's' }), 12, ['ABCDEFGH1']);
    const failed = hs.get('s');
    assert.equal(failed?.status, 'unavailable');
    assert.equal(failed?.consecutiveFailures, 1);
    assert.equal(failed?.attempts, 1);
    assert.equal(failed?.lastErrorKind, 'unavailable');
    assert.ok(!(failed?.lastError ?? '').includes('ABCDEFGH1'));
    hs.recordSuccess('s', { recordCount: 3, durationMs: 40 });
    const ok = hs.get('s');
    assert.equal(ok?.status, 'working');
    assert.equal(ok?.consecutiveFailures, 0);
    assert.equal(ok?.lastError, null);
    assert.equal(ok?.lastSuccessAt, NOW);
    assert.equal(ok?.lastRecordCount, 3);
  });
});
