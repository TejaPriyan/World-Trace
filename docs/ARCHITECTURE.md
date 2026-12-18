# WORLDTRACE architecture

This document explains how WORLDTRACE is put together and, just as important, which parts of it have been checked and how. Nothing here claims that a provider works; see `docs/DATA_SOURCES.md` for what is known about each source and `docs/TESTING.md` for what was run.

## The idea in one paragraph

A source is a **connector**: a typed module that asks one provider for data, validates what comes back, and turns it into **unified records** that say where they came from, how they were obtained and how old they are. Connectors never talk to the browser. The server runs every request through one shared pipeline (cache, request de-duplication, pacing, back-off, health bookkeeping, freshness), keeps recent records in memory, optionally copies them into PostgreSQL, and serves them through a small JSON API and a live stream. The browser is a map-first interface over that API. The interface reports what the API says and adds nothing: a missing value is shown as "not reported", a still image is never called live video, and a source that fails shows its failure instead of an empty map.

## Data flow

```
provider ──► connector ──► validate + normalise ──► source-aware cache ──► RecordIndex ──► /api/*  ──► browser
 (HTTP, WS)   src/connectors     src/core/record.ts      src/core/cache.ts    (in memory)    JSON         (React + MapLibre)
                                                         run-source.ts             │        /api/stream
                                                         health + back-off         │        (SSE)
                                                                                   ▼
                                                                    optional PostgreSQL copy (write-through)
```

1. **Connector** (`src/connectors/**`). Builds the provider request (credentials come from the environment, only on the server), reads the response, and returns raw items. It declares its own policy in a `ConnectorDef`: id, name, category, required and optional environment variables, how it is queried (by area or as a whole list), cache freshness and stale-if-error window, the minimum gap between upstream calls, the freshness rule for its records, licence, attribution and a documentation link.
2. **Validation and normalisation** (`src/core/record.ts`, `guards.ts`, `url-safety.ts`). Provider JSON is untyped at the edge. Each field is checked; a record that cannot be made valid is counted as skipped, never repaired by guessing. Every media, viewer and embed URL passes `checkMediaUrl` (no `javascript:`, no `data:`, no embedded credentials, no private or loopback addresses).
3. **`runSource`** (`src/core/run-source.ts`). The one place where a source is actually called. It applies a TTL cache with request de-duplication (concurrent callers share one in-flight load), an outbound pacing gate per provider (`IntervalGate`), a failure back-off window (a failing source is left alone, and honours a provider's `Retry-After`), stale-if-error (an expired entry may be served for a bounded time while the provider fails, and is marked as stale), health bookkeeping, and freshness stamping. It never throws; a failure is returned as a typed error. A caller may also give it a **soft deadline**: if the load has not finished by then, the caller gets a "still loading" result instead of waiting (see "Slow and failing providers" below), and the load carries on and fills the cache.
4. **`src/core/http.ts`**. Every provider call goes through one hardened fetch wrapper: timeout, response-size cap, bounded retries for GET with full-jitter exponential back-off, `Retry-After` handling (including OpenSky's own header), status classification into `not_configured`, `auth`, `rate_limited`, `timeout`, `bad_response` and so on (a connection that cannot be opened in time, `UND_ERR_CONNECT_TIMEOUT`, is a `timeout` with a hint), and secret redaction in any message that leaves it. Each request first takes a place from the **outbound limiter** (`src/core/limiter.ts`), which caps how many requests are open at once.
5. **`RecordIndex`** (`src/server/record-index.ts`). Keeps the most recent records in memory (default 20,000; `RECORD_INDEX_MAX`) for search and for opening one record by id.
6. **Optional store** (`src/server/store.ts`, `pg-store.ts`). With `DATABASE_URL` set, records are also written to PostgreSQL as copies with the time they were fetched. See "Database" below.
7. **API** (`src/app/api/**`, `src/server/handlers/**`). Route files are one-line wrappers; the handlers hold the logic and are tested without Next.js.
8. **Browser** (`src/components/**`, `src/lib/**`). One client store, a live-update loop, the map, and the panels.

## Code layout and its rules

| Folder | What lives there | Rules |
|---|---|---|
| `src/core` | The data model, the pipeline pieces, the environment reader, freshness, URL safety, geometry, logging and redaction | No Next.js, no React, no browser APIs. Erasable TypeScript only, so it runs under Node's native type stripping in tests. Explicit `.ts` import specifiers. |
| `src/connectors` | One folder per category; one module per provider | Same rules. A connector may not import from `src/server` or `src/components`. |
| `src/server` | App composition, layer engine, record index, record lookup, stores, migrations, the SSRF-safe fetcher, handlers | Same rules. |
| `src/lib` | Browser-side logic that is not a component: client store, live updates, alerts, timeline, correlation, trust labels, formatting | Same rules; no server-only module may be imported at runtime. |
| `src/components` | React components: top bar, left rail, panels, camera viewer and wall, dialogs, the map | Imports use the `@/` alias. May import from `src/lib` and from `src/core` for types and pure helpers only. |
| `src/app` | Next.js App Router: the page, the layout, global styles, the API route wrappers | Route files only call a handler. |
| `db/migrations` | SQL migrations, applied in order and recorded with a checksum | A migration is never edited after it ships. |
| `scripts` | Command-line tools: `probe`, `db:migrate`, `docs:sources`, `check:bundle` | Run with `node` directly. |
| `tests` | Unit and integration tests | Run with `node --test`. |
| `verify` | A scaffold used where this was written (see `docs/TESTING.md`). Not part of the product. | Excluded from lint and from the real TypeScript project. |

A test (`tests/lib/client-boundary.test.ts`) enforces the browser boundary: nothing under `src/components`, `src/lib` or the two page files may import `src/server`, `src/connectors` or the environment reader at runtime (type-only imports are allowed), and the only `process.env` name browser code may read is `NEXT_PUBLIC_MAP_STYLE_URL`.

## The unified record

Every item the API returns has the same shape (`WtRecord`, `src/core/types.ts`). The fields that matter most for honesty:

| Field | Meaning |
|---|---|
| `id` | `sourceId:nativeId`, stable across requests. |
| `category` | One of `camera`, `aircraft`, `vessel`, `news`, `earthquake`, `natural_event`, `fire`, `weather`, `warning`, `satellite`, `launch`, `infrastructure`, `cyber`, `economy`, `market`, `conflict`, `outbreak`, `air_quality`. Warnings, news, satellite detections and unverified claims are different types and are never merged. |
| `trust` | How it was obtained. Exactly one of `directly_observed`, `provider_reported`, `satellite_detected`, `news_reported`, `estimated`, `calculated`, `unverified`. |
| `locationBasis` | How trustworthy the position is: `exact`, `reported`, `approximate`, `inferred`, `none`. |
| `observedAt`, `publishedAt`, `fetchedAt` | When it was observed, when the provider published or updated it, and when WORLDTRACE retrieved it. `null` when the provider does not say; never filled in. `lastSuccessfulAt` belongs to the source (see `SourceReport`), not to each record. |
| `freshness`, `freshnessBasis` | `live`, `recent`, `stale`, `expired` or `unknown`, and what it is measured against: the record's own observation time (`observed`) or the age of the provider's feed (`feed`). |
| `meta` | Category-specific fields, with `null` for anything the provider did not supply. |
| `original` | Selected original provider fields for the source inspector. |
| `transformations` | A plain-language list of what WORLDTRACE changed (unit conversions, an inferred place, a URL treated as a still image). |

### Freshness

A record's freshness is recomputed at response time (`restampFreshness`, `src/core/freshness.ts`) from the source's own rule, so a copy served from a cache cannot look fresher than it is. A record judged by its own `observedAt` ("observed" basis) is re-judged by that time. A record judged by the age of its provider's feed ("feed" basis) is aged by `fetchedAt` and is never made fresher than the stored state. Unknown stays unknown: a camera whose provider gives no image time is shown as "freshness unknown", never as current. The interface says "Current" for the best state, never "Live", because live is a claim about a video stream.

### Camera media types

`live_video`, `youtube_live`, `snapshot`, `timelapse`, `external_viewer`, `unavailable`, `unverified`. `classifyMedia` (`src/connectors/cameras/classify.ts`) is the single place that decides, from what the provider supplied:

- `live_video` only for a provider-supplied HLS or DASH URL. A still image can never be live video.
- `youtube_live` only after the YouTube Data API has said the video is a live, embeddable broadcast; otherwise `unverified`.
- A provider's explicit offline flag wins over everything (`unavailable`).
- Anything that cannot be classified from evidence is `unverified`.

This classifies what a provider **offers**. Whether a stream is playing right now is known only when a player plays it, or when the server-side playlist check (`/api/cameras/:id/stream?verify=1`) has fetched and read the playlist text. Until then the interface shows **STREAM**, not **LIVE**. A check that could not be completed is reported as `check_failed`, which is not the same as "not live": a provider may refuse a data-centre address while serving browsers perfectly well.

WORLDTRACE does not proxy or mirror camera video or images. It links to or embeds what a provider publishes: HLS played by the browser from the provider's own URL, the official YouTube player, the provider's own image URLs.

## The server

### Composition

`createApp` (`src/server/app.ts`) builds one `AppContext` per process: the runtime (environment, cache, health, back-off, registry, logger), the record index, the optional store, the API rate limiter, the SSRF-safe fetcher, and the AIS connector handle. It is kept on `globalThis` so a development reload does not drop the vessel WebSocket or the caches. Handlers receive the context; they hold no state of their own. Tests build their own context with fake connectors, a fake clock and a fake fetch.

### Layers

Every list route (`/api/cameras`, `/api/flights`, ...) is a `LayerSpec` (`src/server/layer-specs.ts`) run by one engine (`src/server/layers.ts`): validate the query, pick the sources of that category, run them through `runSource`, use a backup source where the layer says to, filter to the map area, sort, and build one envelope. There is no per-layer copy of that logic.

Common query parameters: `limit`, `bbox` (`west,south,east,north`; a box that crosses the antimeridian has `west > east`), `q`, `category`, `sources` (comma-separated source ids), plus parameters of the layer itself (for example `mediaType` on cameras). Layers that need an area (aircraft, ships) refuse a request without one or with one wider than their limit, rather than asking a provider for the world.

### The envelope

Every data route answers `{ ok, data, meta, errors }`. `meta` carries the count, the limit, whether the answer was truncated, the time it was generated, the area, the query as parsed, one `SourceReport` per source asked (status, record count, `fetchedAt`, `lastSuccessfulAt`, cache outcome, whether it is stale, licence, attribution, documentation link), an `emptyReason` and `emptyDetail` when the answer is empty, and plain-language `notes` about how the answer was assembled (a backup source was used, records were left out). An empty answer says why: `missing_credentials`, `provider_unavailable`, `rate_limited`, `no_coverage`, `no_results`, `disabled` or `loading` (every source asked has not finished yet; this is a success, HTTP 200, not an error). A `SourceReport` with `pending: true` is a source that has not finished answering. Errors are typed (`invalid_parameter`, `not_configured`, `auth_failed`, `rate_limited`, `provider_unavailable`, `provider_timeout`, `bad_provider_response`, `unsupported`, `not_found`, `disabled`, `internal_error`) and carry an actionable hint that never contains a secret.

### Routes

| Route | Purpose |
|---|---|
| `GET /api/health` | Process health: version, uptime, per-source state, vessel WebSocket state, database state (configured or not, never the connection string). |
| `GET /api/sources` | The typed source registry: what each source is, what it needs, its evidence, and its current state. |
| `GET /api/cameras`, `/api/cameras/[id]` | Camera records; one camera, re-read from its provider where the provider's image links expire. |
| `GET /api/cameras/[id]/stream` | What is known about playing one camera: the media type and the reason, plus an optional server-side playlist check with `?verify=1`. |
| `GET /api/flights` | Aircraft in an area (adsb.lol, with OpenSky as a backup). |
| `GET /api/vessels` | Ships in an area, from the AIS WebSocket client's store. |
| `GET /api/news`, `/api/events`, `/api/earthquakes`, `/api/fires`, `/api/weather`, `/api/infrastructure` | The other layers. `events` carries natural events and official warnings as separate types. |
| `GET /api/outbreaks`, `/api/cyber`, `/api/economy` | Disease outbreak notices, the CISA known-exploited catalogue, country indicators. |
| `GET /api/search` | Search across what the server holds and the built-in place index. |
| `GET /api/records/[id]` | One record by id, with the source inspector fields. |
| `GET /api/stream` | Live updates (Server-Sent Events, protocol 1). |

### Live updates

`/api/stream?layers=flights,earthquakes&bbox=...` is a Server-Sent Events stream. Each requested layer is re-read on its own schedule through the same cache, health and back-off machinery as the plain routes, so many viewers share one upstream request. Events: `hello`, `layer` (a full `snapshot` first, then `delta` with `upserts` and `removed`), `layer_error` (what the client holds stays in place), `bye`, and a `: ping` comment every few seconds. A failed read never removes anything. A layer with a source still loading is read again after three seconds instead of its usual interval, so the records arrive soon after the source answers. The connection is closed after a maximum duration and the browser's `EventSource` reconnects and receives a fresh snapshot; a client that stops reading is dropped. The number of open streams is capped (`MAX_STREAMS`). Where a proxy buffers the stream, the browser falls back to polling the plain routes, which give the same data.

### Slow and failing providers

Opening the page starts every layer at once, and some providers are slow, limited or unreachable from some networks. The server is built so that one slow provider cannot hold up the rest, and so that it does not make matters worse by asking again and again. Each piece is small and tested on its own:

| Piece | Where | What it does |
|---|---|---|
| Outbound limiter | `src/core/limiter.ts`, used by `src/core/http.ts` | A cap on requests open to other servers: in total (8), per host (4), and for large downloads, which have their own lane (3). A request waits for its turn up to 45 s; a request that waited too long is dropped with a `QueueWaitError`, which is never counted as the provider's failure. Waiting happens before the request's own timeout starts, so queueing cannot use up a provider's connect time. Configurable with `OUTBOUND_*`. |
| Soft deadline | `runSource` (`softDeadlineMs`), `src/server/layers.ts` | A layer's reply waits at most `LAYER_SOFT_DEADLINE_SEC` (6 s) for its slowest sources. A source that is late is reported with `pending: true` (and its older cached copy, if it has one, is served meanwhile, marked stale). Its load is not cancelled: it finishes, fills the cache, and the next read of the layer includes it. |
| Request sharing | `src/core/cache.ts` | Callers that want the same source and query while a load is in flight share that load. |
| Failure back-off | `src/core/gate.ts` | After a failed attempt a source is left alone for 15 s, doubling per further failed attempt up to 10 minutes, or for as long as `Retry-After` says. Failures of requests that were already under way when the first one failed are the same outage and are counted once. |
| One attempt | `src/connectors/**` | Connectors that were reported as slow (GDELT, Digitraffic, OurAirports, Caltrans) make one attempt per read and let the runner decide when to ask again. OurAirports remembers a failed download for ten minutes; Caltrans reads its files two at a time, gives up early when the first two time out, and keeps a failed district's cameras from the last good read. |
| Quick re-read | `src/server/handlers/stream.ts`, `src/lib/live.ts` | A layer with a source still loading is read again after 3 s over the stream, and by the page after 3 s, 4.5 s, 6.75 s and then every 10 s (up to 20 reads), instead of waiting for its usual interval. |
| Pan and zoom | `src/lib/live.ts` | A change of view or of the layers waits 350 ms before anything is read, is compared to one decimal, and a newer read of a layer cancels the one still in flight. |

The interface reports what this produces and nothing more: "Still loading", "1 source still loading" with a Loading badge, and "left alone after N failed attempt(s); retrying in S s". `docs/DEPLOYMENT.md` ("Slow or timing-out providers") explains how to read those and what to try on a machine where connections time out. All of this was checked with synthetic slow and failing sources (`docs/TESTING.md`), not against a real slow provider.

### Ships

AISstream is a WebSocket, so it is not a request-and-response source. `AisConnector` (`src/connectors/vessels/aisstream.ts`) holds one server-side client; the API key never leaves the server. It subscribes to the areas that are being looked at, keeps the latest position of each vessel in a store, reconnects with exponential back-off and full jitter (the back-off resets only after a stable connection), treats a silent socket as dead, and reports its state (`idle`, `connecting`, `open`, `backoff`, `auth_failed`, `stopped`) through `/api/health`. A vessel's position is whatever its last report said; no position is ever invented or projected.

### Security

- Credentials are read only by `src/core/env.ts` and the connectors, on the server. The browser bundle cannot import them (enforced by a test), and `npm run check:bundle` scans the real build output for the values.
- `.env.example` documents every variable; empty values and obvious placeholders count as "not configured", so copying the example verbatim never makes a source look configured.
- Logs and error messages pass through redaction that knows the values of every secret-looking variable, including a password inside a connection string.
- `next.config.ts` sets a Content-Security-Policy (frames limited to YouTube and Windy; images, media and connections allowed over https because the browser loads camera media and map tiles straight from their providers), `X-Frame-Options: DENY`, `nosniff`, a referrer policy, a permissions policy, and HSTS in production.
- Provider-supplied URLs are checked before they are stored or shown. The only place the server fetches such a URL is the HLS playlist check, which uses `safe-fetch.ts`: it resolves the host itself, requires every returned address to be public, connects to that exact address (so a second DNS answer cannot rebind it to an internal host), re-checks every redirect, and caps size and time. It is never given a URL typed by a person, and it never fetches media segments.
- The API has a per-caller token-bucket rate limit (`API_RATE_BURST`, `API_RATE_PER_SEC`). Set `TRUST_PROXY=1` only behind a proxy you control that sets `X-Forwarded-For`.
- Nothing scans or probes addresses. There is no code that looks for cameras that an operator has not published.

## The browser

### State and updates

`src/lib/app-store.ts` is a small store (selected record, layers, settings, the records held per layer, source states). `src/lib/live.ts` keeps the switched-on layers up to date: fast layers over the live stream when the browser can open one, everything else (and everything when the stream is unavailable) by polling at the layer's own cadence. Both paths obey the same rules: nothing is requested while the tab is hidden; a layer that needs an area is not requested when the view is too wide, and says why; a failed read keeps the last good records and marks the layer with the error; repeated failures slow polling down and honour a provider's retry-after; requests for a view that was left behind are cancelled; a layer whose reply says a source is still loading is read again soon (see "Slow and failing providers").

### Layout

Top bar (logo, global search over places and records, country selector, layer search, UTC clock, connection status, source-health shortcut, settings), left rail (Cameras, Aircraft, Ships, News, Disasters, Weather, Space, Infrastructure, Cybersecurity, Economy, Saved and alerts), the map, the right intelligence panel (overview, list, selected record, and the source inspector), a bottom timeline, and a status bar (connected sources, counts, latest fetch times, errors, and the basemap attribution). Below the desktop breakpoint the rail moves to the bottom and the panel becomes a sheet.

### Map

MapLibre GL JS, flat or globe projection, with clustering for cameras, fire detections and infrastructure. The style URL comes from `NEXT_PUBLIC_MAP_STYLE_URL`; when it is empty the default is OpenFreeMap's "Positron" style, darkened in the browser to match the interface. A style set explicitly is used exactly as it is. MapLibre 5 cannot ease a camera move around a fixed point while the globe is drawn, and logs "Easing around a point is not supported under globe projection" when its own gesture code asks it to (a double-click zoom, and the glide after a pinch or rotate; read in its source, not run). `src/lib/map-camera.ts` wraps the map's `easeTo` so that, while the globe is drawn, a double-click zoom becomes a zoom towards the clicked point and the glide loses its fixed point. A flat map, and a globe from zoom 12 up (where MapLibre draws it flat), are left untouched. If the basemap cannot load, the map shows a plain background and says so; the data layers still work. Cluster counts and place labels need the basemap's fonts and are absent in that mode.

### Trust in the interface

- Each record shows how it was obtained, how its location was established, and how old it is, from the fields above.
- Missing values read "not reported".
- A snapshot is labelled as a snapshot, with its own refresh behaviour that respects the provider's cache; it never gets a LIVE badge.
- A fire detection is a satellite detection, not a confirmed fire.
- Correlation shows records that sit near each other in place and time and says every time that this is not causation.
- Alerts run in the browser, only while the page is open, and send nothing anywhere.
- The timeline filters only layers whose records carry their own time (earthquakes, fires, headlines, warnings). Aircraft, ships, cameras and weather are not rewound, because this browser does not hold their history, and the interface says so instead of animating invented positions.
- The Space group exists in the rail and says it is not built. The optional AI assistant was deliberately not built.

## Database

PostgreSQL is optional. Without `DATABASE_URL` the server uses its in-memory index and forgets what it has seen when it restarts.

With it set (`src/server/pg-store.ts`):

- **Write-through copies.** Records that pass through the index are queued and written in batches (about every two seconds) as copies with their `fetched_at`. A stored copy is never presented as current data.
- **Categories.** By default everything except aircraft and vessels (their positions change every few seconds) is stored. `DATABASE_STORE_CATEGORIES` changes that.
- **Retention.** Copies not seen again for `DATABASE_RETENTION_DAYS` (default 30) are deleted.
- **Last resort only.** When a record can no longer be found in the index and its provider cannot look it up, `resolveRecord` may return a stored copy. It is flagged `fromStorage`, carries a note, the interface shows a "Stored copy" notice with its fetch time, and it is never put back into the index or written again. A provider's explicit statement that it no longer lists a record beats a stored copy. A copy must match both the id and the source id. The store is asked at most once per lookup, and a store that throws is treated as holding no copy.
- **Migrations.** `db/migrations/NNNN_name.sql`, applied in order by `npm run db:migrate`, each in one transaction, with a checksum recorded so an edited migration is refused. `0002_postgis.sql` adds geometry columns and a spatial index and is applied only if the PostGIS extension is available (`--postgis=require` fails instead of skipping; `--postgis=skip` never applies it).
- **Secrets.** The connection string is never logged, never shown in `/api/health`, and never sent to the browser. A password inside it is redacted on its own.
- **The driver is loaded lazily** on the first write (`serverExternalPackages: ['pg']` keeps it out of the server bundle), so a deployment without a database never loads it.

Not built: a history view in the interface, and reading the database for the timeline. The store exists so that records survive a restart and can be opened again, not to replay the world.

## What was verified, and how

Everything below was done in an environment with no internet access and no ability to install npm packages, so none of it involved a real provider, a real `next build`, the real MapLibre, hls.js or dash.js, ESLint, or the `pg` driver. `docs/TESTING.md` lists exactly what was run and what remains for you to run.

| Part | Verified how | Not verified |
|---|---|---|
| Core, connectors, server, tests, scripts | Strict TypeScript compile; unit and integration tests with synthetic fixtures and fake clocks | Any real provider response. Field names that are "from memory" in `docs/DATA_SOURCES.md` are exactly that. |
| Interface | Strict compile against loose stand-in type declarations; a browser rig that runs the real interface code and real server routes in headless Chromium with stand-ins for the map and video libraries and clearly synthetic records. Reported by the operator, not seen by the author: the real `typecheck`, ESLint and `next build` passing on the second-round code, and a Chrome session with the real MapLibre GL JS 5 (globe, panning and zooming) | The real video libraries (hls.js, dash.js); phones and other browsers; the real `typecheck`, ESLint and `next build` on the interface fix of 2026-12-06 (`overview.tsx`, `top-bar.tsx`, `timeline.tsx`), which only the rig and the stand-in compile have seen |
| Database layer | The migrations, the runner and the store's SQL against a real PostgreSQL 16 server, through the `psql` client | The `pg` driver; PostGIS (the spatial migration was only checked for being skipped when the extension is absent) |
| Secret handling | Unit tests; a scan of the rig's bundles with planted values (positive controls) and without (negative control) | A scan of a real `.next` build: run `npm run check:bundle` after `npm run build` |
| Slow and failing providers | Unit tests with fake clocks, fake fetches and gated (held) responses; browser scenario N, in which the test server holds a source back and the real interface and routes are watched | How any real provider behaves, how long a real timeout takes, and whether your connection timeouts go away (that depends on their cause) |
| Globe easing | Unit tests of the guard; a browser scenario with a stand-in map that imitates MapLibre's warning; the operator's run in Chrome with the real MapLibre GL JS 5 on 2026-12-05 (reported: the message did not appear and the console showed no errors, for double-click, drag-pan, compass rotate and right-drag rotate and pitch) | Other browsers, touch screens, trackpad pinch |

## Known limits

- Queued database writes (about two seconds' worth) can be lost if the process is killed.
- No history view, and the database is not wired into the timeline.
- Cluster labels and place names are absent when the basemap cannot load.
- Lint rules from the React-Compiler-era Next config flagged a few effects and `Date.now()` calls in components when the operator first ran ESLint (the places and the fixes are listed in `docs/TESTING.md`); it reports 0 errors and 0 warnings since. The interface fix of 2026-12-06 has not been linted.
- `next/font/google` fetches IBM Plex at build time, so the build needs network access to Google Fonts (the CSS has system-font fallbacks for the running page).
