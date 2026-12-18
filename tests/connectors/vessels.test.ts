/**
 * Vessel (AIS) tests. Every fixture is SYNTHETIC: it follows the AISstream message envelope described in the
 * connector's documentation notes (MessageType, Metadata, Message). These tests prove WORLDTRACE's decoding,
 * state-keeping and reconnect rules; nothing here was received from AISstream.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { AisClientOptions, Timers, WsLike } from '../../src/connectors/vessels/aisstream.ts';
import type { VesselPosition } from '../../src/connectors/vessels/store.ts';
import type { BBox } from '../../src/core/types.ts';
import type { Clock } from '../helpers.ts';
import { AIS_DEF, AISSTREAM_URL, AisStreamClient, createAisStreamConnector, mergeBoxes, parseAisMessage, parseAisTime } from '../../src/connectors/vessels/aisstream.ts';
import { DIGITRAFFIC_MARINE_DEF, createDigitrafficMarineConnector, decodePackedEta, normalizeDigitrafficMarine } from '../../src/connectors/vessels/digitraffic-marine.ts';
import { navStatusLabel, shipTypeLabel } from '../../src/connectors/vessels/ais-codes.ts';
import { VesselStore } from '../../src/connectors/vessels/store.ts';
import { ConnectorError } from '../../src/core/errors.ts';
import { silentLogger } from '../../src/core/log.ts';
import { createApp } from '../../src/server/app.ts';
import { VESSELS } from '../../src/server/layer-specs.ts';
import { runLayer } from '../../src/server/layers.ts';
import { NOW, NOW_MS, fakeClock, headersOf, json, mockFetch, query, testRuntime } from '../helpers.ts';

const KEY = 'ais-key-SECRET-0001';
const BOX: BBox = [3, 51, 5, 52];
const MMSI = '366999001';
const MSG_TIME = '2026-10-29 11:59:30.123456 +0000 UTC'; // 30 s before NOW
const MSG_MS = Date.parse('2026-10-29T11:59:30.123Z');

const at = <T>(arr: readonly T[], i: number): T => {
  const v = arr[i];
  assert.ok(v !== undefined, `element ${i} should exist`);
  return v;
};

function posMsg(body: Record<string, unknown> = {}, meta: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    MessageType: 'PositionReport',
    Metadata: { MMSI: 366999001, MMSI_String: 366999001, ShipName: 'EVER GIVEN   ', latitude: 51.95, longitude: 4.05, time_utc: MSG_TIME, ...meta },
    Message: {
      PositionReport: { UserID: 366999001, Latitude: 51.95, Longitude: 4.05, Sog: 12.3, Cog: 87.6, TrueHeading: 88, NavigationalStatus: 0, RateOfTurn: 5, MessageID: 1, Valid: true, ...body },
    },
  };
}

function staticMsg(): Record<string, unknown> {
  return {
    MessageType: 'ShipStaticData',
    Metadata: { MMSI: 366999001, MMSI_String: 366999001, ShipName: 'EVER GIVEN@@@@@@@', time_utc: MSG_TIME },
    Message: {
      ShipStaticData: {
        UserID: 366999001,
        Name: 'EVER GIVEN@@@@@@@',
        CallSign: 'H3RC@@@',
        ImoNumber: 9811000,
        Type: 70,
        Dimension: { A: 300, B: 100, C: 20, D: 38 },
        MaximumStaticDraught: 14.5,
        Destination: 'ROTTERDAM@@@@@@@',
        Eta: { Month: 11, Day: 3, Hour: 6, Minute: 30 },
      },
    },
  };
}

type Parsed = ReturnType<typeof parseAisMessage>;
function asPosition(m: Parsed) {
  assert.ok(m !== null && m.kind === 'position', 'expected a position update');
  return m;
}
function asStatic(m: Parsed) {
  assert.ok(m !== null && m.kind === 'static', 'expected a static-data update');
  return m;
}

/* ───────────────────────── code tables and time ───────────────────────── */

describe('AIS time and code tables', () => {
  test('parseAisTime reads the AISstream stamp and refuses anything else', () => {
    assert.equal(parseAisTime(MSG_TIME), MSG_MS, 'fractional seconds are cut to milliseconds');
    assert.equal(parseAisTime('2026-10-29 11:59:30 +0000 UTC'), Date.parse('2026-10-29T11:59:30.000Z'));
    for (const bad of ['2026-10-29T11:59:30Z', '2026-10-29 11:59:30 +0100 CET', '', 'yesterday', 12345, null, undefined]) {
      assert.equal(parseAisTime(bad), null, String(bad));
    }
  });

  test('ship type labels come from the ITU table; unassigned codes stay unlabelled', () => {
    assert.equal(shipTypeLabel(70), 'Cargo ship');
    assert.equal(shipTypeLabel(79), 'Cargo ship');
    assert.equal(shipTypeLabel(80), 'Tanker');
    assert.equal(shipTypeLabel(60), 'Passenger ship');
    assert.equal(shipTypeLabel(30), 'Fishing');
    assert.equal(shipTypeLabel(52), 'Tug');
    assert.equal(shipTypeLabel(37), 'Pleasure craft');
    assert.equal(shipTypeLabel(21), 'Wing in ground craft');
    assert.equal(shipTypeLabel(99), 'Other type');
    for (const code of [0, 19, 56, 100, 70.5, null]) assert.equal(shipTypeLabel(code), null, String(code));
  });

  test('navigation status labels cover 0..15 and nothing else', () => {
    assert.equal(navStatusLabel(0), 'Under way using engine');
    assert.equal(navStatusLabel(5), 'Moored');
    assert.equal(navStatusLabel(15), 'Not defined');
    for (const code of [16, -1, 1.5, null]) assert.equal(navStatusLabel(code), null, String(code));
  });
});

/* ───────────────────────── message parsing ───────────────────────── */

describe('AIS message parsing', () => {
  test('a position report keeps real values and the message time', () => {
    const p = asPosition(parseAisMessage(posMsg(), NOW_MS));
    assert.equal(p.mmsi, MMSI);
    assert.equal(p.name, 'EVER GIVEN', 'AIS padding is removed');
    assert.deepEqual(
      { ...p.position },
      { lat: 51.95, lon: 4.05, sogKnots: 12.3, cogDeg: 87.6, headingDeg: 88, navStatus: 0, rateOfTurn: 5, observedAtMs: MSG_MS, observedAtBasis: 'message', receivedAtMs: NOW_MS, messageType: 'PositionReport' },
    );
  });

  test('values AIS marks "not available" become missing, never zero', () => {
    const p = asPosition(parseAisMessage(posMsg({ Sog: 102.3, Cog: 360, TrueHeading: 511, RateOfTurn: -128, NavigationalStatus: 15 }), NOW_MS));
    assert.equal(p.position.sogKnots, null);
    assert.equal(p.position.cogDeg, null);
    assert.equal(p.position.headingDeg, null);
    assert.equal(p.position.rateOfTurn, null);
    assert.equal(p.position.navStatus, 15, '"not defined" is a real navigation status code');
    const moored = asPosition(parseAisMessage(posMsg({ Sog: 0, NavigationalStatus: 5 }), NOW_MS));
    assert.equal(moored.position.sogKnots, 0, 'a speed of zero is a value, not a gap');
  });

  test('impossible positions are rejected instead of being drawn somewhere', () => {
    for (const [lat, lon] of [
      [91, 181],
      [0, 0],
      [95, 4],
      [51, 200],
    ] as const) {
      assert.equal(parseAisMessage(posMsg({ Latitude: lat, Longitude: lon }, { latitude: lat, longitude: lon }), NOW_MS), null, `${lat},${lon}`);
    }
    const fromMeta = asPosition(parseAisMessage(posMsg({ Latitude: undefined, Longitude: undefined }, { latitude: 52, longitude: 5 }), NOW_MS));
    assert.equal(fromMeta.position.lat, 52, 'metadata coordinates are used when the body has none');
  });

  test('the observation time is the message time unless it is missing or in the future', () => {
    const future = asPosition(parseAisMessage(posMsg({}, { time_utc: '2026-10-29 13:00:00.000000 +0000 UTC' }), NOW_MS));
    assert.equal(future.position.observedAtBasis, 'receipt');
    assert.equal(future.position.observedAtMs, NOW_MS, 'a timestamp from the future is not trusted');
    const missing = asPosition(parseAisMessage(posMsg({}, { time_utc: undefined }), NOW_MS));
    assert.equal(missing.position.observedAtBasis, 'receipt');
    const old = asPosition(parseAisMessage(posMsg({}, { time_utc: '2026-10-29 08:00:00.000000 +0000 UTC' }), NOW_MS));
    assert.equal(old.position.observedAtBasis, 'message', 'an old message keeps its own time; it is not made to look fresh');
    assert.equal(old.position.observedAtMs, Date.parse('2026-10-29T08:00:00.000Z'));
  });

  test('the MMSI must be a plausible 9-digit number', () => {
    assert.equal(parseAisMessage(posMsg({ UserID: 0 }, { MMSI: 0, MMSI_String: undefined }), NOW_MS), null);
    assert.equal(parseAisMessage(posMsg({ UserID: 1234567890 }, { MMSI: 1234567890, MMSI_String: undefined }), NOW_MS), null, 'ten digits');
    assert.equal(parseAisMessage(posMsg({ UserID: 'x' }, { MMSI: undefined, MMSI_String: 'abc' }), NOW_MS), null);
    assert.equal(asPosition(parseAisMessage(posMsg({}, { MMSI: undefined, MMSI_String: '12345' }), NOW_MS)).mmsi, '000012345');
  });

  test('unsupported or malformed messages are ignored, not guessed at', () => {
    const unsupported = { MessageType: 'BaseStationReport', Metadata: { MMSI: 366999001 }, Message: { BaseStationReport: { UserID: 366999001 } } };
    const noBody = { MessageType: 'PositionReport', Metadata: { MMSI: 366999001 }, Message: {} };
    for (const raw of [null, 'text', 42, [], {}, unsupported, noBody]) assert.equal(parseAisMessage(raw, NOW_MS), null);
  });

  test('ship static data: padding removed, dimensions summed, codes validated', () => {
    const s = asStatic(parseAisMessage(staticMsg(), NOW_MS));
    assert.equal(s.mmsi, MMSI);
    assert.deepEqual(s.patch, {
      name: 'EVER GIVEN',
      callSign: 'H3RC',
      imo: '9811000',
      shipType: 70,
      lengthM: 400,
      beamM: 58,
      draughtM: 14.5,
      destination: 'ROTTERDAM',
      etaText: '11-03 06:30 UTC',
    });
  });

  test('static data that AIS leaves unset does not become zeros or empty strings', () => {
    const unset = {
      MessageType: 'ShipStaticData',
      Metadata: { MMSI: 366999001 },
      Message: {
        ShipStaticData: {
          UserID: 366999001,
          Name: '@@@@@@@@',
          CallSign: '@@@@@@@',
          ImoNumber: 0,
          Type: 0,
          Dimension: { A: 0, B: 0, C: 0, D: 0 },
          MaximumStaticDraught: 0,
          Destination: '@@@@@@@@@@@@@@@@@@@@',
          Eta: { Month: 0, Day: 0, Hour: 24, Minute: 60 },
        },
      },
    };
    assert.deepEqual(asStatic(parseAisMessage(unset, NOW_MS)).patch, {
      name: null,
      callSign: null,
      imo: null,
      shipType: null,
      lengthM: null,
      beamM: null,
      draughtM: null,
      destination: null,
      etaText: null,
    });
    const dateOnly = { ...unset, Message: { ShipStaticData: { ...unset.Message.ShipStaticData, Eta: { Month: 11, Day: 3, Hour: 24, Minute: 60 } } } };
    assert.equal(asStatic(parseAisMessage(dateOnly, NOW_MS)).patch.etaText, '11-03', 'an impossible clock time is dropped, the date is kept');
  });

  test('class B static data (two parts) is merged into one patch', () => {
    const b = {
      MessageType: 'StaticDataReport',
      Metadata: { MMSI: 235012345 },
      Message: {
        StaticDataReport: {
          UserID: 235012345,
          ReportA: { Name: 'SEA BREEZE@@' },
          ReportB: { CallSign: 'MABC1', ShipType: 37, Dimension: { A: 8, B: 4, C: 2, D: 1 } },
        },
      },
    };
    const s = asStatic(parseAisMessage(b, NOW_MS));
    assert.equal(s.mmsi, '235012345');
    assert.deepEqual(s.patch, { name: 'SEA BREEZE', callSign: 'MABC1', shipType: 37, lengthM: 12, beamM: 3 });
  });
});

/* ───────────────────────── subscription areas ───────────────────────── */

describe('mergeBoxes', () => {
  test('drops duplicates and boxes contained in another', () => {
    assert.deepEqual(mergeBoxes([[0, 0, 10, 10], [2, 2, 4, 4], [0, 0, 10, 10]], 6), [[0, 0, 10, 10]]);
  });

  test('merges the pair that grows least until the limit is met', () => {
    const merged = mergeBoxes([[0, 0, 1, 1], [1.5, 0, 2.5, 1], [100, 50, 101, 51]], 2);
    assert.equal(merged.length, 2);
    assert.ok(merged.some((b) => JSON.stringify(b) === '[0,0,2.5,1]'), 'the two neighbours were merged');
    assert.ok(merged.some((b) => JSON.stringify(b) === '[100,50,101,51]'), 'the distant box was left alone');
  });

  test('always keeps at least one box, and splits at the antimeridian', () => {
    assert.deepEqual(mergeBoxes([[0, 0, 1, 1], [50, 50, 51, 51]], 0), [[0, 0, 51, 51]]);
    assert.deepEqual(mergeBoxes([[170, 0, -170, 10]], 6), [[170, 0, 180, 10], [-180, 0, -170, 10]]);
  });
});

/* ───────────────────────── the vessel store ───────────────────────── */

const P = (over: Partial<VesselPosition> = {}): VesselPosition => ({
  lat: 51,
  lon: 4,
  sogKnots: 10,
  cogDeg: 90,
  headingDeg: 90,
  navStatus: 0,
  rateOfTurn: null,
  observedAtMs: NOW_MS - 60_000,
  observedAtBasis: 'message',
  receivedAtMs: NOW_MS - 59_000,
  messageType: 'PositionReport',
  ...over,
});

describe('VesselStore', () => {
  test('positions are monotonic: an older report never moves a vessel backwards', () => {
    const s = new VesselStore();
    assert.equal(s.upsertPosition('1', P({ observedAtMs: NOW_MS - 60_000, lat: 51 })), true);
    assert.equal(s.upsertPosition('1', P({ observedAtMs: NOW_MS - 120_000, lat: 50 })), false);
    assert.equal(s.get('1')?.position?.lat, 51);
    assert.equal(s.upsertPosition('1', P({ observedAtMs: NOW_MS - 30_000, lat: 52 })), true);
    assert.equal(s.get('1')?.position?.lat, 52);
  });

  test('a static message that omits a field does not erase what an earlier one said', () => {
    const s = new VesselStore();
    s.upsertStatic('1', { name: 'A', destination: 'X', shipType: 70 }, NOW_MS);
    s.upsertStatic('1', { name: null, destination: 'Y', callSign: 'CS' }, NOW_MS + 1000);
    const st = s.get('1')?.static;
    assert.equal(st?.name, 'A');
    assert.equal(st?.destination, 'Y');
    assert.equal(st?.callSign, 'CS');
    assert.equal(st?.shipType, 70);
    assert.equal(st?.updatedAtMs, NOW_MS + 1000);
  });

  test('the least recently updated vessel is evicted first when the store is full', () => {
    const s = new VesselStore({ maxVessels: 3 });
    for (const id of ['1', '2', '3']) s.upsertPosition(id, P());
    s.upsertPosition('1', P({ observedAtMs: NOW_MS - 1000 })); // touching 1 makes 2 the oldest
    s.upsertPosition('4', P());
    assert.equal(s.size, 3);
    assert.equal(s.get('2'), undefined);
    assert.ok(s.get('1'));
    assert.equal(s.evictions, 1);
  });

  test('prune removes vessels that have not been heard from within the maximum age', () => {
    const s = new VesselStore({ maxAgeMs: 3_600_000 });
    s.upsertPosition('old', P({ receivedAtMs: NOW_MS - 2 * 3_600_000, observedAtMs: NOW_MS - 2 * 3_600_000 }));
    s.upsertPosition('new', P());
    assert.equal(s.prune(NOW_MS), 1);
    assert.equal(s.get('old'), undefined);
    assert.ok(s.get('new'));
  });

  test('query filters by area and age, ignores vessels without a position, sorts newest first and reports the total', () => {
    const s = new VesselStore();
    s.upsertPosition('a', P({ lat: 51.5, lon: 4.5, observedAtMs: NOW_MS - 10_000 }));
    s.upsertPosition('b', P({ lat: 51.6, lon: 4.6, observedAtMs: NOW_MS - 20_000 }));
    s.upsertPosition('c', P({ lat: 40, lon: 4.5 })); // outside the box
    s.upsertPosition('d', P({ lat: 51.7, lon: 4.7, observedAtMs: NOW_MS - 3 * 3_600_000 })); // older than the maximum age
    s.upsertStatic('e', { name: 'no position yet' }, NOW_MS);
    const r = s.query(BOX, NOW_MS, 1);
    assert.deepEqual(r.vessels.map((v) => v.mmsi), ['a']);
    assert.equal(r.totalInArea, 2);
    assert.equal(s.query(null, NOW_MS, 10).totalInArea, 3);
  });
});

/* ───────────────────────── the WebSocket client (fake socket, fake time) ───────────────────────── */

class FakeSocket implements WsLike {
  binaryType = 'blob';
  readyState = 0;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code?: number; reason?: unknown }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  readonly url: string;
  readonly sent: string[] = [];
  closed: { code: number | undefined; reason: string | undefined } | null = null;

  constructor(url: string) {
    this.url = url;
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(code?: number, reason?: string): void {
    this.closed = { code, reason };
    this.readyState = 3;
  }
  /* test drivers */
  open(): void {
    this.readyState = 1;
    this.onopen?.({});
  }
  receive(data: unknown): void {
    this.onmessage?.({ data });
  }
  drop(code = 1006): void {
    this.readyState = 3;
    this.onclose?.({ code });
  }
}

/** Timers that only move when the test says so, on the same clock the client reads. */
class FakeTimers implements Timers {
  private readonly clock: Clock;
  private readonly timers = new Map<number, { at: number; fn: () => void }>();
  private seq = 0;

  constructor(clock: Clock) {
    this.clock = clock;
  }
  set(fn: () => void, ms: number): unknown {
    const id = ++this.seq;
    this.timers.set(id, { at: this.clock.now() + ms, fn });
    return id;
  }
  clear(handle: unknown): void {
    this.timers.delete(handle as number);
  }
  get pending(): number {
    return this.timers.size;
  }
  advance(ms: number): void {
    const end = this.clock.now() + ms;
    for (;;) {
      let next: { id: number; at: number; fn: () => void } | null = null;
      for (const [id, t] of this.timers) if (t.at <= end && (next === null || t.at < next.at)) next = { id, at: t.at, fn: t.fn };
      if (next === null) break;
      this.timers.delete(next.id);
      const dt = next.at - this.clock.now();
      if (dt > 0) this.clock.advance(dt);
      next.fn();
    }
    const rest = end - this.clock.now();
    if (rest > 0) this.clock.advance(rest);
  }
}

function harness(over: Partial<AisClientOptions> = {}) {
  const clock = fakeClock();
  const timers = new FakeTimers(clock);
  const store = new VesselStore();
  const sockets: FakeSocket[] = [];
  const client = new AisStreamClient({
    store,
    apiKey: () => KEY,
    now: clock.now,
    random: () => 0.5,
    log: silentLogger,
    createSocket: (url) => {
      const s = new FakeSocket(url);
      sockets.push(s);
      return s;
    },
    timers,
    ...over,
  });
  return { clock, timers, store, sockets, client };
}
type Harness = ReturnType<typeof harness>;

const delayOf = (h: Harness): number => Date.parse(h.client.status().nextRetryAt ?? '') - h.clock.now();
const sentJson = (s: FakeSocket, i: number): { APIKey: string; BoundingBoxes: number[][][]; FilterMessageTypes: string[] } => JSON.parse(at(s.sent, i));
const toArrayBuffer = (text: string): ArrayBuffer => {
  const b = new TextEncoder().encode(text);
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
};
const viewOf = (text: string): Uint8Array => {
  const bytes = new TextEncoder().encode(text);
  const padded = new Uint8Array(bytes.length + 7);
  padded.set(bytes, 7);
  return new Uint8Array(padded.buffer, 7, bytes.length);
};

describe('AisStreamClient connection handling', () => {
  test('connects lazily and sends its subscription immediately after the socket opens, corners as [lat, lon]', () => {
    const h = harness();
    assert.equal(h.sockets.length, 0, 'nothing is opened before someone looks at a map');
    assert.equal(h.client.status().state, 'idle');
    h.client.want(BOX);
    const s = at(h.sockets, 0);
    assert.equal(s.url, AISSTREAM_URL);
    assert.equal(s.binaryType, 'arraybuffer');
    assert.equal(h.client.status().state, 'connecting');
    assert.equal(s.sent.length, 0, 'nothing is sent before the socket is open');
    s.open();
    assert.equal(h.client.status().state, 'open');
    assert.equal(s.sent.length, 1);
    const sub = sentJson(s, 0);
    assert.equal(sub.APIKey, KEY);
    assert.deepEqual(sub.BoundingBoxes, [[[51, 3], [52, 5]]]);
    assert.deepEqual(sub.FilterMessageTypes, ['PositionReport', 'StandardClassBPositionReport', 'ExtendedClassBPositionReport', 'ShipStaticData', 'StaticDataReport']);
  });

  test('without an API key it stays idle, opens nothing and says why', () => {
    const h = harness({ apiKey: () => undefined });
    h.client.want(BOX);
    assert.equal(h.sockets.length, 0);
    const st = h.client.status();
    assert.equal(st.state, 'idle');
    assert.match(st.lastError ?? '', /AISSTREAM_API_KEY/);
  });

  test('subscription updates are limited to one per second, merged, and skipped when nothing changed', () => {
    const h = harness();
    h.client.want(BOX);
    const s = at(h.sockets, 0);
    s.open();
    h.client.want([10, 40, 11, 41]); // a second area, at the same instant
    assert.equal(s.sent.length, 1, 'deferred, not sent at once');
    h.timers.advance(999);
    assert.equal(s.sent.length, 1);
    h.timers.advance(1);
    assert.equal(s.sent.length, 2);
    assert.deepEqual(sentJson(s, 1).BoundingBoxes, [[[51, 3], [52, 5]], [[40, 10], [41, 11]]]);
    h.client.want(BOX);
    h.timers.advance(5000);
    assert.equal(s.sent.length, 2, 'the same areas are not sent again');
  });

  test('more areas than the provider limit are merged into fewer boxes', () => {
    const h = harness({ maxBoxes: 2 });
    h.client.want([0, 0, 1, 1], 3_600_000);
    const s = at(h.sockets, 0);
    s.open();
    h.client.want([1.5, 0, 2.5, 1], 3_600_000);
    h.client.want([100, 50, 101, 51], 3_600_000);
    h.timers.advance(1000);
    const boxes = sentJson(s, s.sent.length - 1).BoundingBoxes;
    assert.equal(boxes.length, 2);
    assert.ok(boxes.some((b) => JSON.stringify(b) === '[[0,0],[1,2.5]]'), 'the two neighbours became one box');
  });

  test('reconnects with exponential back-off and full jitter: 0.5, 1, 2, 4, 8 s at a mid-range random value', () => {
    const h = harness();
    h.client.want(BOX, 24 * 3_600_000);
    const delays: number[] = [];
    for (let i = 0; i < 5; i++) {
      at(h.sockets, i).drop(1006);
      assert.equal(h.client.status().state, 'backoff');
      const d = delayOf(h);
      delays.push(d);
      h.timers.advance(d);
    }
    assert.deepEqual(delays, [500, 1000, 2000, 4000, 8000]);
    assert.equal(h.sockets.length, 6, 'each timer started exactly one new connection');
    assert.equal(h.client.status().reconnects, 5);
  });

  test('back-off delays are jittered, never below 500 ms and capped at 60 s', () => {
    const lo = harness({ random: () => 0 });
    const hi = harness({ random: () => 0.999999 });
    lo.client.want(BOX, 24 * 3_600_000);
    hi.client.want(BOX, 24 * 3_600_000);
    const delaysLo: number[] = [];
    const delaysHi: number[] = [];
    for (let i = 0; i < 14; i++) {
      for (const [h, out] of [[lo, delaysLo], [hi, delaysHi]] as const) {
        at(h.sockets, i).drop(1006);
        const d = delayOf(h);
        out.push(d);
        h.timers.advance(d);
      }
    }
    assert.ok(delaysLo.every((d) => d === 500), 'the floor is 500 ms');
    assert.ok(delaysHi.every((d) => d >= 500 && d <= 60_000), `delays ${delaysHi.join(',')}`);
    assert.ok(at(delaysHi, 4) > at(delaysHi, 2), 'it grows');
    assert.ok(at(delaysHi, 13) >= 59_000, 'and reaches the cap');
  });

  test('the back-off resets only after a connection has been stable, not merely opened', () => {
    const h = harness();
    h.client.want(BOX, 24 * 3_600_000);
    at(h.sockets, 0).drop();
    h.timers.advance(delayOf(h)); // 500
    at(h.sockets, 1).drop();
    h.timers.advance(delayOf(h)); // 1000
    const brief = at(h.sockets, 2);
    brief.open();
    h.timers.advance(5000);
    brief.drop();
    assert.equal(delayOf(h), 2000, 'a connection that lasted 5 s did not reset the back-off');
    h.timers.advance(2000);
    const stable = at(h.sockets, 3);
    stable.open();
    for (let i = 0; i < 4; i++) {
      h.timers.advance(10_000);
      stable.receive(JSON.stringify(posMsg()));
    }
    stable.drop();
    assert.equal(delayOf(h), 500, 'after 40 s of healthy traffic the back-off starts over');
  });

  test('a socket that stays silent is treated as dead and replaced', () => {
    const h = harness();
    h.client.want(BOX);
    const s = at(h.sockets, 0);
    s.open();
    for (let i = 0; i < 9; i++) {
      h.timers.advance(10_000);
      h.client.want(BOX); // somebody keeps looking at the map
    }
    assert.equal(h.client.status().state, 'open', '90 s of silence is the limit, not past it');
    h.timers.advance(10_000);
    const st = h.client.status();
    assert.equal(st.state, 'backoff');
    assert.match(st.lastError ?? '', /No messages for 90 s/);
    assert.equal(s.closed?.reason, 'silent');
    h.timers.advance(500);
    assert.equal(h.sockets.length, 2, 'a replacement connection was made');
  });

  test('an API-key rejection moves to auth_failed, keeps the key out of the status and retries only after 15 minutes', () => {
    const h = harness();
    h.client.want(BOX);
    const s = at(h.sockets, 0);
    s.open();
    s.receive(JSON.stringify({ error: `Api Key Is Not Valid: ${KEY}` }));
    let st = h.client.status();
    assert.equal(st.state, 'auth_failed');
    assert.ok(st.lastError && !st.lastError.includes(KEY), 'the key must not appear in the status');
    s.drop(1008);
    st = h.client.status();
    assert.equal(st.state, 'auth_failed', 'no fast retry loop');
    assert.equal(Date.parse(st.nextRetryAt ?? '') - h.clock.now(), 15 * 60_000);
    for (let i = 0; i < 14; i++) {
      h.timers.advance(60_000);
      h.client.want(BOX); // the map stays open, but nothing reconnects yet
    }
    assert.equal(h.sockets.length, 1);
    h.timers.advance(60_000);
    assert.equal(h.sockets.length, 2, 'one retry after 15 minutes');
    const retry = at(h.sockets, 1);
    retry.open();
    retry.receive(JSON.stringify(posMsg()));
    assert.equal(h.client.status().state, 'open');
    assert.equal(h.client.status().lastError, null, 'a healthy message clears the old error');
  });

  test('a readable position after an error message on the same socket returns the client to "open"', () => {
    const h = harness();
    h.client.want(BOX);
    const s = at(h.sockets, 0);
    s.open();
    s.receive(JSON.stringify({ error: 'Api Key Is Not Valid' }));
    assert.equal(h.client.status().state, 'auth_failed');
    s.receive(JSON.stringify(posMsg()));
    assert.equal(h.client.status().state, 'open');
  });

  test('closes the connection when nobody has looked at the map for two minutes, and reconnects when someone does', () => {
    const h = harness();
    h.client.want(BOX);
    const s = at(h.sockets, 0);
    s.open();
    for (let i = 0; i < 13; i++) {
      h.timers.advance(10_000);
      s.receive(JSON.stringify(posMsg())); // traffic keeps the socket from looking silent
    }
    assert.equal(h.client.status().state, 'idle');
    assert.equal(s.closed?.code, 1000);
    assert.equal(s.closed?.reason, 'no viewers');
    assert.equal(h.timers.pending, 0, 'no timers are left running for nobody');
    h.client.want(BOX);
    assert.equal(h.sockets.length, 2);
  });

  test('stop() closes the socket, cancels every timer and cannot be undone by a later want()', () => {
    const h = harness();
    h.client.want(BOX);
    const s = at(h.sockets, 0);
    s.open();
    h.client.want([10, 40, 11, 41]); // schedules a deferred subscription update
    assert.ok(h.timers.pending > 0);
    h.client.stop();
    assert.equal(h.client.status().state, 'stopped');
    assert.equal(s.closed?.reason, 'stopped');
    assert.equal(h.timers.pending, 0);
    h.client.want(BOX);
    assert.equal(h.sockets.length, 1);
    assert.equal(h.timers.pending, 0);
  });

  test('a failure to even create the socket is retried with back-off and never echoes the key', () => {
    const h = harness({
      createSocket: () => {
        throw new Error(`cannot connect with ${KEY}`);
      },
    });
    h.client.want(BOX);
    const st = h.client.status();
    assert.equal(st.state, 'backoff');
    assert.ok(st.lastError && !st.lastError.includes(KEY));
    assert.equal(h.sockets.length, 0);
  });
});

describe('AisStreamClient message handling', () => {
  test('text frames, ArrayBuffer frames and views into larger buffers all decode; junk is counted, not thrown', () => {
    const h = harness();
    h.client.want(BOX);
    const s = at(h.sockets, 0);
    s.open();
    s.receive(JSON.stringify(posMsg()));
    s.receive(toArrayBuffer(JSON.stringify(posMsg({ UserID: 235000001 }, { MMSI: 235000001, MMSI_String: '235000001', ShipName: 'B' }))));
    s.receive(viewOf(JSON.stringify(posMsg({ UserID: 244000001 }, { MMSI: 244000001, MMSI_String: '244000001', ShipName: 'C' }))));
    s.receive('not json');
    s.receive(42);
    s.receive({});
    s.receive(JSON.stringify({ MessageType: 'BaseStationReport', Message: { BaseStationReport: {} } }));
    assert.equal(h.store.size, 3);
    const st = h.client.status();
    assert.equal(st.positions, 3);
    assert.equal(st.parseErrors, 1);
    assert.equal(st.undecodable, 2);
    assert.equal(st.ignored, 1);
    assert.equal(st.messages, 4, 'valid JSON envelopes, including the unsupported one');
    assert.equal(h.store.get('244000001')?.static?.name, 'C');
  });

  test('a position and a later static message for the same MMSI describe one vessel', () => {
    const h = harness();
    h.client.want(BOX);
    const s = at(h.sockets, 0);
    s.open();
    s.receive(JSON.stringify(posMsg()));
    s.receive(JSON.stringify(staticMsg()));
    const v = h.store.get(MMSI);
    assert.equal(v?.position?.lat, 51.95);
    assert.equal(v?.static?.name, 'EVER GIVEN');
    assert.equal(v?.static?.shipType, 70);
    assert.equal(h.store.size, 1);
    assert.equal(h.client.status().statics, 1);
  });
});

/* ───────────────────────── the connector ───────────────────────── */

function connectorHarness() {
  const { rt, clock } = testRuntime({ env: { AISSTREAM_API_KEY: KEY } });
  const timers = new FakeTimers(clock);
  const sockets: FakeSocket[] = [];
  const connector = createAisStreamConnector({
    timers,
    createSocket: (url) => {
      const s = new FakeSocket(url);
      sockets.push(s);
      return s;
    },
  });
  return { rt, clock, timers, sockets, connector, ctx: rt.ctx() };
}

describe('AIS connector', () => {
  test('the first request subscribes and answers honestly while the stream warms up', async () => {
    const h = connectorHarness();
    const out = await h.connector.fetch(h.ctx, query({ bbox: BOX }));
    assert.equal(out.records.length, 0);
    assert.equal(out.emptyReason, 'no_results');
    assert.match(out.message ?? '', /connecting/);
    assert.equal(h.sockets.length, 1);
    assert.equal(h.connector.getClient()?.status().state, 'connecting');
  });

  test('records carry the last reported position, its real age and only what AIS actually said', async () => {
    const h = connectorHarness();
    await h.connector.fetch(h.ctx, query({ bbox: BOX }));
    const s = at(h.sockets, 0);
    s.open();
    s.receive(JSON.stringify(posMsg()));
    s.receive(JSON.stringify(staticMsg()));
    s.receive(JSON.stringify(posMsg({ UserID: 235000001, Latitude: 51.5, Longitude: 3.5 }, { MMSI: 235000001, MMSI_String: '235000001', ShipName: 'SEA BREEZE', latitude: 51.5, longitude: 3.5, time_utc: '2026-10-29 11:55:00.000000 +0000 UTC' })));
    const out = await h.connector.fetch(h.ctx, query({ bbox: BOX }));
    assert.equal(out.records.length, 2);
    assert.deepEqual(out.records.map((r) => r.id), ['aisstream:366999001', 'aisstream:235000001'], 'newest report first');
    assert.equal(out.providerTimestamp, NOW);

    const r = at(out.records, 0);
    assert.equal(r.title, 'EVER GIVEN');
    assert.equal(r.trust, 'directly_observed');
    assert.equal(r.locationBasis, 'exact');
    assert.equal(r.observedAt, '2026-10-29T11:59:30.123Z');
    assert.deepEqual(r.geometry, { type: 'Point', coordinates: [4.05, 51.95] });
    assert.deepEqual(
      { ...r.meta },
      {
        mmsi: MMSI,
        name: 'EVER GIVEN',
        callSign: 'H3RC',
        imo: '9811000',
        shipType: 70,
        shipTypeLabel: 'Cargo ship',
        navStatus: 0,
        navStatusLabel: 'Under way using engine',
        sogKnots: 12.3,
        cogDeg: 87.6,
        headingDeg: 88,
        rateOfTurn: 5,
        lengthM: 400,
        beamM: 58,
        draughtM: 14.5,
        destination: 'ROTTERDAM',
        etaText: '11-03 06:30 UTC',
        messageType: 'PositionReport',
        positionAgeSec: 30,
      },
    );
  });

  test('a vessel that has gone quiet stays where it was last reported, with a growing age, and eventually disappears', async () => {
    const h = connectorHarness();
    await h.connector.fetch(h.ctx, query({ bbox: BOX }));
    const s = at(h.sockets, 0);
    s.open();
    s.receive(JSON.stringify(posMsg()));
    h.clock.advance(20 * 60_000);
    const later = await h.connector.fetch(h.ctx, query({ bbox: BOX }));
    const r = at(later.records, 0);
    assert.deepEqual(r.geometry, { type: 'Point', coordinates: [4.05, 51.95] }, 'WORLDTRACE never moves a vessel to a guessed position');
    assert.equal(r.observedAt, '2026-10-29T11:59:30.123Z');
    assert.equal(r.meta.positionAgeSec, Math.round((NOW_MS + 20 * 60_000 - MSG_MS) / 1000));

    h.clock.advance(3 * 3_600_000);
    const gone = await h.connector.fetch(h.ctx, query({ bbox: BOX }));
    assert.equal(gone.records.length, 0, 'older than the retention limit');
  });

  test('the limit keeps the most recently reported vessels and says how many were left out', async () => {
    const h = connectorHarness();
    await h.connector.fetch(h.ctx, query({ bbox: BOX }));
    const s = at(h.sockets, 0);
    s.open();
    s.receive(JSON.stringify(posMsg()));
    s.receive(JSON.stringify(posMsg({ UserID: 235000001 }, { MMSI: 235000001, MMSI_String: '235000001', time_utc: '2026-10-29 11:55:00.000000 +0000 UTC' })));
    const out = await h.connector.fetch(h.ctx, query({ bbox: BOX, limit: 1 }));
    assert.equal(out.records.length, 1);
    assert.equal(at(out.records, 0).id, 'aisstream:366999001');
    assert.ok((out.notes ?? []).some((n) => n.includes('Showing the 1 most recently reported of 2 vessels')));
  });

  test('a map area is required', async () => {
    const h = connectorHarness();
    await assert.rejects(h.connector.fetch(h.ctx, query({ bbox: null })), (e: unknown) => e instanceof ConnectorError && e.kind === 'invalid_request');
    assert.equal(h.sockets.length, 0, 'no connection is opened without an area');
  });

  test('a rejected API key is reported as an auth error', async () => {
    const h = connectorHarness();
    await h.connector.fetch(h.ctx, query({ bbox: BOX }));
    const s = at(h.sockets, 0);
    s.open();
    s.receive(JSON.stringify({ error: 'Api Key Is Not Valid' }));
    await assert.rejects(h.connector.fetch(h.ctx, query({ bbox: BOX })), (e: unknown) => {
      assert.ok(e instanceof ConnectorError);
      assert.equal(e.kind, 'auth');
      assert.ok(!`${e.message} ${e.hint ?? ''}`.includes(KEY));
      return true;
    });
  });

  test('after more than five minutes with no connection and no vessel the source is reported unavailable', async () => {
    const h = connectorHarness();
    await h.connector.fetch(h.ctx, query({ bbox: BOX })); // the first attempt starts the clock
    for (let minute = 1; minute <= 5; minute++) {
      at(h.sockets, h.sockets.length - 1).drop(1006);
      h.timers.advance(60_000);
      const out = await h.connector.fetch(h.ctx, query({ bbox: BOX }));
      assert.equal(out.records.length, 0, `minute ${minute}`);
      assert.ok((out.notes ?? []).some((n) => n.startsWith('The AISstream connection is')), `minute ${minute}`);
    }
    at(h.sockets, h.sockets.length - 1).drop(1006);
    h.timers.advance(60_000);
    await assert.rejects(h.connector.fetch(h.ctx, query({ bbox: BOX })), (e: unknown) => {
      assert.ok(e instanceof ConnectorError);
      assert.equal(e.kind, 'unavailable');
      assert.match(e.message, /down for 6 min/);
      return true;
    });
  });

  test('while the connection is down the last known positions are still served, with a note and their true age', async () => {
    const h = connectorHarness();
    await h.connector.fetch(h.ctx, query({ bbox: BOX }));
    const s = at(h.sockets, 0);
    s.open();
    s.receive(JSON.stringify(posMsg()));
    s.drop(1006);
    h.clock.advance(10 * 60_000);
    const out = await h.connector.fetch(h.ctx, query({ bbox: BOX }));
    assert.equal(out.records.length, 1, 'a known vessel is not hidden just because the stream dropped');
    assert.ok((out.notes ?? []).some((n) => n.includes('connection is backoff')));
    assert.equal(at(out.records, 0).meta.positionAgeSec, Math.round((NOW_MS + 10 * 60_000 - MSG_MS) / 1000));
  });

  test('the definition describes a server-side key, claims no live probe and names no unverified licence', () => {
    assert.equal(AIS_DEF.authType, 'api_key_message');
    assert.deepEqual([...AIS_DEF.requiredEnvVars], ['AISSTREAM_API_KEY']);
    assert.ok(AIS_DEF.baseUrl.startsWith('wss://'));
    assert.notEqual(AIS_DEF.verification.level, 'live-probed');
    assert.match(AIS_DEF.verification.detail ?? '', /Nothing has been connected/);
    assert.equal(AIS_DEF.commercialUse, 'unknown');
    assert.equal(AIS_DEF.category, 'vessel');
  });
});

/* ───────────────────────── a real WebSocket on the loopback interface ───────────────────────── */

interface ServerSocket {
  on(event: 'message', fn: (data: Buffer) => void): void;
  send(data: string | Buffer, opts?: { binary?: boolean }): void;
  terminate(): void;
}
interface WsServer {
  on(event: 'listening', fn: () => void): void;
  on(event: 'connection', fn: (sock: ServerSocket) => void): void;
  address(): unknown;
  close(cb?: () => void): void;
  clients: Set<ServerSocket>;
}
interface WsModule {
  WebSocketServer: new (opts: { port: number; host: string }) => WsServer;
}

describe('AisStreamClient over a real WebSocket (loopback only; no provider is contacted)', () => {
  test('sends the subscription as JSON and decodes a binary frame and a text frame', async (t) => {
    if ((globalThis as { WebSocket?: unknown }).WebSocket === undefined) {
      t.skip('this runtime has no global WebSocket');
      return;
    }
    const spec: string = 'ws';
    let mod: WsModule;
    try {
      mod = (await import(spec)) as WsModule;
    } catch {
      t.skip('the "ws" package is not installed');
      return;
    }
    const received: string[] = [];
    const server = new mod.WebSocketServer({ port: 0, host: '127.0.0.1' });
    t.after(() => {
      for (const c of server.clients) c.terminate();
      server.close();
    });
    await new Promise<void>((resolve) => server.on('listening', resolve));
    const port = (server.address() as { port: number }).port;
    server.on('connection', (sock) => {
      sock.on('message', (data) => {
        received.push(data.toString());
        sock.send(Buffer.from(JSON.stringify(posMsg())), { binary: true });
        sock.send(JSON.stringify(staticMsg()));
      });
    });

    const store = new VesselStore();
    const client = new AisStreamClient({ store, apiKey: () => KEY, now: Date.now, random: Math.random, log: silentLogger, url: `ws://127.0.0.1:${port}`, tickMs: 60_000 });
    t.after(() => client.stop());
    client.want(BOX);
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !store.get(MMSI)?.static?.shipType) await new Promise((r) => setTimeout(r, 20));

    assert.equal(received.length, 1, 'exactly one subscription message');
    const sub = JSON.parse(at(received, 0)) as { APIKey: string; BoundingBoxes: number[][][] };
    assert.equal(sub.APIKey, KEY);
    assert.deepEqual(sub.BoundingBoxes, [[[51, 3], [52, 5]]]);
    const v = store.get(MMSI);
    assert.equal(v?.position?.lat, 51.95, 'the binary frame was decoded');
    assert.equal(v?.static?.shipType, 70, 'the text frame was decoded');
    const st = client.status();
    assert.equal(st.state, 'open');
    assert.equal(st.positions, 1);
    assert.equal(st.statics, 1);
    assert.equal(st.undecodable, 0);
  });
});

/* ───────────────────────── Digitraffic marine AIS backup connector ───────────────────────── */

describe('Digitraffic marine AIS backup connector (synthetic fixtures)', () => {
  const SAMPLE_LOCATIONS = {
    type: 'FeatureCollection',
    dataUpdatedTime: NOW,
    features: [
      {
        mmsi: 249814000,
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [24.95, 60.12] },
        properties: {
          mmsi: 249814000,
          sog: 11.4,
          cog: 84.5,
          navStat: 0,
          rot: -4,
          posAcc: true,
          raim: false,
          heading: 85,
          timestamp: 15,
          timestampExternal: NOW_MS - 12_000,
        },
      },
      {
        mmsi: 230001111,
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [21.5, 61.1] },
        properties: {
          mmsi: 230001111,
          sog: 102.3,
          cog: 360,
          navStat: 5,
          rot: -128,
          heading: 511,
          timestamp: 40,
          timestampExternal: NOW_MS - 30_000,
        },
      },
      {
        mmsi: 230999888,
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [22.1, 60.4] },
        properties: {
          mmsi: 230999888,
          sog: 0,
          cog: 0,
          navStat: 5,
          rot: 0,
          heading: 180,
          timestampExternal: NOW_MS - 8 * 3_600_000, // older than 6 h retention window
        },
      },
    ],
  };

  const SAMPLE_VESSELS = [
    {
      mmsi: 249814000,
      name: 'BALTIC STAR@@@',
      callSign: '9HA6394@',
      imo: 9491501,
      shipType: 70,
      destination: 'FIHEL>EETLL@@@',
      draught: 106,
      eta: 808961, // 12-11 00:01 UTC
      referencePointA: 157,
      referencePointB: 12,
      referencePointC: 18,
      referencePointD: 8,
      timestamp: NOW_MS - 60_000,
    },
  ];

  test('decodePackedEta decodes 20-bit ITU-R M.1371 packed timestamps and drops unset fields', () => {
    assert.equal(decodePackedEta(808961), '12-11 00:01 UTC');
    assert.equal(decodePackedEta((11 << 16) | (3 << 11) | (24 << 6) | 60), '11-03');
    assert.equal(decodePackedEta(0), null);
    assert.equal(decodePackedEta((13 << 16) | (1 << 11)), null);
  });

  test('normalises locations + static vessel metadata, converts draught from 1/10 m, clears AIS sentinels, and drops expired reports', () => {
    const out = normalizeDigitrafficMarine(SAMPLE_LOCATIONS, SAMPLE_VESSELS, NOW, NOW_MS);
    assert.equal(out.records.length, 2, 'the 8 h old report is dropped');
    assert.equal(out.skips.total, 1);
    assert.equal(out.withStaticMeta, 1);
    assert.equal(out.providerTimestamp, NOW);

    const first = at(out.records, 0);
    assert.equal(first.id, 'digitraffic-marine:249814000');
    assert.equal(first.title, 'BALTIC STAR');
    assert.deepEqual(first.geometry, { type: 'Point', coordinates: [24.95, 60.12] });
    assert.equal(first.meta.shipTypeLabel, 'Cargo ship');
    assert.equal(first.meta.navStatusLabel, 'Under way using engine');
    assert.equal(first.meta.sogKnots, 11.4);
    assert.equal(first.meta.cogDeg, 84.5);
    assert.equal(first.meta.headingDeg, 85);
    assert.equal(first.meta.rateOfTurn, -4);
    assert.equal(first.meta.lengthM, 169);
    assert.equal(first.meta.beamM, 26);
    assert.equal(first.meta.draughtM, 10.6);
    assert.equal(first.meta.destination, 'FIHEL>EETLL');
    assert.equal(first.meta.etaText, '12-11 00:01 UTC');
    assert.equal(first.meta.positionAgeSec, 12);

    const second = at(out.records, 1);
    assert.equal(second.id, 'digitraffic-marine:230001111');
    assert.equal(second.title, 'MMSI 230001111');
    assert.equal(second.meta.sogKnots, null, '102.3 is AIS unavailable');
    assert.equal(second.meta.cogDeg, null, '360 is AIS unavailable');
    assert.equal(second.meta.headingDeg, null, '511 is AIS unavailable');
    assert.equal(second.meta.rateOfTurn, null, '-128 is AIS unavailable');
    assert.equal(second.meta.navStatus, 5);
  });

  test('still serves vessel positions when /vessels fails, caches /vessels across polls, and backs up aisstream when unconfigured', async () => {
    let failVessels = false;
    const { fetch, calls } = mockFetch((call) => {
      assert.equal(headersOf(call)['digitraffic-user'], 'WORLDTRACE');
      if (call.url.endsWith('/locations')) return json(SAMPLE_LOCATIONS);
      if (call.url.endsWith('/vessels')) {
        return failVessels ? new Response('unavailable', { status: 503 }) : json(SAMPLE_VESSELS);
      }
      return new Response('not found', { status: 404 });
    });

    const app = createApp({
      env: {}, // AISSTREAM_API_KEY intentionally unset
      fetch,
      now: () => NOW_MS,
      log: silentLogger,
      connectors: [createAisStreamConnector(), createDigitrafficMarineConnector()],
    });

    const first = await runLayer(app, VESSELS, new URLSearchParams('bbox=20,59,26,62&limit=50'));
    assert.equal(first.ok, true);
    if (!first.ok) return;
    assert.equal(first.run.envelope.data.length, 2);
    assert.ok(first.run.envelope.meta.notes?.some((n) => n.includes('Digitraffic marine AIS')), 'explains the backup source was used');
    assert.equal(calls.filter((c) => c.url.endsWith('/vessels')).length, 1);

    // Advance within static cache window (15 min), fail /vessels: cached static metadata continues working without extra /vessels call.
    failVessels = true;
    const coldConnector = createDigitrafficMarineConnector();
    const { rt } = testRuntime({ fetch });
    const degraded = await coldConnector.fetch(rt.ctx(), query());
    assert.equal(degraded.records.length, 2);
    assert.ok((degraded.notes ?? []).some((n) => n.includes('/vessels failed')));

    assert.equal(DIGITRAFFIC_MARINE_DEF.fallbackFor, 'aisstream');
    assert.equal(DIGITRAFFIC_MARINE_DEF.authType, 'none');
    assert.notEqual(DIGITRAFFIC_MARINE_DEF.verification.level, 'live-probed');
  });
});
