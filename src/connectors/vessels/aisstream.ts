import type { Connector, ConnectorContext } from '../../core/connector.ts';
import type { Logger } from '../../core/log.ts';
import type { VesselMeta } from '../../core/meta.ts';
import type { SourceDefinition } from '../../core/registry.ts';
import type { BBox, WtRecord } from '../../core/types.ts';
import type { VesselPosition, VesselState, VesselStatic } from './store.ts';
import { ConnectorError } from '../../core/errors.ts';
import { bboxKey, pointOrNull, splitBbox } from '../../core/geo.ts';
import { isRecord, num, str } from '../../core/guards.ts';
import { redactText } from '../../core/redact.ts';
import { makeRecord } from '../../core/record.ts';
import { iso } from '../_http.ts';
import { navStatusLabel, shipTypeLabel } from './ais-codes.ts';
import { VesselStore } from './store.ts';

export const AISSTREAM_URL = 'wss://stream.aisstream.io/v0/stream';

export const AIS_DEF: SourceDefinition = {
  id: 'aisstream',
  name: 'AISstream.io (AIS vessel positions)',
  category: 'vessel',
  baseUrl: AISSTREAM_URL,
  documentationUrl: 'https://aisstream.io/documentation',
  registrationUrl: 'https://aisstream.io/',
  authType: 'api_key_message',
  requiredEnvVars: ['AISSTREAM_API_KEY'],
  dataMode: 'realtime_stream',
  coverage: "Vessels in range of AISstream's receiver network. Coverage is uneven and gaps are expected, especially far from coasts.",
  expectedUpdateInterval: 'Streaming. Reports arrive every few seconds to a few minutes depending on speed and transponder class.',
  licence: 'AISstream terms of use (not re-read this session)',
  attribution: 'Vessel positions: AISstream.io',
  commercialUse: 'unknown',
  commercialNote: 'AISstream describes itself as a free service; check its current terms before any commercial use.',
  enabled: true,
  trust: 'directly_observed',
  freshness: { basis: 'observed', policy: { liveWithinSec: 5 * 60, staleAfterSec: 30 * 60, expireAfterSec: 6 * 3600 } },
  ttlSec: 5,
  staleIfErrorSec: 60,
  minIntervalMs: 0,
  verification: {
    level: 'docs-read',
    checkedOn: '2026-10-29',
    detail:
      'The WebSocket endpoint, the first-message subscription (APIKey, BoundingBoxes, message-type filter, sent within a few seconds of connecting) and the message envelope (MessageType, Metadata, Message) were read in the provider documentation in an earlier session. Nothing has been connected to AISstream from this build environment.',
  },
  notes: [
    'The API key stays on the server: WORLDTRACE keeps ONE server-side WebSocket and serves the browser from an in-memory store. The key is never sent to the browser.',
    'Only the areas that someone is looking at are subscribed. A vessel is shown at its LAST REPORTED position with the age of that report; WORLDTRACE never invents a current position for a vessel.',
    'Destination is free text typed by the crew; it is a declaration, not a verified route.',
  ],
};

/* ───────────────────────── message parsing ───────────────────────── */

export interface ParsedPosition {
  kind: 'position';
  mmsi: string;
  position: VesselPosition;
  name: string | null;
}
export interface ParsedStatic {
  kind: 'static';
  mmsi: string;
  patch: Partial<Omit<VesselStatic, 'updatedAtMs'>>;
}
export type ParsedAis = ParsedPosition | ParsedStatic;

/** AISstream stamps messages like "2022-12-29 18:22:32.318353 +0000 UTC". */
export function parseAisTime(s: unknown): number | null {
  if (typeof s !== 'string') return null;
  const m = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(?:\.(\d+))? \+0000 UTC$/.exec(s.trim());
  if (!m) return null;
  const ms = Date.parse(`${m[1]}T${m[2]}.${(m[3] ?? '').slice(0, 3).padEnd(3, '0')}Z`);
  return Number.isFinite(ms) ? ms : null;
}

/** AIS text fields are padded with "@" and spaces. */
function cleanText(v: unknown, max = 120): string | null {
  const s = str(v, 400);
  if (s === null) return null;
  const out = s.replace(/@+/g, ' ').replace(/\s+/g, ' ').trim();
  return out === '' ? null : out.slice(0, max);
}

function mmsiOf(meta: Record<string, unknown>, body: Record<string, unknown>): string | null {
  const fromString = str(meta.MMSI_String);
  if (fromString && /^\d{1,9}$/.test(fromString)) return fromString.padStart(9, '0');
  const n = num(meta.MMSI) ?? num(body.UserID);
  if (n === null || !Number.isInteger(n) || n <= 0 || n > 999_999_999) return null;
  return String(n).padStart(9, '0');
}

const inRange = (n: number | null, min: number, max: number): number | null => (n !== null && n >= min && n < max ? n : null);

function dimensions(d: unknown): { lengthM: number | null; beamM: number | null } {
  if (!isRecord(d)) return { lengthM: null, beamM: null };
  const [a, b, c, e] = [num(d.A), num(d.B), num(d.C), num(d.D)];
  const length = a !== null && b !== null ? a + b : null;
  const beam = c !== null && e !== null ? c + e : null;
  return { lengthM: length !== null && length > 0 ? length : null, beamM: beam !== null && beam > 0 ? beam : null };
}

function etaText(e: unknown): string | null {
  if (!isRecord(e)) return null;
  const [mo, day, hour, min] = [num(e.Month), num(e.Day), num(e.Hour), num(e.Minute)];
  if (mo === null || day === null || mo < 1 || mo > 12 || day < 1 || day > 31) return null;
  const date = `${String(mo).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  if (hour === null || min === null || hour > 23 || min > 59) return date;
  return `${date} ${String(hour).padStart(2, '0')}:${String(min).padStart(2, '0')} UTC`;
}

function shipTypeOf(v: unknown): number | null {
  const n = num(v);
  return n !== null && Number.isInteger(n) && n >= 20 && n <= 99 ? n : null;
}

const POSITION_TYPES = ['PositionReport', 'StandardClassBPositionReport', 'ExtendedClassBPositionReport'] as const;

/**
 * Turn one AISstream message into a position or static-data update. Returns null for anything that does not
 * carry usable data (unsupported type, invalid MMSI, "not available" coordinates).
 */
export function parseAisMessage(raw: unknown, receivedAtMs: number): ParsedAis | null {
  if (!isRecord(raw)) return null;
  const type = str(raw.MessageType);
  const meta = isRecord(raw.Metadata) ? raw.Metadata : {};
  const message = isRecord(raw.Message) ? raw.Message : {};
  if (!type) return null;
  const body = isRecord(message[type]) ? (message[type] as Record<string, unknown>) : null;
  if (!body) return null;
  const mmsi = mmsiOf(meta, body);
  if (!mmsi) return null;

  if ((POSITION_TYPES as readonly string[]).includes(type)) {
    const lat = num(body.Latitude) ?? num(meta.latitude);
    const lon = num(body.Longitude) ?? num(meta.longitude);
    // AIS "not available" is lat 91 / lon 181; both fail the range check, as does Null Island.
    if (lat === null || lon === null || !pointOrNull(lon, lat)) return null;
    const message_ms = parseAisTime(meta.time_utc);
    const usable = message_ms !== null && message_ms <= receivedAtMs + 5 * 60_000;
    const rot = num(body.RateOfTurn);
    const status = num(body.NavigationalStatus);
    return {
      kind: 'position',
      mmsi,
      name: cleanText(body.Name) ?? cleanText(meta.ShipName),
      position: {
        lat,
        lon,
        sogKnots: inRange(num(body.Sog), 0, 102.3),
        cogDeg: inRange(num(body.Cog), 0, 360),
        headingDeg: inRange(num(body.TrueHeading), 0, 360),
        navStatus: status !== null && Number.isInteger(status) && status >= 0 && status <= 15 ? status : null,
        rateOfTurn: rot !== null && rot !== -128 ? rot : null,
        observedAtMs: usable ? (message_ms as number) : receivedAtMs,
        observedAtBasis: usable ? 'message' : 'receipt',
        receivedAtMs,
        messageType: type,
      },
    };
  }

  if (type === 'ShipStaticData') {
    const imo = num(body.ImoNumber);
    const draught = num(body.MaximumStaticDraught);
    return {
      kind: 'static',
      mmsi,
      patch: {
        name: cleanText(body.Name),
        callSign: cleanText(body.CallSign, 20),
        imo: imo !== null && imo > 0 ? String(Math.trunc(imo)) : null,
        shipType: shipTypeOf(body.Type),
        ...dimensions(body.Dimension),
        draughtM: draught !== null && draught > 0 ? draught : null,
        destination: cleanText(body.Destination, 60),
        etaText: etaText(body.Eta),
      },
    };
  }

  if (type === 'StaticDataReport') {
    const a = isRecord(body.ReportA) ? body.ReportA : {};
    const b = isRecord(body.ReportB) ? body.ReportB : {};
    return {
      kind: 'static',
      mmsi,
      patch: { name: cleanText(a.Name), callSign: cleanText(b.CallSign, 20), shipType: shipTypeOf(b.ShipType), ...dimensions(b.Dimension) },
    };
  }
  return null;
}

/* ───────────────────────── subscription areas ───────────────────────── */

const area = (b: BBox): number => (b[2] - b[0]) * (b[3] - b[1]);
const contains = (o: BBox, b: BBox): boolean => o[0] <= b[0] && o[1] <= b[1] && o[2] >= b[2] && o[3] >= b[3];
const union = (a: BBox, b: BBox): BBox => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];

/** Reduce a set of viewports to at most `max` boxes: drop contained boxes, then merge whichever pair grows least. */
export function mergeBoxes(input: readonly BBox[], max: number): BBox[] {
  let boxes: BBox[] = input.flatMap((b) => splitBbox(b));
  boxes = boxes.filter((b, i) => !boxes.some((o, j) => j !== i && contains(o, b) && (!contains(b, o) || j < i)));
  while (boxes.length > Math.max(1, max)) {
    let bi = 0;
    let bj = 1;
    let best = Infinity;
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const a = boxes[i] as BBox;
        const b = boxes[j] as BBox;
        const cost = area(union(a, b)) - area(a) - area(b);
        if (cost < best) {
          best = cost;
          bi = i;
          bj = j;
        }
      }
    }
    const merged = union(boxes[bi] as BBox, boxes[bj] as BBox);
    boxes = boxes.filter((_, k) => k !== bi && k !== bj);
    boxes.push(merged);
  }
  return boxes;
}

/* ───────────────────────── the WebSocket client ───────────────────────── */

/** The subset of the WHATWG WebSocket that the client uses (Node 22+ has it as a global). */
export interface WsLike {
  binaryType: string;
  readonly readyState: number;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code?: number; reason?: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface Timers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const realTimers: Timers = {
  set(fn, ms) {
    const h = setTimeout(fn, ms) as unknown as { unref?: () => void };
    h.unref?.();
    return h;
  },
  clear(h) {
    clearTimeout(h as ReturnType<typeof setTimeout>);
  },
};

function defaultSocket(url: string): WsLike {
  const Ctor = (globalThis as unknown as { WebSocket?: new (u: string) => WsLike }).WebSocket;
  if (!Ctor) throw new ConnectorError('unsupported', 'This runtime has no global WebSocket client (Node.js 22 or newer is required).', { sourceId: AIS_DEF.id });
  return new Ctor(url);
}

export type AisState = 'idle' | 'connecting' | 'open' | 'backoff' | 'auth_failed' | 'stopped';

export interface AisStatus {
  state: AisState;
  stateSince: string;
  connectedAt: string | null;
  lastMessageAt: string | null;
  nextRetryAt: string | null;
  /** When the connection was last known to be healthy no longer (null while it is open). Drives "down for N minutes". */
  downSince: string | null;
  lastError: string | null;
  messages: number;
  positions: number;
  statics: number;
  ignored: number;
  parseErrors: number;
  undecodable: number;
  reconnects: number;
  interests: number;
  subscribedBoxes: number;
  vessels: number;
}

export interface AisClientOptions {
  store: VesselStore;
  apiKey: () => string | undefined;
  now: () => number;
  random: () => number;
  log: Logger;
  secrets?: readonly string[];
  url?: string;
  createSocket?: (url: string) => WsLike;
  timers?: Timers;
  maxBoxes?: number;
  tickMs?: number;
  idleTimeoutMs?: number;
  idleCloseMs?: number;
  minSubscribeIntervalMs?: number;
  stableAfterMs?: number;
  authRetryMs?: number;
}

const MESSAGE_TYPES = ['PositionReport', 'StandardClassBPositionReport', 'ExtendedClassBPositionReport', 'ShipStaticData', 'StaticDataReport'];

/**
 * One long-lived, server-side connection to AISstream.
 *  - connects lazily, when a viewport is first wanted, and closes itself after a period with no viewers;
 *  - sends its subscription immediately after the socket opens (the provider drops sockets that stay silent),
 *    and at most one update per second afterwards;
 *  - reconnects with exponential back-off and full jitter; the back-off resets only after a stable connection;
 *  - treats a silent socket as dead and reconnects;
 *  - decodes text and binary frames; keeps the API key out of every log line and status field.
 */
export class AisStreamClient {
  private readonly opts: AisClientOptions;
  private readonly url: string;
  private readonly timers: Timers;
  private readonly maxBoxes: number;
  private readonly tickMs: number;
  private readonly idleTimeoutMs: number;
  private readonly idleCloseMs: number;
  private readonly minSubscribeMs: number;
  private readonly stableAfterMs: number;
  private readonly authRetryMs: number;
  private readonly decoder = new TextDecoder();
  private readonly interests = new Map<string, { bbox: BBox; expiresAtMs: number }>();
  private readonly stats = { messages: 0, positions: 0, statics: 0, ignored: 0, parseErrors: 0, undecodable: 0, reconnects: 0 };
  private ws: WsLike | null = null;
  private state: AisState = 'idle';
  private stateSinceMs: number;
  private attempt = 0;
  private openedAtMs = 0;
  private lastSubscribeAtMs = 0;
  private subscribedKey = '';
  private lastMessageAtMs = 0;
  private nextRetryAtMs = 0;
  private downSinceMs = 0;
  private lastInterestAtMs = 0;
  private lastError: string | null = null;
  private reconnectTimer: unknown = null;
  private subscribeTimer: unknown = null;
  private tickTimer: unknown = null;

  constructor(opts: AisClientOptions) {
    this.opts = opts;
    this.url = opts.url ?? AISSTREAM_URL;
    this.timers = opts.timers ?? realTimers;
    this.maxBoxes = opts.maxBoxes ?? 6;
    this.tickMs = opts.tickMs ?? 10_000;
    this.idleTimeoutMs = opts.idleTimeoutMs ?? 90_000;
    this.idleCloseMs = opts.idleCloseMs ?? 120_000;
    this.minSubscribeMs = opts.minSubscribeIntervalMs ?? 1000;
    this.stableAfterMs = opts.stableAfterMs ?? 30_000;
    this.authRetryMs = opts.authRetryMs ?? 15 * 60_000;
    this.stateSinceMs = opts.now();
  }

  /** Register interest in an area. Connects if needed; widens the subscription if the area is new. */
  want(bbox: BBox, ttlMs = 90_000): void {
    const now = this.opts.now();
    this.interests.set(bboxKey(bbox), { bbox, expiresAtMs: now + ttlMs });
    this.lastInterestAtMs = now;
    if (this.state === 'idle') this.connect();
    if (this.state !== 'stopped') this.ensureTick();
    if (this.state === 'open') this.scheduleSubscribe();
  }

  status(): AisStatus {
    const at = (ms: number): string => new Date(ms).toISOString();
    return {
      state: this.state,
      stateSince: at(this.stateSinceMs),
      connectedAt: this.state === 'open' ? at(this.openedAtMs) : null,
      lastMessageAt: this.lastMessageAtMs > 0 ? at(this.lastMessageAtMs) : null,
      nextRetryAt: (this.state === 'backoff' || this.state === 'auth_failed') && this.nextRetryAtMs > 0 ? at(this.nextRetryAtMs) : null,
      downSince: this.downSinceMs > 0 ? at(this.downSinceMs) : null,
      lastError: this.lastError,
      messages: this.stats.messages,
      positions: this.stats.positions,
      statics: this.stats.statics,
      ignored: this.stats.ignored,
      parseErrors: this.stats.parseErrors,
      undecodable: this.stats.undecodable,
      reconnects: this.stats.reconnects,
      interests: this.interests.size,
      subscribedBoxes: this.subscribedKey ? this.subscribedKey.split('|').length : 0,
      vessels: this.opts.store.size,
    };
  }

  /** Shut down for good (process exit, tests). `want()` will not reconnect afterwards. */
  stop(): void {
    this.clearTimer('reconnectTimer');
    this.clearTimer('subscribeTimer');
    this.clearTimer('tickTimer');
    this.closeSocket('stopped');
    this.interests.clear();
    this.setState('stopped');
  }

  /* ---- internals ---- */

  private clean(text: string): string {
    const key = this.opts.apiKey();
    return redactText(text, key ? [...(this.opts.secrets ?? []), key] : (this.opts.secrets ?? []));
  }

  private setState(state: AisState): void {
    if (this.state === state) return;
    this.state = state;
    this.stateSinceMs = this.opts.now();
    this.opts.log.info('aisstream state', { state });
  }

  private clearTimer(name: 'reconnectTimer' | 'subscribeTimer' | 'tickTimer'): void {
    const h = this[name];
    if (h !== null) this.timers.clear(h);
    this[name] = null;
  }

  private expireInterests(): void {
    const now = this.opts.now();
    for (const [k, v] of this.interests) if (v.expiresAtMs <= now) this.interests.delete(k);
  }

  private unionBoxes(): BBox[] {
    return mergeBoxes([...this.interests.values()].map((i) => i.bbox), this.maxBoxes);
  }

  private ensureTick(): void {
    if (this.tickTimer !== null || this.state === 'stopped') return;
    this.tickTimer = this.timers.set(() => this.tick(), this.tickMs);
  }

  private connect(): void {
    const key = this.opts.apiKey();
    if (!key) {
      this.lastError = 'AISSTREAM_API_KEY is not set.';
      this.setState('idle');
      return;
    }
    // The first attempt starts the "down" clock; a successful open stops it. Repeated failed attempts keep it running
    // (the state flips between connecting and backoff, so the state's own timestamp cannot measure an outage).
    if (this.downSinceMs === 0) this.downSinceMs = this.opts.now();
    let ws: WsLike;
    try {
      ws = (this.opts.createSocket ?? defaultSocket)(this.url);
    } catch (e) {
      this.lastError = this.clean(e instanceof Error ? e.message : 'could not create the WebSocket');
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    this.setState('connecting');
    try {
      ws.binaryType = 'arraybuffer';
    } catch {
      /* some implementations do not allow changing it; text and ArrayBuffer frames are both handled */
    }
    ws.onopen = () => this.onOpen(ws);
    ws.onmessage = (ev) => this.onMessage(ws, ev.data);
    ws.onerror = () => {
      if (this.ws === ws) this.lastError = 'The WebSocket reported an error.';
    };
    ws.onclose = (ev) => this.onClose(ws, ev.code);
  }

  private onOpen(ws: WsLike): void {
    if (this.ws !== ws) return;
    const now = this.opts.now();
    this.openedAtMs = now;
    this.lastMessageAtMs = now;
    this.downSinceMs = 0;
    this.setState('open');
    this.expireInterests();
    if (this.unionBoxes().length === 0) {
      this.closeSocket('no viewers');
      this.setState('idle');
      return;
    }
    this.sendSubscription();
  }

  private sendSubscription(): void {
    const key = this.opts.apiKey();
    if (!this.ws || this.state !== 'open' || !key) return;
    const boxes = this.unionBoxes();
    if (boxes.length === 0) return;
    const payload = {
      APIKey: key,
      BoundingBoxes: boxes.map((b) => [[b[1], b[0]], [b[3], b[2]]]),
      FilterMessageTypes: MESSAGE_TYPES,
    };
    try {
      this.ws.send(JSON.stringify(payload));
      this.lastSubscribeAtMs = this.opts.now();
      this.subscribedKey = boxes.map(bboxKey).join('|');
    } catch (e) {
      this.lastError = this.clean(e instanceof Error ? e.message : 'could not send the subscription');
    }
  }

  private scheduleSubscribe(): void {
    const boxes = this.unionBoxes();
    if (boxes.length === 0 || boxes.map(bboxKey).join('|') === this.subscribedKey) return;
    const wait = Math.max(0, this.lastSubscribeAtMs + this.minSubscribeMs - this.opts.now());
    if (wait === 0) {
      this.sendSubscription();
      return;
    }
    if (this.subscribeTimer !== null) return;
    this.subscribeTimer = this.timers.set(() => {
      this.subscribeTimer = null;
      this.sendSubscription();
    }, wait);
  }

  private onMessage(ws: WsLike, data: unknown): void {
    if (this.ws !== ws) return;
    const now = this.opts.now();
    this.lastMessageAtMs = now;
    let text: string | null = null;
    if (typeof data === 'string') text = data;
    else if (data instanceof ArrayBuffer) text = this.decoder.decode(data);
    else if (ArrayBuffer.isView(data)) text = this.decoder.decode(new Uint8Array(data.buffer as ArrayBuffer, data.byteOffset, data.byteLength));
    if (text === null) {
      this.stats.undecodable++;
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      this.stats.parseErrors++;
      return;
    }
    this.stats.messages++;
    if (isRecord(parsed) && typeof parsed.error === 'string') {
      this.onProviderError(parsed.error);
      return;
    }
    this.lastError = null; // a readable, non-error message means the stream works again
    const msg = parseAisMessage(parsed, now);
    if (!msg) {
      this.stats.ignored++;
      return;
    }
    const store = this.opts.store;
    if (msg.kind === 'position') {
      if (store.upsertPosition(msg.mmsi, msg.position)) this.stats.positions++;
      if (msg.name) store.upsertStatic(msg.mmsi, { name: msg.name }, now);
    } else {
      store.upsertStatic(msg.mmsi, msg.patch, now);
      this.stats.statics++;
    }
    if (this.state === 'auth_failed') this.setState('open');
    this.attemptResetIfStable();
  }

  private attemptResetIfStable(): void {
    if (this.openedAtMs > 0 && this.opts.now() - this.openedAtMs >= this.stableAfterMs) this.attempt = 0;
  }

  private onProviderError(message: string): void {
    this.lastError = this.clean(message).slice(0, 200);
    if (/api\s*key|apikey|unauthori|forbidden|not valid|invalid/i.test(message)) this.setState('auth_failed');
  }

  private onClose(ws: WsLike, code: number | undefined): void {
    if (this.ws !== ws) return;
    this.ws = null;
    this.attemptResetIfStable();
    this.openedAtMs = 0;
    if (this.downSinceMs === 0) this.downSinceMs = this.opts.now();
    if (this.state === 'auth_failed') {
      this.scheduleReconnect(this.authRetryMs);
      return;
    }
    this.lastError = this.lastError ?? `The connection closed (code ${code ?? 'unknown'}).`;
    this.scheduleReconnect();
  }

  private scheduleReconnect(fixedDelayMs?: number): void {
    const now = this.opts.now();
    const delay = fixedDelayMs ?? Math.max(500, Math.floor(this.opts.random() * Math.min(60_000, 1000 * 2 ** this.attempt)));
    this.attempt++;
    this.stats.reconnects++;
    this.nextRetryAtMs = now + delay;
    if (this.state !== 'auth_failed') this.setState('backoff');
    this.clearTimer('reconnectTimer');
    this.reconnectTimer = this.timers.set(() => {
      this.reconnectTimer = null;
      this.expireInterests();
      if (this.interests.size === 0) {
        this.setState('idle');
        return;
      }
      this.connect();
    }, delay);
  }

  private closeSocket(reason: string): void {
    const ws = this.ws;
    this.ws = null;
    this.subscribedKey = '';
    this.clearTimer('subscribeTimer');
    if (!ws) return;
    ws.onopen = null;
    ws.onmessage = null;
    ws.onerror = null;
    ws.onclose = null;
    try {
      ws.close(1000, reason);
    } catch {
      /* already closed */
    }
  }

  private tick(): void {
    this.tickTimer = null;
    const now = this.opts.now();
    this.expireInterests();
    this.opts.store.prune(now);
    if (this.interests.size === 0 && now - this.lastInterestAtMs >= this.idleCloseMs) {
      if (this.state !== 'idle' && this.state !== 'stopped') {
        this.clearTimer('reconnectTimer');
        this.closeSocket('no viewers');
        this.setState('idle');
      }
      return; // nobody is looking: stop ticking until the next want()
    }
    if (this.state === 'open') {
      if (now - Math.max(this.lastMessageAtMs, this.openedAtMs) > this.idleTimeoutMs) {
        this.lastError = `No messages for ${Math.round(this.idleTimeoutMs / 1000)} s; reconnecting.`;
        this.closeSocket('silent');
        this.openedAtMs = 0;
        if (this.downSinceMs === 0) this.downSinceMs = now;
        this.scheduleReconnect();
      } else {
        this.scheduleSubscribe();
      }
    }
    this.ensureTick();
  }
}

/* ───────────────────────── the connector ───────────────────────── */

function vesselRecord(v: VesselState, fetchedAt: string, nowMs: number): WtRecord<VesselMeta> | null {
  const p = v.position;
  if (!p) return null;
  const geometry = pointOrNull(p.lon, p.lat);
  if (!geometry) return null;
  const s = v.static;
  const meta: VesselMeta = {
    mmsi: v.mmsi,
    name: s?.name ?? null,
    callSign: s?.callSign ?? null,
    imo: s?.imo ?? null,
    shipType: s?.shipType ?? null,
    shipTypeLabel: shipTypeLabel(s?.shipType ?? null),
    navStatus: p.navStatus,
    navStatusLabel: navStatusLabel(p.navStatus),
    sogKnots: p.sogKnots,
    cogDeg: p.cogDeg,
    headingDeg: p.headingDeg,
    rateOfTurn: p.rateOfTurn,
    lengthM: s?.lengthM ?? null,
    beamM: s?.beamM ?? null,
    draughtM: s?.draughtM ?? null,
    destination: s?.destination ?? null,
    etaText: s?.etaText ?? null,
    messageType: p.messageType,
    positionAgeSec: Math.max(0, Math.round((nowMs - p.observedAtMs) / 1000)),
  };
  return makeRecord<VesselMeta>(AIS_DEF, fetchedAt, {
    nativeId: v.mmsi,
    title: meta.name ?? `MMSI ${v.mmsi}`,
    summary: [meta.shipTypeLabel, meta.navStatusLabel].filter((x): x is string => x !== null).join(' · ') || null,
    geometry,
    locationBasis: 'exact',
    observedAt: new Date(p.observedAtMs).toISOString(),
    meta,
    transformations: [
      'Ship type and navigation status labels come from the ITU-R M.1371 code tables.',
      'Speed, course and heading values that AIS marks "not available" are shown as missing.',
      ...(p.observedAtBasis === 'receipt' ? ['The AIS message carried no usable time, so the time WORLDTRACE received it is used as the observation time.'] : []),
    ],
  });
}

export interface AisConnectorOptions {
  store?: VesselStore;
  client?: AisStreamClient;
  createSocket?: (url: string) => WsLike;
  url?: string;
  timers?: Timers;
}

export interface AisConnector extends Connector {
  readonly store: VesselStore;
  getClient(): AisStreamClient | null;
}

export function createAisStreamConnector(opts: AisConnectorOptions = {}): AisConnector {
  const store = opts.store ?? new VesselStore();
  let client: AisStreamClient | null = opts.client ?? null;
  const ensure = (ctx: ConnectorContext): AisStreamClient => {
    client ??= new AisStreamClient({
      store,
      apiKey: () => ctx.env.get('AISSTREAM_API_KEY'),
      now: ctx.now,
      random: ctx.random,
      log: ctx.log.child({ source: AIS_DEF.id }),
      secrets: ctx.secrets,
      ...(opts.createSocket ? { createSocket: opts.createSocket } : {}),
      ...(opts.url ? { url: opts.url } : {}),
      ...(opts.timers ? { timers: opts.timers } : {}),
    });
    return client;
  };

  return {
    def: AIS_DEF,
    bboxMode: 'native',
    store,
    getClient: () => client,
    async fetch(ctx, q) {
      if (!q.bbox) {
        throw new ConnectorError('invalid_request', 'The vessel layer needs a map area (bbox).', { sourceId: AIS_DEF.id, hint: 'bbox=west,south,east,north' });
      }
      const c = ensure(ctx);
      c.want(q.bbox);
      const st = c.status();
      if (st.state === 'auth_failed') {
        throw new ConnectorError('auth', 'AISstream rejected the API key.', { sourceId: AIS_DEF.id, hint: 'Check AISSTREAM_API_KEY.', docsUrl: AIS_DEF.documentationUrl });
      }
      const nowMs = ctx.now();
      const { vessels, totalInArea } = store.query(q.bbox, nowMs, Math.max(1, q.limit));
      const fetchedAt = iso(ctx);
      const records: WtRecord[] = [];
      for (const v of vessels) {
        const r = vesselRecord(v, fetchedAt, nowMs);
        if (r) records.push(r);
      }
      const notes: string[] = [];
      const downFor = st.downSince ? nowMs - Date.parse(st.downSince) : 0;
      if (st.state !== 'open') {
        if (records.length === 0 && (st.state === 'backoff' || st.state === 'connecting') && downFor > 5 * 60_000) {
          throw new ConnectorError('unavailable', `The AISstream connection has been down for ${Math.round(downFor / 60_000)} min${st.lastError ? ` (${st.lastError})` : ''}.`, {
            sourceId: AIS_DEF.id,
          });
        }
        notes.push(`The AISstream connection is ${st.state}${st.lastError ? ` (${st.lastError})` : ''}. Vessels shown are the last positions received.`);
      }
      if (totalInArea > records.length) notes.push(`Showing the ${records.length} most recently reported of ${totalInArea} vessels in this area. Zoom in to see more.`);
      notes.push(`Stream: ${st.messages} messages received, ${st.vessels} vessels tracked in memory.`);
      const warming = records.length === 0;
      return {
        records,
        providerTimestamp: st.lastMessageAt,
        skipped: 0,
        notes,
        ...(warming ? { message: st.state === 'open' ? 'Subscribed; vessels appear as AIS reports arrive.' : `AISstream connection is ${st.state}; vessels appear once reports arrive.`, emptyReason: 'no_results' as const } : {}),
      };
    },
  };
}
