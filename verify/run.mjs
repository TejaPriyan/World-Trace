/**
 * SANDBOX VERIFICATION RIG: scripted browser checks.
 *
 * Drives the REAL interface code (bundled with stand-ins for maplibre-gl, hls.js, dash.js and lucide-react) in headless
 * Chromium, against the REAL server routes fed with clearly SYNTHETIC records. It checks behaviour of WORLDTRACE's own
 * code: what is shown, what is requested, what is labelled how. It says nothing about any provider, and it is not a
 * substitute for running the real build and the real map library on a real machine.
 *
 *   node verify/build.mjs && node verify/run.mjs [--only=A,B,...] [--shots=DIR] [--verbose]
 *
 * Exit code 1 if any check failed.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { PORT_SLOW, withRig } from './rig.mjs';

/** Scenario O runs a test server of its own (with `--cluster`) on this port. */
const PORT_CLUSTER = 8084;

const args = new Map(process.argv.slice(2).map((a) => a.replace(/^--/, '').split('=')));
const only = args.get('only') ? new Set(args.get('only').split(',')) : null;
const shotDir = args.get('shots') ?? null;
const verbose = args.has('verbose');
if (shotDir) mkdirSync(shotDir, { recursive: true });

/* ------------------------------------------------------------------ */
/* Reporting                                                           */
/* ------------------------------------------------------------------ */

const results = [];
let scenario = '';
function check(name, ok, detail = '') {
  results.push({ scenario, name, ok: Boolean(ok), detail: String(detail ?? '') });
  if (!ok || verbose) console.log(`${ok ? '  ok  ' : ' FAIL '} [${scenario}] ${name}${detail !== '' && detail !== undefined ? ` — ${String(detail).slice(0, 400)}` : ''}`);
}
const note = (text) => console.log(`  note [${scenario}] ${text}`);

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

const PANEL = 'aside[aria-label="Intelligence panel"]';
const ALLOWED_HOSTS = /tiles\.openfreemap\.org|harness\.invalid|example\.invalid/;

async function shot(page, name) {
  if (shotDir) await page.screenshot({ path: path.join(shotDir, `${name}.png`) });
}

/** Console errors and warnings that are not the expected refusals of the made-up outside hosts. */
function unexpectedConsole(log) {
  return log.console.filter((m) => (m.type === 'error' || m.type === 'warning') && !ALLOWED_HOSTS.test(m.url) && !ALLOWED_HOSTS.test(m.text));
}

async function boot(page, base, { ready = 'earthquakes-points', settle = 800 } = {}) {
  await page.goto(`${base}/`);
  await page.waitForSelector('#wt-search', { timeout: 15000 });
  if (ready) await page.waitForFunction((id) => (window.__mapStub?.rendered(id).length ?? 0) > 0, ready, { timeout: 15000 }).catch(() => undefined);
  if (settle) await page.waitForTimeout(settle);
}

const counts = (page) => page.evaluate(() => Object.fromEntries(window.__mapStub.layerIds().map((id) => [id, window.__mapStub.rendered(id).length])));
const panelText = async (page) => ((await page.locator(PANEL).count()) ? (await page.locator(PANEL).innerText()).replace(/\n{2,}/g, '\n') : '');
const view = (page) => page.evaluate(() => window.__mapStub.view());

/** Click a drawn marker whose properties satisfy `pred`, choosing one that nothing else covers. */
async function clickItem(page, layerId, pred, { tap = false, index = 0 } = {}) {
  const items = await page.evaluate((id) => window.__mapStub.rendered(id), layerId);
  const inView = await page.evaluate(() => [window.innerWidth, window.innerHeight]);
  const hits = [];
  for (const it of items) {
    if (it.x < 4 || it.y < 4 || it.x > inView[0] - 4 || it.y > inView[1] - 4) continue;
    if (!pred(it.props ?? {})) continue;
    const onMap = await page.evaluate(([x, y]) => !!document.elementFromPoint(x, y)?.closest('.maplibregl-map'), [it.x, it.y]);
    if (onMap) hits.push(it);
  }
  const hit = hits[index];
  if (!hit) return null;
  if (tap) await page.touchscreen.tap(hit.x, hit.y);
  else await page.mouse.click(hit.x, hit.y);
  return hit;
}

async function pickSearch(page, query, includes) {
  const input = page.locator('#wt-search');
  await input.fill('');
  await input.fill(query);
  const opt = page.locator('[role=listbox] [role=option]', { hasText: includes });
  await opt.first().waitFor({ timeout: 8000 });
  await opt.first().click();
  await page.waitForTimeout(700);
}

/** The camera viewer's own label, e.g. "SYNTHETIC camera · bay: LIVE · YOUTUBE". */
async function viewerBadge(page) {
  const sec = page.locator(`${PANEL} section[aria-label*="SYNTHETIC camera"]`).first();
  if (!(await sec.count())) return null;
  const label = (await sec.getAttribute('aria-label')) ?? '';
  return label.slice(label.lastIndexOf(': ') + 2);
}

const hasHorizontalOverflow = (page) => page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1 || document.body.scrollWidth > window.innerWidth + 1);

const abs = (page, url) => new URL(url, page.url()).href;

async function json(page, url) {
  const res = await page.request.get(abs(page, url));
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  return { status: res.status(), body, headers: res.headers() };
}

/* ------------------------------------------------------------------ */
/* Scenarios                                                           */
/* ------------------------------------------------------------------ */

const scenarios = {
  /** A: desktop boot with some keys set and the basemap unreachable. */
  async A({ browser, base, openPage }) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const { page, log } = await openPage(context);
    await boot(page, base, { settle: 2500 });
    check('no uncaught page errors', log.pageErrors.length === 0, log.pageErrors[0]);
    const bad = unexpectedConsole(log);
    check('console has only the expected refusals of the made-up outside hosts', bad.length === 0, JSON.stringify(bad.slice(0, 3)));
    const cssOk = await page.evaluate(() => {
      const find = (rules) => {
        for (const r of rules) {
          if (r.selectorText === '.panel') return true;
          if (r.cssRules && find(r.cssRules)) return true;
        }
        return false;
      };
      return [...document.styleSheets].some((s) => {
        try {
          return find(s.cssRules);
        } catch {
          return false;
        }
      });
    });
    check('stylesheet parsed in full (the .panel rule exists)', cssOk);
    const stub = await page.evaluate(() => ({ warnings: window.__mapStub.warnings, v: window.__mapStub.view() }));
    check('map stand-in found no layer asking for a property the app does not supply', stub.warnings.length === 0, stub.warnings.join('; '));
    check('map element has a real size', stub.v && stub.v.size[0] > 900 && stub.v.size[1] > 500, JSON.stringify(stub.v?.size));
    const body = await page.locator('body').innerText();
    check('a notice says the basemap could not be loaded and a plain background is used', /The basemap could not be loaded/.test(body));
    const c = await counts(page);
    check('earthquakes drawn (18 synthetic records)', c['earthquakes-points'] === 18, c['earthquakes-points']);
    check('disaster events drawn', c['events-points'] > 0, c['events-points']);
    check('cameras drawn as clusters or points', c['cameras-clusters'] + c['cameras-points'] > 0, JSON.stringify([c['cameras-clusters'], c['cameras-points']]));
    check('aircraft, ships and fires are not drawn before they are switched on', c['flights-points'] === 0 && c['vessels-points'] === 0 && c['fires-points'] + c['fires-clusters'] === 0);

    const header = await page.locator('header').first().innerText();
    check('brand name is in the top bar', /WORLDTRACE/.test(header));
    const t1 = (await page.locator('time').first().innerText()).trim();
    await page.waitForTimeout(2100);
    const t2 = (await page.locator('time').first().innerText()).trim();
    check('UTC clock is shown and ticking', /\d\d:\d\d:\d\d/.test(t1) && /UTC/.test(t1) && t1 !== t2, `${t1} -> ${t2}`);
    const chip = await page.locator('header [role=status]').first().innerText();
    check('connection chip says how data arrives', /Live stream|Polling|Connecting/.test(chip), chip);
    const healthLabel = await page.getByRole('button', { name: /^Source health/ }).getAttribute('aria-label');
    check('source health shortcut shows a tally', /\d+\/\d+ sources/.test(healthLabel ?? ''), healthLabel);
    const footer = await page.locator('footer[aria-label="Status"]').innerText();
    check('status bar lists sources and problems', /sources reporting/.test(footer) && /problem/.test(footer), footer.replace(/\s+/g, ' '));
    const credits = await page.locator('footer[aria-label="Status"] a').evaluateAll((els) => els.map((e) => ({ t: e.textContent, w: e.getBoundingClientRect().width, href: e.getAttribute('href') })));
    check('basemap credits are always visible in the status bar, as links', ['OpenFreeMap', 'OpenMapTiles', 'OpenStreetMap'].every((n) => credits.some((c) => (c.t ?? '').includes(n) && c.w > 0 && /^https:/.test(c.href ?? ''))), JSON.stringify(credits));

    check('no horizontal page overflow', !(await hasHorizontalOverflow(page)));
    const geo = await page.evaluate(() => {
      const r = (s) => document.querySelector(s)?.getBoundingClientRect();
      const q = (s) => {
        const b = r(s);
        return b ? { l: Math.round(b.left), t: Math.round(b.top), r: Math.round(b.right), b: Math.round(b.bottom) } : null;
      };
      return { rail: q('nav[aria-label="Layers"]'), panel: q('aside[aria-label="Intelligence panel"]'), scale: q('.maplibregl-ctrl-scale'), zoom: q('.maplibregl-ctrl-top-right, .maplibregl-ctrl-bottom-right'), timeline: q('section[aria-label="Timeline"]'), status: q('footer[aria-label="Status"]'), w: innerWidth, h: innerHeight };
    });
    note(`layout ${JSON.stringify(geo)}`);
    check('left rail, intelligence panel, timeline and status bar are all inside the window', geo.rail && geo.panel && geo.timeline && geo.status && geo.panel.r <= geo.w && geo.status.b <= geo.h && geo.timeline.b <= geo.status.t + 1);
    if (geo.scale && geo.rail) check('scale control is not hidden behind the left rail', geo.scale.l >= geo.rail.r, JSON.stringify([geo.scale, geo.rail]));
    await shot(page, 'A-desktop');
    await context.close();
  },

  /** B: left rail, country selector, and the viewport-driven request. */
  async B({ browser, base, openPage }) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const { page, log } = await openPage(context);
    const reqs = [];
    page.on('request', (r) => {
      const u = new URL(r.url());
      if (u.pathname.startsWith('/api/')) reqs.push(u);
    });
    await boot(page, base);
    const camReq = reqs.find((u) => u.pathname === '/api/cameras');
    const camBbox = camReq?.searchParams.get('bbox')?.split(',').map(Number);
    check('cameras were requested for the whole world at the first view', camBbox && camBbox[0] === -180 && camBbox[2] === 180, camReq?.search);
    const camLine = await page.getByRole('button', { name: 'Cameras', exact: true }).click().then(() => page.locator('section[aria-label="Cameras"]').innerText());
    check('cameras layer reports how many it shows (17 synthetic)', /17 shown/.test(camLine), camLine.replace(/\s+/g, ' ').slice(0, 160));

    await page.getByRole('button', { name: 'Aircraft', exact: true }).click();
    const fly = page.locator('aside[aria-label="Aircraft layers"]');
    check('layer flyout opens from the rail', await fly.isVisible());
    await page.getByRole('switch', { name: 'Aircraft layer' }).click();
    await page.waitForTimeout(1500);
    const worldText = await fly.innerText();
    check('at world view the aircraft layer asks for a closer view instead of loading the world', /Zoom in/.test(worldText), worldText.replace(/\s+/g, ' ').slice(0, 220));
    check('aircraft were not asked for over the live stream or by request while the view is too wide', !reqs.some((u) => u.pathname === '/api/flights') && !reqs.some((u) => u.pathname === '/api/stream' && /flights/.test(u.searchParams.get('layers') ?? '')), JSON.stringify(reqs.map((u) => u.pathname + u.search)));

    const sel = page.locator('header select').first();
    const labels = await sel.locator('option').allTextContents();
    check('country selector offers World and Indian states', labels[0] === 'World' && labels.includes('Andhra Pradesh'), labels.slice(0, 8).join(', '));
    await sel.selectOption({ label: 'Andhra Pradesh' });
    await page.waitForFunction(() => window.__mapStub.rendered('flights-points').length > 0, null, { timeout: 12000 }).catch(() => undefined);
    await page.waitForTimeout(800);
    const v = await view(page);
    check('map moved to Andhra Pradesh', v.center.lng > 76 && v.center.lng < 85 && v.center.lat > 12 && v.center.lat < 20, JSON.stringify(v.center));
    const fr = reqs.filter((u) => u.pathname === '/api/stream' && /flights/.test(u.searchParams.get('layers') ?? '')).at(-1) ?? reqs.filter((u) => u.pathname === '/api/flights').at(-1);
    const fb = fr?.searchParams.get('bbox')?.split(',').map(Number);
    check('the aircraft request (live stream) carries a bbox that covers the view', fb && fb.length === 4 && fb[0] < v.bounds[0] + 0.01 && fb[2] > v.bounds[2] - 0.01 && fb[1] < v.bounds[1] + 0.01 && fb[3] > v.bounds[3] - 0.01, `${fr?.pathname}${fr?.search} view ${v.bounds.map((n) => n.toFixed(1))}`);
    check('the aircraft bbox is the view plus a margin, not the world', fb && fb[2] - fb[0] < 40 && fb[3] - fb[1] < 25, JSON.stringify(fb));
    const c = await counts(page);
    check('aircraft are drawn for the area (synthetic)', c['flights-points'] > 0, c['flights-points']);
    check('cameras were not requested again: the first request already covered the whole world', reqs.filter((u) => u.pathname === '/api/cameras').length === 1, JSON.stringify(reqs.filter((u) => u.pathname === '/api/cameras').map((u) => u.search)));
    const camLine2 = await page.locator('section[aria-label="Cameras"]').innerText().catch(() => '');
    note(`cameras after the move: ${camLine2.replace(/\s+/g, ' ').slice(0, 120)}`);

    // The server enforces the same limits whatever the page does.
    const wide = await json(page, '/api/flights?bbox=-180,-80,180,80');
    check('server refuses an aircraft request for the whole world', wide.status === 400 && wide.body?.ok === false, `${wide.status} ${JSON.stringify(wide.body?.errors?.[0] ?? null)}`);
    const flat = await json(page, '/api/flights?bbox=10,20,15,20');
    check('server refuses a bbox with no height', flat.status === 400 && /south/i.test(JSON.stringify(flat.body?.errors ?? '')), `${flat.status} ${JSON.stringify(flat.body?.errors?.[0] ?? null)}`);
    const junk = await json(page, '/api/flights?bbox=a,b,c,d');
    check('server refuses a bbox that is not numbers', junk.status === 400, junk.status);
    const okReq = await json(page, '/api/flights?bbox=70,10,90,25&limit=50');
    check('server answers a sensible aircraft request with the envelope', okReq.status === 200 && okReq.body?.ok === true && Array.isArray(okReq.body?.data?.records ?? okReq.body?.data), `${okReq.status} keys=${Object.keys(okReq.body ?? {})}`);

    // Zooming out again restores the honest message.
    await sel.selectOption({ label: 'World' });
    await page.waitForTimeout(1800);
    const back = await page.locator('aside[aria-label="Aircraft layers"]').innerText().catch(() => '');
    check('going back to the world view brings the zoom-in message back', /Zoom in/.test(back), back.replace(/\s+/g, ' ').slice(0, 200));
    check('no uncaught page errors', log.pageErrors.length === 0, log.pageErrors[0]);
    await shot(page, 'B-india');
    await context.close();
  },

  /** C: clicking a marker opens the record, with the trust label and the source inspector. */
  async C({ browser, base, openPage }) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const { page, log } = await openPage(context);
    await boot(page, base);
    const hit = await clickItem(page, 'earthquakes-points', (p) => String(p.id ?? '').startsWith('usgs-earthquakes:'));
    check('an earthquake marker could be clicked on the map', !!hit, JSON.stringify(hit?.props?.id));
    await page.waitForTimeout(900);
    const txt = await panelText(page);
    note(`record panel: ${txt.replace(/\n/g, ' | ').slice(0, 500)}`);
    check('record panel shows the record title', /SYNTHETIC place/.test(txt), txt.slice(0, 120));
    check('record panel shows a trust label', /OBSERVED|PROVIDER-REPORTED|SATELLITE-DETECTED|NEWS-REPORTED|ESTIMATED|CALCULATED|UNVERIFIED/.test(txt));
    check('record panel shows how recent it is', /CURRENT|RECENT|STALE|EXPIRED|AGE UNKNOWN/.test(txt));
    check('selection ring is drawn on the map', (await counts(page))['wt-selection-ring'] === 1);
    check('record panel prints no raw undefined/NaN/null/[object', !/undefined|NaN|\bnull\b|\[object/.test(txt), txt.match(/.{0,30}(undefined|NaN|\bnull\b|\[object).{0,30}/)?.[0]);
    const srcTab = page.getByRole('tab', { name: 'Source' });
    if (await srcTab.count()) {
      await srcTab.click();
      await page.waitForTimeout(300);
      const s = await panelText(page);
      note(`source inspector: ${s.replace(/\n/g, ' | ').slice(0, 600)}`);
      check('source inspector names the source and its licence or terms', /USGS/.test(s) && /licen|terms|public domain|attribution/i.test(s));
      check('source inspector says how well the source was checked', /docs.?read|live.?probed|sample.?seen|search.?only|unverified/i.test(s));
    } else {
      check('record panel has a Source tab', false);
    }
    await page.getByRole('tab', { name: 'Details' }).click().catch(() => undefined);

    // A news item has no position and must not be drawn or located.
    await page.getByRole('button', { name: 'News', exact: true }).click();
    await page.getByRole('switch', { name: 'News layer' }).click().catch(() => undefined);
    await page.waitForTimeout(1500);
    const newsFly = await page.locator('aside[aria-label="News layers"]').innerText().catch(() => '');
    check('news layer says headlines have no position', /position|located|map/i.test(newsFly), newsFly.replace(/\s+/g, ' ').slice(0, 260));
    check('no uncaught page errors', log.pageErrors.length === 0, log.pageErrors[0]);
    await shot(page, 'C-record');
    await context.close();
  },

  /** D: every camera media type, in a browser with no native HLS (so hls.js is the player). */
  async D({ browser, base, openPage }) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await context.addInitScript(() => {
      const orig = HTMLMediaElement.prototype.canPlayType;
      HTMLMediaElement.prototype.canPlayType = function (t) {
        return /mpegurl/i.test(String(t)) ? '' : orig.call(this, t);
      };
    });
    const { page, log } = await openPage(context);
    await boot(page, base);

    const expectBadge = async (q, includes, badge, label) => {
      await pickSearch(page, q, includes);
      const got = await viewerBadge(page);
      check(`${label}: badge is ${badge}`, got === badge, `got ${got}`);
      return got;
    };

    // Live-looking HLS: STREAM until checked, LIVE only after the server's playlist check.
    await expectBadge('harbour', 'harbour, live playlist', 'STREAM', 'HLS camera before any check');
    await page.waitForTimeout(900);
    let txt = await panelText(page);
    check('HLS camera (hls.js path) is not reported as failed while it plays', !/Not playing/.test(txt));
    check('an unchecked stream explains it is not yet called live', /nothing has confirmed|only known once|not called live|Check that it is live/i.test(txt));
    await page.getByRole('button', { name: 'Check that it is live' }).click();
    await page.waitForFunction(() => /: LIVE$/.test(document.querySelector('aside section[aria-label*="SYNTHETIC camera"]')?.getAttribute('aria-label') ?? ''), null, { timeout: 8000 }).catch(() => undefined);
    check('after the playlist check the same camera is LIVE', (await viewerBadge(page)) === 'LIVE', await viewerBadge(page));
    txt = await panelText(page);
    check('the check result is attributed to the WORLDTRACE server with a reason', /Stream check by the WORLDTRACE server/.test(txt));

    // A playlist that is a finished recording.
    await expectBadge('beach', 'beach, closed playlist', 'STREAM', 'closed-playlist camera before any check');
    await page.getByRole('button', { name: 'Check that it is live' }).click();
    await page.waitForFunction(() => /: NOT LIVE$/.test(document.querySelector('aside section[aria-label*="SYNTHETIC camera"]')?.getAttribute('aria-label') ?? ''), null, { timeout: 8000 }).catch(() => undefined);
    check('a finished-recording playlist becomes NOT LIVE after the check', (await viewerBadge(page)) === 'NOT LIVE', await viewerBadge(page));

    // A provider that refuses.
    await expectBadge('refuses', 'provider refuses check', 'STREAM', 'refusing-provider camera');
    await page.waitForTimeout(2500);
    txt = await panelText(page);
    check('a refused playlist says "Not playing" with the HTTP status', /Not playing/.test(txt) && /HTTP 403/.test(txt), txt.replace(/\n/g, ' | ').slice(0, 300));
    await page.getByRole('button', { name: 'Check that it is live' }).click();
    await page.waitForTimeout(1500);
    const afterDenied = await viewerBadge(page);
    check('a stream the check could not verify is never labelled LIVE', afterDenied !== 'LIVE', afterDenied);
    txt = await panelText(page);
    note(`after the refused check: ${afterDenied} | ${txt.replace(/\n/g, ' | ').slice(txt.indexOf('Stream check') >= 0 ? txt.indexOf('Stream check') : 0, 700)}`);

    // YouTube.
    await expectBadge('YouTube broadcast', 'bay, YouTube broadcast', 'LIVE · YOUTUBE', 'YouTube broadcast');
    await page.waitForTimeout(800);
    const frame = await page.evaluate(() => [...document.querySelectorAll('aside iframe')].map((f) => ({ src: f.getAttribute('src'), sandbox: f.getAttribute('sandbox'), ref: f.referrerPolicy })));
    check('YouTube camera uses the official nocookie embed in a sandboxed iframe', frame.length === 1 && /^https:\/\/www\.youtube-nocookie\.com\/embed\/HARNESS0001/.test(frame[0].src ?? '') && /allow-scripts/.test(frame[0].sandbox ?? ''), JSON.stringify(frame));
    check('the embed is not allowed to navigate the top page', !/allow-top-navigation/.test(frame[0]?.sandbox ?? ''));
    const ytFrame = page.frames().find((f) => /youtube-nocookie/.test(f.url()));
    check('the embed loaded under the page CSP (no frame-src violation)', !!ytFrame && !log.console.some((m) => /Content Security Policy|Refused to frame/i.test(m.text)));

    // Time-lapse clip.
    await expectBadge('time-lapse', 'skyline, time-lapse', 'TIME-LAPSE', 'time-lapse clip');
    txt = await panelText(page);
    check('a time-lapse says it is not live and shows no LIVE badge', /not live/i.test(txt) && !/\bLIVE\b/.test((await viewerBadge(page)) ?? ''));
    await page.waitForTimeout(800);
    check('a time-lapse that cannot be loaded says so instead of a blank frame', /The clip did not load/.test(await panelText(page)));

    // Provider page only.
    await expectBadge('provider page only', 'square, provider page only', 'PLAYER LINK', 'provider-page-only camera');
    check('provider-page-only camera offers a link to the provider and no player', (await page.locator(`${PANEL} a`, { hasText: "Open on the provider's page" }).count()) > 0 && (await page.locator(`${PANEL} video, ${PANEL} iframe`).count()) === 0);

    // Unverified and offline.
    await expectBadge('unconfirmed stream', 'unconfirmed stream', 'UNVERIFIED', 'search-found unverified stream');
    check('unverified stream shows no player', (await page.locator(`${PANEL} video, ${PANEL} iframe`).count()) === 0);
    await expectBadge('out of service', 'out of service', 'OFFLINE', 'provider-marked offline camera');
    check('offline camera shows no player or image', (await page.locator(`${PANEL} video, ${PANEL} iframe, ${PANEL} img`).count()) === 0);

    // Snapshot.
    await expectBadge('expressway 1', 'expressway 1', 'SNAPSHOT', 'traffic snapshot');
    await page.waitForTimeout(700);
    txt = await panelText(page);
    check('a snapshot says "Still image, not live video"', /Still image, not live video/.test(txt));
    check('a snapshot shows the provider\'s stated refresh interval', /Reloads every 20 s, the interval the provider states/.test(txt), txt.match(/Reloads every[^\n]*/)?.[0]);
    check('a snapshot is an image and not a video', (await page.locator(`${PANEL} img[alt^="Latest still image"]`).count()) === 1 && (await page.locator(`${PANEL} video`).count()) === 0);
    check('a snapshot is never labelled LIVE anywhere in the panel', !/\bLIVE\b/.test(txt.replace(/Still image, not live video/gi, '')), txt.replace(/\n/g, ' | ').match(/.{0,80}\bLIVE\b.{0,80}/)?.[0]);
    const before = log.requests.filter((u) => /snap\.harness\.test\/lta1/.test(u)).length;
    await page.waitForTimeout(46000);
    const after = log.requests.filter((u) => /snap\.harness\.test\/lta1/.test(u)).length;
    check('the snapshot reloads at about the stated 20 s, not faster and not never', after - before >= 2 && after - before <= 3, `${before} -> ${after} requests in 46 s`);

    // A snapshot whose provider states no interval.
    await expectBadge('avenue', 'avenue', 'SNAPSHOT', 'snapshot with no stated interval');
    txt = await panelText(page);
    check('a snapshot with no stated interval says the page chose one', /does not state a refresh interval/.test(txt), txt.match(/The provider does not[^\n]*/)?.[0]);

    // Players are cleaned up when the camera is no longer on screen.
    await clickItem(page, 'earthquakes-points', (p) => String(p.id ?? '').startsWith('usgs-earthquakes:')).catch(() => undefined);
    await page.waitForTimeout(600);
    const hls = await page.evaluate(() => ({ created: window.__hlsStub.created.length, destroyed: window.__hlsStub.destroyed, retries: window.__hlsStub.retries }));
    check('every player that was created has been destroyed once its camera left the screen', hls.created >= 3 && hls.created === hls.destroyed, JSON.stringify(hls));
    check('no uncaught page errors', log.pageErrors.length === 0, log.pageErrors[0]);
    const bad = unexpectedConsole(log).filter((m) => !/youtube-nocookie|ERR_BLOCKED_BY_CLIENT/.test(m.text + m.url));
    check('no unexpected console errors', bad.length === 0, JSON.stringify(bad.slice(0, 3)));
    await shot(page, 'D-cameras');
    await context.close();
  },

  /** D2: a browser with native HLS support (this Chromium has it): the native path, with the stream refused. */
  async D2({ browser, base, openPage }) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const { page, log } = await openPage(context);
    await boot(page, base);
    const native = await page.evaluate(() => document.createElement('video').canPlayType('application/vnd.apple.mpegurl'));
    note(`this Chromium reports native HLS: "${native}"`);
    await pickSearch(page, 'harbour', 'harbour, live playlist');
    await page.waitForTimeout(1500);
    const txt = await panelText(page);
    const vid = await page.evaluate(() => [...document.querySelectorAll('aside video')].map((v) => v.getAttribute('src')));
    if (native) {
      check('native path: the video element gets the playlist address directly', vid.length === 1 && /harness\.invalid\/hls\/live1\.m3u8$/.test(vid[0] ?? ''), JSON.stringify(vid));
      check('native path: an unplayable stream says "Not playing" and is not called LIVE', /Not playing/.test(txt) && (await viewerBadge(page)) === 'STREAM', txt.replace(/\n/g, ' | ').slice(0, 200));
    } else {
      note('no native HLS in this browser; the hls.js path is covered by scenario D');
    }
    check('no uncaught page errors', log.pageErrors.length === 0, log.pageErrors[0]);
    await context.close();
  },

  /** E: dialogs. */
  async E({ browser, base, openPage }) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const { page, log } = await openPage(context);
    await boot(page, base, { settle: 1500 });
    const dlg = page.locator('dialog[open]');
    const close = async () => {
      await page.keyboard.press('Escape');
      await page.waitForTimeout(250);
    };

    // Health
    await page.getByRole('button', { name: /^Source health/ }).click();
    await page.waitForTimeout(500);
    const sources = await json(page, '/api/sources');
    const total = sources.body?.data?.length ?? sources.body?.data?.sources?.length ?? null;
    let h = await dlg.innerText();
    check('health dialog states how many sources are registered', total !== null && new RegExp(`${total} sources registered`).test(h), `registry says ${total}; dialog: ${h.match(/\d+ sources registered[^\n]*/)?.[0]}`);
    check('health says a source is "working" only after a successful request', /only after a request to it has succeeded/.test(h));
    check('health separates working, unavailable, needs-setup and not-requested', /WORKING/.test(h) && /UNAVAILABLE/.test(h) && /NEEDS SETUP/.test(h) && /NOT REQUESTED YET/.test(h));
    check('storage is described honestly (memory only, forgotten on restart, how to keep a copy)', /In memory only/.test(h) && /forgotten when it restarts/.test(h) && /DATABASE_URL/.test(h), h.match(/Storage[^\n]*(\n[^\n]*){0,2}/)?.[0]);
    await dlg.getByRole('button', { name: 'Needs setup', exact: true }).click();
    h = await dlg.innerText();
    check('"Needs setup" filter lists the one source whose key is unset and no working one', /FIRMS/.test(h) && !/YouTube/.test(h) && !/Windy Webcams/.test(h), h.replace(/\n/g, ' | ').slice(0, 400));
    await dlg.getByRole('button', { name: 'Problems', exact: true }).click();
    h = await dlg.innerText();
    check('"Problems" filter lists GDACS, the source the rig makes fail', /GDACS/.test(h), h.replace(/\n/g, ' | ').slice(0, 400));
    await dlg.getByRole('tab', { name: 'Evidence' }).click();
    h = await dlg.innerText();
    note(`evidence tab: ${h.replace(/\n/g, ' | ').slice(0, 500)}`);
    check('evidence tab says no source is recorded as called live', /No source is recorded as called live/i.test(h));
    await shot(page, 'E-health');
    await close();

    // Alerts
    await page.getByRole('button', { name: /^Alerts/ }).click();
    await page.waitForTimeout(400);
    await dlg.getByRole('tab', { name: /^Rules/ }).click().catch(() => undefined);
    await dlg.locator('#wt-rule-mag').fill('5');
    const preview = await dlg.innerText();
    check('rule form previews what the rule will do', /This rule will alert on: Earthquakes · magnitude 5 or more/.test(preview));
    await dlg.getByRole('button', { name: 'Add rule' }).click();
    await page.waitForTimeout(2500);
    // While the list is open it counts as read, so the bell carries no number; the Alerts tab's own count is the evidence.
    const alertsTab = dlg.getByRole('tab', { name: /^Alerts/ });
    const tabText = (await alertsTab.innerText().catch(() => '')).replace(/\s+/g, ' ');
    const tabCount = Number(tabText.match(/(\d+)/)?.[1] ?? 0);
    check('a rule that matches loaded records raises alerts (Alerts tab count)', tabCount >= 1, tabText);
    await alertsTab.click().catch(() => undefined);
    const al = await dlg.innerText();
    note(`alerts: ${al.replace(/\n/g, ' | ').slice(0, 420)}`);
    check('an alert says a record matched the rule, and never that anything is confirmed', /matched your rule/i.test(al) && !/\bconfirmed\b/i.test(al.replace(/never says an event is confirmed/gi, '')));
    await shot(page, 'E-alerts');
    await close();

    // Settings
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.waitForTimeout(300);
    await dlg.getByRole('button', { name: 'Imperial' }).click();
    await dlg.getByRole('button', { name: 'Flat map' }).click();
    await page.waitForTimeout(600);
    check('choosing the flat map switches the projection', (await view(page)).projection === 'mercator', JSON.stringify((await view(page)).projection));
    const stored = await page.evaluate(() => localStorage.getItem('worldtrace.prefs.v1'));
    check('settings are kept in this browser only, under the documented key', !!stored && /imperial/i.test(stored), (stored ?? '').slice(0, 120));
    check('stored preferences hold no records, images or keys', !!stored && !/SENTINEL|\bapi[_-]?key\b|snapshotUrl|streamUrl/i.test(stored));
    await close();
    await page.reload();
    await page.waitForSelector('#wt-search');
    await page.waitForTimeout(1200);
    check('settings survive a reload (flat map still on)', (await view(page))?.projection === 'mercator', JSON.stringify((await view(page))?.projection));
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.waitForTimeout(300);
    const st = await dlg.innerText();
    check('settings show how many alert rules and saved items are stored', /Alert rules\s*\n?\s*1/.test(st), st.replace(/\n/g, ' | ').match(/ON THIS DEVICE.{0,260}/)?.[0]);
    await dlg.getByRole('button', { name: 'Clear saved data' }).click();
    await page.waitForTimeout(500);
    const cleared = await page.evaluate(() => localStorage.getItem('worldtrace.prefs.v1'));
    note(`after Clear saved data the key holds: ${(cleared ?? 'nothing').slice(0, 100)}`);
    await close();

    // Help
    await page.getByRole('button', { name: /^Help, legend/ }).click();
    await page.waitForTimeout(300);
    for (const tab of ['Reading the map', 'Layers', 'Limits']) {
      await dlg.getByRole('tab', { name: tab }).click();
      const t = await dlg.innerText();
      check(`help tab "${tab}" has text`, t.length > 400, `${t.length} chars`);
      if (tab === 'Limits') note(`limits: ${t.replace(/\n/g, ' | ').slice(0, 700)}`);
    }
    await close();
    check('no uncaught page errors', log.pageErrors.length === 0, log.pageErrors[0]);
    await context.close();
  },

  /** E2: the camera wall. */
  async E2({ browser, base, openPage }) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await context.addInitScript(() => {
      const orig = HTMLMediaElement.prototype.canPlayType;
      HTMLMediaElement.prototype.canPlayType = function (t) {
        return /mpegurl/i.test(String(t)) ? '' : orig.call(this, t);
      };
    });
    const { page, log } = await openPage(context);
    await boot(page, base);
    const dlg = page.locator('dialog[open]');
    for (const [q, inc] of [['harbour', 'harbour, live playlist'], ['expressway 1', 'expressway 1'], ['bay, YouTube', 'YouTube broadcast'], ['out of service', 'out of service']]) {
      await pickSearch(page, q, inc);
      const add = page.getByRole('button', { name: 'Add to camera wall' });
      if (await add.count()) await add.click();
    }
    await page.getByRole('button', { name: 'Camera wall', exact: true }).click();
    await page.waitForTimeout(1500);
    const t = await dlg.innerText();
    note(`wall: ${t.replace(/\n/g, ' | ').slice(0, 500)}`);
    check('the wall holds the cameras that were added', /harbour/.test(t) && /expressway 1/.test(t) && /YouTube/.test(t), t.replace(/\n/g, ' | ').slice(0, 300));
    const labels = await dlg.locator('section[aria-label*="SYNTHETIC camera"]').evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')));
    check('every wall tile carries its own honest badge', labels.length >= 3 && labels.every((l) => /: (STREAM|LIVE|NOT LIVE|LIVE · YOUTUBE|SNAPSHOT|TIME-LAPSE|PLAYER LINK|OFFLINE|UNVERIFIED)$/.test(l ?? '')), JSON.stringify(labels));
    check('a snapshot tile is labelled SNAPSHOT and not LIVE', labels.some((l) => /expressway 1: SNAPSHOT$/.test(l ?? '')) && !labels.some((l) => /expressway 1: LIVE/.test(l ?? '')));
    check('the offline camera cannot be added to the wall (no player to show)', !/out of service/.test(t) || /OFFLINE/.test(t));
    await shot(page, 'E2-wall');
    check('no uncaught page errors', log.pageErrors.length === 0, log.pageErrors[0]);
    await context.close();
  },

  /** F: global search. */
  async F({ browser, base, openPage }) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const { page, log } = await openPage(context);
    await boot(page, base);
    const input = page.locator('#wt-search');
    // The built-in gazetteer holds countries and Indian states only ("no general geocoder in this build"), so a town name
    // finds no place. It must not be invented; records that really are loaded (the synthetic airport) still match.
    await input.fill('Chennai');
    await page.waitForTimeout(1500);
    const opts = await page.locator('[role=listbox] [role=option]').allInnerTexts();
    note(`options for "Chennai": ${JSON.stringify(opts.map((o) => o.replace(/\n/g, ' · ')))}`);
    check('search finds the synthetic airport near Chennai, which says it is synthetic', opts.some((o) => /SYNTHETIC International Airport \(Chennai area\)/.test(o)), JSON.stringify(opts.slice(0, 4)));
    check('a town name gets no invented place (the gazetteer has countries and states only)', !opts.some((o) => /State or territory|^Country/m.test(o) && /Chennai/i.test(o)), JSON.stringify(opts.slice(0, 4)));

    // A region that IS in the gazetteer: found instantly, labelled for what it is, and the map moves there.
    await input.fill('Tamil Nadu');
    await page.waitForTimeout(1200);
    const regionOpts = await page.locator('[role=listbox] [role=option]').allInnerTexts();
    note(`options for "Tamil Nadu": ${JSON.stringify(regionOpts.map((o) => o.replace(/\n/g, ' · ')))}`);
    check('search offers Tamil Nadu as a state or territory of India', regionOpts.some((o) => /Tamil Nadu/.test(o) && /State or territory, India/.test(o)), JSON.stringify(regionOpts.slice(0, 4)));
    const place = page.locator('[role=listbox] [role=option]', { hasText: /State or territory, India/ }).first();
    await place.click();
    await page.waitForTimeout(1500);
    const v = await view(page);
    check('choosing the state moves the map there (the middle of its approximate extent)', Math.abs(v.center.lng - 78.3) < 3 && Math.abs(v.center.lat - 10.8) < 3, JSON.stringify(v.center));
    await input.fill('zzqqxxnotathing');
    await page.waitForTimeout(1200);
    const none = await page.locator('[role=listbox]').innerText().catch(() => '');
    check('a search with no results says so', /no (results|matches)|nothing/i.test(none) || (await page.locator('[role=listbox] [role=option]').count()) === 0, none.slice(0, 120));
    await input.fill('');
    await input.fill('SYNTHETIC headline');
    await page.waitForTimeout(1200);
    const news = await page.locator('[role=listbox] [role=option]').allInnerTexts();
    check('news results are listed without a map position being invented', news.length > 0 ? news.every((o) => !/locate|zoom to/i.test(o)) : true, JSON.stringify(news.slice(0, 2)));
    check('no uncaught page errors', log.pageErrors.length === 0, log.pageErrors[0]);
    await context.close();
  },

  /** G: timeline. */
  async G({ browser, base, openPage }) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const { page, log } = await openPage(context);
    await boot(page, base);
    const live = page.getByRole('button', { name: 'Live', exact: true });
    check('timeline starts at the present', (await live.getAttribute('aria-pressed')) === 'true');
    const before = await counts(page);
    const slider = page.locator('input[aria-label="Timeline position"]');
    const max = Number(await slider.getAttribute('max'));
    await slider.fill(String(Math.round(max * 0.2)));
    await page.waitForTimeout(900);
    const mid = await counts(page);
    check('scrubbing back leaves present mode', (await live.getAttribute('aria-pressed')) === 'false');
    check('scrubbing back hides event records that happened after that time', mid['earthquakes-points'] < before['earthquakes-points'], `${before['earthquakes-points']} -> ${mid['earthquakes-points']}`);
    check('scrubbing back does not touch cameras (latest-state layers cannot rewind)', mid['cameras-clusters'] + mid['cameras-points'] === before['cameras-clusters'] + before['cameras-points']);
    const tl = await page.locator('section[aria-label="Timeline"]').innerText();
    note(`timeline text: ${tl.replace(/\n/g, ' | ').slice(0, 300)}`);
    check('the timeline says what it can and cannot rewind', /cannot|latest|only|events/i.test(tl));
    await live.click();
    await page.waitForTimeout(700);
    const back = await counts(page);
    check('Live restores every event record', back['earthquakes-points'] === before['earthquakes-points'], `${back['earthquakes-points']} vs ${before['earthquakes-points']}`);
    await page.locator('#wt-window').selectOption({ index: 0 });
    await page.waitForTimeout(500);
    const win6 = await counts(page);
    check('a shorter window hides older events', win6['earthquakes-points'] <= before['earthquakes-points'], `${win6['earthquakes-points']}`);
    await page.getByRole('button', { name: /Play the timeline/ }).click();
    await page.waitForTimeout(2500);
    check('playing the timeline leaves present mode', (await live.getAttribute('aria-pressed')) === 'false');
    await page.getByRole('button', { name: /Pause the timeline/ }).click().catch(() => undefined);
    await live.click();
    check('no uncaught page errors', log.pageErrors.length === 0, log.pageErrors[0]);
    await context.close();
  },

  /** H: phone-sized touch screen. */
  async H({ browser, base, openPage }) {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    context.setDefaultTimeout(8000);
    const { page, log } = await openPage(context);
    await boot(page, base, { settle: 1500 });
    check('no horizontal page overflow at 390 px', !(await hasHorizontalOverflow(page)));
    const geo = await page.evaluate(() => {
      const box = (s) => {
        const b = document.querySelector(s)?.getBoundingClientRect();
        return b ? { l: Math.round(b.left), t: Math.round(b.top), r: Math.round(b.right), b: Math.round(b.bottom), w: Math.round(b.width), h: Math.round(b.height) } : null;
      };
      return { rail: box('nav[aria-label="Layers"]'), panel: box('aside[aria-label="Intelligence panel"]'), header: box('header'), status: box('footer[aria-label="Status"]'), timeline: box('section[aria-label="Timeline"]'), w: innerWidth, h: innerHeight };
    });
    note(`mobile layout ${JSON.stringify(geo)}`);
    check('the layer rail is a bar along the bottom', geo.rail && geo.rail.t > geo.h * 0.6 && geo.rail.l >= 0 && geo.rail.r <= geo.w);
    check('the intelligence panel is closed until something is selected', !geo.panel || geo.panel.w === 0 || geo.panel.l >= geo.w || (await page.locator(PANEL).isHidden()), JSON.stringify(geo.panel));
    const headerOverflow = await page.evaluate(() => {
      const h = document.querySelector('header');
      return h ? h.scrollWidth - h.clientWidth : 0;
    });
    check('the top bar does not overflow sideways', headerOverflow <= 1, headerOverflow);

    const hit = await clickItem(page, 'earthquakes-points', () => true, { tap: true });
    check('tapping an earthquake marker works', !!hit);
    await page.waitForTimeout(900);
    const sheet = await page.evaluate(() => {
      const b = document.querySelector('aside[aria-label="Intelligence panel"]')?.getBoundingClientRect();
      return b ? { l: Math.round(b.left), t: Math.round(b.top), r: Math.round(b.right), b: Math.round(b.bottom), w: Math.round(b.width), h: Math.round(b.height), vis: b.width > 0 && b.height > 0 } : null;
    });
    check('the record opens as a bottom sheet that fits the screen', sheet && sheet.vis && sheet.l >= 0 && sheet.r <= 390 && sheet.b <= 844 && sheet.h <= 844 * 0.8, JSON.stringify(sheet));
    check('the record text is there', /SYNTHETIC place|M \d/.test(await panelText(page)));
    await shot(page, 'H-mobile-record');

    await page.getByRole('button', { name: 'Hide the intelligence panel' }).click().catch(() => undefined);
    await page.getByRole('button', { name: 'Cameras', exact: true }).click();
    await page.waitForTimeout(500);
    const fly = await page.evaluate(() => {
      const b = document.querySelector('aside[aria-label="Cameras layers"]')?.getBoundingClientRect();
      return b ? { l: Math.round(b.left), r: Math.round(b.right), t: Math.round(b.top), b: Math.round(b.bottom), h: Math.round(b.height) } : null;
    });
    check('the layer flyout is a sheet inside the screen', fly && fly.l >= 0 && fly.r <= 390 && fly.b <= 844 && fly.h <= 844 * 0.7, JSON.stringify(fly));
    await shot(page, 'H-mobile-flyout');
    await page.getByRole('button', { name: 'Close', exact: true }).first().click();

    // On a phone the top bar keeps only the bell; sources, the camera wall, settings and help are inside the "More" menu.
    const moreItem = async (name) => {
      await page.getByRole('button', { name: 'More', exact: true }).click();
      await page.getByRole('button', { name: new RegExp(`^${name}$`) }).click();
    };
    for (const [label, opener] of [
      ['alerts', () => page.getByRole('button', { name: /^Alerts/ }).click()],
      ['source health', () => moreItem('Sources')],
      ['camera wall', () => moreItem('Camera wall')],
      ['settings', () => moreItem('Settings')],
      ['help', () => moreItem('Help')],
    ]) {
      const opened = await opener().then(() => true).catch((e) => String(e.message).split('\n')[0]);
      await page.waitForTimeout(500);
      const d = await page.evaluate(() => {
        const el = document.querySelector('dialog[open]');
        if (!el) return null;
        const b = el.getBoundingClientRect();
        return { w: Math.round(b.width), h: Math.round(b.height), over: el.scrollWidth - el.clientWidth };
      });
      check(`${label} dialog is reachable on a phone and fits the screen`, opened === true && d && d.w <= 390 && d.h <= 844 && d.over <= 1, `${opened === true ? '' : opened + ' '}${JSON.stringify(d)}`);
      await page.keyboard.press('Escape');
      await page.waitForTimeout(250);
    }
    // Measure with a layer flyout open, so its switches and sliders are counted too.
    await page.getByRole('button', { name: 'Cameras', exact: true }).click();
    await page.waitForTimeout(400);
    const small = await page.evaluate(() =>
      [...document.querySelectorAll('button, a[href], input, select, [role=switch], [role=tab]')]
        .filter((e) => !e.closest('.maplibregl-ctrl-attrib') && !e.closest('.sr-only'))
        .map((e) => {
          const b = e.getBoundingClientRect();
          return { w: Math.round(b.width), h: Math.round(b.height), what: (e.getAttribute('aria-label') || e.textContent || e.id || e.tagName).trim().slice(0, 30) };
        })
        .filter((x) => x.w > 0 && x.h > 0 && (x.w < 24 || x.h < 24)),
    );
    check('every visible touch control is at least 24 × 24 px (WCAG 2.2 target size)', small.length === 0, JSON.stringify(small.slice(0, 6)));
    check('no uncaught page errors', log.pageErrors.length === 0, log.pageErrors[0]);
    await context.close();
  },

  /** I: a fresh install with no keys at all. */
  async I({ browser, baseNone, openPage }) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const { page, log } = await openPage(context);
    await boot(page, baseNone, { settle: 2000 });
    await page.getByRole('button', { name: 'Cameras', exact: true }).click();
    const cam = await page.locator('section[aria-label="Cameras"]').innerText();
    note(`cameras without keys: ${cam.replace(/\n/g, ' | ').slice(0, 500)}`);
    check('cameras from keyless operators still show, and the keyed ones say they need a key', /\d+ shown/.test(cam) && /(needs|requires)[^.]*(KEY|key)/.test(cam), cam.replace(/\s+/g, ' ').slice(0, 300));
    check('the message names the environment variable to set', /WINDY_WEBCAMS_API_KEY|LTA_DATAMALL_ACCOUNT_KEY|511NY_API_KEY|YOUTUBE_DATA_API_KEY/.test(cam));
    await page.getByRole('button', { name: 'Ships', exact: true }).click();
    await page.getByRole('switch', { name: 'Ships layer' }).click();
    await page.waitForTimeout(1500);
    const ships = await page.locator('section[aria-label="Ships"]').innerText().catch(() => page.locator('aside[aria-label="Ships layers"]').innerText());
    check('ships layer says it needs a key and shows nothing instead of inventing positions', /AISSTREAM_API_KEY|needs a key/i.test(ships) && (await counts(page))['vessels-points'] === 0, ships.replace(/\s+/g, ' ').slice(0, 260));
    await page.getByRole('button', { name: 'Disasters', exact: true }).click();
    await page.waitForTimeout(400);
    const dis = await page.locator('aside[aria-label="Disasters layers"]').innerText();
    note(`disasters flyout: ${dis.replace(/\n/g, ' | ').slice(0, 600)}`);
    await page.getByRole('button', { name: /^Source health/ }).click();
    await page.waitForTimeout(500);
    const h = await page.locator('dialog[open]').innerText();
    check('health counts the sources that need setup', /\b([3-9]|\d\d) need credentials/.test(h), h.match(/\d+ sources registered[^\n]*/)?.[0]);
    const info = await json(page, '/harness/info');
    check('this server has no secrets configured at all', (info.body?.sentinels ?? []).length === 0);
    check('no uncaught page errors', log.pageErrors.length === 0, log.pageErrors[0]);
    await shot(page, 'I-fresh-install');
    await context.close();
  },

  /** J: failures. */
  async J({ browser, base, openPage }) {
    // 1. Layer endpoint failures while the page keeps its last good records.
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const { page, log } = await openPage(context);
    let mode = 'ok';
    await context.route('**/api/earthquakes*', (route) => {
      switch (mode) {
        case '503':
          return route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ ok: false, data: null, meta: {}, errors: [{ code: 'unavailable', message: 'SYNTHETIC outage', retryable: true }] }) });
        case 'html':
          return route.fulfill({ status: 502, contentType: 'text/html', body: '<html><body>Bad gateway</body></html>' });
        case 'badjson':
          return route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true,"data":' });
        case 'abort':
          return route.abort('failed');
        default:
          return route.fallback();
      }
    });
    await boot(page, base);
    await page.getByRole('button', { name: 'Disasters', exact: true }).click();
    const card = page.locator('section[aria-label="Earthquakes"]');
    await card.waitFor({ timeout: 5000 });
    const refresh = async () => {
      await card.getByRole('button', { name: 'Refresh now' }).click();
      await page.waitForTimeout(1200);
    };
    const good = (await counts(page))['earthquakes-points'];
    check('earthquakes were drawn before the failures', good === 18, good);
    for (const m of ['503', 'html', 'badjson', 'abort']) {
      mode = m;
      await refresh();
      const line = await card.innerText();
      const n = (await counts(page))['earthquakes-points'];
      check(`${m}: the last good records stay on the map`, n === good, `${n} drawn`);
      check(`${m}: the layer says it is showing the last good data and why`, /last good data/i.test(line), line.replace(/\s+/g, ' ').slice(0, 220));
    }
    mode = 'ok';
    await refresh();
    const line = await card.innerText();
    check('after the provider recovers the layer is back to normal', !/last good data/i.test(line) && /\d+ shown/.test(line), line.replace(/\s+/g, ' ').slice(0, 160));
    check('failures raised no uncaught page errors', log.pageErrors.length === 0, log.pageErrors[0]);
    await context.close();

    // 2. The live stream is blocked: the page falls back to polling and says so.
    const c2 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await c2.route('**/api/stream*', (route) => route.abort('failed'));
    const p2 = await openPage(c2);
    await boot(p2.page, base, { settle: 2500 });
    const chip = await p2.page.locator('header [role=status]').first().innerText();
    check('with the live stream blocked the chip says Polling', /Polling/.test(chip), chip);
    check('with the live stream blocked the data still arrives', (await counts(p2.page))['earthquakes-points'] === 18);
    check('blocked stream raised no uncaught page errors', p2.log.pageErrors.length === 0, p2.log.pageErrors[0]);
    await c2.close();

    // 3. The network goes away and comes back.
    const c3 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const p3 = await openPage(c3);
    await boot(p3.page, base, { settle: 1500 });
    await c3.setOffline(true);
    await p3.page.waitForTimeout(800);
    const off = await p3.page.locator('header [role=status]').first().innerText();
    check('when the browser goes offline the chip says Offline', /Offline/.test(off), off);
    check('offline: the map keeps what it had', (await counts(p3.page))['earthquakes-points'] === 18);
    await c3.setOffline(false);
    await p3.page.waitForTimeout(3500);
    const on = await p3.page.locator('header [role=status]').first().innerText();
    check('back online the chip no longer says Offline', !/Offline/.test(on), on);
    check('offline and back raised no uncaught page errors', p3.log.pageErrors.length === 0, p3.log.pageErrors[0]);
    await c3.close();

    // 4. Server-side refusals are answered in the same envelope.
    const c4 = await browser.newContext();
    const p4 = await openPage(c4);
    await p4.page.goto(`${base}/`);
    // 400 = not shaped like "<source>:<id>"; 404 = well formed but no such source or no such record.
    for (const [url, want] of [
      ['/api/cameras/does-not-exist', 400],
      ['/api/records/does-not-exist', 400],
      ['/api/cameras/nosuchsource:1', 404],
      ['/api/records/nosuchsource:1', 404],
      ['/api/cameras/windy-webcams:not-a-number', 400], // the Windy connector's own check: its ids are numeric
      ['/api/cameras/tfl-jamcams:no-such-camera', 404], // a real source that has no such record
      ['/api/cameras/nosuchsource:1/stream?verify=1', 404],
      ['/api/cameras/does-not-exist/stream?verify=1', 400],
      ['/api/nope', 404],
    ]) {
      const r = await json(p4.page, url);
      check(`${url} is refused with ${want}`, r.status === want, `${r.status} ${JSON.stringify(r.body?.errors?.[0] ?? r.body)?.slice(0, 120)}`);
    }
    const long = await json(p4.page, `/api/search?q=${'a'.repeat(500)}`);
    check('an absurdly long search is refused or trimmed, not crashed on', long.status < 500, long.status);
    await c4.close();
  },

  /** K: secrets, headers and request volume. */
  async K({ browser, base, baseNone, openPage }) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const { page, log } = await openPage(context);
    const bodies = [];
    page.on('response', async (r) => {
      const u = new URL(r.url());
      if (u.origin !== new URL(base).origin || u.pathname === '/api/stream' || u.pathname === '/harness/info') return;
      try {
        bodies.push({ url: u.pathname + u.search, text: await r.text(), headers: r.headers() });
      } catch {
        /* a body that is gone is not a leak */
      }
    });
    await boot(page, base, { settle: 1500 });
    await pickSearch(page, 'harbour', 'harbour, live playlist');
    await page.getByRole('button', { name: 'Check that it is live' }).click().catch(() => undefined);
    await page.waitForTimeout(1500);
    for (const u of ['/api/sources', '/api/health', '/api/cameras?bbox=-180,-85,180,85', '/api/flights?bbox=70,10,90,25', '/api/vessels?bbox=70,10,90,25', '/api/news', '/api/events', '/api/earthquakes', '/api/fires?bbox=70,10,90,25', '/api/weather', '/api/infrastructure?bbox=70,10,90,25', '/api/search?q=a', '/api/outbreaks', '/api/cyber', '/api/economy']) {
      const r = await json(page, u);
      bodies.push({ url: u, text: JSON.stringify(r.body), headers: r.headers });
    }
    const info = (await json(page, '/harness/info')).body;
    const sentinels = info.sentinels;
    check('the test server was started with made-up secrets to look for', sentinels.length >= 5, sentinels.length);
    const leakIn = (text) => sentinels.filter((s) => text.includes(s));
    const leaks = bodies.filter((b) => leakIn(b.text).length > 0).map((b) => b.url);
    check(`no made-up secret appears in any of ${bodies.length} API responses`, leaks.length === 0, leaks.join(', '));
    check('and none appears in a response header', !bodies.some((b) => leakIn(JSON.stringify(b.headers)).length > 0));
    check('and none appears in the server log', leakIn(info.logs.join('\n')).length === 0, info.logs.filter((l) => leakIn(l).length).slice(0, 2).join(' | '));
    const assets = [];
    for (const f of ['/', '/app.js', '/styles.css', '/app.css']) {
      const r = await page.request.get(abs(page, f));
      assets.push({ url: f, text: await r.text() });
    }
    check('no made-up secret appears in the page, script or style files the browser downloads', assets.every((a) => leakIn(a.text).length === 0));
    check('the browser bundle names no secret environment variable being read', assets.every((a) => !/process\.env\.(WINDY|LTA|511NY|OPENSKY|AISSTREAM|YOUTUBE|NASA_FIRMS|DATABASE)/.test(a.text)));
    const local = await page.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }));
    check('browser storage holds no secrets', leakIn(local).length === 0);

    // Headers on pages and on API answers.
    const idx = await page.request.get(abs(page, '/'));
    const api = await page.request.get(abs(page, '/api/health'));
    for (const [name, res] of [['page', idx], ['API', api]]) {
      const h = res.headers();
      check(`${name} responses carry a CSP that forbids framing and limits frames to the three embed hosts`, /frame-ancestors 'none'/.test(h['content-security-policy'] ?? '') && /frame-src https:\/\/www\.youtube\.com https:\/\/www\.youtube-nocookie\.com https:\/\/webcams\.windy\.com/.test(h['content-security-policy'] ?? ''), h['content-security-policy']);
      // Pages send the origin only across sites (so a provider can see which site embeds it, never the path); API answers send nothing.
      const wantReferrer = name === 'page' ? /^strict-origin-when-cross-origin$/ : /^no-referrer$/;
      check(`${name} responses carry nosniff, the intended referrer policy and a frame denial`, h['x-content-type-options'] === 'nosniff' && wantReferrer.test(h['referrer-policy'] ?? '') && /DENY/i.test(h['x-frame-options'] ?? ''), `referrer-policy: ${h['referrer-policy']}`);
    }
    check('API responses are not cached by shared caches without thought (cache-control present)', !!api.headers()['cache-control'], api.headers()['cache-control']);

    // Request volume while idle, and again while the tab is hidden.
    const snap = async () => (await json(page, '/harness/info')).body.requests;
    const delta = (a, b) => Object.fromEntries(Object.keys(b).map((k) => [k, (b[k] ?? 0) - (a[k] ?? 0)]).filter(([, v]) => v > 0));
    const t0 = await snap();
    await page.waitForTimeout(40000);
    const t1 = await snap();
    const idle = delta(t0, t1);
    note(`requests in 40 s of idling with the tab visible: ${JSON.stringify(idle)}`);
    check('idle polling stays modest (no route asked more than 8 times in 40 s)', Object.entries(idle).every(([k, v]) => k === '/harness/info' || v <= 8), JSON.stringify(idle));
    // Record every page-initiated API request (with when it happened) while the tab is hidden, so a stray one can be traced.
    const hiddenAt = Date.now();
    const hiddenReqs = [];
    const onReq = (r) => {
      const u = new URL(r.url());
      if (u.pathname.startsWith('/api/')) hiddenReqs.push(`${((Date.now() - hiddenAt) / 1000).toFixed(1)}s ${u.pathname}${u.search}`);
    };
    page.on('request', onReq);
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await page.waitForTimeout(1000);
    const h0 = await snap();
    await page.waitForTimeout(25000);
    const h1 = await snap();
    page.off('request', onReq);
    const hidden = delta(h0, h1);
    note(`requests in 25 s with the tab hidden: ${JSON.stringify(hidden)}`);
    note(`page-initiated API requests from the moment the tab was hidden: ${JSON.stringify(hiddenReqs)}`);
    check('nothing is polled while the tab is hidden', Object.entries(hidden).every(([k, v]) => k === '/harness/info' || v === 0), JSON.stringify(hidden));
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await page.waitForTimeout(2500);
    const v1 = await snap();
    check('coming back to the tab refreshes the data', Object.keys(delta(h1, v1)).some((k) => k !== '/harness/info'), JSON.stringify(delta(h1, v1)));
    check('no uncaught page errors', log.pageErrors.length === 0, log.pageErrors[0]);
    await context.close();
    void baseNone;
  },

  /**
   * L: a stored copy. The third test server has a stand-in for the PostgreSQL store holding ONE synthetic quake that no
   * (synthetic) provider call ever returns, so the only way the server can show it is as a copy saved earlier.
   */
  async L({ browser, base, baseStore, openPage }) {
    const id = 'usgs-earthquakes:stored-synthetic-1';
    const title = 'M 3.1 · SYNTHETIC stored place';
    const prefs = JSON.stringify({ saved: [{ id, title, category: 'earthquake', sourceName: 'USGS Earthquake Hazards Program', savedAt: new Date().toISOString(), position: null }] });
    const openSaved = async (origin) => {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      // Saved records live in the browser; seed one that points at the stored record.
      await context.addInitScript(([key, value]) => {
        try {
          if (!localStorage.getItem(key)) localStorage.setItem(key, value);
        } catch {
          /* storage unavailable: the check below will say so */
        }
      }, ['worldtrace.prefs.v1', prefs]);
      const { page, log } = await openPage(context);
      await boot(page, origin);
      await page.locator('nav[aria-label="Layers"]').getByRole('button', { name: /^Saved and alerts/ }).click();
      await page.getByRole('button', { name: 'SYNTHETIC stored place' }).first().click();
      await page.waitForTimeout(1500);
      return { context, page, log, text: await panelText(page) };
    };

    // With a store: the server can only offer its copy, and the interface must say so.
    const withStore = await openSaved(baseStore);
    const api = await json(withStore.page, `/api/records/${encodeURIComponent(id)}`);
    check('the server answers from its stored copy and says so in the data', api.status === 200 && api.body?.data?.fromStorage === true, `${api.status} ${JSON.stringify(api.body?.data?.fromStorage)}`);
    check('the response carries a note that this is a copy and when it was fetched', (api.body?.meta?.notes ?? []).some((n) => /copy that this server saved earlier, fetched \d{4}-\d{2}-\d{2}T/.test(n)), JSON.stringify(api.body?.meta?.notes));
    check('the copy keeps its own fetch time (about three hours ago), not "now"', Math.abs(Date.now() - 3 * 3600_000 - Date.parse(api.body?.data?.record?.fetchedAt ?? '')) < 5 * 60_000, api.body?.data?.record?.fetchedAt);
    check('the server judges the copy by its age: stale, not live', api.body?.data?.record?.freshness === 'stale', api.body?.data?.record?.freshness);
    await shot(withStore.page, 'L1-stored-copy');
    const t = withStore.text;
    check('opening a saved record shows the record panel', t.includes(title), t.replace(/\n/g, ' | ').slice(0, 200));
    check('the panel says "Stored copy" and why it may be out of date', /Stored copy\. This server saved this record earlier \(fetched [^)]+\) and could not get a newer one just now, so it may be out of date\./.test(t), t.replace(/\n/g, ' | ').slice(0, 300));
    // The freshness chip is drawn in capitals ("STALE", "CURRENT"); the lower-case word "current" also appears in the quake caveat ("the catalogue's current solution"), which is not a freshness claim.
    check('the panel labels the copy STALE and never CURRENT', /\bSTALE\b/.test(t) && !/\bCURRENT\b/.test(t), t.replace(/\n/g, ' | ').slice(0, 300));
    const search = await json(withStore.page, '/api/search?q=SYNTHETIC%20stored');
    check('search does not list the stored copy (it is not in the live index)', (search.body?.data?.hits ?? []).every((h) => h.record?.id !== id), JSON.stringify((search.body?.data?.hits ?? []).map((h) => h.record?.id)));
    const listed = await json(withStore.page, '/api/earthquakes');
    check('the earthquake layer lists only what the provider returned now, not the stored copy', (listed.body?.data ?? []).length > 0 && (listed.body?.data ?? []).every((r) => r.id !== id));

    // The health dialog names the storage state without an address.
    await withStore.page.keyboard.press('Escape');
    await withStore.page.getByRole('button', { name: /^Source health/ }).click();
    await withStore.page.waitForTimeout(600);
    const dlg = await withStore.page.locator('dialog[open]').innerText();
    check('health shows PostgreSQL as writing copies, with its counts', /PostgreSQL, writing copies/.test(dlg) && /rows written/.test(dlg), dlg.match(/Storage[^\n]*(\n[^\n]*){0,2}/)?.[0]);
    check('the health dialog shows no database address or password', !/postgres(ql)?:\/\//i.test(dlg) && !/password/i.test(dlg));
    check('no uncaught page errors (with a store)', withStore.log.pageErrors.length === 0, withStore.log.pageErrors[0]);
    await withStore.context.close();

    // Without a store: the same saved record cannot be read, and the interface must not invent a copy.
    const without = await openSaved(base);
    const gone = await json(without.page, `/api/records/${encodeURIComponent(id)}`);
    check('without a store the server has nothing for this record (404)', gone.status === 404 && gone.body?.errors?.[0]?.code === 'not_found', `${gone.status} ${gone.body?.errors?.[0]?.code}`);
    check('without a store the panel shows no record and no "Stored copy" notice', !/Stored copy\./.test(without.text) && !/\bSTALE\b/.test(without.text), without.text.replace(/\n/g, ' | ').slice(0, 300));
    check('without a store the panel says the record could not be read', /could not be read|may have left the view|withdrawn/i.test(without.text), without.text.replace(/\n/g, ' | ').slice(0, 300));
    await shot(without.page, 'L2-no-store');
    check('no uncaught page errors (without a store)', without.log.pageErrors.length === 0, without.log.pageErrors[0]);
    await without.context.close();
  },

  /**
   * M: the globe-easing guard (src/lib/map-camera.ts, wired in map-view.tsx).
   *
   * MapLibre 5 logs "Easing around a point is not supported under globe projection." when something asks its map to ease
   * about a point while the globe is drawn. Its own double-click zoom and the glide after a pinch or rotate do (read in its
   * source, not run). The stand-in map imitates that, and sends the same two requests. This shows that WORLDTRACE's guard keeps
   * them from reaching the map as such, changes nothing when the map is flat or drawn flat, and that the stand-in does warn
   * when the guard is bypassed. It cannot show what the real library does: that needs a double-click on a real globe.
   */
  async M({ browser, base, openPage }) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const { page, log } = await openPage(context);
    await boot(page, base);
    const EASING = /Easing around a point is not supported under globe projection/;
    const warned = () => page.evaluate(() => window.__mapStub.warnings.filter((w) => /Easing around a point/.test(w)).length);
    const lastEase = () => page.evaluate(() => window.__mapStub.moves.filter((m) => m.kind === 'easeTo').at(-1) ?? null);
    const lngLatAt = (x, y) => page.evaluate(([px, py]) => window.__mapStub.pageToLngLat(px, py), [x, y]);
    const near = (a, b) => Math.abs(a.lng - b.lng) < 1e-6 && Math.abs(a.lat - b.lat) < 1e-6;
    const target = { x: 520, y: 520 };
    const openSettings = async () => {
      await page.getByRole('button', { name: 'Settings', exact: true }).click();
      await page.waitForTimeout(300);
      return page.locator('dialog[open]');
    };

    // 1. The globe, zoomed out: where the warning appears.
    const v0 = await view(page);
    check('the map starts as a globe', v0.projection === 'globe', v0.projection);
    check('the starting zoom is one where MapLibre draws the globe', v0.zoom < 11, v0.zoom);
    const clicked = await lngLatAt(target.x, target.y);
    await page.mouse.dblclick(target.x, target.y);
    await page.waitForTimeout(300);
    const v1 = await view(page);
    const e1 = await lastEase();
    check('a double-click on the globe zooms in one level', Math.abs(v1.zoom - (v0.zoom + 1)) < 1e-6, `${v0.zoom} -> ${v1.zoom}`);
    check('towards the point that was clicked (the guard names it as the centre, since the globe cannot hold a point still)', near(v1.center, clicked), JSON.stringify([v1.center, clicked]));
    check('the request that reached the map carries no "around" point', e1 !== null && e1.around === null, JSON.stringify(e1));
    check('so MapLibre\'s warning about easing around a point was not triggered', (await warned()) === 0);

    await page.evaluate(() => window.__mapStub.glide('zoom'));
    const v2 = await view(page);
    const e2 = await lastEase();
    check('the glide after a pinch reaches the map without its "around" point', e2 !== null && e2.around === null && typeof e2.zoom === 'number', JSON.stringify(e2));
    check('it still applies the zoom', v2.zoom > v1.zoom, `${v1.zoom} -> ${v2.zoom}`);
    check('and ending a pinch does not recentre the map', near(v2.center, v1.center), JSON.stringify([v1.center, v2.center]));
    await page.evaluate(() => window.__mapStub.glide('rotate'));
    check('the glide after a rotate carries no point either', (await lastEase())?.around === null);
    check('no warning on the globe, in the stand-in\'s record or in the page console', (await warned()) === 0 && !log.console.some((m) => EASING.test(m.text)));
    await shot(page, 'M1-globe');

    // 2. The globe drawn flat (zoom 12 and up): MapLibre has no problem, and the guard must leave the request alone.
    await page.evaluate(() => window.__mapStub.maps[0].jumpTo({ zoom: 12.5, center: [24.94, 60.17] }));
    await page.waitForTimeout(200);
    const before = await lngLatAt(target.x, target.y);
    await page.mouse.dblclick(target.x, target.y);
    await page.waitForTimeout(300);
    const e3 = await lastEase();
    check('where the globe is drawn flat, the double-click reaches the map unchanged, point and all', e3 !== null && e3.around !== null && Math.abs(e3.around.lng - before.lng) < 1e-6 && e3.center === null, JSON.stringify(e3));
    check('and the clicked point stays where it was under the cursor', near(await lngLatAt(target.x, target.y), before));
    check('with no warning', (await warned()) === 0);

    // 3. The flat map: the same.
    let dlg = await openSettings();
    await dlg.getByRole('button', { name: 'Flat map' }).click();
    await page.keyboard.press('Escape');
    await page.evaluate(() => window.__mapStub.maps[0].jumpTo({ zoom: 3, center: [10, 50] }));
    await page.waitForTimeout(200);
    check('the flat map is on', (await view(page)).projection === 'mercator');
    const flatBefore = await lngLatAt(target.x, target.y);
    await page.mouse.dblclick(target.x, target.y);
    await page.waitForTimeout(300);
    const e4 = await lastEase();
    check('on the flat map the double-click reaches the map unchanged', e4 !== null && e4.around !== null && e4.center === null, JSON.stringify(e4));
    check('and zooms about the clicked point', near(await lngLatAt(target.x, target.y), flatBefore), JSON.stringify([await lngLatAt(target.x, target.y), flatBefore]));
    check('with no warning', (await warned()) === 0);

    // 4. Negative control: with the guard bypassed, the stand-in warns, as MapLibre would. (Run last: the stand-in tells each warning once.)
    dlg = await openSettings();
    await dlg.getByRole('button', { name: 'Globe' }).click();
    await page.keyboard.press('Escape');
    await page.evaluate(() => window.__mapStub.maps[0].jumpTo({ zoom: 3, center: [10, 50] }));
    await page.waitForTimeout(200);
    check('the globe is back on', (await view(page)).projection === 'globe');
    await page.evaluate(() => window.__mapStub.rawEaseTo({ zoom: 4, around: { lng: 0, lat: 0 } }));
    check('negative control: asked directly, bypassing the guard, the stand-in logs the warning', (await warned()) === 1 && log.console.some((m) => EASING.test(m.text)));
    check('no uncaught page errors', log.pageErrors.length === 0, log.pageErrors[0]);
    await context.close();
  },

  /**
   * N: a source that is slow, a source that is down, and long text in a narrow box (the second round of bug reports).
   *
   * It starts a test server of its own, with the wait for slow sources set to 1 s (the shipped default is 6 s; the default is
   * unit-tested), and tells it to HOLD two sources back: the Caltrans cameras (one source among many on a polled layer) and the
   * USGS earthquake catalogue (the only source of a layer that is read over the live stream). A held source answers only when it
   * is released, which is how a provider that takes a minute to reply looks to the server. It then shows what the interface
   * does meanwhile and after, in a real browser against the real routes:
   *   - the server answers for a layer in about the wait it was given, not when the slow source does, and says which source
   *     has not finished (HTTP 200, no error);
   *   - the layer card shows what it has, says "still loading" in a calm tone, marks the source "Loading", and shows no error;
   *   - the page asks again soon (not every minute), several requests for the slow source share ONE call to it, and nothing
   *     piles up;
   *   - when the source answers, its records appear within seconds, with no reload, over the poll and over the stream alike;
   *   - a source that is down is reported once on its card (not in the line and again in a box), also while it is left alone;
   *   - a long unbroken word inside a notice box wraps instead of pushing the layer panel wider on a phone.
   * It proves how WORLDTRACE behaves when a provider is slow or down. It says nothing about how any real provider behaves.
   */
  async N({ browser, baseNone, openPage, startServer }) {
    const slow = await startServer({ port: PORT_SLOW, extra: ['--soft=1'] });
    const control = async (query = '') => (await fetch(`${slow.base}/harness/gate?${query}`)).json();
    const held = await control('hold=caltrans-cctv,usgs-earthquakes');
    check('the test server holds two sources back: the Caltrans cameras and the USGS earthquake catalogue', held.held?.length === 2, JSON.stringify(held));

    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const { page, log } = await openPage(context);
    const pageReqs = [];
    page.on('request', (r) => {
      const u = new URL(r.url());
      if (u.pathname.startsWith('/api/')) pageReqs.push({ path: u.pathname, search: u.search, at: Date.now() });
    });
    const asked = (p) => pageReqs.filter((r) => r.path === p).length;
    const waitUntil = async (test, ms = 20000) => {
      const t = Date.now();
      while (Date.now() - t < ms) {
        if (await test().catch(() => false)) return Date.now() - t;
        await page.waitForTimeout(150);
      }
      return null;
    };
    const squash = (t) => t.replace(/\s+/g, ' ').trim();
    const shownIn = (t) => Number(/(\d+) shown/.exec(t)?.[1] ?? Number.NaN);
    const noticeBoxes = (card) => card.locator('[style*="color-mix"]').count();

    const bootedAt = Date.now();
    await boot(page, slow.base, { ready: null, settle: 0 });

    // 1. Cameras: one source among many is slow.
    await page.getByRole('button', { name: 'Cameras', exact: true }).click();
    const cams = page.locator('section[aria-label="Cameras"]');
    const camText = async () => squash(await cams.innerText());
    const camLine = async () => squash(await cams.locator('p[aria-live="polite"]').innerText());
    const firstCams = await waitUntil(async () => /\d+ shown/.test(await camLine()));
    check('the cameras layer shows the cameras of the sources that did answer, without waiting for the held one', firstCams !== null && Date.now() - bootedAt < 8000, `${Date.now() - bootedAt} ms after the page opened: ${await camLine()}`);
    const lineA = await camLine();
    const before = shownIn(lineA);
    check('its line says that one source is still loading', /1 source still loading/.test(lineA), lineA);
    check('and it is not worded as a failure or a warning: no problem, no "older read"', !/problem|older read|fail|left alone/i.test(lineA), lineA);
    check('no error box is shown on the card', (await noticeBoxes(cams)) === 0);
    // The source list is a folded section; a folded section has no rendered text, so it is opened before it is read.
    const sourceRows = async () => {
      const section = cams.locator('details', { has: page.locator('summary', { hasText: /^Sources \(/ }) });
      if ((await section.getAttribute('open')) === null) await section.locator('summary').click();
      return (await section.locator('li').allInnerTexts()).map(squash).filter((t) => /records/.test(t));
    };
    const rowsA = await sourceRows();
    const caltransA = rowsA.find((t) => /Caltrans/.test(t));
    check('the source list marks the Caltrans source "Loading"', !!caltransA && /loading/i.test(caltransA), caltransA ?? JSON.stringify(rowsA));
    check('and no other source is marked that way', rowsA.filter((t) => /loading/i.test(t)).length === 1, JSON.stringify(rowsA));
    await shot(page, 'N1-cameras-loading');

    // 2. Earthquakes: the only source of a streamed layer is slow.
    await page.getByRole('button', { name: 'Disasters', exact: true }).click();
    const quakes = page.locator('section[aria-label="Earthquakes"]');
    const quakeLine = async () => squash(await quakes.locator('p[aria-live="polite"]').innerText());
    const quakeWait = await waitUntil(async () => /Still loading/.test(await quakeLine()));
    check('the earthquake card says "Still loading" and what it waits for', quakeWait !== null && /Still loading\. Waiting for: .*USGS.*\. It will appear as soon as it answers\./.test(await quakeLine()), await quakeLine());
    check('no earthquake is drawn, and none is made up', ((await counts(page))['earthquakes-points'] ?? 0) === 0);
    check('the earthquake card shows no error box either', (await noticeBoxes(quakes)) === 0);
    await shot(page, 'N2-earthquakes-loading');

    // 3. The server on its own: a layer's answer does not wait for the slow source, and says which one has not finished.
    const camSearch = pageReqs.find((r) => r.path === '/api/cameras')?.search ?? '?bbox=-180,-90,180,90';
    const t0 = Date.now();
    const direct = await fetch(`${slow.base}/api/cameras${camSearch}`);
    const directMs = Date.now() - t0;
    const directBody = await direct.json();
    const directRecords = Array.isArray(directBody?.data) ? directBody.data : (directBody?.data?.records ?? []);
    const directSource = directBody?.meta?.sources?.find((x) => x.sourceId === 'caltrans-cctv');
    check('asked directly, the server answers in about the wait it was given (1 s), not when the slow source does', direct.status === 200 && directMs < 4000, `HTTP ${direct.status} after ${directMs} ms`);
    check('the answer is a success that carries the other cameras', directBody?.ok === true && directRecords.length === before, `ok=${directBody?.ok} ${directRecords.length} records, the page shows ${before}`);
    check('and says in its source list that the Caltrans source has not finished', directSource?.pending === true && (directBody?.errors ?? []).length === 0, JSON.stringify(directSource));

    // 4. The page asks again soon, and the slow source is still called only once.
    const again = await waitUntil(() => Promise.resolve(asked('/api/cameras') >= 2), 15000);
    check('the page reads the cameras again within a few seconds, not after their usual two minutes', again !== null, `${asked('/api/cameras')} reads`);
    await page.waitForTimeout(1500);
    const stHeld = await control();
    check('however many times it was asked, each slow source was started once (the requests shared one call)', stHeld.started?.['caltrans-cctv'] === 1 && stHeld.started?.['usgs-earthquakes'] === 1, JSON.stringify({ caltrans: stHeld.started?.['caltrans-cctv'], usgs: stHeld.started?.['usgs-earthquakes'] }));
    await page.getByRole('button', { name: 'Cameras', exact: true }).click().catch(() => undefined);
    check('after that second read the slow cameras are still reported as loading, and the cameras that arrived are still shown', /still loading/.test(await camLine()) && shownIn(await camLine()) === before, await camLine());
    check('one live stream is open, not several', asked('/api/stream') <= 2, `${asked('/api/stream')} stream requests`);
    await page.getByRole('button', { name: 'Disasters', exact: true }).click();

    // 5. Release both: the records appear without a reload and long before either layer's usual interval.
    const releasedAt = Date.now();
    await control('release=caltrans-cctv,usgs-earthquakes');
    const quakesBack = await waitUntil(async () => /\d+ shown/.test(await quakeLine()) && !/Still loading/.test(await quakeLine()));
    check('the earthquakes appear over the live stream within seconds of the answer', quakesBack !== null && quakesBack < 15000, `${quakesBack} ms after the release: ${await quakeLine()}`);
    check('and are drawn on the map', ((await counts(page))['earthquakes-points'] ?? 0) > 0, JSON.stringify(await counts(page)));
    check('the earthquake card no longer says it is waiting', !/Waiting for|still loading/i.test(await quakeLine()), await quakeLine());
    await page.getByRole('button', { name: 'Cameras', exact: true }).click();
    const camsBack = await waitUntil(async () => shownIn(await camLine()) === before + 1 && !/still loading/.test(await camLine()), 25000);
    note(`after the release the earthquakes took ${quakesBack} ms and the cameras ${camsBack} ms (total ${Date.now() - releasedAt} ms)`);
    check('the cameras read again by themselves and now include the Caltrans camera, within seconds', camsBack !== null && Date.now() - releasedAt < 30000, `${await camLine()}`);
    const rowsB = await sourceRows();
    check('no source is marked "Loading" any more', rowsB.length > 0 && !rowsB.some((t) => /loading/i.test(t)), JSON.stringify(rowsB));
    const stDone = await control();
    check('the slow sources were still called once each: the late answer was cached and served, not asked for again', stDone.started?.['caltrans-cctv'] === 1 && stDone.started?.['usgs-earthquakes'] === 1, JSON.stringify(stDone.started));
    const t1 = Date.now();
    const full = await (await fetch(`${slow.base}/api/cameras${camSearch}`)).json();
    check('asked directly again, the server now answers at once, with every camera and nothing pending', Date.now() - t1 < 800 && (Array.isArray(full?.data) ? full.data : (full?.data?.records ?? [])).length === before + 1 && !full?.meta?.sources?.some((x) => x.pending === true), `${Date.now() - t1} ms`);
    await shot(page, 'N3-recovered');

    // 6. A source that is down: reported once, also while it is being left alone.
    await control('fail=who-don');
    await page.getByRole('button', { name: 'Disasters', exact: true }).click();
    const sw = page.getByRole('switch', { name: 'Disease outbreak reports layer' });
    if ((await sw.getAttribute('aria-checked')) !== 'true') await sw.click();
    const outbreaks = page.locator('section[aria-label="Disease outbreak reports"]');
    const outLine = async () => squash(await outbreaks.locator('p[aria-live="polite"]').innerText());
    const outCard = async () => squash(await outbreaks.innerText());
    const down = await waitUntil(async () => /SYNTHETIC failure|unavailable|HTTP 503/i.test(await outLine()));
    check('a layer whose only source is down says so in its status line', down !== null, await outLine());
    const first = await outLine();
    const occurs = async (line) => (await outCard()).split(line.slice(0, 40)).length - 1;
    check('and the text appears once on the card, not again in a box under it', (await occurs(first)) === 1 && (await noticeBoxes(outbreaks)) === 0, `${await occurs(first)} times, ${await noticeBoxes(outbreaks)} boxes`);
    await outbreaks.getByRole('button', { name: /Refresh now/ }).click();
    const left = await waitUntil(async () => /left alone/i.test(await outLine()), 15000);
    const second = await outLine();
    check('"Refresh now" while the source is being left alone explains the wait, with the number of failed attempts', left !== null && /left alone after \d+ failed attempt\(s\); retrying in \d+ s/.test(second), second);
    check('and that explanation also appears once on the card', (await occurs(second)) === 1 && (await noticeBoxes(outbreaks)) === 0, `${await occurs(second)} times`);
    check('the "Refresh now" button is usable again afterwards', await outbreaks.getByRole('button', { name: /Refresh now/ }).isEnabled());
    await shot(page, 'N4-source-down');
    await control('recover=who-don');

    check('no uncaught page errors', log.pageErrors.length === 0, log.pageErrors[0]);
    const consoleBad = unexpectedConsole(log).filter((m) => !/Failed to load resource/.test(m.text));
    check('the console has nothing but the browser\'s own lines about the answers that were refused on purpose', consoleBad.length === 0, JSON.stringify(consoleBad.slice(0, 3)));
    await context.close();

    // 7. A long unbroken word in a notice box, on a phone: it wraps, and the panel does not grow sideways.
    const phone = await browser.newContext({ viewport: { width: 360, height: 740 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    const second2 = await openPage(phone);
    const p2 = second2.page;
    await boot(p2, baseNone, { settle: 1200 });
    await p2.getByRole('button', { name: 'Cameras', exact: true }).click();
    await p2.waitForTimeout(500);
    const card = p2.locator('section[aria-label="Cameras"]');
    const notice = card.locator('[style*="color-mix"]', { hasText: 'request-for-api.html' }).first();
    check('on a phone, with no key set, the card names the registration address of the source that needs one', (await notice.count()) === 1, squash(await card.innerText()).slice(0, 300));
    const fit = (el) => ({ sw: el.scrollWidth, cw: el.clientWidth, right: Math.round(el.getBoundingClientRect().right), page: window.innerWidth });
    const real = await notice.evaluate(fit);
    check('that notice fits inside the screen', real.sw <= real.cw + 1 && real.right <= real.page, JSON.stringify(real));
    check('and the page has no sideways scroll', !(await hasHorizontalOverflow(p2)));
    const stress = await notice.evaluate((el) => {
      const probe = document.createElement('span');
      probe.textContent = 'x'.repeat(140);
      el.append(probe);
      const measure = () => ({ sw: el.scrollWidth, cw: el.clientWidth });
      const withRule = measure();
      el.style.overflowWrap = 'normal';
      const without = measure();
      el.style.overflowWrap = '';
      probe.remove();
      return { withRule, without };
    });
    check('a 140-character word added to that notice wraps inside it', stress.withRule.sw <= stress.withRule.cw + 1, JSON.stringify(stress));
    check('negative control: with the wrapping rule switched off the same word does overflow, so this check can fail', stress.without.sw > stress.without.cw + 1, JSON.stringify(stress));
    const flyout = await p2.evaluate(() => {
      const el = document.querySelector('aside[aria-label="Cameras layers"]');
      return el ? { sw: el.scrollWidth, cw: el.clientWidth } : null;
    });
    check('the layer panel itself does not scroll sideways', flyout !== null && flyout.sw <= flyout.cw + 1, JSON.stringify(flyout));
    await shot(p2, 'N5-phone-notice');
    check('no uncaught page errors on the phone', second2.log.pageErrors.length === 0, second2.log.pageErrors[0]);
    await phone.close();
    slow.stop();
  },

  /**
   * O: the two hints Chrome's Issues panel gave on a real run (reported 2026-12-05), kept from coming back.
   *   - A "Near each other" group opens and closes with a button of its own and "Show" is a second button beside it, so no
   *     button, link or field sits inside a <summary> (an interactive element inside an interactive one).
   *   - Every input, select and textarea has an id or a name, and no id is used twice, in the top bar, the Layers menu and
   *     the phone menu.
   * It proves how WORLDTRACE's own markup behaves in this stand-in browser. Chrome's own Issues panel is the real check.
   */
  async O({ browser, openPage, startServer }) {
    const srv = await startServer({ port: PORT_CLUSTER, extra: ['--cluster'] });
    const nestedInteractive = (p) =>
      p.evaluate(() => [...document.querySelectorAll('summary button, summary a, summary input, summary select, summary textarea, summary [role=button], summary [tabindex]')].map((n) => n.outerHTML.slice(0, 90)));
    const fieldReport = (p) =>
      p.evaluate(() => {
        const skip = new Set(['hidden', 'submit', 'button', 'reset', 'image']);
        const fields = [...document.querySelectorAll('input, select, textarea')].filter((el) => !(el instanceof HTMLInputElement && skip.has(el.type)));
        const ids = fields.map((el) => el.id).filter((id) => id !== '');
        return {
          count: fields.length,
          missing: fields.filter((el) => el.id === '' && !el.getAttribute('name')).map((el) => el.outerHTML.slice(0, 110)),
          duplicates: [...new Set(ids.filter((id, i) => ids.indexOf(id) !== i))],
        };
      });
    const fieldsOk = async (p, what, atLeast) => {
      const r = await fieldReport(p);
      check(`${what}: every field has an id or a name`, r.count >= atLeast && r.missing.length === 0, JSON.stringify(r));
      check(`${what}: no id is used twice`, r.duplicates.length === 0, JSON.stringify(r.duplicates));
    };

    // Desktop.
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const { page, log } = await openPage(context);
    await boot(page, srv.base, { settle: 1500 });
    const panel = page.locator(PANEL);
    await panel.getByText('Near each other').first().waitFor({ timeout: 10000 });
    const toggles = panel.locator('button[aria-expanded]', { hasText: /\d+ records/ });
    await toggles.first().waitFor({ timeout: 10000 }).catch(() => undefined);
    check('the panel shows one group of records that sit near each other (the synthetic quake and the synthetic event beside it)', (await toggles.count()) === 1, `${await toggles.count()} groups: ${(await panelText(page)).replace(/\s+/g, ' ').slice(0, 300)}`);
    const toggle = toggles.first();
    const row = toggle.locator('xpath=ancestor::li[1]');
    const BESIDE = /SYNTHETIC volcano activity beside a quake/;
    check('the group starts closed: aria-expanded is false, no list is named, no member is listed', (await toggle.getAttribute('aria-expanded')) === 'false' && (await toggle.getAttribute('aria-controls')) === null && !BESIDE.test(await row.innerText()));
    check('the row button does not contain another button', (await toggle.locator('button, a, input, select').count()) === 0);
    await toggle.click();
    check('clicking the row opens the group and says so (aria-expanded is true)', (await toggle.getAttribute('aria-expanded')) === 'true');
    const opened = await row.innerText();
    check('the open group lists both records', BESIDE.test(opened) && /SYNTHETIC place q5/.test(opened), opened.replace(/\s+/g, ' ').slice(0, 220));
    const controls = await toggle.getAttribute('aria-controls');
    check('the button names the list it opens, and that list exists', !!controls && (await page.evaluate((id) => document.getElementById(id)?.tagName ?? null, controls)) === 'UL', String(controls));
    await toggle.click();
    check('clicking again closes it', (await toggle.getAttribute('aria-expanded')) === 'false' && !BESIDE.test(await row.innerText()));

    await row.getByRole('button', { name: 'Show', exact: true }).click();
    let v = null;
    for (let i = 0; i < 50; i++) {
      v = await view(page);
      if (v && Math.abs(v.center.lng - 142.0) < 1 && Math.abs(v.center.lat - 38.0) < 1 && v.zoom > 5.5) break;
      await page.waitForTimeout(150);
    }
    check('"Show" flies the map to the group', Boolean(v) && Math.abs(v.center.lng - 142.0) < 1 && Math.abs(v.center.lat - 38.0) < 1 && v.zoom > 5.5, JSON.stringify(v && { center: v.center, zoom: v.zoom }));
    check('and "Show" does not open the group', (await toggle.getAttribute('aria-expanded')) === 'false');

    check('no button, link or field sits inside a <summary> anywhere on the page', (await nestedInteractive(page)).length === 0, JSON.stringify(await nestedInteractive(page)));
    await fieldsOk(page, 'top bar and timeline', 3);
    await page.locator('header').getByRole('button', { name: 'Layers', exact: true }).click();
    await page.getByRole('dialog', { name: 'Find a layer' }).locator('input').waitFor({ timeout: 5000 });
    await fieldsOk(page, 'with the Layers menu open', 4);

    // The checks above can fail: add what Chrome complained about and see that they say so.
    await page.evaluate(() => {
      const d = document.createElement('details');
      d.innerHTML = '<summary>probe <button type="button">x</button></summary>';
      const f = document.createElement('input');
      f.type = 'text';
      document.body.append(d, f);
      window.__probe = [d, f];
    });
    check('negative control: a button inside a <summary> and a field with no id or name, both added by the test, are reported', (await nestedInteractive(page)).length === 1 && (await fieldReport(page)).missing.length === 1);
    await page.evaluate(() => window.__probe.forEach((n) => n.remove()));
    check('no uncaught page errors on the desktop', log.pageErrors.length === 0, log.pageErrors[0]);
    const bad = unexpectedConsole(log);
    check('the console has only the expected refusals of the made-up outside hosts', bad.length === 0, JSON.stringify(bad.slice(0, 3)));
    await shot(page, 'O1-desktop');
    await context.close();

    // Phone: the top bar and the "More" menu both hold the country picker, so their ids must differ.
    const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    const second = await openPage(phone);
    await boot(second.page, srv.base, { settle: 1000 });
    await second.page.getByRole('button', { name: 'More', exact: true }).click();
    await second.page.getByRole('textbox', { name: 'Find a layer' }).waitFor({ timeout: 5000 });
    await fieldsOk(second.page, 'with the phone menu open', 4);
    check('the phone menu holds a second country picker and both have an id', (await second.page.locator('select').count()) >= 2);
    check('no uncaught page errors on the phone', second.log.pageErrors.length === 0, second.log.pageErrors[0]);
    await shot(second.page, 'O2-phone-menu');
    await phone.close();
    srv.stop();
  },
};

/* ------------------------------------------------------------------ */
/* Run                                                                 */
/* ------------------------------------------------------------------ */

const started = Date.now();
await withRig(async (rig) => {
  for (const [name, fn] of Object.entries(scenarios)) {
    if (only && !only.has(name)) continue;
    scenario = name;
    const t = Date.now();
    try {
      await fn(rig);
    } catch (e) {
      check('scenario ran to the end', false, String(e?.stack ?? e).split('\n').slice(0, 4).join(' / '));
    }
    console.log(`scenario ${name} done in ${((Date.now() - t) / 1000).toFixed(1)} s`);
  }
});

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed in ${((Date.now() - started) / 1000).toFixed(0)} s`);
for (const f of failed) console.log(` FAIL [${f.scenario}] ${f.name}${f.detail ? ` — ${f.detail.slice(0, 300)}` : ''}`);
if (shotDir) writeFileSync(path.join(shotDir, 'results.json'), JSON.stringify(results, null, 1));
process.exit(failed.length ? 1 : 0);
