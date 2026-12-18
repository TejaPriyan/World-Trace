/**
 * SANDBOX VERIFICATION RIG: shared plumbing for the browser checks. It starts the three test servers (one with made-up
 * keys for some sources, one with no keys at all, one with made-up keys and a stand-in record store), launches headless Chromium, and gives each page the same
 * "outside world": every request that is not to the test server is answered here or refused, so nothing reaches the
 * internet and the test knows exactly what the interface tried to reach.
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

export const PORT_PARTIAL = 8080;
export const PORT_NONE = 8081;
/** The third server has a stand-in for the PostgreSQL store (see standInStore in harness-server.ts). */
export const PORT_STORE = 8082;
/** A scenario that makes a source slow or down starts a server of its own on this port (see `startServer` below), so nothing an earlier scenario cached can hide it. */
export const PORT_SLOW = 8083;

function startServer(port, keys, extra = []) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(here, 'dist', 'harness-server.mjs'), `--port=${port}`, `--keys=${keys}`, ...extra], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const timer = setTimeout(() => reject(new Error(`server on ${port} did not start: ${out}`)), 15000);
    child.stdout.on('data', (d) => {
      out += d;
      if (out.includes('READY')) {
        clearTimeout(timer);
        resolve(child);
      }
    });
    child.stderr.on('data', (d) => (out += d));
    child.on('exit', (code) => reject(new Error(`server on ${port} exited ${code}: ${out}`)));
  });
}

/** A synthetic still, so a refreshed snapshot visibly differs. */
export function snapshotSvg(name) {
  const t = new Date().toISOString().slice(11, 19);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360"><rect width="640" height="360" fill="#1d2630"/><path d="M0 250 L640 210 L640 360 L0 360Z" fill="#26313c"/><text x="24" y="40" font-family="sans-serif" font-size="22" fill="#9fb3c8">SYNTHETIC SNAPSHOT · ${name}</text><text x="24" y="70" font-family="sans-serif" font-size="16" fill="#6f8296">made by the test rig at ${t} UTC · not a real camera</text></svg>`;
}

const YOUTUBE_STAND_IN = '<!doctype html><meta charset="utf-8"><body style="margin:0;display:grid;place-items:center;height:100vh;background:#111;color:#9fb3c8;font:14px sans-serif">SYNTHETIC stand-in for the provider’s player</body>';

/** A tiny style with a background, fills and a labelled symbol layer, so the app's recolouring code has something to read. */
export const SYNTHETIC_STYLE = {
  version: 8,
  name: 'SYNTHETIC test style',
  glyphs: 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf',
  sources: {},
  layers: [
    { id: 'background', type: 'background', paint: { 'background-color': '#f2efe9' } },
    { id: 'place-label', type: 'symbol', source: 'none', layout: { 'text-font': ['Noto Sans Regular'], 'text-field': ['get', 'name'] }, paint: { 'text-color': '#333' } },
  ],
};

export async function withRig(fn) {
  const { chromium } = require('playwright');
  const servers = await Promise.all([startServer(PORT_PARTIAL, 'partial'), startServer(PORT_NONE, 'none'), startServer(PORT_STORE, 'partial', ['--store=fake'])]);
  const browser = await chromium.launch();
  try {
    return await fn({
      browser,
      /** One more test server, for a scenario that needs a server of its own. Stopped with the rest when the rig ends. */
      async startServer({ port, keys = 'partial', extra = [] }) {
        const child = await startServer(port, keys, extra);
        servers.push(child);
        return { base: `http://127.0.0.1:${port}`, stop: () => child.kill() };
      },
      base: `http://127.0.0.1:${PORT_PARTIAL}`,
      baseNone: `http://127.0.0.1:${PORT_NONE}`,
      baseStore: `http://127.0.0.1:${PORT_STORE}`,
      /** Open a page with the outside world wired up. `basemap`: 'unreachable' (default) or 'style'. */
      async openPage(context, { basemap = 'unreachable' } = {}) {
        const log = { console: [], pageErrors: [], blocked: [], failedRequests: [], requests: [] };
        await context.route(/^https?:\/\/(?!127\.0\.0\.1)/, async (route) => {
          const url = new URL(route.request().url());
          log.requests.push(url.href);
          if (url.host === 'snap.harness.test') return route.fulfill({ status: 200, contentType: 'image/svg+xml', headers: { 'cache-control': 'no-store' }, body: snapshotSvg(url.pathname.slice(1).replace('.svg', '')) });
          if (url.host === 'www.youtube-nocookie.com' || url.host === 'www.youtube.com') return route.fulfill({ status: 200, contentType: 'text/html', body: YOUTUBE_STAND_IN });
          if (url.host === 'tiles.openfreemap.org' && basemap === 'style') return route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(SYNTHETIC_STYLE) });
          log.blocked.push(url.href);
          return route.abort('blockedbyclient');
        });
        const page = await context.newPage();
        page.on('console', (m) => log.console.push({ type: m.type(), text: m.text(), url: m.location()?.url ?? '' }));
        page.on('pageerror', (e) => log.pageErrors.push(String(e?.stack ?? e)));
        page.on('requestfailed', (r) => log.failedRequests.push({ url: r.url(), why: r.failure()?.errorText ?? '' }));
        return { page, log };
      },
    });
  } finally {
    await browser.close();
    for (const s of servers) s.kill();
  }
}
