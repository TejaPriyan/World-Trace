# WORLDTRACE

**The world, in real time.** A global live intelligence atlas: one map for public cameras, aircraft, ships, hazards, news, weather, air quality, space and infrastructure, where every record says where it came from, how it was obtained and how old it is.

WORLDTRACE shows what its sources actually report and nothing else. A still image is never called live video. A missing value reads "not reported". A source that fails shows its failure instead of an empty map. A satellite fire detection is not a confirmed fire. Two events near each other are not presented as cause and effect.

It is an original design and code base. It does not use code, branding, assets or undocumented endpoints from any other atlas product.

Next.js (App Router) · React · TypeScript · Tailwind CSS · MapLibre GL JS (flat map or globe) · HLS.js and dash.js · optional PostgreSQL/PostGIS

## Read this first: what has and has not been checked

This was written in an environment with **no internet access and no way to install npm packages**. That decides what can honestly be claimed from there. The operator (the person who runs this project, on Windows with Node v24.22.1) has since run most of it on their own machine — on 2026-12-03, 2026-12-05, 2026-12-07, 2026-12-08, and most recently **2026-12-18** (commands run by coding assistants working on the operator's machine) — and recorded the results below. Where this table says "the operator", the original sandbox author did not see the run, and evidence levels written in connector source definitions are never promoted to `live-probed` by hand.

| Question | Answer |
|---|---|
| Has any data provider been asked for anything? | **Not from the original sandbox.** On the operator's machine, `npm run probe` ran on 2026-11-23, 2026-12-03, twice on GDELT alone on 2026-12-05, and across all **36** implemented sources on **2026-12-18** (`2026-12-18T10:33:30Z`, writing `docs/probe-results.json` and merged into `docs/DATA_SOURCES.md` at 1,166 lines via `npm run docs:sources`). Zero source definitions in `src/` set `verification.level = 'live-probed'`: `npm run docs:sources` shows each source's recorded probe outcome and date in the "Live probe" column of `docs/DATA_SOURCES.md` alongside its code-level evidence and notes. Every fixture and every record in `npm test` is synthetic. |
| Which sources return real records? | In the full **`npm run probe` run of 2026-12-18** (`docs/probe-results.json`, Node v24.22.1): **34 `ok`, 1 `ok_empty`, 1 `failed`, 7 `not_configured`, 1 `skipped`** (44 probe results across **36** sources; **29 of 30** reachable keyless or optional-key sources answered). **Answered (`ok`):** Public Live Environment Streams (5,109 records, 935 ms), Caltrans CCTV (3,626, 20.8 s), Digitraffic road cameras (2,281, 800 ms), Hong Kong Transport Dept CCTV (1,015, 418 ms), Digitraffic marine AIS (948, 1.1 s), TfL JamCams (889, 1.3 s), Austin TX Traffic Cameras (816, 3.3 s), data.gov.sg (8, 378 ms), adsb.lol (77 London / 22 Andhra Pradesh), adsb.fi (82 London / 22 Andhra Pradesh), OpenSky (75 London / 3 Andhra Pradesh), USGS Earthquakes (200), EMSC SeismicPortal (150), NASA EONET (500), GDACS (100), US NWS Alerts (90), NOAA SWPC Space Weather (39), UN News RSS (30), Spaceflight News API v4 (25), WHO Disease Outbreak News (25), Open-Meteo (16 London / 16 Andhra Pradesh), Sensor.Community (28 London), Open-Meteo Air Quality (9 London / 9 Andhra Pradesh), WhereTheISS.at (1), CelesTrak GP space stations (17), Launch Library 2 (25), OurAirports (18 Andhra Pradesh), CISA KEV (400), and World Bank (6). **`ok_empty` (1):** Sensor.Community in Andhra Pradesh (0 sensors in box; backed up automatically by Open-Meteo Air Quality with 9 grid points). **Failed (1):** GDELT (`provider_timeout`: `UND_ERR_CONNECT_TIMEOUT` after 10.6 s, consistent with the earlier 2026-12-03/12-05 HTTP 429 and timeout runs); unlike earlier versions where GDELT alone fed News, **UN News RSS** and **Spaceflight News API v4** now act as automatic keyless backups when GDELT fails (and `DISABLED_SOURCES=gdelt-doc` still turns GDELT off cleanly). **Not configured (7):** Windy Webcams (×2 regions), LTA DataMall, 511NY, AISstream (×2 regions), NASA FIRMS (all require keys by design). **Skipped (1):** YouTube live discovery (costly quota guard unless `--include-costly`). Earlier probes: 2026-12-03 had 18 ok / 1 failed (GDELT); 2026-11-23 had 7 ok / 12 failed. One machine's probe does not prove permanent worldwide availability. |
| Has `npm install` been run? | Not in the original sandbox. Installed on the operator's Windows machine (Node v24.22.1, Next.js 16.4.6). |
| Has `next build` been run? | Not in the original build sandbox. Passed on the operator's machine on 2026-11-28, 2026-12-03, 2026-12-05, 2026-12-07, 2026-12-08 (21 routes), and on **2026-12-18**: Next.js 16.4.6 (Turbopack), **25 routes** (3 static: `/`, `/_not-found`, `/icon.svg`; 22 dynamic API routes including `/api/satellites`, `/api/launches` and `/api/airquality`). |
| Has ESLint been run? | Not in the original build sandbox. Passed on the operator's machine with **0 errors and 0 warnings** on 2026-11-28, 2026-12-03 (after a one-line unused-variable fix in `tests/core/limiter.test.ts`), 2026-12-05, 2026-12-07, 2026-12-08, and **2026-12-18** (`npm run lint`). |
| Does it type-check? | Yes. On **2026-12-18**, all three configurations passed with **0 errors**: `npm run typecheck:core` (`tsconfig.core.json`, strict, erasable syntax), `npm run typecheck` (`tsconfig.json`, real React 19 / Next 16 / TypeScript 5.9 declarations), and `npx tsc -p verify/tsconfig.verify.json` (stand-in declarations). |
| Do the tests pass? | Yes — all with synthetic data and fake clocks. On **2026-12-18** (`npm test`, 54 test files): **942 tests across 199 suites: 940 pass, 0 fail, 2 skipped**. The two skipped tests are expected on the operator's Windows setup: the `ws`-package loopback test in `tests/connectors/vessels.test.ts` (`ws` not installed) and the secret-scan test in `tests/scripts/bundle-scan.test.ts` that stands aside when `.env.local` exists. (Earlier runs: 895 tests / 893 pass on 2026-12-03 through 12-07; 906 tests / 904 pass on 2026-12-08.) |
| Has the interface been run in a browser? | **Interactive Chrome (`http://localhost:3000`): yes on 2026-12-05, 2026-12-07 and 2026-12-08; NOT run on 2026-12-18** (Chrome remote debugging was not active on 2026-12-18). *2026-12-05 (Chrome + MapLibre GL JS 5):* globe easing guard passed (0 occurrences of "Easing around a point is not supported under globe projection", 0 console errors across double-click, drag-pan, compass rotate, right-drag rotate/pitch) and pan/zoom debounce passed (0 `/api/*` requests while moving, requests 354–358 ms after `moveend`, ≤ 1 in-flight request per layer, ≤ 1 `/api/stream`). *2026-12-07 (patch 4):* 0 Chrome Issues, 0 console errors, 12 live "Near each other" groups toggled cleanly, unique `id` on all form fields at `1440x900` and `390x844`. *2026-12-08 (Chrome 158):* `474` ships (`digitraffic-marine`) and `24` aircraft (`adsb-fi` / `adsb-lol`) loaded simultaneously on Baltic Sea with smooth ~20 fps interpolation and `0` uncaught JS errors; `5` of `6` Caltrans HLS streams played live `640x480` video via `hls.js` (`>90 s`) and upgraded from `STREAM` to `LIVE` after server `EXT-X-MEDIA-SEQUENCE` verification. *Headless Chrome + real `maplibre-gl` 5.24.1 checks (**2026-12-18**):* traced the 3 OpenFreeMap worker warnings to unguarded `<=` filters on `ref_length` in OpenFreeMap's highway-shield layers and fixed them in `sanitizeStyle` (`src/lib/map-style.ts`) with **0 worker warnings** across `positron` (dark & light), `bright`, and `liberty`; traced the WebGL READ-usage warning strictly to MapLibre 5.24.1's internal globe `ProjectionErrorMeasurement` PBO readback (`0` under `mercator`, not caused by WORLDTRACE); verified all **9** 64×64 SDF icons and `flights-points`, `flights-trails`, `cameras-points`, `satellites-points`, `launches-points`, and `airquality-points` rendering cleanly with 0 errors. *Original-sandbox browser rig (`verify/run.mjs`, stand-in MapLibre/hls.js):* **284** scripted checks (scenarios A to O) passed in the original sandbox; **not re-run on 2026-12-18** (`esbuild` and `playwright` not installed). |
| Has the database layer been run? | Against a real PostgreSQL 16 server, through the `psql` client instead of the `pg` driver (original sandbox): **38** checks pass. Neither the real `pg` driver nor PostGIS has been run (including on 2026-12-18). |
| Has the secret scan been run on a real build? | Yes, with planted sentinel values (never real keys). On **2026-12-18**, building with 6 `WT_SENTINEL_*` variables set (`WINDY_WEBCAMS_API_KEY`, `LTA_DATAMALL_ACCOUNT_KEY`, `YOUTUBE_DATA_API_KEY`, `AISSTREAM_API_KEY`, `OPENSKY_CLIENT_SECRET`, `NASA_FIRMS_MAP_KEY`) and running `npm run check:bundle` scanned **436 files (20.4 MB)**, checked **8 secret values from 8 variables** (the 6 planted ones plus 2 shell variables), and found **0 leaks and 0 warnings**. (Earlier planted-secret runs on 2026-12-05, 12-07 and 12-08 also found 0 leaks across 397 files.) |
| Has the Docker image been built? | No (including on 2026-12-18). |

So: as of **2026-12-18**, the codebase covers **36** data sources across **15** active layers and **25** Next.js routes, and passes `npm run docs:sources -- --check` (`docs/DATA_SOURCES.md`, 1,166 lines), `typecheck:core`, `typecheck`, `verify/tsconfig.verify.json`, `lint` (0 errors, 0 warnings), `npm test` (942 tests / 199 suites: 940 pass, 0 fail, 2 skipped), `npm run build` (Next.js 16.4.6), planted-secret `check:bundle` (436 files / 20.4 MB / 8 secret values / 0 leaks), full `npm run probe` (34 ok, 1 ok_empty, 1 failed [GDELT, now backed up by UN News and Spaceflight News], 7 not_configured, 1 skipped), and headless Chrome + real MapLibre 5.24.1 style/icon/layer checks (0 worker warnings across `positron`/`bright`/`liberty`). **Not run on 2026-12-18:** a full interactive Chrome DevTools session on `http://localhost:3000` (Chrome remote debugging was not active), `verify/run.mjs` (`esbuild`/`playwright` not installed), Docker image/compose, the `pg` driver against real PostgreSQL/PostGIS, keyed sources with real API keys, and physical mobile devices or other browsers. `docs/TESTING.md` ("What to run next") says how to run them, `docs/DEPLOYMENT.md` covers the secret scan, and `docs/HANDOVER.md` is the handover reference.

## Quick start

Requires Node.js 22.18 or newer.

```sh
npm install                      # creates package-lock.json; commit it
cp .env.example .env.local       # every key is optional; fill in what you have
npm run dev                      # http://localhost:3000
```

Then, in this order (details in `docs/DEPLOYMENT.md`):

```sh
npm run typecheck && npm run lint && npm test
npm run build
npm run check:bundle             # scans the build for leaked secret values
npm run probe                    # asks each source once; writes docs/probe-results.json
npm run docs:sources             # regenerates docs/DATA_SOURCES.md with the probe results
```

With no keys at all the app starts, and every source that needs a key says "not configured" in the source-health dialog.

## What it does

- **Map-first interface.** Top bar (logo, global search with `/` and `Cmd/Ctrl+K`, country selector, layer search, UTC clock, connection status, source health, settings), left rail (**15 active layers** across Cameras, Aircraft, Ships, News, Disasters, Weather & Air Quality, Space, Infrastructure, Cybersecurity, Economy, plus Saved and alerts), the map with **9** crisp 64×64 SDF icons, a top-left **Map HUD** (Globe/Flat toggle, live cursor/centre coordinates & zoom, dismissible active-layer legend), a right-hand intelligence panel with **Telemetry KPI cards** (`"not reported"` for null fields) and a source inspector, a bottom timeline, and a status bar. Dark graphite where colour carries meaning (cyan: observed directly; blue: reported by the authority that runs the source; amber: detected from orbit, stale, or worth a second look; red: a hazard, alert or failure; WCAG AA slate `#8d99a6` ≥ 5.1:1: unverified or not known). Works on a phone.
- **Cameras first.** **Eleven** providers (including Public Live Environment Streams, Caltrans, Hong Kong Transport Dept CCTV and Austin TX Traffic Cameras), cross-provider interleaving, a media-type model that never mistakes a snapshot for video, a gallery, a detail panel, an HLS player, DASH, the official YouTube embed, a snapshot viewer that respects each provider's caching, and a multi-operator **camera wall** with `2×2`/`3×2`/`3×3` density controls and single-tile spotlight mode. Provider URLs are validated, and the server's own fetches are SSRF-guarded.
- **Aircraft and ships.** adsb.lol (8 s timeout so fallback triggers promptly if an IP stalls) with adsb.fi (personal/non-commercial open data) and OpenSky as backups, and AISstream over a server-side WebSocket (keeping its key on the server and reconnecting with back-off and jitter) with Digitraffic marine AIS (Baltic Sea / Finnish coast) as a keyless backup. Map markers glide smoothly between consecutive confirmed fixes and leave observed-fix breadcrumb trails (up to 8 real session fixes, also on satellites) with **no dead reckoning or future extrapolation**.
- **Hazards and news.** USGS Earthquakes with EMSC SeismicPortal as an automatic keyless backup, NASA EONET, GDACS, US National Weather Service, NOAA SWPC Space Weather alerts (listed without invented coordinates), NASA FIRMS, GDELT with UN News RSS and Spaceflight News API v4 as automatic keyless backups, and WHO outbreak notices, kept as separate record types.
- **Weather, air quality, space, infrastructure, cyber, economy.** Open-Meteo weather (a model, labelled as one), Sensor.Community live PM2.5/PM10 stations with Open-Meteo Air Quality (CAMS model, non-commercial) as backup, WhereTheISS.at + CelesTrak GP space stations (pure-TS Keplerian OMM propagation strictly labelled `calculated`) + Launch Library 2 upcoming launches, OurAirports, the CISA known-exploited catalogue, and World Bank indicators.
- **Honest plumbing.** One record model with `observedAt`, `publishedAt`, `fetchedAt` and the source's `lastSuccessfulAt`; a trust label on every record; per-source TTL caching with request de-duplication, pacing, back-off and stale-if-error; a cap on how many requests are open to other servers at once; a layer that does not wait for its slowest source (it shows the others, says "still loading", and fills in when the slow one answers); a health model that separates `not_configured` and `disabled` from genuine source failures (stale, misconfigured, rate limited, unavailable); live updates over Server-Sent Events (with per-layer limits aligned to polling) that pause when the tab is hidden.
- **Search, correlation, alerts, timeline.** Global search over places and records; correlation that never implies causation; alerts that run in the page while it is open; a timeline with a coupled histogram that filters event layers and says plainly that it cannot rewind aircraft, ships, cameras, satellites, weather, air quality, launches, airports or economic indicators.
- **Optional storage.** PostgreSQL keeps copies of what the server has fetched (never presented as current) so records can be opened again after a restart. PostGIS is an optional migration.

The complete list, with what is built, what needs a key, and what is not built, is in **`docs/FEATURES.md`**.

## Environment variables

Copy `.env.example`; every variable is documented there. Credentials are read **only on the server**. The only variable sent to the browser is `NEXT_PUBLIC_MAP_STYLE_URL`.

| Variable | For | Where to get it |
|---|---|---|
| `WINDY_WEBCAMS_API_KEY` | Windy Webcams v3 | https://api.windy.com/keys |
| `LTA_DATAMALL_ACCOUNT_KEY` | Singapore LTA DataMall traffic images | https://datamall.lta.gov.sg/content/datamall/en/request-for-api.html |
| `511NY_API_KEY` (alias `NY511_API_KEY`) | 511NY traffic cameras | https://511ny.org/developers/doc |
| `YOUTUBE_DATA_API_KEY` | YouTube live-stream discovery (quota-limited) | https://console.cloud.google.com/apis/library/youtube.googleapis.com |
| `AISSTREAM_API_KEY` | AISstream vessel positions | https://aisstream.io/apikeys |
| `OPENSKY_CLIENT_ID`, `OPENSKY_CLIENT_SECRET` | OpenSky (optional; higher limits) | https://opensky-network.org/ |
| `NASA_FIRMS_MAP_KEY` | NASA FIRMS fire detections | https://firms.modaps.eosdis.nasa.gov/api/map_key/ |
| `DATABASE_URL` | Optional PostgreSQL storage | your database |
| `NEXT_PUBLIC_MAP_STYLE_URL` | Basemap style (default: OpenFreeMap "Positron") | your tile provider |

`511NY_API_KEY` starts with a digit, which is not a valid shell identifier; if your shell, Docker or host rejects it, use `NY511_API_KEY`. The remaining variables (limits, tuning, identity) are in `.env.example`. If layers load slowly or connections time out, see `docs/DEPLOYMENT.md`, "Slow or timing-out providers" (`LAYER_SOFT_DEADLINE_SEC`, `OUTBOUND_MAX_CONCURRENT`, `OUTBOUND_MAX_PER_HOST`, `OUTBOUND_MAX_BULK`, `OUTBOUND_MAX_WAIT_SEC`, and what to test on a machine whose connections time out).

Sources that need **no key** (30 of 36 sources, keyless or optional-key; whether they answer from your network is what `npm run probe` tells you): Public Live Environment Streams, Caltrans CCTV, Digitraffic road cameras, TfL JamCams, Hong Kong Transport Dept CCTV, Austin TX Traffic Cameras, data.gov.sg, adsb.lol, adsb.fi (non-commercial), OpenSky (anonymous tier), Digitraffic marine AIS, USGS Earthquakes, EMSC SeismicPortal, NASA EONET, GDACS, US NWS, NOAA SWPC Space Weather, GDELT, UN News RSS, Spaceflight News API v4, WHO Disease Outbreak News, Open-Meteo (non-commercial free tier), Sensor.Community, Open-Meteo Air Quality (non-commercial free tier), WhereTheISS.at, CelesTrak GP, Launch Library 2, OurAirports, CISA KEV and World Bank.

## Cameras: video or snapshot?

The connectors classify what a provider **offers**, from evidence in its response, and never guess. This is what each of the eleven camera connectors does with what a provider returns; `docs/DATA_SOURCES.md` records each source's latest probe outcome.

| Provider | Media types it can produce | Can it be live video? |
|---|---|---|
| Windy Webcams | Snapshot (links expire: 10 minutes free, 24 hours professional); external viewer; unavailable if marked inactive | Only if the player URL Windy supplies is itself HLS |
| LTA DataMall, data.gov.sg (Singapore) | Snapshot only | No |
| 511NY | Snapshot; video only for an HLS or DASH `VideoUrl` | Only for HLS or DASH |
| Caltrans (California) | Snapshot; `live_video` when the camera reports an HLS URL | Only for HLS |
| Public Live Environment Streams | `live_video` strictly for HTTPS `.m3u8` / `.mp4` streams (skips `caltrans` to avoid duplicating `caltrans-cctv`); snapshot or external viewer otherwise | Yes, for HTTPS HLS/MP4 streams |
| Digitraffic (Finland) | Snapshot only | No |
| TfL JamCams (London) | Snapshot (the short recorded clip is kept separately) | No |
| Hong Kong Transport Dept CCTV | Snapshot only | No |
| Austin TX Traffic Cameras | Snapshot only | No |
| YouTube live discovery | `youtube_live` only after the Data API says live and embeddable, shown only in YouTube's own player | Yes, when verified |

The interface shows **STREAM** for a provider-supplied stream until a player is actually playing it (or the server has read the playlist), and only then **LIVE**. A snapshot is labelled a snapshot. WORLDTRACE does not proxy, mirror or store camera media. The OpenCCTV directory is for manual discovery only and is not integrated. See `docs/DATA_SOURCES.md`, "Camera media types".

## India

India was researched specifically, Andhra Pradesh first. **No official public live-camera API or feed from an Andhra Pradesh or national authority was found**, so none is shown; this describes the search, not the world. Cameras in India can come only from Windy Webcams and YouTube discovery, neither of which is an official source. Aircraft, ships, earthquakes, natural events, fire detections and major-disaster alerts come from global sources, and what appears depends on their coverage. Weather is a model grid labelled as a model, not an IMD observation. NDMA SACHET, CPCB air quality and IMD exist but were not verified or integrated. Details: `docs/DATA_SOURCES.md`, "India".

## Scripts

| Command | What it does |
|---|---|
| `npm run dev` / `build` / `start` | Next.js development server, production build, production server |
| `npm run typecheck` | `tsc --noEmit` over the real project |
| `npm run typecheck:core` | Strict check of the framework-independent code (core, connectors, server, lib, tests, scripts); needs only TypeScript and Node's types |
| `npm run lint` | ESLint with `eslint-config-next` |
| `npm test` | Unit and integration tests with Node's test runner; no network |
| `npm run probe` | Asks each source once through the same connector code the server uses and records the outcome in `docs/probe-results.json`. Never prints a key. Flags: `--only=ids`, `--include-costly`, `--india=off`, `--ais-wait=N`, `--no-write`, `--strict` |
| `npm run docs:sources` | Regenerates `docs/DATA_SOURCES.md` from the typed registry (`-- --check` fails if it is out of date) |
| `npm run db:migrate` | Applies `db/migrations` to `DATABASE_URL` (`-- --status`, `-- --postgis=require\|skip`) |
| `npm run check:bundle` | Scans the build output for the values of your secrets |

## API

Every data route answers `{ ok, data, meta, errors }`, where `meta` lists each source asked with its status, record count, `fetchedAt`, `lastSuccessfulAt`, cache outcome, licence and attribution, and explains an empty answer.

22 dynamic API routes (25 routes total in `next build`, including `/`, `/_not-found` and `/icon.svg`):

`/api/health` · `/api/sources` · `/api/cameras` · `/api/cameras/[id]` · `/api/cameras/[id]/stream` · `/api/flights` · `/api/vessels` · `/api/news` · `/api/events` · `/api/earthquakes` · `/api/fires` · `/api/weather` · `/api/airquality` · `/api/satellites` · `/api/launches` · `/api/infrastructure` · `/api/outbreaks` · `/api/cyber` · `/api/economy` · `/api/search` · `/api/records/[id]` · `/api/stream` (Server-Sent Events)

Common parameters: `limit`, `bbox=west,south,east,north`, `q`, `category`, `sources`. Details: `docs/ARCHITECTURE.md`.

## Project layout

```
src/app            Next.js page, layout, styles and the API route wrappers
src/components     the interface: map, panels, camera viewer and wall, dialogs
src/lib            browser-side logic: store, live updates, alerts, timeline, correlation, trust labels
src/core           data model, pipeline (cache, gate, back-off, health), environment, freshness, URL safety
src/connectors     one module per data source, grouped by category
src/server         app composition, layer engine, record index and lookup, storage, SSRF-safe fetcher, handlers
db/migrations      SQL migrations (0002 is the optional PostGIS one)
scripts            probe, migrate, docs generator, bundle scanner
tests              unit and integration tests
verify             a scaffold used where this was written (browser rig, database check); not part of the product
docs               HANDOVER, ARCHITECTURE, DATA_SOURCES (generated), DEPLOYMENT, FEATURES, TESTING
```

## Documentation

- `docs/HANDOVER.md`: start here if you are taking the project over. What it is, what exists, what has and has not been checked and by whom, what is still open, the rules that must not be broken, and how the work so far was delivered.
- `docs/DATA_SOURCES.md`: every source, with documentation, endpoint, access, update frequency, restrictions, evidence level, date checked, integration status and registration link. Generated; do not edit by hand.
- `docs/ARCHITECTURE.md`: how it is put together, the trust and freshness model, the database design, and what was verified and how.
- `docs/DEPLOYMENT.md`: first run, configuration, Docker, database, reverse proxy, operating, the secret scan, troubleshooting.
- `docs/TESTING.md`: what was run and what each check does and does not prove, what remains for you to run, and the places most likely to need attention on first build.
- `docs/FEATURES.md`: built, needs a key, not built, excluded.

## Limitations

- **The author has not confirmed anything against a real provider.** The operator's probe runs are recorded in the table at the top as reports, and the evidence levels in the code are unchanged by them. Field names, endpoints and limits marked "from memory" in `docs/DATA_SOURCES.md` are exactly that unless its "Live probe" column says otherwise.
- **The original author did not run a production build, lint or the real-types check.** They have since been run on the operator's machine through 2026-12-18 and passed (see the table at the top). Dependency ranges in `package.json` were chosen from memory; a registry check (see `docs/TESTING.md`) found each range includes a published version, and found that MapLibre GL JS 6 is now current while this code targets 5.x (`^5.0.0` keeps npm on 5.x).
- Some sources have restrictive terms. Several entries say "commercial use: not established", which means the terms were not read. The free Open-Meteo and Open-Meteo Air Quality APIs and adsb.fi are non-commercial.
- Coverage is whatever the sources have: volunteer ADS-B receivers, terrestrial AIS receivers, citizen air-quality sensors, operators that publish cameras. Absence from the map is not absence from the world.
- The timeline cannot rewind aircraft, ships, cameras, satellites, weather, air quality, launches, airports or economic indicators, because the browser does not hold their history.
- There is no history view; the database is not wired into the timeline.
- Queued database writes (about two seconds' worth) can be lost if the process is killed.
- Run one instance: the caches and the AIS connection are per process.
- Ports and power infrastructure, OpenAQ (keyed air quality), UCDP conflict data and prediction markets are not built. The optional AI assistant was deliberately not built.
- Cluster counts and place labels need the basemap's fonts and are absent if the basemap cannot load.
- `next build` downloads IBM Plex from Google Fonts, so building needs network access to it.

## Safety rules the code follows

No scanning of IP ranges or private addresses, no access to exposed or unauthorised cameras, no authentication bypass, no DRM circumvention, and no mirroring or proxying of camera media. Credentials never enter source control, logs or the browser bundle. The list of what is excluded on purpose is in `docs/DATA_SOURCES.md`.

## Licence and attribution

No licence file is included; choose one before you publish this code. Data comes from third parties under their own terms, listed per source in `docs/DATA_SOURCES.md`. Attributions the interface shows include "Webcams provided by windy.com" and the basemap's "OpenFreeMap · OpenMapTiles · © OpenStreetMap contributors".
