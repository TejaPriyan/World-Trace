import type { Connector, ConnectorQuery } from '../src/core/connector.ts';
import type { FetchLike } from '../src/core/http.ts';
import type { SourceDefinition } from '../src/core/registry.ts';
import type { Runtime, RuntimeOptions } from '../src/core/runtime.ts';
import type { WtRecord } from '../src/core/types.ts';
import { silentLogger } from '../src/core/log.ts';
import { makeRecord } from '../src/core/record.ts';
import { createRuntime } from '../src/core/runtime.ts';

/** A fixed "now" so every time-dependent assertion is deterministic. */
export const NOW = '2026-10-29T12:00:00.000Z';
export const NOW_MS = Date.parse(NOW);

export interface MockCall {
  url: string;
  init: RequestInit | undefined;
}
export type MockResult = Response | Error;

/** A scripted fetch. The handler runs once per call and decides the response (or the failure). */
export function mockFetch(handler: (call: MockCall, n: number) => MockResult | Promise<MockResult>): {
  fetch: FetchLike;
  calls: MockCall[];
} {
  const calls: MockCall[] = [];
  const fetch: FetchLike = async (input, init) => {
    const call: MockCall = { url: input, init };
    calls.push(call);
    const r = await handler(call, calls.length);
    if (r instanceof Error) throw r;
    return r;
  };
  return { fetch, calls };
}

export function json(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' }, ...init });
}

export function text(body: string, init: ResponseInit = {}): Response {
  return new Response(body, { status: 200, headers: { 'content-type': 'text/plain' }, ...init });
}

export function headersOf(call: MockCall | undefined): Record<string, string> {
  return (call?.init?.headers ?? {}) as Record<string, string>;
}

/** A clock whose sleep() advances time instead of waiting. */
export function fakeClock(startIso: string = NOW) {
  let t = Date.parse(startIso);
  return {
    now: (): number => t,
    advance(ms: number): void {
      t += ms;
    },
    sleep: async (ms: number): Promise<void> => {
      t += ms;
    },
  };
}
export type Clock = ReturnType<typeof fakeClock>;

export function deferred<T = void>(): { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void } {
  let resolve: (v: T) => void = () => {};
  let reject: (e: unknown) => void = () => {};
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export const TEST_DEF: SourceDefinition = {
  id: 'test-source',
  name: 'Test source',
  category: 'earthquake',
  baseUrl: 'https://provider.test/api',
  documentationUrl: 'https://provider.test/docs',
  authType: 'none',
  requiredEnvVars: [],
  dataMode: 'near_realtime',
  coverage: 'test fixture',
  expectedUpdateInterval: 'n/a',
  licence: 'test licence',
  commercialUse: 'unknown',
  enabled: true,
  trust: 'provider_reported',
  freshness: { basis: 'feed', policy: { liveWithinSec: 60, staleAfterSec: 600, expireAfterSec: 3600 } },
  ttlSec: 60,
  staleIfErrorSec: 600,
  minIntervalMs: 0,
  verification: { level: 'unverified', checkedOn: '2026-10-29', detail: 'test fixture' },
};

export function testConnector(over: {
  def?: Partial<SourceDefinition>;
  bboxMode?: Connector['bboxMode'];
  fetch: Connector['fetch'];
}): Connector {
  return { def: { ...TEST_DEF, ...over.def }, bboxMode: over.bboxMode ?? 'none', fetch: over.fetch };
}

export function testRecord(nativeId: string, observedAt: string | null = null): WtRecord {
  return makeRecord(TEST_DEF, NOW, { nativeId, title: `Record ${nativeId}`, observedAt, meta: {} });
}

export function query(partial: Partial<ConnectorQuery> = {}): ConnectorQuery {
  return { bbox: null, limit: 100, q: null, params: {}, ...partial };
}

export function testRuntime(
  opts: { env?: Record<string, string | undefined>; fetch?: FetchLike; connectors?: readonly Connector[]; startIso?: string } = {},
): { rt: Runtime; clock: Clock } {
  const clock = fakeClock(opts.startIso ?? NOW);
  const ro: RuntimeOptions = {
    env: opts.env ?? {},
    log: silentLogger,
    now: clock.now,
    sleep: clock.sleep,
    random: () => 0.5,
  };
  if (opts.fetch) ro.fetch = opts.fetch;
  if (opts.connectors) ro.connectors = opts.connectors;
  return { rt: createRuntime(ro), clock };
}
