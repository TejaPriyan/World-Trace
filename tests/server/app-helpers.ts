/**
 * Shared helpers for the server-layer tests: an app on a fake clock, fake data sources whose behaviour a test can
 * change between requests, a one-line way to call a handler, and a reader for Server-Sent Events.
 * Every record these helpers build is SYNTHETIC.
 */
import type { Connector, ConnectorQuery, ParamDef } from '../../src/core/connector.ts';
import type { ConnectorError } from '../../src/core/errors.ts';
import type { Logger } from '../../src/core/log.ts';
import type { RecordInit } from '../../src/core/record.ts';
import type { SourceDefinition } from '../../src/core/registry.ts';
import type { ApiEnvelope, WtRecord } from '../../src/core/types.ts';
import type { AppContext, AppOptions } from '../../src/server/app.ts';
import type { Handler } from '../../src/server/http-util.ts';
import type { RecordStore, StoreStatus } from '../../src/server/store.ts';
import type { Clock } from '../helpers.ts';
import { silentLogger } from '../../src/core/log.ts';
import { makeRecord } from '../../src/core/record.ts';
import { createApp } from '../../src/server/app.ts';
import { NOW, TEST_DEF, fakeClock } from '../helpers.ts';

export const defFor = (id: string, over: Partial<SourceDefinition> = {}): SourceDefinition => ({ ...TEST_DEF, id, name: `Source ${id}`, ...over });

/** A point record for a fake source. */
export function pointRecord(def: SourceDefinition, nativeId: string, lon: number, lat: number, extra: Partial<RecordInit<Record<string, unknown>>> = {}): WtRecord {
  return makeRecord(def, NOW, {
    nativeId,
    title: `Thing ${nativeId}`,
    geometry: { type: 'Point', coordinates: [lon, lat] },
    observedAt: NOW,
    meta: {},
    ...extra,
  });
}

export interface FakeSource {
  connector: Connector;
  /** Every query the connector received, in order. */
  calls: ConnectorQuery[];
  /** Native ids asked of `lookup`. */
  lookups: string[];
  /** What the next fetch returns. Replace or edit between requests. */
  records: WtRecord[];
  /** While set, fetch throws this. */
  failure: ConnectorError | null;
  /** Extra fields of the connector's output (a message or notes). */
  output: { message?: string; notes?: string[] };
}

export interface FakeSourceOptions {
  bboxMode?: Connector['bboxMode'];
  params?: readonly ParamDef[];
  searchable?: boolean;
  lookup?: (nativeId: string) => WtRecord | null | Error;
  /** Makes the fake behave like a provider that applies the free-text query itself. */
  filterQ?: (record: WtRecord, q: string) => boolean;
}

export function fakeSource(def: SourceDefinition, records: WtRecord[] = [], opts: FakeSourceOptions = {}): FakeSource {
  const state: FakeSource = {
    connector: { def, bboxMode: 'none', async fetch() { return { records: [] }; } },
    calls: [],
    lookups: [],
    records,
    failure: null,
    output: {},
  };
  const lookup = opts.lookup;
  const filterQ = opts.filterQ;
  state.connector = {
    def,
    bboxMode: opts.bboxMode ?? 'none',
    ...(opts.params ? { params: opts.params } : {}),
    ...(opts.searchable ? { searchable: true } : {}),
    async fetch(_ctx, _q) {
      state.calls.push(_q);
      if (state.failure) throw state.failure;
      const q = _q.q;
      const records = filterQ && q ? state.records.filter((r) => filterQ(r, q)) : [...state.records];
      return { records, ...state.output };
    },
    ...(lookup
      ? {
          async lookup(_ctx: unknown, nativeId: string) {
            state.lookups.push(nativeId);
            const r = lookup(nativeId);
            if (r instanceof Error) throw r;
            return r;
          },
        }
      : {}),
  };
  return state;
}

export interface TestAppOptions {
  env?: Record<string, string | undefined>;
  safeFetch?: AppOptions['safeFetch'];
  log?: Logger;
  /**
   * The record store. Tests get NO store unless they pass one, even if the env names a DATABASE_URL: a test must
   * never open a real database connection by accident.
   */
  store?: RecordStore | null;
}

export function testApp(sources: readonly (FakeSource | Connector)[], opts: TestAppOptions = {}): { app: AppContext; clock: Clock } {
  const clock = fakeClock();
  const connectors = sources.map((s) => ('connector' in s ? s.connector : s));
  const app = createApp({
    env: opts.env ?? {},
    connectors,
    log: opts.log ?? silentLogger,
    now: clock.now,
    sleep: clock.sleep,
    random: () => 0.5,
    store: opts.store ?? null,
    ...(opts.safeFetch ? { safeFetch: opts.safeFetch } : {}),
  });
  return { app, clock };
}

/**
 * A stand-in for the PostgreSQL store: it keeps what it is given in a Map and records how it was used.
 * Every record it holds is SYNTHETIC; it proves how the server uses a store, not how PostgreSQL behaves.
 */
export interface FakeStore extends RecordStore {
  /** Records handed to `enqueue`, in order (one entry per call). */
  enqueued: WtRecord[][];
  /** Ids asked of `get`. */
  gets: string[];
  /** Copies "saved earlier": put one here to make `get` find it. */
  saved: Map<string, WtRecord>;
  /** While set, `enqueue` / `get` throw this (the real stores never do; the server must cope anyway). */
  throwOnEnqueue: Error | null;
  throwOnGet: Error | null;
}

export function fakeStore(status: Partial<StoreStatus> = {}): FakeStore {
  const store: FakeStore = {
    enqueued: [],
    gets: [],
    saved: new Map(),
    throwOnEnqueue: null,
    throwOnGet: null,
    enqueue(records) {
      store.enqueued.push([...records]);
      if (store.throwOnEnqueue) throw store.throwOnEnqueue;
    },
    async get(id) {
      store.gets.push(id);
      if (store.throwOnGet) throw store.throwOnGet;
      return store.saved.get(id) ?? null;
    },
    async flush() {},
    status: () => ({
      kind: 'postgres',
      connected: true,
      categories: null,
      queued: 0,
      written: 0,
      skipped: 0,
      dropped: 0,
      rejected: 0,
      failedBatches: 0,
      lastWriteAt: null,
      lastError: null,
      lastPruneAt: null,
      pruned: 0,
      retentionDays: 30,
      ...status,
    }),
    async close() {},
  };
  return store;
}

export interface Called<T> {
  res: Response;
  status: number;
  body: ApiEnvelope<T>;
  text: string;
}

export async function call<T = unknown>(
  handler: Handler,
  app: AppContext,
  path: string,
  init: { params?: Record<string, string>; headers?: Record<string, string>; signal?: AbortSignal } = {},
): Promise<Called<T>> {
  const req = new Request(`http://wt.test${path}`, { headers: init.headers ?? {}, ...(init.signal ? { signal: init.signal } : {}) });
  const res = await handler(req, app, init.params ? { params: init.params } : undefined);
  const text = await res.text();
  return { res, status: res.status, body: JSON.parse(text) as ApiEnvelope<T>, text };
}

/** The ids of a list response, in order. */
export const idsOf = (c: Called<WtRecord[]>): string[] => c.body.data.map((r) => r.id);

/* ───────────────────────── Server-Sent Events ───────────────────────── */

export interface SseEvent {
  event: string;
  data: unknown;
}

/** Reads an event-stream Response frame by frame. `next()` gives the next event, or null after a timeout or when the stream ends. */
export function sseReader(res: Response) {
  const body = res.body;
  if (!body) throw new Error('the response has no body');
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const comments: string[] = [];
  const queue: SseEvent[] = [];
  let buffer = '';
  let ended = false;
  let inflight: Promise<void> | null = null;

  const parse = (frame: string): void => {
    let event = 'message';
    const data: string[] = [];
    for (const line of frame.split('\n')) {
      if (line.startsWith(':')) comments.push(line);
      else if (line.startsWith('event: ')) event = line.slice(7);
      else if (line.startsWith('data: ')) data.push(line.slice(6));
    }
    if (data.length > 0) queue.push({ event, data: JSON.parse(data.join('\n')) });
  };
  const pump = (): Promise<void> => {
    inflight ??= reader.read().then(({ value, done }) => {
      inflight = null;
      if (done) {
        ended = true;
        return;
      }
      buffer += decoder.decode(value, { stream: true });
      let i = buffer.indexOf('\n\n');
      while (i >= 0) {
        parse(buffer.slice(0, i));
        buffer = buffer.slice(i + 2);
        i = buffer.indexOf('\n\n');
      }
    });
    return inflight;
  };

  return {
    comments,
    get ended(): boolean {
      return ended;
    },
    async next(timeoutMs = 3000): Promise<SseEvent | null> {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const ready = queue.shift();
        if (ready) return ready;
        if (ended) return null;
        const left = deadline - Date.now();
        if (left <= 0) return null;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<void>((r) => {
          timer = setTimeout(r, left);
        });
        await Promise.race([pump(), timeout]);
        clearTimeout(timer);
      }
    },
    /** The next event with this name (earlier ones are discarded). */
    async nextNamed(name: string, timeoutMs = 3000): Promise<SseEvent | null> {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const e = await this.next(Math.max(1, deadline - Date.now()));
        if (e === null || e.event === name) return e;
      }
    },
    async cancel(): Promise<void> {
      await reader.cancel().catch(() => {});
    },
  };
}

export const sleepMs = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Poll until `check()` is true, or fail after `timeoutMs`. */
export async function until(check: () => boolean, timeoutMs = 3000, what = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleepMs(5);
  }
}
