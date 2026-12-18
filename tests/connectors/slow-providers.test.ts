/**
 * How the connectors that were reported slow or timing-out behave: GDELT, OurAirports and Digitraffic. Each makes one
 * attempt (the source runner decides when to try again), the big downloads use the limiter's bulk lane, and a download
 * that failed is not started again by every map movement. All responses are SYNTHETIC; nothing here says what the
 * providers return today.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Lane, Limiter } from '../../src/core/limiter.ts';
import { createDigitrafficCamerasConnector } from '../../src/connectors/cameras/digitraffic.ts';
import { createOurAirportsConnector } from '../../src/connectors/infrastructure/ourairports.ts';
import { GDELT_DEF, createGdeltConnector } from '../../src/connectors/news/gdelt.ts';
import { ConnectorError } from '../../src/core/errors.ts';
import { createLimiter } from '../../src/core/limiter.ts';
import { runSource } from '../../src/core/run-source.ts';
import { json, mockFetch, query, testRuntime, text } from '../helpers.ts';

const AIRPORTS_CSV = [
  'id,ident,type,name,latitude_deg,longitude_deg,elevation_ft,continent,iso_country,iso_region,municipality,scheduled_service,icao_code,iata_code,gps_code,local_code,home_link,wikipedia_link,keywords',
  '3632,VOHS,large_airport,Rajiv Gandhi International Airport,17.2313,78.4298,2024,AS,IN,IN-TG,Hyderabad,yes,VOHS,HYD,VOHS,,,,',
  '',
].join('\n');
const isKind = (kind: string) => (e: unknown): boolean => e instanceof ConnectorError && e.kind === kind;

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

describe('GDELT: one attempt, and a rate limit means a wait', () => {
  test('a server error is not retried inside the request: the source runner decides when to ask again', async () => {
    const mock = mockFetch(() => new Response('unavailable', { status: 503 }));
    const { rt } = testRuntime({ fetch: mock.fetch });
    const r = await runSource(rt, createGdeltConnector(), query());
    assert.equal(r.report.status, 'unavailable');
    assert.equal(mock.calls.length, 1);
  });

  test('HTTP 429 without a Retry-After means a minute, and the source is left alone for that long', async () => {
    const mock = mockFetch(() => new Response('slow down', { status: 429 }));
    const { rt, clock } = testRuntime({ fetch: mock.fetch });
    const r = await runSource(rt, createGdeltConnector(), query());
    assert.equal(r.report.status, 'rate_limited');
    assert.equal(r.error?.retryAfterSec, 60);
    assert.equal(rt.backoff.blockedUntil('gdelt-doc'), clock.now() + 60_000);
    clock.advance(10_000);
    await runSource(rt, createGdeltConnector(), query());
    assert.equal(mock.calls.length, 1, 'nothing is sent while the wait lasts');
  });

  test('requests to GDELT are spaced at least six seconds apart', () => {
    assert.ok(GDELT_DEF.minIntervalMs >= 6000);
  });
});

describe('OurAirports: one download, in the bulk lane, and not started again after a failure', () => {
  test('the file is requested once, through the bulk lane, with no second attempt after an error', async () => {
    const spy = spyLimiter();
    const mock = mockFetch(() => new Response('maintenance', { status: 503 }));
    const { rt } = testRuntime({ fetch: mock.fetch });
    const ctx = { ...rt.ctx(), limiter: spy.limiter };
    await assert.rejects(createOurAirportsConnector().fetch(ctx, query({ bbox: [76, 8, 80, 18] })), isKind('unavailable'));
    assert.equal(mock.calls.length, 1, 'one attempt');
    assert.deepEqual(spy.lanes, ['bulk']);
  });

  test('after a failed first download, further map areas get the same answer at once and start no download of their own', async () => {
    const mock = mockFetch(() => new Response('maintenance', { status: 503 }));
    const { rt, clock } = testRuntime({ fetch: mock.fetch });
    const c = createOurAirportsConnector();
    await assert.rejects(c.fetch(rt.ctx(), query({ bbox: [76, 8, 80, 18] })), isKind('unavailable'));
    for (const bbox of [[60, 5, 100, 35], [-10, 40, 10, 55], [100, -10, 120, 10]] as const) {
      await assert.rejects(c.fetch(rt.ctx(), query({ bbox: [...bbox] })), (e: unknown) => {
        assert.ok(e instanceof ConnectorError);
        assert.equal(e.kind, 'unavailable');
        assert.match(e.message, /returned HTTP 503\. The file is not requested again for about \d+ min\./);
        return true;
      });
    }
    assert.equal(mock.calls.length, 1, 'only the first request went to the host');

    clock.advance(11 * 60_000);
    await assert.rejects(c.fetch(rt.ctx(), query({ bbox: [76, 8, 80, 18] })), isKind('unavailable'));
    assert.equal(mock.calls.length, 2, 'after ten minutes it tries again');
  });

  test('when that second try succeeds the airports are served and the failure is forgotten', async () => {
    const mock = mockFetch((_call, n) => (n === 1 ? new Response('maintenance', { status: 503 }) : text(AIRPORTS_CSV)));
    const { rt, clock } = testRuntime({ fetch: mock.fetch });
    const c = createOurAirportsConnector();
    await assert.rejects(c.fetch(rt.ctx(), query({ bbox: [76, 8, 80, 18] })), isKind('unavailable'));
    clock.advance(11 * 60_000);
    const out = await c.fetch(rt.ctx(), query({ bbox: [76, 8, 80, 18] }));
    assert.equal(out.records.length, 1);
    const again = await c.fetch(rt.ctx(), query({ bbox: [60, 5, 100, 35] }));
    assert.ok(again.records.length >= 1);
    assert.equal(mock.calls.length, 2);
  });

  test('requests arriving together while the file is downloading share the one download, and share its failure', async () => {
    const mock = mockFetch(async () => {
      await new Promise((r) => setTimeout(r, 5));
      return new Response('maintenance', { status: 503 });
    });
    const { rt } = testRuntime({ fetch: mock.fetch });
    const c = createOurAirportsConnector();
    const settled = await Promise.allSettled([
      c.fetch(rt.ctx(), query({ bbox: [76, 8, 80, 18] })),
      c.fetch(rt.ctx(), query({ bbox: [60, 5, 100, 35] })),
      c.fetch(rt.ctx(), query({ bbox: [-10, 40, 10, 55] })),
    ]);
    assert.ok(settled.every((s) => s.status === 'rejected'));
    assert.equal(mock.calls.length, 1);
  });
});

describe('Digitraffic weather cameras: two big files, bulk lane, one attempt each', () => {
  test('both files go through the bulk lane and neither is retried', async () => {
    const spy = spyLimiter();
    const mock = mockFetch(() => new Response('unavailable', { status: 503 }));
    const { rt } = testRuntime({ fetch: mock.fetch });
    const ctx = { ...rt.ctx(), limiter: spy.limiter };
    await assert.rejects(createDigitrafficCamerasConnector().fetch(ctx, query()), isKind('unavailable'));
    assert.equal(mock.calls.length, 2, 'stations and station data, once each');
    assert.deepEqual(spy.lanes, ['bulk', 'bulk']);
  });

  test('an answer that arrives is still read as before', async () => {
    const mock = mockFetch((call) => (call.url.endsWith('/stations/data') ? json({ dataUpdatedTime: '2026-10-29T11:57:00Z', stations: [] }) : json({ type: 'FeatureCollection', dataUpdatedTime: '2026-10-29T11:57:00Z', features: [] })));
    const { rt } = testRuntime({ fetch: mock.fetch });
    const out = await createDigitrafficCamerasConnector().fetch(rt.ctx(), query());
    assert.deepEqual(out.records, []);
    assert.equal(mock.calls.length, 2);
  });
});
