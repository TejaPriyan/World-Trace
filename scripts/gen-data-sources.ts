/**
 * Writes docs/DATA_SOURCES.md from the typed source registry (src/connectors/**) and the list of documented-but-not-read
 * sources (src/core/documented-sources.ts), so the document cannot drift from the code.
 *
 *   npm run docs:sources              rewrite docs/DATA_SOURCES.md
 *   npm run docs:sources -- --check   change nothing; exit 1 if the file on disk is not what would be written
 *   npm run docs:sources -- --stdout  print the document instead of writing it
 *
 * If docs/probe-results.json exists (written by `npm run probe` on a machine with internet access), its outcome per source
 * is shown in a "Live probe" column. Without it, every source shows "not probed", which is the truth for this repository as
 * it was built: its build environment could not reach any provider.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import type { AuthType, DataMode, SourceDefinition } from '../src/core/registry.ts';
import { DOCUMENTED_SOURCES } from '../src/core/documented-sources.ts';
import type { DocumentedSource } from '../src/core/documented-sources.ts';
import { createConnectors } from '../src/server/connectors.ts';

const OUT = new URL('../docs/DATA_SOURCES.md', import.meta.url);
const PROBE_FILE = new URL('../docs/probe-results.json', import.meta.url);

const args = new Set(process.argv.slice(2));

/* ---------------------------------------------------------------- vocabulary */

const AUTH_TEXT: Record<AuthType, string> = {
  none: 'No key or account',
  api_key_header: 'API key, sent in a request header',
  api_key_query: 'API key, sent as a query parameter',
  api_key_path: 'API key, sent as one segment of the URL path',
  api_key_message: 'API key, sent inside the first message of a WebSocket session',
  oauth2_client_credentials: 'OAuth 2 client credentials (client id and secret, exchanged for a short-lived token)',
  registration_required: 'Registration required',
};

const MODE_TEXT: Record<DataMode, string> = {
  realtime_stream: 'Real-time stream',
  near_realtime: 'Near real-time (polled)',
  periodic: 'Published periodically',
  static_reference: 'Static reference data',
  calculated: 'Calculated by WORLDTRACE',
  directory: 'Discovery on request (a directory, not a feed)',
};

const TRUST_TEXT: Record<string, string> = {
  directly_observed: 'observed (a sensor or broadcast saw it)',
  provider_reported: 'provider-reported',
  satellite_detected: 'satellite-detected (not confirmed on the ground)',
  news_reported: 'news-reported',
  estimated: 'estimated (model output)',
  calculated: 'calculated by WORLDTRACE',
  unverified: 'unverified',
};

const COMMERCIAL_TEXT: Record<string, string> = { yes: 'yes', no: 'no', conditional: 'conditional', unknown: 'not established' };

const CATEGORY_TITLE: Record<string, string> = {
  camera: 'Cameras',
  aircraft: 'Aircraft',
  vessel: 'Ships',
  earthquake: 'Earthquakes',
  natural_event: 'Natural events',
  fire: 'Fire detections',
  warning: 'Official warnings',
  news: 'News',
  outbreak: 'Disease outbreaks',
  weather: 'Weather',
  infrastructure: 'Infrastructure',
  cyber: 'Cybersecurity',
  economy: 'Economy',
  satellite: 'Satellites',
  launch: 'Launches',
  conflict: 'Conflict',
  market: 'Markets',
  air_quality: 'Air quality',
  multiple: 'Several categories',
};

const EVIDENCE: readonly { level: SourceDefinition['verification']['level']; meaning: string }[] = [
  { level: 'live-probed', meaning: 'A request from a networked machine succeeded (recorded by `npm run probe`). Never claimed from the build environment.' },
  { level: 'docs-read', meaning: 'The provider\'s own documentation page was read.' },
  { level: 'sample-seen', meaning: 'A real sample payload was seen through a page-fetching tool. That tool can return a cached copy, so this is not a probe.' },
  { level: 'search-only', meaning: 'Seen only in search results or in third-party write-ups.' },
  { level: 'unverified', meaning: 'Implemented from prior knowledge of the provider\'s API and not yet confirmed.' },
];

const STATUS_TEXT: Record<DocumentedSource['status'], string> = {
  manual_only: 'Manual discovery only',
  none_found: 'None found',
  locations_only: 'Locations only, no media',
  to_verify: 'Exists; not verified, not integrated',
  not_implemented: 'Planned; no connector in this build',
};

/** What the brief asked for, by name, and the id it maps to. A name that maps to nothing stops the generator. */
const BRIEF: readonly { name: string; id: string }[] = [
  { name: 'Windy Webcams API v3', id: 'windy-webcams' },
  { name: 'Singapore LTA DataMall', id: 'lta-traffic-images' },
  { name: '511NY', id: '511ny-cameras' },
  { name: 'YouTube Data API (live discovery)', id: 'youtube-live-discovery' },
  { name: 'OpenCCTV directory (manual discovery only)', id: 'opencctv-directory' },
  { name: 'adsb.lol', id: 'adsb-lol' },
  { name: 'OpenSky Network', id: 'opensky' },
  { name: 'AISstream', id: 'aisstream' },
  { name: 'GDELT DOC', id: 'gdelt-doc' },
  { name: 'USGS earthquakes', id: 'usgs-earthquakes' },
  { name: 'NASA EONET', id: 'nasa-eonet' },
  { name: 'NASA FIRMS', id: 'nasa-firms' },
  { name: 'GDACS', id: 'gdacs' },
  { name: 'NWS alerts', id: 'nws-alerts' },
  { name: 'WHO Disease Outbreak News', id: 'who-don' },
  { name: 'Open-Meteo', id: 'open-meteo' },
  { name: 'OpenStreetMap / Overpass', id: 'osm-overpass' },
  { name: 'World Bank', id: 'worldbank' },
  { name: 'OurAirports', id: 'ourairports' },
  { name: 'CelesTrak', id: 'celestrak' },
  { name: 'Launch Library', id: 'launch-library-2' },
  { name: 'OpenAQ (air quality)', id: 'openaq' },
  { name: 'CISA Known Exploited Vulnerabilities', id: 'cisa-kev' },
  { name: 'UCDP', id: 'ucdp' },
  { name: 'Prediction markets', id: 'prediction-markets' },
];

/* ------------------------------------------------------------------- helpers */

const cell = (s: string): string => s.replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').trim();
const code = (s: string): string => '`' + s.replace(/`/g, "'") + '`';
const list = (items: readonly string[]): string => (items.length === 0 ? 'none' : items.map(code).join(', '));

function readProbe(): Map<string, { outcome: string; at: string; note: string }> {
  const out = new Map<string, { outcome: string; at: string; note: string }>();
  if (!existsSync(PROBE_FILE)) return out;
  try {
    const parsed = JSON.parse(readFileSync(PROBE_FILE, 'utf8')) as { probedAt?: string; results?: { id: string; outcome: string; note?: string }[] };
    for (const r of parsed.results ?? []) out.set(r.id, { outcome: r.outcome, at: parsed.probedAt ?? 'unknown date', note: r.note ?? '' });
  } catch {
    // An unreadable probe file is treated as no probe, never as a pass.
  }
  return out;
}

function integrationDetail(d: SourceDefinition): string {
  const parts: string[] = [];
  if (d.requiredEnvVars.length > 0) parts.push(`needs ${d.requiredEnvVars.map(code).join(' + ')}`);
  else if (d.authType === 'oauth2_client_credentials') parts.push('works without credentials at a lower limit; credentials raise it');
  else parts.push('no key needed');
  if (d.fallbackFor) parts.push(`used as a fallback for ${code(d.fallbackFor)}`);
  if (!d.enabled) parts.push('disabled by default');
  return parts.join('; ');
}

function integration(d: SourceDefinition): string {
  return `Implemented; ${integrationDetail(d)}`;
}

function accessShort(d: SourceDefinition): string {
  if (d.requiredEnvVars.length > 0) return 'key needed';
  if (d.authType === 'oauth2_client_credentials') return 'optional credentials';
  if (d.optionalEnvVars && d.optionalEnvVars.length > 0) return 'no key (optional key)';
  return 'no key';
}

/* -------------------------------------------------------------------- render */

function render(): string {
  const { connectors } = createConnectors();
  const defs = connectors.map((c) => ({ def: c.def, bboxMode: c.bboxMode }));
  const ids = new Set(defs.map((x) => x.def.id));
  const documentedIds = new Set(DOCUMENTED_SOURCES.map((s) => s.id));
  const probe = readProbe();

  for (const b of BRIEF) {
    if (!ids.has(b.id) && !documentedIds.has(b.id)) throw new Error(`The brief names "${b.name}" (${b.id}) but it is neither a connector nor a documented source.`);
  }
  for (const d of DOCUMENTED_SOURCES) {
    if (ids.has(d.id)) throw new Error(`${d.id} is both a connector and a documented-only source.`);
  }

  const byLevel = new Map<string, number>();
  for (const { def } of defs) byLevel.set(def.verification.level, (byLevel.get(def.verification.level) ?? 0) + 1);
  const needKey = defs.filter(({ def }) => def.requiredEnvVars.length > 0).length;
  const dates = defs.map(({ def }) => def.verification.checkedOn).sort();
  const probedCount = [...probe.values()].filter((p) => p.outcome === 'ok').length;

  const L: string[] = [];
  const push = (...lines: string[]): void => {
    L.push(...lines);
  };

  push(
    '# WORLDTRACE data sources',
    '',
    '> **Generated** by `npm run docs:sources` from the typed source registry and `src/core/documented-sources.ts`. Do not edit this file by hand: change the connector\'s definition (or the documented-sources list) and regenerate. `npm run docs:sources -- --check` fails if this file is out of date.',
    '',
    '## Read this first',
    '',
    `- **Nothing here says a source is working, worldwide, free or real-time.** Each entry carries the strongest evidence recorded for it. ${probedCount === 0 ? 'No source has a successful live probe: the environment this repository was built in had no route to any provider, so no source has been requested from it. Run `npm run probe` on a machine with internet access to find out which sources answer, and regenerate this file to record the result.' : `${probedCount} source(s) answered a live probe (see the "Live probe" column).`}`,
    '- **Evidence levels** (strongest first):',
    '',
    '| Level | Meaning |',
    '|---|---|',
    ...EVIDENCE.map((e) => `| \`${e.level}\` | ${cell(e.meaning)} |`),
    '',
    '- Field names, URLs and rate limits marked "from memory" or "unconfirmed" in an entry were not confirmed by a document or a response. Where a document said nothing, the entry says "not stated" rather than guessing.',
    '- Licence and commercial-use cells record what was read. "Not established" means the terms were not read; check them before any commercial use.',
    '',
    `Research dates in the registry: ${dates[0] ?? 'n/a'} to ${dates[dates.length - 1] ?? 'n/a'}.`,
    '',
    '## Summary',
    '',
    `${defs.length} sources are implemented as connectors; ${needKey} of them need a key or account. Evidence recorded for them: ${EVIDENCE.map((e) => `${e.level} ${byLevel.get(e.level) ?? 0}`).join(', ')}.`,
    `A further ${DOCUMENTED_SOURCES.length} sources are documented below but are **not read** by this build.`,
    '',
    '| Source | Category | Access | Evidence | Live probe |',
    '|---|---|---|---|---|',
  );
  for (const { def } of defs) {
    const p = probe.get(def.id);
    push(`| [${cell(def.name)}](#${anchor(def)}) | ${CATEGORY_TITLE[def.category] ?? def.category} | ${accessShort(def)} | \`${def.verification.level}\` | ${p ? cell(`${p.outcome} (${p.at.slice(0, 10)})`) : 'not probed'} |`);
  }

  push('', '## What the brief asked for', '', 'Every source the project brief names, and where it stands in this repository.', '', '| Named in the brief | Where it stands |', '|---|---|');
  for (const b of BRIEF) {
    const conn = defs.find((x) => x.def.id === b.id);
    const doc = DOCUMENTED_SOURCES.find((x) => x.id === b.id);
    const stand = conn ? `Implemented as ${code(b.id)}; ${integrationDetail(conn.def)}.` : doc ? `Not integrated: ${STATUS_TEXT[doc.status].toLowerCase()} (see "Documented, not integrated").` : '';
    push(`| ${cell(b.name)} | ${cell(stand)} |`);
  }

  // ---- implemented sources, grouped by category in connector order
  const order: string[] = [];
  for (const { def } of defs) if (!order.includes(def.category)) order.push(def.category);
  push('', '## Implemented sources');
  for (const cat of order) {
    push('', `### ${CATEGORY_TITLE[cat] ?? cat}`);
    for (const { def, bboxMode } of defs.filter((x) => x.def.category === cat)) {
      const p = probe.get(def.id);
      push(
        '',
        `#### ${def.name}`,
        '',
        '| | |',
        '|---|---|',
        `| Id | ${code(def.id)} |`,
        `| Integration | ${cell(integration(def))} |`,
        `| Evidence | \`${def.verification.level}\`, checked ${def.verification.checkedOn} |`,
        `| Live probe | ${p ? cell(`${p.outcome} on ${p.at}${p.note ? ': ' + p.note : ''}`) : 'not probed'} |`,
        `| Documentation | ${def.documentationUrl} |`,
        `| Base endpoint | ${code(def.baseUrl)} |`,
        `| Access | ${cell(AUTH_TEXT[def.authType])}. Variables: ${list(def.requiredEnvVars)}${def.optionalEnvVars && def.optionalEnvVars.length > 0 ? `; optional: ${list(def.optionalEnvVars)}` : ''}${def.registrationUrl ? `. Registration: ${def.registrationUrl}` : ''} |`,
        `| Data | ${MODE_TEXT[def.dataMode]}. Trust basis: ${TRUST_TEXT[def.trust] ?? def.trust}. Queried ${bboxMode === 'native' ? 'by area (the provider takes a bounding box or point)' : 'as a whole list, then filtered by WORLDTRACE'}. |`,
        `| Coverage | ${cell(def.coverage)} |`,
        `| Update frequency | ${cell(def.expectedUpdateInterval)} |`,
        `| Server cache | fresh for ${def.ttlSec} s; served for up to ${def.staleIfErrorSec} s while the provider fails; upstream calls at least ${def.minIntervalMs} ms apart |`,
        `| Licence | ${cell(def.licence)} |`,
        `| Attribution | ${def.attribution ? cell(def.attribution) : 'not stated'} |`,
        `| Commercial use | ${COMMERCIAL_TEXT[def.commercialUse] ?? def.commercialUse}${def.commercialNote ? ' — ' + cell(def.commercialNote) : ''} |`,
      );
      if (def.verification.detail) push('', `**What the evidence covers.** ${def.verification.detail}`);
      if (def.notes && def.notes.length > 0) push('', '**Notes and restrictions.**', '', ...def.notes.map((n) => `- ${n}`));
    }
  }

  // ---- what each camera connector produces
  push(
    '',
    '## Camera media types: video or snapshot?',
    '',
    'The connectors classify what a provider **offers**, from evidence in its response, and never guess. A still image is never labelled live video; a stream URL is labelled `live_video` only because the provider supplies one, and the interface shows **STREAM** until a player is actually playing it or the server-side playlist check (`/api/cameras/:id/stream?verify=1`) has passed, and only then **LIVE**. This table is what each connector does with what a provider returns; which cameras a real deployment gets depends on what the providers return, and none has been requested from the build environment.',
    '',
    '| Provider | Media types produced | Can it be `live_video` or `youtube_live`? |',
    '|---|---|---|',
    '| Windy Webcams | `snapshot` (the still image Windy supplies; links are tokenised and expire after 10 minutes on the free plan, 24 hours on the professional plan); `external_viewer` (Windy\'s own page) when no still is supplied; `unavailable` when Windy marks the camera inactive. Windy\'s "live" player is kept as an embed, not treated as video. | Only if the player URL Windy supplies is itself an HLS stream. |',
    '| LTA DataMall and data.gov.sg (Singapore) | `snapshot` only. | No. |',
    '| 511NY | `snapshot` from `Url`. `VideoUrl` becomes `live_video` only when it is an HLS (.m3u8) or DASH (.mpd) URL; another video file is `unverified`, and any other page is an `external_viewer`. | Only for an HLS or DASH `VideoUrl`. |',
    '| Caltrans (California) | `live_video` when the camera reports an HLS streaming URL; otherwise `snapshot` from the current image. | Only for an HLS streaming URL. |',
    '| Digitraffic (Finland) | `snapshot` only (images refresh about every 10 minutes, per the provider\'s documentation). | No. |',
    '| TfL JamCams (London) | `snapshot`, with a short recorded clip kept separately as a clip; `unverified` if the API returns no image. | No. |',
    '| YouTube live discovery | `youtube_live` only after the Data API has said the video is a live, embeddable broadcast, and only inside YouTube\'s official embedded player; a candidate that is not verified is `unverified`. | Yes, when verified. |',
    '',
    'Media types in the data model: `live_video`, `youtube_live`, `snapshot`, `timelapse`, `external_viewer`, `unavailable`, `unverified`. No connector in this build supplies a time-lapse URL, so `timelapse` appears only once a connector that does is added. The classifier and the interface handle it (shown as "not live"), and that was exercised with synthetic records only.',
  );

  // ---- basemap
  push(
    '',
    '## Basemap',
    '',
    '| | |',
    '|---|---|',
    '| Provider | OpenFreeMap (OpenMapTiles schema, OpenStreetMap data) |',
    '| Default style | `https://tiles.openfreemap.org/styles/positron`, darkened in the browser to match the interface |',
    '| Access | No key or account |',
    '| Override | `NEXT_PUBLIC_MAP_STYLE_URL`. A style set there is used exactly as it is, never recoloured. |',
    '| Evidence | `docs-read` (the provider\'s documentation was read during the research phase; the exact date was not recorded). The style has never been requested from the build environment. |',
    '| Attribution | "OpenFreeMap · OpenMapTiles · © OpenStreetMap contributors" stays visible in the status bar for the default style. Keep the provider\'s required attribution visible for any other style. |',
    '| If it cannot load | The map shows a plain background and says so; the data layers still work. Cluster counts and place labels need the basemap\'s fonts, so they are absent in that mode. |',
  );

  // ---- India
  const india = DOCUMENTED_SOURCES.filter((s) => s.region.startsWith('India'));
  push(
    '',
    '## India',
    '',
    'India was looked at specifically, Andhra Pradesh first. What was found, and what was not:',
    '',
    '| Source | Region | Result | Detail |',
    '|---|---|---|---|',
    ...india.map((s) => `| ${cell(s.name)}${s.url ? ` ([link](${s.url}), ${s.urlBasis})` : ''} | ${cell(s.region)} | ${STATUS_TEXT[s.status]} | ${cell(s.reason)} |`),
    '',
    '**What this means for an Indian map view.** No official live-camera feed from an Indian authority was found, so none is shown. Cameras in India can come only from Windy Webcams (needs a key; owner-hosted and community webcams, mostly still images) and from YouTube live discovery (needs a key; the uploader\'s title and position are not verified). Aircraft (adsb.lol, OpenSky), ships (AISstream, needs a key), earthquakes (USGS), natural events (EONET), fire detections (NASA FIRMS, needs a key) and major-disaster alerts (GDACS) come from global sources, and what appears over India depends on their own coverage: volunteer ADS-B receivers, terrestrial AIS receivers, and so on. The US National Weather Service source covers the United States only. Weather for India is a model grid (Open-Meteo), labelled as a model and not as an official IMD observation. "None found" is a statement about the search that was made, not proof that nothing exists.',
  );

  // ---- documented but not integrated
  const others = DOCUMENTED_SOURCES.filter((s) => !s.region.startsWith('India'));
  push(
    '',
    '## Documented, not integrated',
    '',
    'These are known and recorded so that "not built" is visible rather than silent. Nothing here is requested by this build. A link marked "from-memory" was written from prior knowledge and has not been opened.',
    '',
    '| Source | Category | Status | Link | Why |',
    '|---|---|---|---|---|',
    ...others.map((s) => `| ${cell(s.name)} | ${CATEGORY_TITLE[s.category] ?? s.category} | ${STATUS_TEXT[s.status]} | ${s.url ? `${s.url} (${s.urlBasis})` : 'none'} | ${cell(s.reason)} |`),
  );

  // ---- excluded
  push(
    '',
    '## Excluded on purpose',
    '',
    'These are not integrated and will not be, whatever their licence or convenience:',
    '',
    '- Exposed or unsecured IP cameras, and directories or search engines that list them (Insecam-style listings, Shodan-style searches, devices with default passwords).',
    '- Scanning IP ranges, probing devices, or any attempt to find a camera that its operator has not published.',
    '- Anything that needs bypassing authentication, defeating DRM, or circumventing a provider\'s restrictions.',
    '- Scraping a site whose terms forbid it, and copying or mirroring a provider\'s camera media. WORLDTRACE links to or embeds what a provider publishes (HLS in the browser, official YouTube embeds, the provider\'s own image URLs) and does not proxy or store it.',
    '- Presenting a directory listing as permission: a camera found in a directory can be added only by a person who has confirmed that its operator permits public viewing.',
    '',
    '## Regenerating and probing',
    '',
    '```sh',
    'npm run probe            # on a machine with internet access: asks each source once and writes docs/probe-results.json',
    'npm run docs:sources     # rewrites this file (includes the probe results, if any)',
    '```',
    '',
  );

  return L.join('\n');
}

function anchor(def: SourceDefinition): string {
  // GitHub-style heading anchor for "#### <name>".
  return def.name
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .trim()
    .replace(/\s/g, '-');
}

const text = render();
if (args.has('--stdout')) {
  process.stdout.write(text);
} else if (args.has('--check')) {
  let current = '';
  try {
    current = readFileSync(OUT, 'utf8');
  } catch {
    // Missing counts as out of date.
  }
  if (current !== text) {
    console.error('docs/DATA_SOURCES.md is out of date. Run: npm run docs:sources');
    process.exit(1);
  }
  console.log('docs/DATA_SOURCES.md is up to date.');
} else {
  writeFileSync(OUT, text);
  console.log(`Wrote docs/DATA_SOURCES.md (${text.split('\n').length} lines).`);
}
