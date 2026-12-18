/**
 * Asks each data source ONCE, through the same connector code the server uses, and records what actually came back.
 * Run it on a machine with internet access. The environment WORLDTRACE was built in had none, so until you run this
 * nothing in this repository has been confirmed against a real provider.
 *
 *   npm run probe                          every source that needs no key or has its key set
 *   npm run probe -- --only=usgs-earthquakes,gdacs
 *   npm run probe -- --include-costly      also YouTube live discovery (one search = 100 of 10,000 daily quota units)
 *   npm run probe -- --india=off           skip the second pass over the Andhra Pradesh region
 *   npm run probe -- --ais-wait=30         seconds to listen for AIS reports (default 20)
 *   npm run probe -- --no-write            print only; do not write docs/probe-results.json
 *   npm run probe -- --strict              exit 1 if any source failed
 *
 * What an outcome means (and nothing more):
 *   ok              the provider answered and the connector parsed at least one record in the area asked
 *   ok_empty        the provider answered and nothing was found in the area asked. That is NOT a failure and says nothing
 *                   about coverage: a quiet area, or a day with no detections, looks the same.
 *   failed          the provider did not answer usefully; the error class and a scrubbed message are recorded
 *   not_configured  the key this source needs is not set, so it was not asked
 *   skipped         deliberately not asked (it costs quota; see --include-costly)
 *
 * Your keys are sent only to their own providers, by the same connector code the server runs. Nothing is sent anywhere
 * else, and no key is ever printed or written. Results go to docs/probe-results.json; `npm run docs:sources` then
 * shows them next to each source in docs/DATA_SOURCES.md.
 */
import { writeFileSync } from 'node:fs';
import type { BBox } from '../src/core/types.ts';
import type { Connector } from '../src/core/connector.ts';
import { createEnvReader } from '../src/core/env.ts';
import { silentLogger } from '../src/core/log.ts';
import { runSource } from '../src/core/run-source.ts';
import { createApp } from '../src/server/app.ts';
import { loadEnv } from './load-env.ts';

const RESULTS = new URL('../docs/probe-results.json', import.meta.url);

const argv = process.argv.slice(2);
const flag = (name: string): boolean => argv.includes(`--${name}`);
const opt = (name: string): string | undefined => argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);

const only = opt('only')?.split(',').map((s) => s.trim()).filter(Boolean);
const includeCostly = flag('include-costly');
const indiaPass = (opt('india') ?? 'on') !== 'off';
const aisWaitSec = Math.max(5, Math.min(120, Number(opt('ais-wait') ?? 20) || 20));
const write = !flag('no-write');

/** Small areas, chosen so that "nothing found" is unlikely to be only a quiet place. */
const AREAS: Record<string, { label: string; bbox: BBox }> = {
  london: { label: 'central London', bbox: [-0.6, 51.3, 0.3, 51.7] },
  singapore: { label: 'Singapore Strait', bbox: [103.5, 1.0, 104.3, 1.5] },
  andhra: { label: 'Andhra Pradesh region', bbox: [78.0, 15.5, 81.0, 18.0] },
  andhraCoast: { label: 'Bay of Bengal off Visakhapatnam', bbox: [82.8, 17.2, 84.2, 18.2] },
};

/** Which areas each area-based source is asked about (first = a busy place; later = India). Others are asked once, worldwide. */
const PLAN: Record<string, { areas: string[]; india: string | null }> = {
  'windy-webcams': { areas: ['london'], india: 'andhra' },
  'adsb-lol': { areas: ['london'], india: 'andhra' },
  'adsb-fi': { areas: ['london'], india: 'andhra' },
  opensky: { areas: ['london'], india: 'andhra' },
  'nasa-firms': { areas: ['andhra'], india: null },
  'open-meteo': { areas: ['london'], india: 'andhra' },
  'sensor-community': { areas: ['london'], india: 'andhra' },
  'open-meteo-aqi': { areas: ['london'], india: 'andhra' },
  ourairports: { areas: ['andhra'], india: null },
};

type Outcome = 'ok' | 'ok_empty' | 'failed' | 'not_configured' | 'skipped';

interface ProbeResult {
  id: string;
  area: string;
  outcome: Outcome;
  records: number;
  ms: number;
  note: string;
  firstRecordId: string | null;
}

const env = createEnvReader(loadEnv());
const secrets = env.secretValues();
const scrub = (text: string): string => secrets.reduce((t, s) => t.replaceAll(s, '[secret]'), text).replace(/\s+/g, ' ').slice(0, 300);

// No store: a probe must never touch a database, whatever DATABASE_URL says.
const app = createApp({ env: loadEnv(), log: silentLogger, store: null });
const rt = app.rt;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function ask(c: Connector, areaKey: string | null, q: string | null = null): Promise<ProbeResult> {
  const id = c.def.id;
  const area = areaKey ? AREAS[areaKey] : undefined;
  const label = area ? area.label : 'worldwide list';
  const started = Date.now();
  const res = await runSource(rt, c, { bbox: c.bboxMode === 'native' && area ? area.bbox : null, limit: 25, q, params: {}, signal: AbortSignal.timeout(45_000) });
  const ms = Date.now() - started;
  if (res.error) {
    const e = res.error;
    if (e.code === 'not_configured') return { id, area: label, outcome: 'not_configured', records: 0, ms, note: scrub(e.message), firstRecordId: null };
    return { id, area: label, outcome: 'failed', records: 0, ms, note: scrub(`${e.code}: ${e.message}`), firstRecordId: null };
  }
  const n = res.records.length;
  return {
    id,
    area: label,
    outcome: n > 0 ? 'ok' : 'ok_empty',
    records: n,
    ms,
    note: n > 0 ? '' : scrub(res.report.message ?? 'The provider answered; nothing in the area asked.'),
    firstRecordId: res.records[0]?.id ?? null,
  };
}

/** AISstream is a WebSocket: open it, listen for a while, then count what arrived. */
async function askAis(c: Connector): Promise<ProbeResult[]> {
  const ais = app.ais;
  if (!ais) return [];
  const id = c.def.id;
  const boxes = [AREAS['singapore'], ...(indiaPass ? [AREAS['andhraCoast']] : [])].filter((b): b is { label: string; bbox: BBox } => b !== undefined);
  if (rt.env.missing(c.def.requiredEnvVars).length > 0) {
    return boxes.map((b) => ({ id, area: b.label, outcome: 'not_configured' as const, records: 0, ms: 0, note: `${c.def.name} needs ${c.def.requiredEnvVars.join(' and ')} to be set.`, firstRecordId: null }));
  }
  const started = Date.now();
  // The first call opens the connection and subscribes; the box must be asked about before reports can arrive for it.
  for (const b of boxes) await runSource(rt, c, { bbox: b.bbox, limit: 25, q: null, params: {} });
  const deadline = Date.now() + aisWaitSec * 1000;
  while (Date.now() < deadline) {
    const st = ais.getClient()?.status();
    if (st?.state === 'auth_failed') break;
    if (st && st.positions >= 25) break;
    await sleep(500);
  }
  const st = ais.getClient()?.status();
  const ms = Date.now() - started;
  const out: ProbeResult[] = [];
  for (const b of boxes) {
    const { vessels } = ais.store.query(b.bbox, Date.now(), 25);
    const base = { id, area: b.label, ms, firstRecordId: vessels[0] ? `aisstream:${vessels[0].mmsi}` : null };
    if (st?.state === 'auth_failed') out.push({ ...base, outcome: 'failed', records: 0, note: 'auth_failed: AISstream rejected the API key.' });
    else if (vessels.length > 0) out.push({ ...base, outcome: 'ok', records: vessels.length, note: `${st?.messages ?? 0} messages received in ${aisWaitSec} s` });
    else if (st && st.messages > 0) out.push({ ...base, outcome: 'ok_empty', records: 0, note: `Connected; ${st.messages} messages arrived, none inside this area.` });
    else out.push({ ...base, outcome: 'failed', records: 0, note: scrub(`No AIS report arrived in ${aisWaitSec} s (connection ${st?.state ?? 'unknown'}${st?.lastError ? `: ${st.lastError}` : ''}).`) });
  }
  ais.getClient()?.stop();
  return out;
}

const results: ProbeResult[] = [];
const connectors = rt.registry.list().filter((c) => !only || only.includes(c.def.id));
if (only) {
  const unknown = only.filter((id) => !rt.registry.get(id));
  if (unknown.length > 0) {
    console.error(`Unknown source id(s): ${unknown.join(', ')}. See docs/DATA_SOURCES.md for the ids.`);
    process.exit(2);
  }
}

console.log(`WORLDTRACE probe, ${new Date().toISOString()}, Node ${process.version}`);
console.log('Each source is asked once. Keys are sent only to their own providers and are never printed.\n');

for (const c of connectors) {
  const id = c.def.id;
  try {
    if (id === 'aisstream') {
      results.push(...(await askAis(c)));
    } else if (id === 'youtube-live-discovery' && !includeCostly) {
      results.push({ id, area: 'worldwide list', outcome: 'skipped', records: 0, ms: 0, note: 'One search costs 100 of the default 10,000 daily quota units. Add --include-costly to ask it.', firstRecordId: null });
    } else if (id === 'youtube-live-discovery') {
      results.push(await ask(c, null, 'live city webcam'));
    } else {
      const plan = PLAN[id];
      if (c.bboxMode === 'native' && plan) {
        for (const a of plan.areas) results.push(await ask(c, a));
        if (indiaPass && plan.india) results.push(await ask(c, plan.india));
      } else {
        results.push(await ask(c, null));
      }
    }
  } catch (e) {
    // runSource never throws; this is a bug in the probe or in a connector and must be visible, not hidden.
    results.push({ id, area: 'n/a', outcome: 'failed', records: 0, ms: 0, note: scrub(`probe error: ${e instanceof Error ? e.message : String(e)}`), firstRecordId: null });
  }
  const last = results.filter((r) => r.id === id);
  for (const r of last) {
    console.log(`${r.outcome.padEnd(14)} ${id.padEnd(26)} ${r.area.padEnd(34)} ${String(r.records).padStart(5)} rec ${String(r.ms).padStart(6)} ms${r.note ? '  ' + r.note : ''}`);
  }
  await sleep(400);
}

const count = (o: Outcome): number => results.filter((r) => r.outcome === o).length;
console.log(`\n${count('ok')} ok, ${count('ok_empty')} ok_empty (answered, nothing in that area), ${count('failed')} failed, ${count('not_configured')} not configured, ${count('skipped')} skipped.`);

if (write) {
  // One entry per source for docs:sources (the best outcome across the areas asked), plus every area in `areas`.
  const rank: Record<Outcome, number> = { ok: 0, ok_empty: 1, failed: 2, not_configured: 3, skipped: 4 };
  const perSource = [...new Set(results.map((r) => r.id))].map((id) => {
    const rows = results.filter((r) => r.id === id);
    const best = [...rows].sort((a, b) => rank[a.outcome] - rank[b.outcome])[0];
    return {
      id,
      outcome: best?.outcome ?? 'failed',
      note: rows.map((r) => `${r.area}: ${r.outcome}${r.records > 0 ? ` (${r.records} records)` : ''}${r.outcome === 'failed' ? ` - ${r.note}` : ''}`).join('; '),
      areas: rows,
    };
  });
  writeFileSync(RESULTS, JSON.stringify({ probedAt: new Date().toISOString(), node: process.version, results: perSource }, null, 2) + '\n');
  console.log('Wrote docs/probe-results.json. Run `npm run docs:sources` to show it in docs/DATA_SOURCES.md.');
}

await app.store?.close();
process.exitCode = flag('strict') && count('failed') > 0 ? 1 : 0;
// The AIS socket and provider keep-alive sockets can hold the process open; the probe is finished.
setTimeout(() => process.exit(process.exitCode ?? 0), 200).unref();
