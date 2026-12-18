# Running and deploying WORLDTRACE

## Read this first

This repository was written in an environment that could not run `npm install`, `next build` or ESLint, and could not reach any data provider. So the first time you run these commands is the first time this code meets the real Next.js, the real type definitions, the real map and video libraries, the real `pg` driver, and the real providers. Expect to fix a few things. Do the steps in "First run" in order; each one is cheap, and each tells you something the previous one could not.

Nothing in the Dockerfile or the Compose file has been built or run either.

## Requirements

- Node.js 22.18 or newer (the command-line scripts run TypeScript directly with Node's built-in type stripping, which is on by default from 22.18).
- npm.
- Optional: PostgreSQL. The database layer was exercised against PostgreSQL 16 only. PostGIS is optional.
- A machine that can reach the data providers. Each provider's key is read only on the server.

## First run

```sh
npm install                      # creates package-lock.json; commit it
cp .env.example .env.local       # then fill in the keys you have; every one is optional
npm run typecheck                # real TypeScript project (tsconfig.json), against the real @types packages
npm run lint                     # ESLint with eslint-config-next
npm test                         # unit tests; no network needed
npm run build                    # next build (downloads IBM Plex from Google Fonts)
npm run check:bundle             # scans the build for secret values (see below)
npm run probe                    # asks each source once, writes docs/probe-results.json
npm run docs:sources             # regenerates docs/DATA_SOURCES.md with the probe results
npm run dev                      # http://localhost:3000
```

What to expect:

- **`npm run typecheck`, `lint` and `build` are the first runs against the real type definitions and rules.** `docs/TESTING.md` lists the places most likely to need attention.
- **`npm test`** needs no packages beyond Node. It should pass as it is.
- **`npm run probe`** is the first time any source is actually asked. Its output, not this repository, is the evidence that a source works. A source can fail for ordinary reasons: a field name that was written from memory, a provider that refuses some hosts, a key that is not yet active.
- **The app with no keys at all** shows the sources that need none (see "Environment variables" in the README) and marks every other source "not configured" in the source-health dialog.

## Configuration

Copy `.env.example`. Every variable is documented there. In short:

| Kind | Variables | Notes |
|---|---|---|
| Source keys | `WINDY_WEBCAMS_API_KEY`, `LTA_DATAMALL_ACCOUNT_KEY`, `511NY_API_KEY` (or `NY511_API_KEY`), `YOUTUBE_DATA_API_KEY`, `AISSTREAM_API_KEY`, `NASA_FIRMS_MAP_KEY`; optional `OPENSKY_CLIENT_ID` and `OPENSKY_CLIENT_SECRET`, `DATA_GOV_SG_API_KEY`, `TFL_APP_KEY`, `OPEN_METEO_API_KEY` | Read on the server only. A missing key means "not configured", never a fake result. |
| Storage | `DATABASE_URL`, `DATABASE_STORE_CATEGORIES`, `DATABASE_RETENTION_DAYS`, `DATABASE_POOL_MAX` | Optional. See "Database". |
| Map | `NEXT_PUBLIC_MAP_STYLE_URL` | The only variable sent to the browser. **Build time:** Next.js inlines it, so change it and rebuild. |
| Identity | `WORLDTRACE_USER_AGENT`, `PUBLIC_ORIGIN` | Put a real contact in the user agent: the US National Weather Service requires one. |
| Limits and tuning | `API_RATE_BURST`, `API_RATE_PER_SEC`, `MAX_STREAMS`, `STREAM_MIN_INTERVAL_SEC`, `RECORD_INDEX_MAX`, `YOUTUBE_DAILY_SEARCH_BUDGET`, `WINDY_WEBCAMS_PLAN`, `DISABLED_SOURCES`, `TRUST_PROXY`, `LOG_LEVEL` | Defaults are in `.env.example`. |
| Slow providers | `LAYER_SOFT_DEADLINE_SEC`, `OUTBOUND_MAX_CONCURRENT`, `OUTBOUND_MAX_PER_HOST`, `OUTBOUND_MAX_BULK`, `OUTBOUND_MAX_WAIT_SEC` | How long a layer waits for its slowest source, and how many requests the server keeps open to other servers. See "Slow or timing-out providers". |

Local development and `next build` read `.env.local`. In production, set real environment variables on the host (or `--env-file` for Docker); do not copy a file full of keys onto the server if your platform has a secret store.

**The 511NY variable.** `511NY_API_KEY` starts with a digit, so it is not a valid shell identifier: `export 511NY_API_KEY=...` fails in a shell, and some env-file parsers or hosting dashboards may refuse the name. WORLDTRACE accepts `NY511_API_KEY` as an alias everywhere. Use the alias if the first name is rejected.

## Running

```sh
npm run dev                      # development, with reload
npm run build && npm start       # production server on port 3000 (PORT overrides)
```

`next.config.ts` sets `output: 'standalone'`, so a self-contained server is also produced:

```sh
npm run build
cp -r .next/static .next/standalone/.next/static
cp -r public .next/standalone/public
PORT=3000 HOSTNAME=0.0.0.0 node .next/standalone/server.js
```

With a database, confirm that the driver was copied into the standalone output (it is loaded only when `DATABASE_URL` is set, so a missing copy would show up late):

```sh
ls .next/standalone/node_modules/pg
```

If it is missing, copy `node_modules/pg` and its dependencies in, or run with `npm start` instead.

## Docker

```sh
cp .env.example .env             # fill in keys
docker compose up --build        # the app alone, in-memory store, http://localhost:3000
```

The image is built in three stages (dependencies, build, run), runs as a non-root user, and has a health check on `/api/health` (which answers 200 while the process is up, even when some sources are failing; the body says which). Keys are read from `.env` when the container starts. They are not build arguments, and nothing secret is baked into the image. The only build argument is `NEXT_PUBLIC_MAP_STYLE_URL`.

`docker build` runs `next build`, which downloads IBM Plex from Google Fonts, so the build needs network access to `fonts.googleapis.com`.

### With a database

```sh
# .env: POSTGRES_PASSWORD=<password without special characters>
#       DATABASE_URL=postgres://worldtrace:<the same password>@db:5432/worldtrace
docker compose --profile db up -d db
docker compose --profile db run --rm migrate      # applies db/migrations, then exits
docker compose --profile db up -d --build
```

Run the migration before starting the app. If the app starts first, its first writes are refused and logged, and the failure shows under `database` in `/api/health`; once the tables exist, writes succeed. The `db` service uses `postgis/postgis:16-3.4` (tag from memory; check that it exists) so the optional spatial migration applies. Use any PostgreSQL 16 server if you do not want PostGIS.

## Database

PostgreSQL is optional. Without it the server keeps what it has seen in memory and forgets it when it restarts. With it, every record the server fetches is also saved as a **copy** with the time it was fetched, and a record whose provider can no longer look it up can still be opened after a restart, flagged "Stored copy" with its fetch time. A stored copy is never shown as current data.

```sh
createdb worldtrace              # or your platform's equivalent
# .env.local: DATABASE_URL=postgres://user:password@localhost:5432/worldtrace
npm run db:migrate               # applies what is pending
npm run db:migrate -- --status   # shows what is applied; changes nothing
npm run db:migrate -- --postgis=require   # fail instead of skipping if PostGIS is missing
npm run db:migrate -- --postgis=skip      # never apply the spatial migration
```

- Aircraft and vessels are not stored by default (their positions change every few seconds). `DATABASE_STORE_CATEGORIES=all`, or a comma-separated list such as `camera,earthquake,fire,news`, changes that.
- Copies not seen again for `DATABASE_RETENTION_DAYS` (default 30) are deleted.
- The connection string is never logged, never shown in `/api/health`, and never sent to the browser.
- Each migration runs in one transaction and its checksum is recorded; a migration that has been edited after it was applied is refused.
- A password with special characters must be URL-encoded inside `DATABASE_URL`.

## Behind a reverse proxy

- **Live updates use Server-Sent Events** (`/api/stream`). A proxy that buffers responses delays or blocks them. For nginx, turn buffering off for that path (`proxy_buffering off;`, `proxy_read_timeout` above the stream's maximum duration, which is 15 minutes by default). If the stream cannot be used, the browser falls back to polling the plain routes, which give the same data.
- **`TRUST_PROXY=1`** only when the proxy is yours and sets `X-Forwarded-For`. Otherwise the API's per-caller rate limit would trust a header anyone can send.
- **`PUBLIC_ORIGIN`** is the public address of the site (for example `https://worldtrace.example`). It is used only to check whether a camera provider's CORS headers would let your page play its stream.
- **HTTPS.** `next.config.ts` sends `Strict-Transport-Security` in production, so serve the site over HTTPS.
- **Security headers** (Content-Security-Policy, `X-Frame-Options: DENY`, `nosniff`, a referrer policy, a permissions policy) are set by the application. Do not strip them at the proxy. If you add a camera or map provider that needs another origin in `frame-src`, change `FRAME_HOSTS` in `next.config.ts` (a test checks that the list in `src/lib/media.ts` matches).

## Scaling

Caches, the record index, health state and the AIS WebSocket client live in one process. Run **one instance**. More than one works, but each makes its own upstream requests (multiplying your use of every provider's limit and quota), each opens its own AISstream connection (which the provider may limit per key), and each has its own view of what the sources have done. A shared cache is not built.

## Operating

- **Health:** `GET /api/health` is cheap and never calls a provider. `status` is `ok` or `degraded`; `sources.byStatus` counts working, stale, misconfigured, rate_limited, unavailable, not_configured, disabled and idle sources; `sources.problems` names the ones with a problem. "Idle" means configured but not asked yet in this process; it is not "working".
- **Source states in the interface:** the health dialog (top bar) shows each source's state, its last request, its last answer and its last error.
- **Logs** are one JSON object per line on stdout (info and debug) and stderr (warn and error), with `ts`, `level` and `msg`. Every message and field passes through redaction that knows the value of every secret-looking variable. `LOG_LEVEL` is `debug`, `info`, `warn` or `error`.
- **Provider terms.** Read the licence and commercial-use cells in `docs/DATA_SOURCES.md` before any commercial use; several say "not established", which means the terms were not read. The free Open-Meteo API is non-commercial. Windy asks for the attribution "Webcams provided by windy.com", which the interface shows. The default basemap's attribution stays visible in the status bar; keep the required attribution visible for any style you set.
- **Quotas.** One YouTube search costs 100 of the default 10,000 daily quota units; `YOUTUBE_DAILY_SEARCH_BUDGET` (default 50, maximum 95) caps how many this server runs per day.

## Slow or timing-out providers

Some providers are slow, some limit how often they can be asked, and some cannot be reached from some networks. WORLDTRACE is built so that one of them does not hold the others up, and so that it does not make matters worse by asking again and again. This section says what the server and the page do, how to read what they show, and what to try on a machine where connections time out.

**What was and was not checked.** The behaviour below is checked with synthetic slow and failing sources: in unit tests, and in a real browser against the real routes (`docs/TESTING.md`, scenario N). The build environment has no route to any provider, so no real timeout was reproduced here, and nothing below says why *your* connections time out. That depends on your network, which only you can test; the tests under "Finding the cause" are for that.

**What the operator saw afterwards (second-hand).** In the operator's probe of 2026-12-03, run after these changes, the two hosts that had timed out on 2026-11-23 answered (Digitraffic: 2,287 records in about 1.5 s; OurAirports: 18 records in about 1.3 s), Caltrans answered in about 35 s, and GDELT answered HTTP 429 (GDELT-only probes on 2026-12-05 were refused again, and a retry about ten hours later could not open a connection at all: `UND_ERR_CONNECT_TIMEOUT` after 10.7 s). A cold `/api/cameras` call on 2026-12-05, against `npm run dev`, took 6.6 s and returned HTTP 200 with Caltrans reported as still loading, which is the behaviour described above, seen once against the real provider. That shows those hosts were reachable from that machine on that day. It does not show what made the earlier connections time out, that the changes above are the reason they did not this time, or that they will not time out again; if they do, the tests below are how to find out.

### What the server and the page do

| Situation | What happens |
|---|---|
| A source has not answered after `LAYER_SOFT_DEADLINE_SEC` (default 6 s) | The layer's reply goes out with what the other sources returned. It is a normal success (HTTP 200); the slow source is listed as "still loading". It keeps loading in the background and its answer is cached as usual, so the next request for the layer includes it. If every source of a layer is still loading, the reply is empty with the reason "loading". |
| The page is showing a layer with a source still loading | It reads that layer again after 3 s, then 4.5 s, 6.75 s, then every 10 s, for up to 20 reads (about three minutes), and then goes back to the layer's own interval. Over the live stream the server re-reads such a layer every 3 s. The records appear when the source has answered, without a reload. |
| Several requests want the same source at the same moment | They share one call to the provider. Two browser tabs, or a pan that asks for the same data twice, make one request. |
| A source fails | Its last good copy is served for a while (the "served for up to" time in `docs/DATA_SOURCES.md`) and marked as an older read. The source is then left alone: for 15 s after the first failed attempt, twice as long after each further one, up to 10 minutes, or for as long as the provider's own `Retry-After` says. Requests that were already under way when the first one failed belong to the same outage, so a burst of simultaneous failures counts once, not once per request. |
| A provider answers HTTP 429 (too many requests) | The same, using its `Retry-After` when it sends one (GDELT: a minute when it names none). If it keeps refusing from your address even when you send the request by hand with plain curl, the cause is the address or the provider, not this project: try another network (`docs/TESTING.md`, "What to run next", item 5). GDELT did this from the operator's network on 2026-12-05, also for a trivial one-article query sent more than five minutes after the previous request, and about ten hours later the connection could not be opened at all; one request from a different network was answered with JSON. So the news layer, which only GDELT feeds, would have nothing to show from the operator's network (the operator did not report what the page displayed), and the likeliest cause is that network's address or route to GDELT, which is an inference, not a finding. `DISABLED_SOURCES=gdelt-doc` switches the source off. |
| Many requests are open at once | The server keeps at most `OUTBOUND_MAX_CONCURRENT` requests open to other servers (default 8), at most `OUTBOUND_MAX_PER_HOST` to any one host (4), and at most `OUTBOUND_MAX_BULK` large downloads at a time (3: the Caltrans, Digitraffic and OurAirports files, which have a lane of their own so that they cannot crowd out small requests). A request that waits more than `OUTBOUND_MAX_WAIT_SEC` (45 s) for its turn is dropped and tried again later; that is never counted as the provider's failure. |
| A connection to a provider cannot be opened | Reported as "Could not open a connection to HOST in time (UND_ERR_CONNECT_TIMEOUT)". It is not retried inside the same request; the source is left alone as above. |
| A source that is always slow | Caltrans reads twelve large files two at a time, gives up early when the first two time out with nothing received, and keeps a district's cameras from the last good read when only that district fails. OurAirports downloads one file once and, if that fails, answers every map request for the next ten minutes with the same error instead of starting another download. GDELT and Digitraffic make one attempt per request. |
| Panning and zooming | The page waits 350 ms after the last change of the view before reading anything, so a run of small movements asks once at the end. The view is compared rounded to a tenth of a degree and a tenth of a zoom level, so tiny movements do not trigger a read. A newer read of a layer cancels the one for that layer that is still in flight, so reads do not pile up. (The operator saw this in Chrome on 2026-12-05; see `docs/TESTING.md`.) |

### Reading what the interface says

| You see | It means |
|---|---|
| **Still loading. Waiting for: SOURCE.** | The layer has nothing yet and a source has not answered. The first request is in flight; the layer fills in by itself. |
| **N shown … · 1 source still loading**, and a **Loading** badge in the layer's source list | Other sources have answered and are shown. One has not; it appears as soon as it does. This is not an error and is not coloured as one. |
| **SOURCE is being left alone after N failed attempt(s); retrying in S s.** | The source failed and the server is deliberately not asking it again until the wait is over. "Refresh now" asks the server again, but the server keeps to the wait, so the message just shows the time that is left. |
| **SOURCE could not start just now because this server was busy with other requests.** | The request waited too long for a free place (see `OUTBOUND_MAX_WAIT_SEC`). Nothing is wrong with the provider; it is tried again. If you see it often, raise `OUTBOUND_MAX_CONCURRENT` or find out why requests are slow to finish. |
| **Could not open a connection to HOST in time (UND_ERR_CONNECT_TIMEOUT)** | The connection was not established. The DNS lookup is part of that step, so a slow resolver looks the same as an unreachable host. See below. |
| **Showing the last good data, from … ago** | The latest read of the layer failed. What the page already had stays on the map, with its age. |

`GET /api/health` and the source-health dialog show the same state per source.

### Finding the cause of connection timeouts

Connection timeouts that hit many unrelated hosts, intermittently, from one machine can come from that machine's network path as well as from the providers. The usual suspects, each with a cheap test:

1. **A broken IPv6 route.** The machine resolves a host to an IPv6 address first, and that route goes nowhere. Test from the same machine with `curl.exe -4 -I --max-time 15 https://tie.digitraffic.fi/api/weathercam/v1/stations` and again with `-6` (in PowerShell write `curl.exe`: plain `curl` is a different command). If `-4` answers and `-6` hangs, prefer IPv4:
   - Bash: `NODE_OPTIONS=--dns-result-order=ipv4first npm run dev`
   - PowerShell: `$env:NODE_OPTIONS = "--dns-result-order=ipv4first"; npm run dev`
   - Command Prompt: `set NODE_OPTIONS=--dns-result-order=ipv4first` and then `npm run dev`

   If that is not enough, `--network-family-autoselection-attempt-timeout=500` (a longer wait before Node tries the next address) or `--no-network-family-autoselection` can be added to the same `NODE_OPTIONS`. These are Node options; what they do on your version is in its documentation.
2. **A network that needs an HTTP proxy.** A browser on the same machine opens the site, Node does not: Node's `fetch` does not use the system proxy by default. Recent Node versions (24, and recent 22.x; check yours) can read `HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY` when `NODE_USE_ENV_PROXY=1` is set. A firewall, an antivirus that inspects HTTPS, or a VPN that allows browsers but not `node.exe` gives the same symptom; a per-program rule is the thing to look for.
3. **Too many simultaneous lookups and connections.** Opening the page starts every layer at once. The resolver call Node uses (`getaddrinfo`) runs on a thread pool of four threads by default, so a slow resolver queues lookups behind each other, and some routers and VPNs choke on many new connections at the same moment. Try `UV_THREADPOOL_SIZE=16`, and lower `OUTBOUND_MAX_CONCURRENT` (for example to 4) so the server opens fewer connections at once. If the timeouts appear in bursts at page load and not when a single source is asked on its own, this is the likely group.
4. **One provider that does not answer from your network.** The same `curl.exe` test fails only for that host. Switch it off with `DISABLED_SOURCES=digitraffic-weathercam` (the interface then says it is switched off on the server), or leave it: it is left alone between attempts and no longer holds up the layer.

Ask one source on its own, with the same code the server runs, to see its outcome and timing: `npm run probe -- --only=digitraffic-weathercam --no-write`. Repeat it with and without the options above. The probe's output, not this document, is the evidence of what works on your machine.

## Checking that keys stay on the server

Nothing secret should ever reach the browser. Two checks exist, and they test different things.

1. **Source check (always on).** `tests/lib/client-boundary.test.ts` fails if browser-side code imports server code, a connector or the environment reader at runtime, or reads any `process.env` name other than `NEXT_PUBLIC_MAP_STYLE_URL`. It runs with `npm test`.
2. **Build-output check.** `npm run check:bundle` scans the real build for the **values** of every secret-looking variable (names containing KEY, SECRET, TOKEN, PASSWORD, ACCOUNT, CREDENTIAL, or `DATABASE_URL`), written plainly, URL-encoded or base64-encoded, in `.next/static` (what browsers download), `.next/server` (what the server runs) and `public`. In the files browsers download it also looks for private-key headers and connection strings with a password. It prints variable names and file paths, never a value, and exits 1 on a leak.

A scan can only find values it knows. Run it in the same shell or with the same `.env.local` as the build. For a meaningful negative result, build once with distinctive made-up values and scan with the same values:

```sh
export WINDY_WEBCAMS_API_KEY=SENTINEL_windy_do_not_leak_0001
export AISSTREAM_API_KEY=SENTINEL_ais_do_not_leak_0002
export OPENSKY_CLIENT_SECRET=SENTINEL_opensky_do_not_leak_0003
export NY511_API_KEY=SENTINEL_ny511_do_not_leak_0004   # the alias; the digit-first name cannot be exported
npm run build
npm run check:bundle                                     # expect: "No secret value or secret-looking pattern found."
```

A real server reads these at run time, not build time, so the realistic way for a value to reach a bundle is a page that renders one into static HTML at build time, a literal pasted into client code, or a secret placed in a `NEXT_PUBLIC_` variable. The scanner is built for exactly those. It warns, rather than claiming a pass, when it finds no secret variable to look for.

`npm run check:bundle` was tested here with planted values against the browser rig's bundles and in unit tests (`tests/scripts/bundle-scan.test.ts`). The operator reported running it against a real build on 2026-12-03 (397 files, nothing found; the report does not say whether any secret was set, and with none set it can only check the generic patterns and warns instead of claiming a pass). On 2026-12-05 they ran it with made-up values set while building, using the four in the PowerShell block below: 397 files (19.8 MB) scanned, 6 secret values from 6 variables checked (the four planted ones and two the scanner found in the shell), none found. The author did not see the output; both reports are second-hand. For a result that means something on your own setup, run it once with made-up values like these.

On Windows PowerShell the same thing is written as follows (the values last for that window only; the author has not run these lines):

```powershell
$env:WINDY_WEBCAMS_API_KEY = "SENTINEL_windy_do_not_leak_0001"
$env:AISSTREAM_API_KEY = "SENTINEL_ais_do_not_leak_0002"
$env:OPENSKY_CLIENT_SECRET = "SENTINEL_opensky_do_not_leak_0003"
$env:NY511_API_KEY = "SENTINEL_ny511_do_not_leak_0004"
npm run build
npm run check:bundle
```

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| A source says "not configured" | Its key variable is empty, missing, or still a placeholder from `.env.example`. The message names the variable. |
| A source says "misconfigured" | The key is present and the provider rejected it (401 or 403). |
| A source says "rate limited" | The provider answered 429 or the quota is spent. WORLDTRACE waits and honours `Retry-After`; lower your polling or get a higher-limit key. |
| A source says "unavailable" | Network error, timeout, a server error, or a response that did not parse. The message says which; if it says the response was not understood, the connector's field names may be wrong for the real provider, which is exactly what `npm run probe` is for. |
| No cameras in an area | Either no connected source covers it, or the sources are not configured. India has no official source in this build (see `docs/DATA_SOURCES.md`). The empty answer carries a reason. |
| The map is a plain dark background | The basemap style could not be loaded. The data layers still work. Check `NEXT_PUBLIC_MAP_STYLE_URL` and the browser's network panel. |
| `next build` fails fetching fonts | `next/font/google` needs network access at build time. Build on a machine that has it, or replace the two font imports in `src/app/layout.tsx` with local fonts (the CSS already has system-font fallbacks). |
| A camera shows STREAM, not LIVE | Nothing has played it yet. LIVE appears once a player is actually playing it, or after the server-side playlist check passes. This is deliberate. |
| A layer says "Still loading" or "1 source still loading" | A provider is slow. The rest of the layer is shown and the slow source appears when it answers. See "Slow or timing-out providers". |
| "Could not open a connection to HOST in time (UND_ERR_CONNECT_TIMEOUT)" | The connection to that host was not established. Often the machine's network path rather than the provider; see "Finding the cause of connection timeouts". |
| "… is being left alone after N failed attempt(s)" | A source failed and the server is waiting before it asks again. It is deliberate and the wait is in the message. |
| A snapshot looks old | Windy and Singapore image links are short-lived and the provider decides how often a still refreshes. The viewer's refresh respects that. Some providers give no image time, so the age is "unknown", not "current". |
