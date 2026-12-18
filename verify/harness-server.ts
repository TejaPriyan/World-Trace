/**
 * SANDBOX VERIFICATION RIG: the test server.
 *
 * It mounts the REAL Next.js route modules (src/app/api/**\/route.ts) on a plain Node HTTP server, over a REAL app
 * (createApp: the cache, the runner, the health store, the record index, the SSE handler, the camera-stream checker,
 * the SSRF-safe fetcher). Only two things are replaced:
 *   - what each connector FETCHES: it returns clearly SYNTHETIC records (verify/synthetic.ts) instead of calling a
 *     provider, because the sandbox cannot reach providers. The connectors' definitions are the real ones.
 *   - the network under the safe fetcher: fake DNS and a fake transport that serve synthetic HLS playlists. The
 *     fetcher's own URL checks, address checks and size limits run for real.
 * The security headers are taken from the real next.config.ts, so the browser enforces the shipped Content-Security-Policy.
 *
 *   node verify/dist/harness-server.mjs --port=8080 --keys=partial|none [--store=fake] [--soft=SECONDS] [--cluster]
 *
 * /harness/gate lets a test make one source slow (held) or down (failing) on request; see Gates in synthetic.ts.
 *
 * Nothing here calls a real data provider, and nothing it serves describes anything real.
 */
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import nextConfig from '../next.config.ts';
import { createLogger } from '@/core/log.ts';
import { createApp } from '@/server/app.ts';
import { createConnectors } from '@/server/connectors.ts';
import { createSafeFetcher } from '@/server/safe-fetch.ts';
import type { Transport } from '@/server/safe-fetch.ts';
import type { RecordStore, StoreStatus } from '@/server/store.ts';
import type { WtRecord } from '@/core/types.ts';
import { createGates, harnessOptions, syntheticConnectors, syntheticStoredQuake } from './synthetic.ts';

import * as cameraOne from '@/app/api/cameras/[id]/route.ts';
import * as cameraStream from '@/app/api/cameras/[id]/stream/route.ts';
import * as cameras from '@/app/api/cameras/route.ts';
import * as cyber from '@/app/api/cyber/route.ts';
import * as earthquakes from '@/app/api/earthquakes/route.ts';
import * as economy from '@/app/api/economy/route.ts';
import * as events from '@/app/api/events/route.ts';
import * as fires from '@/app/api/fires/route.ts';
import * as flights from '@/app/api/flights/route.ts';
import * as health from '@/app/api/health/route.ts';
import * as infrastructure from '@/app/api/infrastructure/route.ts';
import * as news from '@/app/api/news/route.ts';
import * as outbreaks from '@/app/api/outbreaks/route.ts';
import * as record from '@/app/api/records/[id]/route.ts';
import * as search from '@/app/api/search/route.ts';
import * as sources from '@/app/api/sources/route.ts';
import * as stream from '@/app/api/stream/route.ts';
import * as vessels from '@/app/api/vessels/route.ts';
import * as weather from '@/app/api/weather/route.ts';

const args = new Map(process.argv.slice(2).map((a) => a.replace(/^--/, '').split('=') as [string, string]));
const PORT = Number(args.get('port') ?? 8080);
const KEYS = args.get('keys') ?? 'partial';
/** `--store=fake` gives the app a stand-in for the PostgreSQL store (see standInStore). Without it there is no store, as with no DATABASE_URL. */
const STORE = args.get('store') ?? 'none';
/** `--soft=1` sets how long a layer's answer waits for its slowest source (LAYER_SOFT_DEADLINE_SEC, whole seconds, 1 or more). Without it the shipped default applies. */
const SOFT = args.get('soft');
/** `--cluster` adds one synthetic natural event beside a synthetic quake, so the "Near each other" panel has a group to show (see harnessOptions in synthetic.ts). */
harnessOptions.cluster = args.has('cluster');
const DIST = path.dirname(fileURLToPath(import.meta.url));

/* ---- environment: made-up secrets, so a leak is recognisable ---- */
const SECRET_NAMES = ['WINDY_WEBCAMS_API_KEY', 'LTA_DATAMALL_ACCOUNT_KEY', '511NY_API_KEY', 'YOUTUBE_DATA_API_KEY', 'OPENSKY_CLIENT_ID', 'OPENSKY_CLIENT_SECRET', 'AISSTREAM_API_KEY']; // NASA_FIRMS_MAP_KEY is left unset on purpose, so one source needs setup
const sentinels: Record<string, string> = {};
if (KEYS !== 'none') for (const n of SECRET_NAMES) sentinels[n] = `SENTINEL_${n}_do-not-leak`;
const env: Record<string, string> = {
  ...sentinels,
  // Far above anything a test does, so the rate limiter does not interfere. (It is unit-tested separately.)
  API_RATE_BURST: '100000',
  API_RATE_PER_SEC: '10000',
  LOG_LEVEL: 'info',
};
if (SOFT) env.LAYER_SOFT_DEADLINE_SEC = SOFT;

/* ---- logging: captured, so the test can look for secrets and unexpected errors ---- */
const logLines: string[] = [];
const log = createLogger({ secrets: Object.values(sentinels), sink: (line) => void logLines.push(line) });

/* ---- the network under the safe fetcher: fake DNS and a fake transport ---- */
function livePlaylist(nowMs: number): string {
  const seg = 4;
  const count = 3;
  const lastEnd = nowMs - 2000;
  const first = lastEnd - count * seg * 1000;
  const lines = ['#EXTM3U', '#EXT-X-VERSION:3', `#EXT-X-TARGETDURATION:${seg}`, '#EXT-X-MEDIA-SEQUENCE:4120'];
  for (let i = 0; i < count; i++) lines.push(`#EXT-X-PROGRAM-DATE-TIME:${new Date(first + i * seg * 1000).toISOString()}`, `#EXTINF:${seg}.0,`, `seg${4120 + i}.ts`);
  return `${lines.join('\n')}\n`;
}
const VOD_PLAYLIST = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:4', '#EXT-X-PLAYLIST-TYPE:VOD', '#EXTINF:4.0,', 'a.ts', '#EXTINF:4.0,', 'b.ts', '#EXT-X-ENDLIST', ''].join('\n');

const transport: Transport = async (req) => {
  const p = req.url.pathname;
  const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
  if (p.startsWith('/hls/live')) return { status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl', 'access-control-allow-origin': '*' }, body: enc(livePlaylist(Date.now())) };
  if (p.startsWith('/hls/vod')) return { status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' }, body: enc(VOD_PLAYLIST) };
  if (p.startsWith('/hls/denied')) return { status: 403, headers: {}, body: enc('forbidden') };
  return { status: 404, headers: {}, body: enc('not found') };
};
const safeFetch = createSafeFetcher({
  resolve: async (host) => (host === 'harness.invalid' ? [{ address: '93.184.216.34', family: 4 }] : []),
  transport,
});

/* ---- the app: the real one, with synthetic connector output ---- */
const real = createConnectors();
const gates = createGates();

/**
 * A stand-in for the PostgreSQL store: a Map holding ONE synthetic quake "saved three hours ago", which no synthetic
 * provider call ever returns. It proves how the interface treats a stored copy, not how PostgreSQL behaves (that is
 * checked by verify/db-check.mjs against a throwaway database server).
 */
function standInStore(): RecordStore {
  const saved = new Map<string, WtRecord>();
  const usgs = real.connectors.find((c) => c.def.id === 'usgs-earthquakes');
  if (usgs) {
    const copy = syntheticStoredQuake(usgs.def, 3 * 3600_000);
    saved.set(copy.id, copy);
  }
  let queuedTotal = 0;
  return {
    enqueue(records) {
      queuedTotal += records.length;
    },
    async get(id) {
      return saved.get(id) ?? null;
    },
    async flush() {},
    status(): StoreStatus {
      return { kind: 'postgres', connected: true, categories: null, queued: 0, written: queuedTotal, skipped: 0, dropped: 0, rejected: 0, failedBatches: 0, lastWriteAt: null, lastError: null, lastPruneAt: null, pruned: 0, retentionDays: 30 };
    },
    async close() {},
  };
}

const app = createApp({ env, log, safeFetch, connectors: syntheticConnectors(real.connectors, gates), ...(STORE === 'fake' ? { store: standInStore() } : {}) });
(globalThis as unknown as Record<symbol, unknown>)[Symbol.for('worldtrace.app')] = app;

/* ---- routes ---- */
type Mod = { GET: (req: Request, ctx?: never) => Promise<Response> | Response };
const routes: { re: RegExp; mod: Mod; param?: string }[] = [
  { re: /^\/api\/health$/, mod: health as Mod },
  { re: /^\/api\/sources$/, mod: sources as Mod },
  { re: /^\/api\/search$/, mod: search as Mod },
  { re: /^\/api\/stream$/, mod: stream as Mod },
  { re: /^\/api\/cameras$/, mod: cameras as Mod },
  { re: /^\/api\/cameras\/([^/]+)\/stream$/, mod: cameraStream as unknown as Mod, param: 'id' },
  { re: /^\/api\/cameras\/([^/]+)$/, mod: cameraOne as unknown as Mod, param: 'id' },
  { re: /^\/api\/records\/([^/]+)$/, mod: record as unknown as Mod, param: 'id' },
  { re: /^\/api\/flights$/, mod: flights as Mod },
  { re: /^\/api\/vessels$/, mod: vessels as Mod },
  { re: /^\/api\/news$/, mod: news as Mod },
  { re: /^\/api\/events$/, mod: events as Mod },
  { re: /^\/api\/earthquakes$/, mod: earthquakes as Mod },
  { re: /^\/api\/fires$/, mod: fires as Mod },
  { re: /^\/api\/weather$/, mod: weather as Mod },
  { re: /^\/api\/infrastructure$/, mod: infrastructure as Mod },
  { re: /^\/api\/outbreaks$/, mod: outbreaks as Mod },
  { re: /^\/api\/cyber$/, mod: cyber as Mod },
  { re: /^\/api\/economy$/, mod: economy as Mod },
];

const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml' };

const requests: Record<string, number> = {};
const bump = (key: string): void => void (requests[key] = (requests[key] ?? 0) + 1);

/** The headers the real next.config.ts would send, so the browser enforces the shipped policy. */
async function securityHeaders(pathname: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const rule of (await nextConfig.headers?.()) ?? []) {
    const applies = rule.source === '/:path*' || (rule.source === '/api/:path*' && pathname.startsWith('/api/'));
    if (applies) for (const h of rule.headers) out[h.key.toLowerCase()] = h.value;
  }
  return out;
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? `127.0.0.1:${PORT}`}`);
  const pathname = url.pathname;
  const sec = await securityHeaders(pathname);
  const send = (status: number, headers: Record<string, string>, body: string | Uint8Array): void => {
    res.writeHead(status, { ...sec, 'cache-control': 'no-store', ...headers });
    res.end(body);
  };

  if (pathname === '/harness/info') {
    return send(200, { 'content-type': 'application/json' }, JSON.stringify({ keys: KEYS, store: STORE, sentinels: Object.values(sentinels), logs: logLines, requests, held: gates.held(), failing: gates.failing(), started: gates.started() }));
  }

  // Test control: ?hold=id,id  ?release=id  ?fail=id  ?recover=id  ?reset=1 (all optional). With none of them it only reports.
  if (pathname === '/harness/gate') {
    const ids = new Set(real.connectors.map((c) => c.def.id));
    const list = (name: string): string[] => (url.searchParams.get(name) ?? '').split(',').map((x) => x.trim()).filter(Boolean);
    const unknown = ['hold', 'release', 'fail', 'recover'].flatMap(list).filter((id) => !ids.has(id));
    const json = { 'content-type': 'application/json' };
    if (unknown.length > 0) return send(400, json, JSON.stringify({ error: `unknown source id(s): ${unknown.join(', ')}` }));
    if (url.searchParams.has('reset')) gates.reset();
    for (const id of list('hold')) gates.hold(id);
    for (const id of list('release')) gates.release(id);
    for (const id of list('fail')) gates.fail(id);
    for (const id of list('recover')) gates.recover(id);
    return send(200, json, JSON.stringify({ held: gates.held(), failing: gates.failing(), started: gates.started() }));
  }

  for (const r of routes) {
    const m = r.re.exec(pathname);
    if (!m) continue;
    bump(pathname.replace(/\/[^/]*%3A[^/]*/i, '/:id'));
    const ac = new AbortController();
    res.on('close', () => ac.abort());
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v);
    const request = new Request(url, { method: 'GET', headers, signal: ac.signal });
    const ctx = r.param ? { params: Promise.resolve({ [r.param]: decodeURIComponent(m[1] ?? '') }) } : undefined;
    const response = await (r.mod.GET as (req: Request, ctx?: unknown) => Promise<Response> | Response)(request, ctx);
    const h: Record<string, string> = { ...sec };
    response.headers.forEach((v, k) => (h[k] = v));
    res.writeHead(response.status, h);
    if (!response.body) return void res.end();
    const body = Readable.fromWeb(response.body as unknown as import('node:stream/web').ReadableStream);
    body.on('error', () => res.end());
    body.pipe(res);
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, { 'content-type': 'text/plain' }, 'method not allowed');
  const file = pathname === '/' ? 'index.html' : pathname.slice(1);
  if (file.includes('..') || file.includes('/')) return send(404, { 'content-type': 'text/plain' }, 'not found');
  try {
    const body = await readFile(path.join(DIST, file));
    return send(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream' }, body);
  } catch {
    return send(404, { 'content-type': 'text/plain' }, 'not found');
  }
}

createServer((req, res) => {
  handle(req, res).catch((e) => {
    console.error('[harness] unhandled', e);
    if (!res.headersSent) res.writeHead(500);
    res.end();
  });
}).listen(PORT, '127.0.0.1', () => console.log(`READY ${PORT} keys=${KEYS}`));
