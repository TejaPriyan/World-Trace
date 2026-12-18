/**
 * Aircraft connector tests. Every fixture is SYNTHETIC. The OpenSky fixtures follow the state-vector layout read in
 * its documentation; the adsb.lol fixtures follow the ADSBExchange v2 layout from memory (unconfirmed). They prove
 * WORLDTRACE's parsing and honesty rules, not what a live provider returns today. `npm run probe` is the live check.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { MockCall } from '../helpers.ts';
import type { BBox } from '../../src/core/types.ts';
import { ConnectorError } from '../../src/core/errors.ts';
import { ADSBLOL_DEF, ADSBLOL_MAX_RADIUS_NM, createAdsbLolConnector, normalizeAdsbLol } from '../../src/connectors/aircraft/adsblol.ts';
import { ADSBFI_DEF, createAdsbFiConnector, normalizeAdsbFi } from '../../src/connectors/aircraft/adsbfi.ts';
import {
  OPENSKY_DEF,
  OPENSKY_TOKEN_URL,
  OpenSkyTokenManager,
  createOpenSkyConnector,
  creditCostForBbox,
  normalizeOpenSky,
} from '../../src/connectors/aircraft/opensky.ts';
import { NOW, NOW_MS, headersOf, json, mockFetch, query, testRuntime } from '../helpers.ts';

const header = (call: MockCall | undefined, name: string): string | undefined =>
  Object.entries(headersOf(call)).find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1];
const urlOf = (call: MockCall | undefined): URL => new URL(call?.url ?? 'about:blank');
const isKind = (kind: string) => (e: unknown): boolean => e instanceof ConnectorError && e.kind === kind;
const find = <T extends { id: string }>(records: readonly T[], id: string): T => {
  const r = records.find((x) => x.id === id);
  assert.ok(r, `record ${id} should exist`);
  return r;
};
const at = <T>(arr: readonly T[], i: number): T => {
  const v = arr[i];
  assert.ok(v !== undefined, `element ${i} should exist`);
  return v;
};

/* ───────────────────────── adsb.lol ───────────────────────── */

const ADSB_BODY = {
  now: NOW_MS, // the v2 format reports milliseconds; seconds would be understood too
  total: 8,
  ac: [
    { hex: '4CA7B5', type: 'adsb_icao', flight: 'RYR123  ', r: 'EI-ABC', t: 'B738', alt_baro: 36000, alt_geom: 36500, gs: 450, track: 90.5, baro_rate: -64, squawk: '1234', emergency: 'none', category: 'A3', lat: 51.1, lon: 11.2, seen_pos: 1.5, seen: 0.2, dbFlags: 0, messages: 100, rssi: -20 },
    { hex: '~abcdef', type: 'tisb_other', alt_baro: 'ground', gs: 5, lat: 51.2, lon: 11.3, seen_pos: 10 },
    { hex: 'ae1234', type: 'mlat', flight: 'RCH456', alt_baro: 20000, lat: 51.3, lon: 11.4, seen_pos: 2, dbFlags: 1, emergency: 'general', squawk: '7700' },
    { hex: '111111', type: 'mode_s', alt_baro: 5000 }, // no position
    { hex: 'zzzzzz', lat: 51, lon: 11 }, // not a hex address
    { hex: '4ca7b5', lat: 51.1, lon: 11.2 }, // duplicate
    { hex: '222222', lat: 95, lon: 11 }, // impossible latitude
    'junk',
  ],
};

describe('adsb.lol', () => {
  test('normalises units, flags and times, and never turns "ground" into an altitude of zero', () => {
    const { records, providerTimestamp, skips } = normalizeAdsbLol(ADSB_BODY, NOW);
    assert.equal(providerTimestamp, NOW);
    assert.equal(records.length, 3);
    assert.deepEqual(skips.reasons, { 'no position': 1, 'invalid hex address': 1, 'duplicate address': 1, 'invalid coordinates': 1, 'malformed aircraft': 1 });

    const a = find(records, 'adsb-lol:4ca7b5');
    assert.equal(a.title, 'RYR123');
    assert.deepEqual(a.geometry, { type: 'Point', coordinates: [11.2, 51.1] });
    assert.equal(a.observedAt, '2026-10-29T11:59:58.500Z', 'response time minus seen_pos');
    assert.equal(a.trust, 'directly_observed');
    assert.equal(a.meta.callsign, 'RYR123');
    assert.equal(a.meta.registration, 'EI-ABC');
    assert.equal(a.meta.aircraftType, 'B738');
    assert.equal(a.meta.category, 'A3');
    assert.equal(a.meta.onGround, false);
    assert.equal(a.meta.baroAltitudeM, 10972.8);
    assert.equal(a.meta.geoAltitudeM, 11125.2);
    assert.equal(a.meta.groundSpeedMs, 231.5);
    assert.equal(a.meta.trackDeg, 90.5);
    assert.equal(a.meta.verticalRateMs, -0.33);
    assert.equal(a.meta.squawk, '1234');
    assert.equal(a.meta.emergency, null, '"none" is not an emergency');
    assert.equal(a.meta.military, false);
    assert.equal(a.meta.positionSource, 'ADS-B');
    assert.equal(a.meta.positionAgeSec, 2);
    assert.equal(a.meta.nonIcaoAddress, false);

    const g = find(records, 'adsb-lol:abcdef');
    assert.equal(g.meta.nonIcaoAddress, true, 'the "~" prefix marks a non-ICAO address');
    assert.equal(g.meta.onGround, true);
    assert.equal(g.meta.baroAltitudeM, null, 'on the ground is not an altitude of zero');
    assert.equal(g.meta.positionSource, 'TIS-B');
    assert.equal(g.trust, 'provider_reported', 'a re-broadcast position is not a direct observation');
    assert.equal(g.observedAt, '2026-10-29T11:59:50.000Z');
    assert.ok(g.transformations?.some((t) => t.includes('"ground"')));

    const m = find(records, 'adsb-lol:ae1234');
    assert.equal(m.meta.military, true);
    assert.equal(m.meta.emergency, 'general');
    assert.equal(m.meta.squawk, '7700');
    assert.equal(m.meta.positionSource, 'MLAT');
    assert.equal(m.trust, 'provider_reported');
    assert.ok(m.transformations?.some((t) => t.includes('multilateration')));
  });

  test('without seen_pos the observation time and position age stay unknown', () => {
    const { records } = normalizeAdsbLol({ now: NOW_MS, ac: [{ hex: 'abcdef', lat: 1, lon: 2 }] }, NOW);
    assert.equal(at(records, 0).observedAt, null);
    assert.equal(at(records, 0).meta.positionAgeSec, null);
  });

  test('a response without an "ac" array is a bad response, not an empty sky', () => {
    assert.throws(() => normalizeAdsbLol({}, NOW), isKind('bad_response'));
    assert.throws(() => normalizeAdsbLol([], NOW), isKind('bad_response'));
    assert.throws(() => normalizeAdsbLol({ ac: 'x' }, NOW), isKind('bad_response'));
  });

  test('queries a circle around the map area and drops what the circle caught outside it', async () => {
    const { fetch, calls } = mockFetch(() => json(ADSB_BODY));
    const ctx = testRuntime({ env: {}, fetch }).rt.ctx();
    const c = createAdsbLolConnector();

    const all = await c.fetch(ctx, query({ bbox: [10.5, 50.5, 11.5, 51.5] }));
    assert.equal(calls.length, 1);
    const m = /^https:\/\/api\.adsb\.lol\/v2\/point\/51\.0000\/11\.0000\/(\d+)$/.exec(at(calls, 0).url);
    assert.ok(m, `unexpected URL ${at(calls, 0).url}`);
    const radius = Number(m[1]);
    assert.ok(radius >= 30 && radius <= 45, `radius ${radius} nm`);
    assert.equal(all.records.length, 3);
    assert.equal(all.skipped, 5);
    assert.ok(all.notes?.some((n) => n.startsWith('1 aircraft in range had no position')));

    const part = await c.fetch(ctx, query({ bbox: [11.25, 51.15, 11.5, 51.5] }));
    assert.equal(part.records.length, 2, 'the aircraft at 11.2 E is outside this map area');
    assert.ok(part.notes?.some((n) => n.startsWith('1 aircraft inside the search circle but outside the map area')));
  });

  test('refuses a view wider than the 250 nm limit without calling the provider', async () => {
    const { fetch, calls } = mockFetch(() => json(ADSB_BODY));
    const ctx = testRuntime({ env: {}, fetch }).rt.ctx();
    await assert.rejects(createAdsbLolConnector().fetch(ctx, query({ bbox: [0, 0, 20, 20] })), (e: unknown) => isKind('invalid_request')(e) && /Zoom in/.test((e as Error).message));
    assert.equal(calls.length, 0);
    assert.equal(ADSBLOL_MAX_RADIUS_NM, 250);
    await assert.rejects(createAdsbLolConnector().fetch(ctx, query({ bbox: null })), isKind('invalid_request'));
  });

  test('an area that crosses the antimeridian becomes two queries and duplicates are merged', async () => {
    const bodyFor = (hexes: string[], lon: number) => ({ now: NOW_MS, ac: hexes.map((hex) => ({ hex, lat: 11, lon, seen_pos: 1 })) });
    const { fetch, calls } = mockFetch((_c, n) => json(n === 1 ? bodyFor(['aaaaaa'], 179.5) : bodyFor(['bbbbbb', 'aaaaaa'], -179.5)));
    const ctx = testRuntime({ env: {}, fetch }).rt.ctx();
    const out = await createAdsbLolConnector().fetch(ctx, query({ bbox: [179, 10, -179, 12] }));
    assert.equal(calls.length, 2);
    assert.match(at(calls, 0).url, /\/v2\/point\/11\.0000\/179\.5000\//);
    assert.match(at(calls, 1).url, /\/v2\/point\/11\.0000\/-179\.5000\//);
    assert.deepEqual(out.records.map((r) => r.id).sort(), ['adsb-lol:aaaaaa', 'adsb-lol:bbbbbb']);
  });

  test('an empty area says that coverage is uneven instead of claiming the sky is empty', async () => {
    const { fetch } = mockFetch(() => json({ now: NOW_MS, ac: [] }));
    const out = await createAdsbLolConnector().fetch(testRuntime({ env: {}, fetch }).rt.ctx(), query({ bbox: [10.5, 50.5, 11.5, 51.5] }));
    assert.equal(out.records.length, 0);
    assert.equal(out.emptyReason, 'no_results');
    assert.match(out.message ?? '', /does not mean the sky is empty/);
  });

  test('provider failures surface as typed errors', async () => {
    const { fetch } = mockFetch(() => new Response('down', { status: 503 }));
    await assert.rejects(createAdsbLolConnector().fetch(testRuntime({ env: {}, fetch }).rt.ctx(), query({ bbox: [10.5, 50.5, 11.5, 51.5] })), isKind('unavailable'));
  });

  test('the definition does not claim a live probe and carries its licence', () => {
    assert.equal(ADSBLOL_DEF.category, 'aircraft');
    assert.notEqual(ADSBLOL_DEF.verification.level, 'live-probed');
    assert.equal(ADSBLOL_DEF.licence, 'ODbL-1.0');
    assert.equal(ADSBLOL_DEF.fallbackFor, undefined, 'adsb.lol is the primary aircraft source');
  });
});

/* ───────────────────────── OpenSky ───────────────────────── */

const T = NOW_MS / 1000;
/** A documented 18-element state vector; `over` replaces elements by index. */
function row(over: Record<number, unknown> = {}): unknown[] {
  const base: unknown[] = ['a1b2c3', 'DLH400  ', 'Germany', T - 10, T - 5, 8.55, 50.03, 10972.8, false, 231.5, 90.5, -0.33, null, 11000.1, '1000', false, 0, 4];
  for (const [i, v] of Object.entries(over)) base[Number(i)] = v;
  return base;
}
const OS_BODY = {
  time: T,
  states: [
    row(),
    row({ 0: 'd4e5f6', 1: null, 3: null, 5: null, 6: null, 7: null }), // no position
    row({ 0: 'b2b2b2', 7: null, 8: true, 9: 3.1, 11: null, 13: null }), // on the ground
    row({ 0: 'c3c3c3', 16: 2 }), // MLAT
    row({ 0: 'e5e5e5', 3: null }), // a position, but no time
    row({ 0: 'f6f6f6', 3: T + 3600 }), // a position time in the future
    'junk',
    {},
    row({ 0: 'xyz' }), // not a hex address
    row(), // duplicate of a1b2c3
    row({ 0: 'a0a0a0' }).slice(0, 17), // without the extended category
    row({ 0: 'a9a9a9', 9: 5000, 10: 400, 14: '9999' }), // impossible speed, track and squawk
    row({ 0: 'a8a8a8', 16: 7 }), // an undocumented position source
  ],
};

describe('OpenSky normalisation', () => {
  test('reads every field by its documented index and keeps unknowns unknown', () => {
    const { records, providerTimestamp, skips } = normalizeOpenSky(OS_BODY, NOW);
    assert.equal(providerTimestamp, NOW);
    assert.equal(records.length, 8);
    assert.deepEqual(skips.reasons, { 'no position': 1, 'malformed state vector': 2, 'invalid address': 1, 'duplicate address': 1 });

    const a = find(records, 'opensky:a1b2c3');
    assert.equal(a.title, 'DLH400');
    assert.deepEqual(a.geometry, { type: 'Point', coordinates: [8.55, 50.03] });
    assert.equal(a.observedAt, '2026-10-29T11:59:50.000Z', 'time_position');
    assert.equal(a.meta.positionAgeSec, 10);
    assert.equal(a.meta.lastContactAt, '2026-10-29T11:59:55.000Z');
    assert.equal(a.meta.callsign, 'DLH400');
    assert.equal(a.meta.registrationCountry, 'Germany');
    assert.equal(a.meta.baroAltitudeM, 10972.8);
    assert.equal(a.meta.geoAltitudeM, 11000.1);
    assert.equal(a.meta.groundSpeedMs, 231.5);
    assert.equal(a.meta.trackDeg, 90.5);
    assert.equal(a.meta.verticalRateMs, -0.33);
    assert.equal(a.meta.squawk, '1000');
    assert.equal(a.meta.onGround, false);
    assert.equal(a.meta.category, 'A3', 'OpenSky category 4 is emitter category A3');
    assert.equal(a.meta.positionSource, 'ADS-B');
    assert.equal(a.trust, 'directly_observed');
    assert.equal(a.meta.registration, null, 'OpenSky does not supply a registration');
    assert.equal(a.meta.aircraftType, null);
    assert.equal(a.meta.military, null);
    assert.equal(a.meta.emergency, null);
    assert.ok(a.transformations?.some((t) => t.includes('not the flight origin')));
    assert.ok(Object.keys(a.original ?? {}).includes('latitude'));
    assert.ok(!Object.keys(a.original ?? {}).includes('sensors'));

    const ground = find(records, 'opensky:b2b2b2');
    assert.equal(ground.meta.onGround, true);
    assert.equal(ground.meta.baroAltitudeM, null);
    assert.equal(ground.meta.verticalRateMs, null);

    const mlat = find(records, 'opensky:c3c3c3');
    assert.equal(mlat.meta.positionSource, 'MLAT');
    assert.equal(mlat.trust, 'provider_reported');

    const noTime = find(records, 'opensky:e5e5e5');
    assert.equal(noTime.observedAt, null, 'no time_position means the observation time is unknown, not "now"');
    assert.equal(noTime.meta.positionAgeSec, null);
    assert.ok(noTime.transformations?.some((t) => t.includes('no position time')));

    const future = find(records, 'opensky:f6f6f6');
    assert.equal(future.observedAt, null);
    assert.ok(future.transformations?.some((t) => t.includes('in the future')));

    assert.equal(find(records, 'opensky:a0a0a0').meta.category, null, 'a vector without the extended category has none');
    const odd = find(records, 'opensky:a9a9a9');
    assert.equal(odd.meta.groundSpeedMs, null);
    assert.equal(odd.meta.trackDeg, null);
    assert.equal(odd.meta.squawk, null, '9999 is not an octal transponder code');
    assert.equal(find(records, 'opensky:a8a8a8').meta.positionSource, 'other');
  });

  test('"states": null means no aircraft; a missing or malformed "states" is a bad response', () => {
    const empty = normalizeOpenSky({ time: T, states: null }, NOW);
    assert.equal(empty.records.length, 0);
    assert.equal(normalizeOpenSky({ time: T, states: [] }, NOW).records.length, 0);
    assert.throws(() => normalizeOpenSky({ time: T }, NOW), isKind('bad_response'));
    assert.throws(() => normalizeOpenSky({ states: 'x' }, NOW), isKind('bad_response'));
    assert.throws(() => normalizeOpenSky([], NOW), isKind('bad_response'));
  });
});

describe('OpenSky credit costs and cache lifetimes', () => {
  test('credit cost follows the documented area steps and counts one request per antimeridian part', () => {
    assert.equal(creditCostForBbox([0, 0, 5, 5]), 1);
    assert.equal(creditCostForBbox([0, 0, 5, 5.2]), 2);
    assert.equal(creditCostForBbox([0, 0, 10, 10]), 2);
    assert.equal(creditCostForBbox([0, 0, 10, 10.1]), 3);
    assert.equal(creditCostForBbox([0, 0, 20, 20]), 3);
    assert.equal(creditCostForBbox([0, 0, 20, 20.1]), 4);
    assert.equal(creditCostForBbox([-180, -90, 180, 90]), 4);
    assert.equal(creditCostForBbox([179, 0, -179, 2]), 2);
  });

  test('cache lifetime scales with the cost and is much longer anonymously', async () => {
    const small: BBox = [8, 49.5, 9, 50.5];
    const big: BBox = [0, 0, 6, 5.2]; // 31.2 square degrees: 2 credits
    const { fetch } = mockFetch((call) => (call.url === OPENSKY_TOKEN_URL ? json({ access_token: 'tok-1', expires_in: 1800 }) : json({ time: T, states: null })));
    const c = createOpenSkyConnector();
    assert.equal(c.ttlFor?.(query({ bbox: small })), 60, 'anonymous, 1 credit');
    assert.equal(c.ttlFor?.(query({ bbox: big })), 120, 'anonymous, 2 credits');
    const { rt } = testRuntime({ env: { OPENSKY_CLIENT_ID: 'my-client', OPENSKY_CLIENT_SECRET: 'sekrit-value-123' }, fetch });
    await c.fetch(rt.ctx(), query({ bbox: small }));
    assert.equal(c.ttlFor?.(query({ bbox: small })), 10, 'authenticated, 1 credit');
    assert.equal(c.ttlFor?.(query({ bbox: big })), 20, 'authenticated, 2 credits');
    assert.equal(c.ttlFor?.(query({ bbox: [-180, -90, 180, 90] })), 40);
  });
});

describe('OpenSky connector', () => {
  const small: BBox = [8, 49.5, 9, 50.5];
  const statesHeaders = { 'content-type': 'application/json', 'x-rate-limit-remaining': '393' };

  test('anonymous: one GET with the bounding box and extended=1, no Authorization header, access mode noted', async () => {
    const { fetch, calls } = mockFetch(() => json(OS_BODY, { headers: statesHeaders }));
    const out = await createOpenSkyConnector().fetch(testRuntime({ env: {}, fetch }).rt.ctx(), query({ bbox: small }));
    assert.equal(calls.length, 1);
    const u = urlOf(at(calls, 0));
    assert.equal(`${u.origin}${u.pathname}`, 'https://opensky-network.org/api/states/all');
    assert.deepEqual(Object.fromEntries(u.searchParams), { lamin: '49.5', lomin: '8', lamax: '50.5', lomax: '9', extended: '1' });
    assert.equal(header(at(calls, 0), 'authorization'), undefined);
    assert.equal(out.records.length, 8);
    const notes = out.notes ?? [];
    assert.ok(notes.some((n) => n.includes('anonymous')));
    assert.ok(notes.includes('OpenSky reports 393 API credits remaining.'));
    assert.ok(notes.includes('1 aircraft had no position and are not shown.'));
    assert.ok(notes.includes('2 aircraft have a position but no position time, so their age is unknown.'));
  });

  test('a low credit balance is called out', async () => {
    const { fetch } = mockFetch(() => json({ time: T, states: null }, { headers: { 'content-type': 'application/json', 'x-rate-limit-remaining': '12' } }));
    const out = await createOpenSkyConnector().fetch(testRuntime({ env: {}, fetch }).rt.ctx(), query({ bbox: small }));
    assert.ok((out.notes ?? []).some((n) => n.includes('12 API credits remaining') && n.includes('429')));
    assert.equal(out.emptyReason, 'no_results');
  });

  test('authenticated: one form-encoded token request, then Bearer GETs; the token is reused and renewed early', async () => {
    let tokenN = 0;
    const { fetch, calls } = mockFetch((call) => (call.url === OPENSKY_TOKEN_URL ? json({ access_token: `tok-${++tokenN}`, expires_in: 1800, token_type: 'Bearer' }) : json(OS_BODY, { headers: statesHeaders })));
    const tokens = new OpenSkyTokenManager();
    const { rt, clock } = testRuntime({ env: { OPENSKY_CLIENT_ID: 'my-client', OPENSKY_CLIENT_SECRET: 'sekrit-value-123' }, fetch });
    const c = createOpenSkyConnector({ tokens });

    const first = await c.fetch(rt.ctx(), query({ bbox: small }));
    assert.equal(calls.length, 2);
    const tokenCall = at(calls, 0);
    assert.equal(tokenCall.url, OPENSKY_TOKEN_URL);
    assert.equal(tokenCall.init?.method, 'POST');
    assert.equal(tokenCall.init?.body, 'grant_type=client_credentials&client_id=my-client&client_secret=sekrit-value-123');
    assert.equal(header(tokenCall, 'content-type'), 'application/x-www-form-urlencoded');
    assert.equal(header(at(calls, 1), 'authorization'), 'Bearer tok-1');
    assert.ok((first.notes ?? []).some((n) => n.includes('authenticated')));

    clock.advance(5 * 60_000);
    await c.fetch(rt.ctx(), query({ bbox: small }));
    assert.equal(tokens.tokenRequests, 1, 'the cached token is reused');
    assert.equal(header(at(calls, 2), 'authorization'), 'Bearer tok-1');

    clock.advance(24.5 * 60_000); // 29.5 minutes after it was issued: inside the 60 s early-renewal window
    await c.fetch(rt.ctx(), query({ bbox: small }));
    assert.equal(tokens.tokenRequests, 2, 'renewed before it expired');
    assert.equal(header(at(calls, calls.length - 1), 'authorization'), 'Bearer tok-2');
  });

  test('concurrent requests share a single token request', async () => {
    const { fetch } = mockFetch((call) => (call.url === OPENSKY_TOKEN_URL ? json({ access_token: 'tok-1', expires_in: 1800 }) : json({ time: T, states: null })));
    const tokens = new OpenSkyTokenManager();
    const { rt } = testRuntime({ env: { OPENSKY_CLIENT_ID: 'my-client', OPENSKY_CLIENT_SECRET: 'sekrit-value-123' }, fetch });
    const c = createOpenSkyConnector({ tokens });
    await Promise.all([c.fetch(rt.ctx(), query({ bbox: small })), c.fetch(rt.ctx(), query({ bbox: [20, 20, 21, 21] }))]);
    assert.equal(tokens.tokenRequests, 1);
  });

  test('a 401 drops the token, gets a new one and retries exactly once', async () => {
    let tokenN = 0;
    let stateCalls = 0;
    const { fetch, calls } = mockFetch((call) => {
      if (call.url === OPENSKY_TOKEN_URL) return json({ access_token: `tok-${++tokenN}`, expires_in: 1800 });
      return ++stateCalls === 1 ? new Response('', { status: 401 }) : json(OS_BODY, { headers: statesHeaders });
    });
    const { rt } = testRuntime({ env: { OPENSKY_CLIENT_ID: 'my-client', OPENSKY_CLIENT_SECRET: 'sekrit-value-123' }, fetch });
    const out = await createOpenSkyConnector().fetch(rt.ctx(), query({ bbox: small }));
    assert.equal(out.records.length, 8);
    assert.deepEqual(calls.map((c) => (c.url === OPENSKY_TOKEN_URL ? 'token' : 'states')), ['token', 'states', 'token', 'states']);
    assert.equal(header(at(calls, 1), 'authorization'), 'Bearer tok-1');
    assert.equal(header(at(calls, 3), 'authorization'), 'Bearer tok-2');
  });

  test('a second 401 is reported as an auth failure without leaking the secret or the token', async () => {
    const { fetch, calls } = mockFetch((call) => (call.url === OPENSKY_TOKEN_URL ? json({ access_token: 'tok-ABC-secret', expires_in: 1800 }) : new Response('', { status: 401 })));
    const { rt } = testRuntime({ env: { OPENSKY_CLIENT_ID: 'my-client', OPENSKY_CLIENT_SECRET: 'sekrit-value-123' }, fetch });
    await assert.rejects(createOpenSkyConnector().fetch(rt.ctx(), query({ bbox: small })), (e: unknown) => {
      assert.ok(e instanceof ConnectorError);
      assert.equal(e.kind, 'auth');
      const text = `${e.message} ${e.hint ?? ''} ${String(e)}`;
      for (const secret of ['sekrit-value-123', 'tok-ABC-secret']) assert.ok(!text.includes(secret), `leaked ${secret}`);
      return true;
    });
    assert.equal(calls.length, 4);
  });

  test('a token endpoint that rejects the credentials is an auth error that names the variables, not the values', async () => {
    const { fetch, calls } = mockFetch(() => new Response('{"error":"invalid_client","error_description":"sekrit-value-123"}', { status: 401 }));
    const { rt } = testRuntime({ env: { OPENSKY_CLIENT_ID: 'my-client', OPENSKY_CLIENT_SECRET: 'sekrit-value-123' }, fetch });
    await assert.rejects(createOpenSkyConnector().fetch(rt.ctx(), query({ bbox: small })), (e: unknown) => {
      assert.ok(e instanceof ConnectorError);
      assert.equal(e.kind, 'auth');
      assert.match(e.message, /OPENSKY_CLIENT_ID/);
      assert.ok(!e.message.includes('sekrit-value-123'));
      return true;
    });
    assert.equal(calls.length, 1, 'no states request is made without a token');
  });

  test('a token response without an access token is a bad response', async () => {
    const { fetch } = mockFetch(() => json({ token_type: 'Bearer' }));
    const { rt } = testRuntime({ env: { OPENSKY_CLIENT_ID: 'my-client', OPENSKY_CLIENT_SECRET: 'sekrit-value-123' }, fetch });
    await assert.rejects(createOpenSkyConnector().fetch(rt.ctx(), query({ bbox: small })), isKind('bad_response'));
  });

  test('only one of the two credentials: anonymous access is used and the note says why', async () => {
    const { fetch, calls } = mockFetch(() => json({ time: T, states: null }));
    const { rt } = testRuntime({ env: { OPENSKY_CLIENT_ID: 'my-client' }, fetch });
    const out = await createOpenSkyConnector().fetch(rt.ctx(), query({ bbox: small }));
    assert.equal(calls.length, 1, 'no token request');
    assert.equal(header(at(calls, 0), 'authorization'), undefined);
    assert.ok((out.notes ?? []).some((n) => n.startsWith('Only one of OPENSKY_CLIENT_ID and OPENSKY_CLIENT_SECRET is set')));
  });

  test('rate limiting: the wait comes from X-Rate-Limit-Retry-After-Seconds (or Retry-After) and is not retried', async () => {
    const vendor = mockFetch(() => new Response('', { status: 429, headers: { 'x-rate-limit-retry-after-seconds': '3600' } }));
    await assert.rejects(createOpenSkyConnector().fetch(testRuntime({ env: {}, fetch: vendor.fetch }).rt.ctx(), query({ bbox: small })), (e: unknown) => {
      assert.ok(e instanceof ConnectorError);
      assert.equal(e.kind, 'rate_limited');
      assert.equal(e.retryAfterSec, 3600);
      return true;
    });
    assert.equal(vendor.calls.length, 1);

    const standard = mockFetch(() => new Response('', { status: 429, headers: { 'retry-after': '90' } }));
    await assert.rejects(createOpenSkyConnector().fetch(testRuntime({ env: {}, fetch: standard.fetch }).rt.ctx(), query({ bbox: small })), (e: unknown) => e instanceof ConnectorError && e.retryAfterSec === 90);
  });

  test('an area that crosses the antimeridian costs two requests and duplicates are merged', async () => {
    const mk = (hexes: string[], lon: number) => ({ time: T, states: hexes.map((h) => row({ 0: h, 5: lon, 6: 11 })) });
    const { fetch, calls } = mockFetch((_c, n) => json(n === 1 ? mk(['aaaaaa'], 179.5) : mk(['bbbbbb', 'aaaaaa'], -179.5)));
    const out = await createOpenSkyConnector().fetch(testRuntime({ env: {}, fetch }).rt.ctx(), query({ bbox: [179, 10, -179, 12] }));
    assert.equal(calls.length, 2);
    assert.deepEqual(Object.fromEntries(urlOf(at(calls, 0)).searchParams), { lamin: '10', lomin: '179', lamax: '12', lomax: '180', extended: '1' });
    assert.deepEqual(Object.fromEntries(urlOf(at(calls, 1)).searchParams), { lamin: '10', lomin: '-180', lamax: '12', lomax: '-179', extended: '1' });
    assert.deepEqual(out.records.map((r) => r.id).sort(), ['opensky:aaaaaa', 'opensky:bbbbbb']);
  });

  test('a map area is required', async () => {
    await assert.rejects(createOpenSkyConnector().fetch(testRuntime({ env: {} }).rt.ctx(), query({ bbox: null })), isKind('invalid_request'));
  });

  test('the definition is a documented fallback for adsb.lol, works without credentials, and claims no live probe', () => {
    assert.equal(OPENSKY_DEF.fallbackFor, 'adsb-lol');
    assert.deepEqual(OPENSKY_DEF.requiredEnvVars, []);
    assert.deepEqual([...(OPENSKY_DEF.optionalEnvVars ?? [])], ['OPENSKY_CLIENT_ID', 'OPENSKY_CLIENT_SECRET']);
    assert.notEqual(OPENSKY_DEF.verification.level, 'live-probed');
    assert.equal(OPENSKY_DEF.commercialUse, 'unknown', 'the REST page states no terms, so none are claimed');
    assert.equal(OPENSKY_DEF.category, 'aircraft');
  });
});

describe('adsb.fi backup connector', () => {
  test('normalises the readsb v2 aircraft array, queries /v2/lat/.../lon/.../dist/..., and documents its non-commercial licence', async () => {
    const body = {
      now: 1796709060,
      resultCount: 1,
      aircraft: [
        {
          hex: '406ecc',
          type: 'adsb_icao',
          flight: 'VIR6J   ',
          r: 'G-VFAN',
          t: 'B789',
          alt_baro: 9425,
          alt_geom: 10100,
          gs: 248.5,
          track: 10.9,
          baro_rate: -672,
          squawk: '5152',
          emergency: 'none',
          category: 'A5',
          lat: 51.5,
          lon: -0.1,
          seen_pos: 2,
        },
      ],
    };
    const norm = normalizeAdsbFi(body, NOW);
    assert.equal(norm.records.length, 1);
    assert.equal(norm.records[0]?.id, 'adsb-fi:406ecc');
    assert.equal(norm.records[0]?.meta.callsign, 'VIR6J');
    assert.equal(norm.records[0]?.meta.provider, 'adsb.fi');

    const { fetch, calls } = mockFetch(() => json(body));
    const out = await createAdsbFiConnector().fetch(testRuntime({ env: {}, fetch }).rt.ctx(), query({ bbox: [-0.6, 51.3, 0.3, 51.7] }));
    assert.equal(out.records.length, 1);
    assert.match(at(calls, 0).url, /\/v2\/lat\/51\.5000\/lon\/-0\.1500\/dist\//);

    assert.equal(ADSBFI_DEF.fallbackFor, 'adsb-lol');
    assert.equal(ADSBFI_DEF.commercialUse, 'no');
    assert.notEqual(ADSBFI_DEF.verification.level, 'live-probed');
  });
});
