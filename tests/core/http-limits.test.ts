import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { FetchLike } from '../../src/core/http.ts';
import { ConnectorError } from '../../src/core/errors.ts';
import { httpRequest } from '../../src/core/http.ts';
import { QueueWaitError, createLimiter } from '../../src/core/limiter.ts';
import { json, mockFetch } from '../helpers.ts';

const URL_ = 'https://api.example.test/data';
const fast = { sleep: async () => {}, random: () => 0 };
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** A fetch that the test finishes by hand. */
function manualFetch() {
  const calls: { url: string; finish: (r: Response) => void }[] = [];
  const fetch: FetchLike = (input) =>
    new Promise<Response>((resolve) => {
      calls.push({ url: input, finish: resolve });
    });
  return { fetch, calls };
}

describe('httpRequest: waiting for a turn, connect timeouts and 429 without a wait', () => {
  test('a request that waits for its turn does not have its timeout running while it waits', async () => {
    const limiter = createLimiter({ maxTotal: 1, maxPerHost: 1 });
    const first = manualFetch();
    const firstDone = httpRequest(URL_, { fetch: first.fetch, limiter, timeoutMs: 10_000, retries: 0 });
    await wait(5);
    assert.equal(first.calls.length, 1);

    // The second request's whole timeout is 40 ms, but it waits for the first for about 120 ms.
    const second = mockFetch(() => json({ ok: true }));
    const secondDone = httpRequest(URL_, { fetch: second.fetch, limiter, timeoutMs: 40, retries: 0 });
    await wait(120);
    assert.equal(second.calls.length, 0, 'it has not been sent: it is in line');
    assert.equal(limiter.stats().queued, 1);

    first.calls[0]?.finish(json({ ok: 1 }));
    await firstDone;
    const res = await secondDone;
    assert.equal(res.status, 200);
    assert.equal(second.calls.length, 1);
    assert.deepEqual(limiter.stats(), { active: 0, activeBulk: 0, queued: 0, hosts: {} });
  });

  test('the place is given back after a failure as well as after a success', async () => {
    const limiter = createLimiter({ maxTotal: 1, maxPerHost: 1 });
    const bad = mockFetch(() => new Response('nope', { status: 503 }));
    await assert.rejects(httpRequest(URL_, { fetch: bad.fetch, limiter, retries: 0 }), ConnectorError);
    assert.equal(limiter.stats().active, 0);
    const ok = mockFetch(() => json({}));
    await httpRequest(URL_, { fetch: ok.fetch, limiter, retries: 0 });
    assert.equal(limiter.stats().active, 0);
  });

  test('a download marked bulk uses the bulk lane', async () => {
    const limiter = createLimiter({ maxTotal: 1, maxPerHost: 5, maxBulk: 1 });
    const big = manualFetch();
    const bigDone = httpRequest('https://files.example.test/big.csv', { fetch: big.fetch, limiter, lane: 'bulk', retries: 0 });
    await wait(5);
    assert.equal(limiter.stats().activeBulk, 1);
    assert.equal(limiter.stats().active, 0);
    // An ordinary call is not held up by it.
    const small = mockFetch(() => json({}));
    await httpRequest(URL_, { fetch: small.fetch, limiter, retries: 0 });
    assert.equal(small.calls.length, 1);
    big.calls[0]?.finish(new Response('a,b\n1,2\n'));
    await bigDone;
  });

  test('giving up the wait is not retried, never reaches the provider, and is not a provider error', async () => {
    // The limiter's own wait timer is unref'd on purpose (a request that is only waiting must not keep a process alive), so
    // in a test with nothing else running it has to be given a timer that does keep the process alive.
    const limiter = createLimiter({
      maxTotal: 1,
      maxPerHost: 1,
      maxWaitMs: 30,
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
    });
    const held = await limiter.acquire('api.example.test');
    const m = mockFetch(() => json({}));
    await assert.rejects(httpRequest(URL_, { fetch: m.fetch, limiter, retries: 3, ...fast }), (e: unknown) => e instanceof QueueWaitError && e.kind === 'unavailable');
    assert.equal(m.calls.length, 0);
    held();
  });

  test('cancelling a request that is still in line ends it without sending anything', async () => {
    const limiter = createLimiter({ maxTotal: 1, maxPerHost: 1 });
    const held = await limiter.acquire('api.example.test');
    const m = mockFetch(() => json({}));
    const ctl = new AbortController();
    const p = httpRequest(URL_, { fetch: m.fetch, limiter, signal: ctl.signal, retries: 2, ...fast });
    const outcome = p.then(
      () => 'done',
      (e: unknown) => e,
    );
    await wait(5);
    ctl.abort();
    const e = await outcome;
    assert.ok(e instanceof QueueWaitError && e.cancelled);
    assert.equal(m.calls.length, 0);
    held();
  });

  test('a connect timeout is a timeout, says what usually causes it, and is not retried', async () => {
    let calls = 0;
    const fetch: FetchLike = async () => {
      calls++;
      throw new TypeError('fetch failed', { cause: Object.assign(new Error('Connect Timeout Error'), { code: 'UND_ERR_CONNECT_TIMEOUT' }) });
    };
    await assert.rejects(httpRequest(URL_, { fetch, retries: 3, ...fast }), (e: unknown) => {
      assert.ok(e instanceof ConnectorError);
      assert.equal(e.kind, 'timeout');
      assert.match(e.message, /Could not open a connection to api\.example\.test in time \(UND_ERR_CONNECT_TIMEOUT\)/);
      assert.match(e.hint ?? '', /IPv6/);
      assert.match(e.hint ?? '', /Slow or timing-out providers/);
      return true;
    });
    assert.equal(calls, 1, 'ten seconds were already spent; asking again would double the wait');
  });

  test('a response that never arrives is not retried either, but a quick network error still is', async () => {
    let hangs = 0;
    const hang: FetchLike = (_input, init) =>
      new Promise((_resolve, reject) => {
        hangs++;
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      });
    await assert.rejects(httpRequest(URL_, { fetch: hang, timeoutMs: 20, retries: 2, ...fast }), (e: unknown) => e instanceof ConnectorError && e.kind === 'timeout');
    assert.equal(hangs, 1);

    let n = 0;
    const flaky: FetchLike = async () => {
      n++;
      if (n === 1) throw new TypeError('fetch failed', { cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }) });
      return json({ ok: true });
    };
    const res = await httpRequest(URL_, { fetch: flaky, retries: 1, ...fast });
    assert.equal(res.attempts, 2);
  });

  test('a 429 with no Retry-After reports the connector\'s default wait; a header, when there is one, wins', async () => {
    const none = mockFetch(() => new Response('slow down', { status: 429 }));
    await assert.rejects(httpRequest(URL_, { fetch: none.fetch, retries: 2, defaultRetryAfterSec: 60, ...fast }), (e: unknown) => {
      assert.ok(e instanceof ConnectorError);
      assert.equal(e.kind, 'rate_limited');
      assert.equal(e.retryAfterSec, 60);
      return true;
    });
    assert.equal(none.calls.length, 1, 'a wait of a minute is surfaced, not waited out inline');
    const header = mockFetch(() => new Response('slow down', { status: 429, headers: { 'retry-after': '90' } }));
    await assert.rejects(httpRequest(URL_, { fetch: header.fetch, retries: 0, defaultRetryAfterSec: 60, ...fast }), (e: unknown) => e instanceof ConnectorError && e.retryAfterSec === 90);
    const plain = mockFetch(() => new Response('slow down', { status: 429 }));
    await assert.rejects(httpRequest(URL_, { fetch: plain.fetch, retries: 0, ...fast }), (e: unknown) => e instanceof ConnectorError && e.retryAfterSec === undefined);
  });
});
