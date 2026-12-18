# WORLDTRACE: handover

Written on 2026-12-06 by the assistant that built the project (Claude). It is for whoever takes the project over: the coding assistant on the operator's machine (Antigravity), another engineer, or another AI tool.

**How to read this file.** Each statement is one of three kinds: *read from this repository* (you can check it), a **report** (the operator, or the coding assistant working on their machine, ran something and told the author; the author did not see the run), or **not checked**. "The operator" is the person who owns the project and runs it on Windows (Node v24.22.1, Next.js 16.4.6, Chrome). "The author" is the assistant that wrote the code. The operator said the project moves to "Google Neon" next; the author could not establish what that refers to, so nothing here depends on it (section 10 covers the one place where it might matter, the optional database).

## 1. The short version

1. **What it is.** WORLDTRACE ("The world, in real time.") is a Next.js (App Router) + React + TypeScript web app: one map of the world, flat or globe, with layers for cameras, aircraft, ships, earthquakes and other hazards, fires, news, weather, airports, disease outbreaks, cyber and economy data, read from public providers. Every record says where it came from, how fresh it is and how far it can be trusted.
2. **What exists.** 22 data sources, 12 layers, 19 API routes, the interface, tests, a browser test rig, a Dockerfile and compose file, optional PostgreSQL storage, and the documents in section 3.6. It was built to a long brief from the operator (section 2). One thing in the brief was deliberately not built: the optional AI assistant.
3. **Checked where the author worked** (no internet, no npm registry): 895 unit tests (894 pass and 1 skipped there), two strict TypeScript configurations, and a browser rig of 284 scripted checks (headless Chromium, stand-ins for the map and video libraries, synthetic records).
4. **Reported by the operator, on their Windows machine** (not seen by the author): type-check, lint (0 errors, 0 warnings), 893 tests passing with 0 failing and 2 skipped of 895, a clean production build (Next.js 16.4.6, 21 routes), a secret scan with planted values and nothing found, a probe of the providers (18 successful results, 1 failed), and, in Chrome with the real MapLibre GL JS 5, the globe check and the pan-and-zoom check, both passed.
5. **Not checked by anyone:** the last interface fix (section 6, item 1), phones and other browsers, the Docker image, the database through the `pg` driver, PostGIS, any source that needs a key (no real key has ever been set), and GDELT from any network other than the operator's.
6. **One provider does not answer from the operator's network.** GDELT, which alone feeds the news layer, answered HTTP 429 in most attempts (also by hand with plain curl) and with a connection timeout in others. The cause is not established. Everything else the operator probed answered.
7. **The rules in section 2 are the point of the project.** Do not weaken them to make a number look better.
8. **First thing to do:** section 11.

## 2. The rules that must survive the handover

These come from the operator's brief and from how the work was run. They apply to everything you add or change.

- Never say an API was tested unless it was actually tested. Never report a successful build without running the build command.
- Never fabricate cameras, aircraft, ships, counts, source URLs or events. An empty layer with an honest message is the right output when a source gives nothing.
- Never claim that a source is working, worldwide, free or real-time unless evidence supports it. The evidence level of each source lives in its definition (`verification.level`: `live-probed`, `docs-read`, `sample-seen`, `search-only`, `unverified`) and does not change because someone reports a result.
- `docs/probe-results.json` is written only by `npm run probe`. Never write it by hand and never invent it. The level `live-probed` is reserved for what that script records.
- No credentials in source control. Never expose a secret to the browser or to logs. The only variable the browser may see is `NEXT_PUBLIC_MAP_STYLE_URL`. `npm run check:bundle` and `tests/lib/client-boundary.test.ts` guard this.
- Do not scan private IP ranges, attempt unauthorised access to cameras, bypass authentication, probe exposed surveillance devices, defeat DRM, or get around a provider's restrictions.
- Do not proxy or mirror camera media unless the provider permits it. A snapshot is never called "live". The interface says STREAM for a provider-supplied stream until a player is actually playing it, and only then LIVE.
- Do not copy Argos Atlas code, logo, assets or undocumented endpoints. The brand WORLDTRACE is original.
- A report is recorded as a report. Write "the operator reported", with the date, not "tested".
- **The operator's folder is the source of truth.** It has hand-edited files (the operator's assistant fixed Windows path problems, TypeScript errors and lint findings). Never replay old edits over it and never replace it with a fresh copy. Changes arrive as patches that overlay it. Patches do not contain `docs/DATA_SOURCES.md` (generated) or `docs/probe-results.json` (the operator's evidence).

## 3. What was built

### 3.1 The product

Read `docs/FEATURES.md` (the authoritative table, each row marked Built, Partial or Not built) and the "What it does" part of `README.md`. In one paragraph: a map (MapLibre GL JS, flat or globe, clustering), a left rail of layers, a top bar (search, country picker, layers menu, settings), an intelligence panel with Overview and Feed, a "Near each other" panel that groups records of different kinds that are close in place and time, a camera viewer and a camera wall, a source-health dialog, alerts, a timeline, a status bar, and a phone layout. Cameras were the highest priority: media types are `live_video`, `youtube_live`, `snapshot`, `timelapse`, `external_viewer`, `unavailable` and `unverified`, and the connectors classify what a provider offers from the evidence in its response, never by guessing.

### 3.2 Layers and sources

The 12 layers (each is one API route) read these data categories: `cameras` (camera), `flights` (aircraft), `vessels` (vessel), `news` (news), `events` (natural_event and warning), `earthquakes` (earthquake), `fires` (fire), `weather` (weather), `infrastructure` (infrastructure), `outbreaks` (outbreak), `cyber` (cyber), `economy` (economy).

The 22 sources (`src/connectors/**`; the generated `docs/DATA_SOURCES.md` has licence, attribution, coverage and notes for each). "Level" is the evidence level written in the code.

| Source id | Category | Needs | Level in code | What the operator reported (probe, 2026-12-03 unless stated) |
|---|---|---|---|---|
| `windy-webcams` | camera | `WINDY_WEBCAMS_API_KEY` | docs-read | Needs a key; not named in the report |
| `lta-traffic-images` | camera | `LTA_DATAMALL_ACCOUNT_KEY` | search-only | Needs a key; not named in the report. The keyless data.gov.sg source is its fallback |
| `datagovsg-traffic-images` | camera | nothing | unverified | Answered: 8 records in 385 ms. Raw v1 answer also held 8 (2026-12-05). Whether 8 is all the provider has is unknown |
| `511ny-cameras` | camera | `511NY_API_KEY` (alias `NY511_API_KEY`) | search-only | Needs a key; not named in the report |
| `caltrans-cctv` | camera | nothing | docs-read | Answered: 3,614 records in about 35 s |
| `digitraffic-weathercam` | camera | nothing | docs-read | Answered: 2,287 records in about 1.5 s (it timed out on 2026-11-23) |
| `tfl-jamcams` | camera | nothing | search-only | Answered: 889 records |
| `youtube-live-discovery` | camera | `YOUTUBE_DATA_API_KEY` | docs-read | Needs a key; not named in the report |
| `adsb-lol` | aircraft | nothing | unverified | Answered |
| `opensky` | aircraft | optional `OPENSKY_CLIENT_ID` and `OPENSKY_CLIENT_SECRET` | docs-read | Answered |
| `aisstream` | vessel | `AISSTREAM_API_KEY` | docs-read | Needs a key; not named in the report |
| `usgs-earthquakes` | earthquake | nothing | sample-seen | Answered |
| `nasa-eonet` | natural_event | nothing | unverified | Answered |
| `gdacs` | warning | nothing | docs-read | Answered |
| `nws-alerts` | warning | nothing | unverified | Answered |
| `nasa-firms` | fire | `NASA_FIRMS_MAP_KEY` | docs-read | Needs a key; not named in the report |
| `gdelt-doc` | news | nothing | unverified | **Failed**: HTTP 429 (and, on 2026-11-23 and 2026-12-05, timeouts). Section 6, item 3 |
| `who-don` | outbreak | nothing | sample-seen | Answered |
| `open-meteo` | weather | nothing | unverified | Answered |
| `ourairports` | infrastructure | nothing | docs-read | Answered: 18 records in about 1.3 s (it timed out on 2026-11-23) |
| `cisa-kev` | cyber | nothing | docs-read | Answered |
| `worldbank` | economy | nothing | sample-seen | Answered |

The probe also reported seven results "not configured" and one skipped, without naming them; the six sources that need a key are the likely ones, but that is an inference. No source is `live-probed` in the code: the author never saw the probe's results file. 14 more sources are described in `docs/DATA_SOURCES.md` as documented but not read by any connector (`src/core/documented-sources.ts`). The six sources that need a key report "not configured" until the key is set; that is by design, not a fault. The probe counts are results, not sources: three sources are asked about two areas each (London and Andhra Pradesh), so 18 successful results cover 15 sources. The operator said no real key was ever put in `.env.local`.

### 3.3 API (19 routes, `src/app/api/**/route.ts`)

`/api/health`, `/api/sources`, `/api/search`, `/api/stream` (Server-Sent Events), `/api/records/[id]`, `/api/cameras/[id]`, `/api/cameras/[id]/stream` (what is known about playing one camera, with an optional server-side playlist check), and the 12 layer routes above. Every reply is an envelope `{ ok, data, meta, errors }`; `meta.sources[]` has one report per source (status, record count, message, and `pending: true` when a slow source is still loading). `docs/ARCHITECTURE.md` has the details and `README.md` the query parameters.

### 3.4 Where things are

```
src/core         framework-free runtime: types, registry, http, cache, run-source, limiter, freshness, health, geo...
src/connectors   one file per provider, grouped by category; each exports a SourceDefinition and a connector
src/server       layer specs and engine, handlers for every route, the optional PostgreSQL store, safe fetch
src/lib          client-side logic: live updates, app store, correlation, alerts, map camera guard, map style
src/components   the interface (TSX); panels, dialogs, camera viewer, map
src/app          Next.js App Router: the page and the API routes
tests            unit and integration tests (Node's built-in runner, TypeScript with type stripping)
scripts          probe, migrate, docs:sources generator, bundle scan
verify           the author's sandbox rig (browser scenarios A to O, database check); not part of the product
db/migrations    0001_core.sql, 0002_postgis.sql (optional)
docs             HANDOVER, ARCHITECTURE, DATA_SOURCES (generated), DEPLOYMENT, FEATURES, TESTING
```

### 3.5 Commands (`package.json`)

`npm run dev` · `build` · `start` · `lint` (`eslint .`) · `typecheck` (`tsc --noEmit`) · `typecheck:core` (`tsc -p tsconfig.core.json`) · `test` (`node --test "tests/**/*.test.ts"`) · `probe` (asks the real providers; accepts `--only=<id>` and `--no-write`) · `db:migrate` · `docs:sources` (`-- --check` to verify without writing) · `check:bundle` (scans a real build for secret values). Node `>=22.18`. Dependencies: next 16, react 19, maplibre-gl 5, hls.js, dashjs, pg, lucide-react, tailwind 4, and TypeScript 5.9 in `package.json`.

### 3.6 Documents in the repository

`README.md` (start with its "Read this first" table), `docs/FEATURES.md`, `docs/ARCHITECTURE.md`, `docs/DEPLOYMENT.md` (running it, tuning, "Slow or timing-out providers", the secret-scan recipe), `docs/TESTING.md` (what was run, by whom, what to run next), `docs/DATA_SOURCES.md` (generated), `.env.example` (every variable explained), `Dockerfile`, `docker-compose.yml`.

## 4. How it works (the parts you will touch)

- **Connector.** `src/connectors/<category>/<provider>.ts` exports a `SourceDefinition` (id, category, auth type, required variables, data mode, licence, attribution, trust, freshness policy, `ttlSec`, `staleIfErrorSec`, `minIntervalMs`, `verification`, `notes`) and a factory whose `fetch` returns normalised records. Errors thrown by the HTTP layer are `ConnectorError`s whose messages never contain secrets or raw upstream bodies (`src/core/http.ts`).
- **`runSource`** (`src/core/run-source.ts`) wraps every call: a time-to-live cache, one shared in-flight call per key (many viewers, one upstream request), a minimum interval between calls, a failure back-off (15 s, doubling to 10 minutes, honouring `Retry-After`), stale-if-error (the last good records, labelled with their age), and a soft deadline.
- **Outbound limiter** (`src/core/limiter.ts`): at most 8 outbound requests at once, 4 per host, 3 of the bulk kind, each waiting up to 45 s for a slot (`OUTBOUND_MAX_*` variables).
- **Layer engine** (`src/server/layers.ts`, `layer-specs.ts`): asks the sources of a layer, sorts, cuts to the limit, and builds the envelope. A source that has not answered within `LAYER_SOFT_DEADLINE_SEC` (default 6) is reported `pending: true` with status `idle` and the reply is sent with HTTP 200; the page and the stream ask again soon.
- **Cameras layer.** Default limit 2,000, no required bounding box; records are sorted by media type and then title before the cut, so a call for the whole world returns the first 2,000 of that order and says nothing about how many cameras exist.
- **Client.** `src/lib/live.ts` polls the layer routes and listens to `/api/stream`; a change of view waits 350 ms, and a newer read of a layer aborts the one in flight. `src/lib/app-store.ts` holds the state. `src/lib/map-camera.ts` and `guardGlobeEasing` (in `map-view.tsx`) stop MapLibre's own gestures from asking for an easing it cannot do on the globe.
- **Trust and freshness.** Every record carries its source, the source's `trust`, a freshness state (`live`, `recent`, `stale`, `expired` or `unknown`, from the source's freshness policy, `src/core/freshness.ts`), and the transformations applied to it. News locations are never invented: a headline has no incident location, so news is not plotted.
- **Switching a source off.** `DISABLED_SOURCES=<id>,<id>` in the environment; the interface then says "Disabled by configuration (DISABLED_SOURCES)."

## 5. What has been checked, by whom

| What | Who and where | When | Result | Kind |
|---|---|---|---|---|
| Unit tests | Author, build sandbox | 2026-12-06 | 895 tests: 894 pass, 0 fail, 1 skipped (the `ws`-package test, because that package is not installed there; the secret-scan test ran, because there is no `.env.local` there) | Ran by the author |
| Unit tests | Operator, Windows | 2026-11-28, 12-03, 12-05 | 806 pass at first, then 893 pass, 0 fail, 2 skipped of 895 (the `ws`-package test in `tests/connectors/vessels.test.ts` and the secret-scan test in `tests/scripts/bundle-scan.test.ts`) | Report |
| Strict type check, both configurations | Author | 2026-12-06 | Clean. The sandbox compiler is TypeScript 7.0.2 and the interface is checked against loose stand-in declarations; `package.json` asks for TypeScript 5.9 | Ran by the author, weaker than the real check |
| `typecheck`, `typecheck:core`, `lint` | Operator | 2026-11-28, 12-03, 12-05 | 0 errors, 0 warnings (after fixing what the first lint run found) | Report |
| `npm run build` | Operator | 2026-11-28, 12-03, 12-05 | Passes (Next.js 16.4.6, Turbopack, 21 routes) | Report |
| Browser rig | Author | 2026-12-06 | 284 of 284 checks (scenarios A to O) | Ran by the author |
| Globe guard in real Chrome with MapLibre GL JS 5 | Operator's assistant | 2026-12-05 | Passed: 0 occurrences of "Easing around a point is not supported under globe projection", 0 console errors, with double-click (centred and off-centre), drag-pan, compass rotate and right-drag rotate and pitch | Report |
| Panning and zooming in real Chrome | Operator's assistant | 2026-12-05 | Passed: no `/api/*` request while moving, requests 354 to 358 ms after the movement ended, at most one in flight per layer, one `/api/stream` connection, earlier requests aborted | Report |
| Cold-start `/api/cameras` against `npm run dev` | Operator | 2026-12-05 | 6.588 s, HTTP 200, 2,000 records, Caltrans `pending: true`, status `idle` | Report |
| `npm run probe` | Operator | 2026-11-23: 7 ok, 12 failed (many connection timeouts). 2026-12-03: 18 ok, 1 failed (GDELT). 2026-12-05: GDELT alone, twice | See section 3.2 | Report |
| Secret scan | Operator | 2026-12-03 (no secret set, so it proved little), 2026-12-05 (four planted values: 397 files, 6 values from 6 variables, none found) | Nothing found | Report |
| Database layer (migrations, runner, store SQL) | Author, round 1 | before 2026-12-02 | Passed against a real PostgreSQL 16 server through the `psql` client | Ran by the author |
| Database through the `pg` driver; PostGIS | Nobody | n/a | Not run | **Not checked** |
| Docker image and compose | Nobody | n/a | Not run | **Not checked** |
| Phones (real device), other browsers, trackpad pinch | Nobody | n/a | Not run | **Not checked** |
| Any keyed source with a real key | Nobody | n/a | Not run | **Not checked** |
| The interface fix of 2026-12-06 in a real build, lint and browser | Nobody | n/a | Not run (the rig, the stand-in compile and the unit tests have seen it) | **Not checked** |

## 6. What is open, in order

1. **Confirm the last interface fix.** After the operator's browser run Chrome's Issues panel listed two hints: a `<button>` inside a `<summary>` (36 times, the `Show` button in the "Near each other" rows of `src/components/panels/overview.tsx`) and a form field with no id or name (once). The author reproduced both in the rig and fixed them: the row that opens a group and the `Show` button are now two separate buttons (the row is a button with `aria-expanded`, and its chevron now turns down when open); the country picker, the layer filters and the timeline slider have ids. The fix changes three interface files (`overview.tsx`, `top-bar.tsx`, `timeline.tsx`) and was checked only in the rig. Run `typecheck`, `lint`, `test`, `build`, then look at it in Chrome (`docs/TESTING.md`, "What to run next", item 6). In the stand-in browser a closed group is pixel-identical to before; an open one differs only in the chevron.
2. **Take the three MapLibre worker warnings** ("Expected value to be of type number, but found null instead", on vector-tile properties) and the WebGL READ-usage performance warning from the operator's console. Not traced. WORLDTRACE adds only GeoJSON sources, so the vector tiles are the basemap's: OpenFreeMap's style is the obvious candidate and the app's recolouring of it (`src/lib/map-style.ts`, colours only by its own description) a less likely one. A guess, not a finding. To separate the two, see whether the warnings also appear when the style is shown as published (a style from an address other than OpenFreeMap's is not recoloured; see `src/lib/map-style.ts`).
3. **GDELT.** Refused from the operator's network by every route tried (probe, plain curl, curl with this project's User-Agent, a trivial one-article query sent more than five minutes after the previous request), each time with GDELT's text "Please limit requests to one every 5 seconds...", then a connection timeout about ten hours later (`UND_ERR_CONNECT_TIMEOUT`, 10.7 s). One request for the same trivial query from a different network (the author's web-fetch tool) was answered with JSON containing an article. That points to the operator's address or route, but it is one request. The connector behaves correctly (one attempt, at least a minute's wait after a 429, honest message). To settle it, run the commands in `docs/TESTING.md` ("What to run next", item 5) from another network. If GDELT stays unreachable, set `DISABLED_SOURCES=gdelt-doc`; the news layer then has no source, and a second news source would be new work (licence, evidence level and documentation all required).
4. **Keys.** Get keys for the sources the operator cares about (the table in section 3.2 and `README.md` give the places), put them in `.env.local`, run `npm run probe`, then `npm run docs:sources`. Only that writes evidence.
5. **data.gov.sg returns 8 cameras.** The raw v1 answer also held 8, so the connector is faithful. Whether 8 is all the provider has is not known. The keyed LTA DataMall connector (the intended primary for Singapore) has never been tested against its real service.
6. **Not yet run by anyone:** the Docker image (`docker compose up --build`; the image tag is from memory), PostGIS, the `pg` driver against a real database, a phone, other browsers.
7. **Smaller items.** The group rows say "within 50 km, over under an hour" when the span is short; the wording is older than the fix and was left alone. The twelve `Show` buttons share one accessible name. A real-device accessibility and contrast pass has not been done. No independent security review has been made. `.env.example` and `docs/DEPLOYMENT.md` describe the controls that exist (per-caller rate limits, `TRUST_PROXY`, `PUBLIC_ORIGIN`, a limit on streams) and how they are meant to be set; `src/core/url-safety.ts` and `src/server/safe-fetch.ts` hold the checks on outbound addresses.

## 7. Things that look odd and are decisions

- **GDELT makes one attempt** and waits at least a minute after a 429. Asking twice inside a few seconds would be the very thing the provider limits. Do not add retry loops.
- **Evidence levels are static in the code.** A report does not raise one. Only `npm run probe` does, through `docs/probe-results.json`.
- **Six sources report "not configured".** That is the design for sources that need a key.
- **Snapshots are never "live".** STREAM becomes LIVE only when a player is playing or the server has read the playlist.
- **The cameras layer has no bounding-box requirement and a 2,000 cut.** Do not read the count of a world-sized call as the number of cameras.
- **`docs/DATA_SOURCES.md` is generated** and never edited by hand or shipped in a patch; run `npm run docs:sources` (and `-- --check`) after any connector change.
- **The optional AI assistant from the brief was deliberately not built.**
- **`ws` is not a dependency.** The AIS connector uses Node 22's global WebSocket. One test uses the `ws` package to start a local fake server and skips itself when it is absent; that is one of the operator's two skipped tests.
- **Probe counts are results, not sources.**

## 8. Conventions you must keep

- `tsconfig.core.json` covers `src/core`, `src/connectors`, `src/server`, `src/lib`, `tests` and `scripts`. It is strict, with `noUncheckedIndexedAccess`, `noImplicitOverride`, `noFallthroughCasesInSwitch`, `erasableSyntaxOnly`, `verbatimModuleSyntax` and `allowImportingTsExtensions`. The code runs under Node's native type stripping (`node --test`, `node scripts/...`), so use **erasable syntax only** (no enums, namespaces or parameter properties), **explicit `.ts` import specifiers**, and `import type` for types.
- Interface files (TSX) use the `@/` alias for `src/*`.
- In connector files, strings are single-quoted: do not put an unescaped apostrophe in a note.
- Server-only code never reaches the browser bundle (`tests/lib/client-boundary.test.ts` checks the imports and the one variable the browser may read).
- Each connector change is followed by `npm run docs:sources` and `-- --check`.

## 9. History and deliverables

| When | What | File |
|---|---|---|
| Late October 2026 | The brief ("BUILD WORLDTRACE — GLOBAL LIVE INTELLIGENCE ATLAS") and the first build | `worldtrace.zip` (round 1, delivered earlier) |
| 2026-11-23 | The operator's first run on Windows: path problems, TypeScript and lint findings (fixed), and five problems: the globe easing message, a data.gov.sg 404 that was masked, `/api/cameras` blocked for 36 to 85 s by Caltrans, timeouts and 502s from Digitraffic, GDELT and OurAirports, and unbounded upstream requests while panning | n/a |
| 2026-11-28 | The operator re-attached their folder (19 hand-edited files). The author restored from it and re-applied the recorded round-2 edits on top | n/a |
| 2026-12-02 | Round 2 delivered: globe guard, outbound limiter, soft deadline and "still loading", connector fixes, pan/zoom debounce, `DISABLED_SOURCES` | `worldtrace-round2.zip` |
| 2026-12-03 | The operator's report on round 2 | n/a |
| 2026-12-04 | Patch 1: a test fix, connector notes and status wording (10 files) | `worldtrace-round2-patch.zip` |
| 2026-12-05 | Patch 2: GDELT, data.gov.sg and Caltrans notes (7 files). Patch 3: a corrected record of the GDELT results (5 files) | `worldtrace-round2-patch-2.zip`, `worldtrace-round2-patch-3.zip` |
| 2026-12-05 | The operator's report of two real-browser PASS results and a GDELT connection timeout | n/a |
| 2026-12-06 | Patch 4: the interface fix, the rig scenario for it, the records of the operator's browser results, and this handover | `worldtrace-round2-patch-4.zip` |

Each patch zip holds `PATCH-NOTES.txt` and a top-level `worldtrace/` folder to overlay on the project folder. The operator's assistant applies it, then runs `npm run docs:sources`, `npm run docs:sources -- --check`, `npm run typecheck:core` and `npm test`, and reports. If you need to rebuild a copy from scratch, unzip `worldtrace-round2.zip` and overlay the four patches in order; the operator's own folder holds hand edits that none of these zips contain, so never overlay that rebuilt copy on top of it.

## 10. The optional database, and "Neon"

The product works without any database: the default store is in memory. `DATABASE_URL` switches on PostgreSQL storage (`DATABASE_STORE_CATEGORIES`, `DATABASE_RETENTION_DAYS` and `DATABASE_POOL_MAX` tune it; aircraft and vessels are not stored unless asked). `npm run db:migrate` applies `db/migrations`; `0002_postgis.sql` is applied only when the PostGIS extension is available (`--postgis=require` or `--postgis=skip` change that).

What the code does: `src/server/pg-connect.ts` creates a `pg` pool from the connection string unchanged, with 4 connections by default, a 5 s connect timeout and a 15 s statement timeout, and sets no `ssl` option of its own. What has been checked: the SQL, through the `psql` client against a real PostgreSQL 16; **never** through the `pg` driver against any real database, and PostGIS only for the case where it is absent.

If "Neon" means the hosted PostgreSQL service, these points come from Neon's public documentation (read on 2026-12-06, not tested with this project): Neon requires TLS, and its example connection strings end in `?sslmode=require` (the example for node-postgres passes the string to `new Pool({ connectionString })`, as this project does); it offers a pooled host (`-pooler` in the name) and a direct one; and PostGIS can be installed with `CREATE EXTENSION IF NOT EXISTS postgis;`. Which host the app and the migration should use here has not been tested; run `npm run db:migrate` once against a throwaway database and report what happens before relying on it. Nothing in the product needs a database to run.

## 11. Your first steps

1. Keep a copy of the project folder first.
2. Apply `worldtrace-round2-patch-4.zip`: copy the zip's `worldtrace/` folder over the project folder. It changes 13 files (listed in its `PATCH-NOTES.txt`); three are interface files. If any of those three was changed on the operator's side since 2026-11-28, merge by hand instead of replacing.
3. In the project folder, in this order: `npm run docs:sources`, `npm run docs:sources -- --check`, `npm run typecheck:core`, `npm run typecheck`, `npm run lint`, `npm test`, `npm run build`. Then `npm run check:bundle` with the planted-secret recipe in `docs/DEPLOYMENT.md`.
4. Look at the interface fix in Chrome (section 6, item 1).
5. Report the real numbers, say which commands were not run, and record the results in `docs/TESTING.md` and `README.md` as reports, with dates. Do not edit `docs/DATA_SOURCES.md` by hand or replace `docs/probe-results.json`.
6. Then work through section 6.

## 12. Working with the operator

- The operator works in English, in short messages, in India Standard Time (UTC+05:30). A bare "CONTINUE" means: carry on with the plan without asking.
- The operator does not edit the code directly: their coding assistant applies the zips and runs the commands, and the operator pastes that assistant's written report back. Those reports are what the author had. Write requests for the operator as exact commands to paste, and say what a good and a bad result look like.
- The operator's rule is that a claim must not go further than its evidence, and says so in the brief. Two corrections in this last round were of exactly that kind: a sentence that said the news layer "showed nothing" when the operator had not reported what the page displayed, and a phrase that said data.gov.sg answered "through v1" when the report did not say which address answered.
- The operator asked for prompts they can paste to their assistant. Keep a short prompt with every patch.
