/**
 * Fakes for the live-update tests: a clock you move by hand, a server you script, and an event stream you drive.
 * Nothing here touches the network. Every record is SYNTHETIC.
 */
import type { ApiError, WtRecord } from '../../src/core/types.ts';
import type { AppState, AppStore } from '../../src/lib/app-store.ts';
import { createAppStore, initialState } from '../../src/lib/app-store.ts';
import type { LiveEnv, StreamHandle } from '../../src/lib/live.ts';
import { LAYER_IDS } from '../../src/lib/ui-layers.ts';
import type { LayerId } from '../../src/lib/ui-layers.ts';
import { NOW, NOW_MS } from './fixtures.ts';

export const settle = async (): Promise<void> => {
  for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
};

export class FakeClock {
  nowMs = NOW_MS;
  private seq = 0;
  private timers = new Map<number, { at: number; fn: () => void }>();
  readonly now = (): number => this.nowMs;
  readonly setTimeout = (fn: () => void, ms: number): number => {
    const id = ++this.seq;
    this.timers.set(id, { at: this.nowMs + ms, fn });
    return id;
  };
  readonly clearTimeout = (h: unknown): void => {
    this.timers.delete(h as number);
  };
  get pending(): number {
    return this.timers.size;
  }
  /** Move time forward, running due timers in order and letting promises settle between them. */
  async advance(ms: number): Promise<void> {
    const end = this.nowMs + ms;
    for (;;) {
      await settle();
      let nextId = -1;
      let nextAt = Infinity;
      for (const [id, t] of this.timers) {
        if (t.at <= end && t.at < nextAt) {
          nextId = id;
          nextAt = t.at;
        }
      }
      if (nextId < 0) break;
      const t = this.timers.get(nextId);
      this.timers.delete(nextId);
      if (!t) break;
      this.nowMs = Math.max(this.nowMs, t.at);
      t.fn();
    }
    this.nowMs = end;
    await settle();
  }
}

export interface Reply {
  status?: number;
  body: unknown;
}
export type Script = (path: string) => Reply | 'network-error' | Promise<Reply | 'network-error'>;

export class FakeServer {
  readonly calls: string[] = [];
  script: Script = () => ({ body: listBody([]) });
  readonly fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    this.calls.push(input);
    const r = await this.script(input);
    if (init?.signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    if (r === 'network-error') throw new TypeError('fetch failed');
    return new Response(JSON.stringify(r.body), { status: r.status ?? 200, headers: { 'content-type': 'application/json' } });
  };
  callsTo(layer: string): string[] {
    return this.calls.filter((c) => c.startsWith(`/api/${layer}?`) || c === `/api/${layer}`);
  }
  param(path: string, name: string): string | null {
    return new URL(`http://x${path}`).searchParams.get(name);
  }
}

export function listBody(records: WtRecord[], over: { ok?: boolean; errors?: ApiError[]; truncated?: boolean; emptyReason?: string } = {}): unknown {
  const meta: Record<string, unknown> = { count: records.length, limit: 100, truncated: over.truncated ?? false, generatedAt: NOW, query: {}, sources: [] };
  if (over.emptyReason) meta.emptyReason = over.emptyReason;
  return { ok: over.ok ?? true, data: records, meta, errors: over.errors ?? [] };
}

export class FakeStream implements StreamHandle {
  readyState = 0;
  closed = false;
  readonly url: string;
  private listeners = new Map<string, ((e: { data?: unknown }) => void)[]>();
  constructor(url: string) {
    this.url = url;
  }
  addEventListener(type: string, cb: (e: { data?: unknown }) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), cb]);
  }
  close(): void {
    this.closed = true;
    this.readyState = 2;
  }
  emit(type: string, data?: unknown): void {
    if (this.closed) return;
    for (const cb of this.listeners.get(type) ?? []) cb({ data: data === undefined ? undefined : JSON.stringify(data) });
  }
  hello(layers: string[]): void {
    this.readyState = 1;
    this.emit('hello', { protocol: 1, serverTime: NOW, layers: layers.map((name) => ({ name, everySec: 60 })), maxSeconds: 900, note: 'synthetic' });
  }
}

export interface Rig {
  clock: FakeClock;
  server: FakeServer;
  store: AppStore;
  streams: FakeStream[];
  hidden: { value: boolean };
  fireVisibility(): void;
  env: LiveEnv;
}

export function rig(opts: { streams?: boolean; only?: LayerId[]; mutate?: (s: AppState) => Partial<AppState> } = {}): Rig {
  const clock = new FakeClock();
  const server = new FakeServer();
  const streams: FakeStream[] = [];
  const hidden = { value: false };
  const visibility = new Set<() => void>();
  const base = initialState();
  const enabled = Object.fromEntries(LAYER_IDS.map((id) => [id, opts.only ? opts.only.includes(id) : false])) as AppState['enabled'];
  const store = createAppStore({ ...base, enabled, ...(opts.mutate ? opts.mutate(base) : {}) });
  const env: LiveEnv = {
    fetch: server.fetch,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    openStream: opts.streams
      ? (url) => {
          const s = new FakeStream(url);
          streams.push(s);
          return s;
        }
      : null,
    isHidden: () => hidden.value,
    onVisibilityChange: (cb) => {
      visibility.add(cb);
      return () => visibility.delete(cb);
    },
    random: () => 0.5,
  };
  return { clock, server, store, streams, hidden, env, fireVisibility: () => visibility.forEach((cb) => cb()) };
}

export const view = (bbox: [number, number, number, number], zoom: number): NonNullable<AppState['view']> => ({
  center: [(bbox[0] + bbox[2]) / 2, (bbox[1] + bbox[3]) / 2],
  zoom,
  bbox,
  bearing: 0,
  pitch: 0,
});
