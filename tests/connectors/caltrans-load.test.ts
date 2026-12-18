/**
 * How the Caltrans connector reads its twelve district files: two at a time, in the limiter's bulk lane; it gives up
 * early when Caltrans cannot be reached at all; and a district that fails keeps its cameras from the last good read.
 * Every response is SYNTHETIC; nothing here says what Caltrans returns today.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Lane, Limiter } from '../../src/core/limiter.ts';
import type { FetchLike } from '../../src/core/http.ts';
import { CALTRANS_DEF, CALTRANS_GIVE_UP_AFTER, CALTRANS_WORKERS, createCaltransConnector } from '../../src/connectors/cameras/caltrans.ts';
import { ConnectorError } from '../../src/core/errors.ts';
import { createLimiter } from '../../src/core/limiter.ts';
import { json, query, testRuntime } from '../helpers.ts';

const districtOf = (url: string): number => Number(/\/d(\d+)\//.exec(url)?.[1]);
const row = (index: string): Record<string, unknown> => ({
  cctv: {
    index,
    location: { locationName: `Camera ${index}`, longitude: '-118.25', latitude: '34.05', route: 'I-5', direction: 'North' },
    inService: 'true',
    imageData: { static: { currentImageURL: 'https://cwwp2.example.org/data/cam.jpg', currentImageUpdateFrequency: '2' } },
  },
});
const okBody = (district: number): Response => json({ data: [row(String(district))] });
const connectTimeout = (): TypeError =>
  new TypeError('fetch failed', { cause: Object.assign(new Error('Connect Timeout Error'), { code: 'UND_ERR_CONNECT_TIMEOUT' }) });
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** A limiter that records the lane each request asked for. */
function spyLimiter(): { limiter: Limiter; lanes: (Lane | undefined)[] } {
  const real = createLimiter();
  const lanes: (Lane | undefined)[] = [];
  return {
    lanes,
    limiter: {
      acquire: (host, options) => {
        lanes.push(options?.lane);
        return real.acquire(host, options);
      },
      stats: () => real.stats(),
    },
  };
}

function ctxWith(fetch: FetchLike, limiter?: Limiter) {
  const { rt, clock } = testRuntime({ fetch });
  return { ctx: limiter ? { ...rt.ctx(), limiter } : rt.ctx(), clock };
}

describe('Caltrans CCTV: loading the district files', () => {
  test('all twelve files are read, two at a time, each through the bulk lane', async () => {
    let inFlight = 0;
    let most = 0;
    const urls: string[] = [];
    const fetch: FetchLike = async (url) => {
      urls.push(url);
      inFlight++;
      most = Math.max(most, inFlight);
      await sleep(4);
      inFlight--;
      return okBody(districtOf(url));
    };
    const spy = spyLimiter();
    const { ctx } = ctxWith(fetch, spy.limiter);
    const out = await createCaltransConnector().fetch(ctx, query());
    assert.equal(out.records.length, 12);
    assert.equal(urls.length, 12);
    assert.equal(new Set(urls).size, 12, 'each district exactly once');
    assert.equal(most, CALTRANS_WORKERS, 'two at a time: never more, and not one by one');
    assert.deepEqual(spy.lanes, Array<Lane>(12).fill('bulk'));
    assert.equal(out.notes?.some((n) => /districts/.test(n)) ?? false, false, 'nothing to report when every file arrived');
  });

  test('when the first requests time out and nothing has arrived, the remaining files are not tried', async () => {
    const urls: string[] = [];
    const fetch: FetchLike = async (url) => {
      urls.push(url);
      throw connectTimeout();
    };
    const { ctx } = ctxWith(fetch);
    await assert.rejects(createCaltransConnector().fetch(ctx, query()), (e: unknown) => {
      assert.ok(e instanceof ConnectorError);
      assert.equal(e.kind, 'timeout');
      assert.match(e.hint ?? '', /Slow or timing-out providers/);
      return true;
    });
    assert.ok(urls.length >= CALTRANS_GIVE_UP_AFTER, 'it did try');
    assert.ok(urls.length <= CALTRANS_WORKERS + 1, `it stopped early: ${urls.length} of 12 files were requested`);
  });

  test('a timeout among files that do arrive is just one failed district, and the others are kept', async () => {
    const fetch: FetchLike = async (url) => {
      if (districtOf(url) === 5) throw connectTimeout();
      return okBody(districtOf(url));
    };
    const { ctx } = ctxWith(fetch);
    const out = await createCaltransConnector().fetch(ctx, query());
    assert.equal(out.records.length, 11);
    assert.ok(out.notes?.some((n) => /^1 of 12 districts returned no data: 5 \(/.test(n)), JSON.stringify(out.notes));
    assert.ok(!out.notes?.some((n) => /not tried/.test(n)));
  });

  test('timeouts that are not in a row (a file arrives between them) do not stop the rest', async () => {
    // Districts 1 and 2 are the first two requests (one per worker): 1 times out, 2 arrives; then 3 times out, 4 arrives, ...
    const fetch: FetchLike = async (url) => {
      const d = districtOf(url);
      if (d % 2 === 1) throw connectTimeout();
      return okBody(d);
    };
    const { ctx } = ctxWith(fetch);
    const out = await createCaltransConnector().fetch(ctx, query());
    assert.equal(out.records.length, 6, 'every even district arrived');
    assert.ok(out.notes?.some((n) => /^6 of 12 districts returned no data/.test(n)), JSON.stringify(out.notes));
  });

  test('every file failing without a timeout is an error after all twelve have been tried', async () => {
    let calls = 0;
    const fetch: FetchLike = async () => {
      calls++;
      return new Response('boom', { status: 500 });
    };
    const { ctx } = ctxWith(fetch);
    await assert.rejects(createCaltransConnector().fetch(ctx, query()), (e: unknown) => e instanceof ConnectorError && e.kind === 'unavailable');
    assert.ok(calls >= 12, 'a 500 is not a sign that the host is unreachable, so every district was tried');
  });
});

describe('Caltrans CCTV: a district that fails keeps its cameras from the last good read', () => {
  test('the cameras stay, the answer says whose they are and how old, and their fetch time is not made newer', async () => {
    let failing = new Set<number>();
    const fetch: FetchLike = async (url) => (failing.has(districtOf(url)) ? new Response('boom', { status: 500 }) : okBody(districtOf(url)));
    const connector = createCaltransConnector();
    const { ctx, clock } = ctxWith(fetch);

    const first = await connector.fetch(ctx, query());
    assert.equal(first.records.length, 12);
    const firstFetchedAt = first.records.find((r) => r.id === 'caltrans-cctv:D3-3')?.fetchedAt;
    assert.ok(firstFetchedAt);

    clock.advance(5 * 60_000);
    failing = new Set([3]);
    const second = await connector.fetch(ctx, query());
    assert.equal(second.records.length, 12, 'district 3 is still on the map');
    assert.ok(second.notes?.some((n) => /^1 of 12 districts returned no data: 3 \(/.test(n)));
    assert.ok(second.notes?.some((n) => /Cameras of district 3 \(5 min ago\) are shown from the last successful read/.test(n)), JSON.stringify(second.notes));
    assert.equal(second.records.find((r) => r.id === 'caltrans-cctv:D3-3')?.fetchedAt, firstFetchedAt, 'the old copy keeps the time it was fetched');
    assert.notEqual(second.records.find((r) => r.id === 'caltrans-cctv:D4-4')?.fetchedAt, firstFetchedAt, 'the others are new');
  });

  test('once the source\'s stale window has passed the old copy is dropped', async () => {
    let failing = new Set<number>();
    const fetch: FetchLike = async (url) => (failing.has(districtOf(url)) ? new Response('boom', { status: 500 }) : okBody(districtOf(url)));
    const connector = createCaltransConnector();
    const { ctx, clock } = ctxWith(fetch);
    await connector.fetch(ctx, query());
    clock.advance((CALTRANS_DEF.staleIfErrorSec + 60) * 1000);
    failing = new Set([3]);
    const out = await connector.fetch(ctx, query());
    assert.equal(out.records.length, 11);
    assert.ok(!out.notes?.some((n) => /last successful read/.test(n)));
  });

  test('a connector with nothing from before has nothing to fall back on', async () => {
    const fetch: FetchLike = async (url) => (districtOf(url) === 3 ? new Response('boom', { status: 500 }) : okBody(districtOf(url)));
    const out = await createCaltransConnector().fetch(ctxWith(fetch).ctx, query());
    assert.equal(out.records.length, 11);
  });

  test('when Caltrans cannot be reached at all the read fails: no partial answer is made up from old copies', async () => {
    // First read: everything arrives. Second read: the first requests time out, the rest are not tried, and no district
    // arrived, so the connector throws. The source runner's own stale-if-error copy of the whole answer applies from there.
    let down = false;
    const fetch: FetchLike = async (url) => {
      if (down) throw connectTimeout();
      return okBody(districtOf(url));
    };
    const connector = createCaltransConnector();
    const { ctx } = ctxWith(fetch);
    await connector.fetch(ctx, query());
    down = true;
    await assert.rejects(connector.fetch(ctx, query()), (e: unknown) => e instanceof ConnectorError && e.kind === 'timeout');
  });
});
