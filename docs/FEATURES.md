# WORLDTRACE feature status

This is the honest list: what is built, what needs a key before it shows anything, what is not built, and what is excluded on purpose. Read the first table before the others.

| Status | What it means here |
|---|---|
| **Built** | Implemented and tested with synthetic data, fake clocks and fake providers. **No real provider was asked from the original sandbox**, so "built" never means "permanently confirmed to return real records". `npm run probe` is how you find that out on your network. On the operator's Windows machine, `npm run probe` ran on 2026-11-23, 2026-12-03, and across all **36** implemented sources on **2026-12-18** (`34 ok, 1 ok_empty, 1 failed [gdelt-doc], 7 not_configured, 1 skipped` — 29 of 30 reachable keyless/optional-key sources answered). Zero source definitions in `src/` are promoted to `live-probed` by hand; `npm run docs:sources` merges each source's own probe outcome from `docs/probe-results.json` into the "Live probe" column of `docs/DATA_SOURCES.md` (1,166 lines). |
| **Built, needs a key** | As above, and the source reports "not configured" until you set the named variable. It is never faked. |
| **Not built** | Planned or documented; no code in this repository. |
| **Excluded** | Will not be built, for safety or terms-of-use reasons. |

Where a source's evidence is recorded (documentation read, sample seen, from memory) see `docs/DATA_SOURCES.md`. Where the tests and the browser rig stop, see `docs/TESTING.md`.

## Interface

| Feature | Status | Notes |
|---|---|---|
| Map with flat or globe projection | Built | MapLibre GL JS (flat or globe, switched in Settings or the top-left Map HUD). While the globe is drawn, `src/lib/map-camera.ts` prevents MapLibre's double-click zoom and gesture glide from triggering "Easing around a point is not supported under globe projection" (verified 0 occurrences in Chrome + MapLibre 5 on 2026-12-05). On **2026-12-18** (headless Chrome + real MapLibre 5.24.1): **9** crisp 64×64 SDF icons (`wt-plane`, `wt-ship`, `wt-dot`, `wt-camera`, `wt-camera-live`, `wt-camera-snap`, `wt-airfield`, `wt-satellite`, `wt-launch`), **observed-fix breadcrumb trails** (up to 8 real session fixes, no dead reckoning/extrapolation, for aircraft, vessels and satellites), and the responsive **top-left Map HUD** (Globe/Flat toggle, live cursor/centre lat/lon + zoom, dismissible active-layer legend) were added and verified; a full interactive Chrome DevTools session on `http://localhost:3000` was not run on 2026-12-18. |
| Clustering | Built | Cameras, fire detections and infrastructure are clustered. The other layers are not (aircraft, ships and satellites change too fast for clusters to mean anything). |
| Basemap | Built | OpenFreeMap "Positron", darkened in the browser; `NEXT_PUBLIC_MAP_STYLE_URL` replaces it and is used as it is. `sanitizeStyle` (`src/lib/map-style.ts`, applied in both dark and light OpenFreeMap modes) guards OpenFreeMap's unguarded numeric `ref_length` comparisons in highway-shield layers, eliminating all 3 MapLibre worker warnings across `positron`, `bright` and `liberty` (verified in headless Chrome + MapLibre 5.24.1 on 2026-12-18). Style fetches time out after 4.5 s so an unreachable style cannot stall startup. Attribution stays visible in the status bar; if the basemap cannot load the map says so and data layers still work. |
| Top bar | Built | Logo, global search (places and records; `/` and `Cmd/Ctrl+K`, full-width mobile popover), country selector, layer search, UTC clock, connection status, source-health shortcut, settings. |
| Left rail | Built | **15 active layers** across Cameras, Aircraft, Ships, News, Disasters, Weather (including Air Quality), **Space** (**Satellites** and **Launches** — now active), Infrastructure, Cybersecurity, Economy, plus Saved and alerts. `not_configured` and `disabled` sources use calm/neutral styling and are excluded from failure problem counts. |
| Right intelligence panel | Built | Overview (with timeline-aware visible map counts), list, selected record (details, source, nearby) with crisp tabular **Telemetry KPI cards** (aircraft, vessel, earthquake, weather model, air quality, satellite, launch, fire — strictly showing `"not reported"` for null values) and the source inspector: source, record id, how it is known, position basis, confidence, licence, source status, times, transformations, and the original provider fields. |
| Bottom timeline | Built | Filters layers whose records carry their own time (earthquakes, fires, headlines, warnings, outbreaks, cyber) with a coupled interactive histogram and amber `As of HH:MM UTC` pill in historical mode. Does **not** rewind aircraft, ships, cameras, satellites, weather, air quality, launches, airports or economic indicators, and says so. |
| Status bar | Built | Connected sources, counts, latest fetch times, real source problems (excluding `not_configured` and `disabled` so unkeyed setups stay calm), basemap attribution, WCAG AA `unverified` contrast (`#8d99a6`, ≥ 5.1:1). |
| Source health dialog | Built | Working, stale, misconfigured, rate limited, unavailable, not configured, disabled, idle — each with its last attempt, last success and last error — with a 5-card semantic summary strip, dedicated `Disabled` filter chip separated from `Needs setup` (`not_configured`) and `Problems`, and background polling paused while the tab is hidden. |
| Alerts | Built | Rule builder over the records the page holds. Runs in the browser only while the page is open; sends nothing anywhere. |
| Camera wall | Built | Up to nine cameras side by side across multiple operators (cross-provider interleaving), with `2×2`/`3×2`/`3×3` density controls, single-tile spotlight expand mode, honest verified-live vs stream vs snapshot tally pills, a "Load live video cameras" loader, `hls.js`-first MSE playback (avoiding desktop Chrome 158's broken native `.m3u8` demuxer path), and automatic server-side HLS playlist verification (including master-to-variant resolution and `EXT-X-MEDIA-SEQUENCE` progression checks) before upgrading `STREAM` to `LIVE`. A snapshot is never shown or labelled as live video. |
| Event correlation | Built | Records from different layers that sit near each other in place and time. It never says one caused another, and says so each time. |
| Saved items | Built | Kept in the browser's local storage as small references (id, title, category, source name, time saved, position). No record bodies, images or keys. |
| Settings | Built | Units, projection, dark basemap, live stream on or off. |
| Phone layout | Built | Rail at the bottom, panel as a sheet. Checked at 390 px wide in the rig for horizontal overflow and for sheets and dialogs fitting the screen. |
| Optional AI assistant | Not built | Deliberately. Nothing in the product depends on a model. |
| History view | Not built | The database keeps copies so records survive a restart; there is no interface to browse them. |

## Cameras

Camera media types in the data model: `live_video`, `youtube_live`, `snapshot`, `timelapse`, `external_viewer`, `unavailable`, `unverified`. A still image is never labelled live video. A stream shows **STREAM** until a player is playing it, or the server-side playlist check has read the playlist; only then **LIVE**.

| Provider | Status | Media it can produce | Needs |
|---|---|---|---|
| Windy Webcams API v3 | Built, needs a key | Snapshot (links are short-lived); external viewer; live video only if Windy's player URL is itself HLS | `WINDY_WEBCAMS_API_KEY` |
| Singapore LTA DataMall traffic images | Built, needs a key | Snapshot | `LTA_DATAMALL_ACCOUNT_KEY` |
| data.gov.sg traffic images | Built | Snapshot. Used as a fallback for LTA. Asks the v1 address first and the v2 address second (the v2 address answered HTTP 404 for the operator); when both fail the error says what each answered. The operator's probe of 2026-12-03 reported 8 records (in 385 ms), and on 2026-12-05 they counted 8 cameras in the raw v1 answer, so that is all v1 held; whether v2 or the keyed LTA source lists more has not been tested | nothing (optional `DATA_GOV_SG_API_KEY`) |
| 511NY | Built, needs a key | Snapshot; live video only for an HLS or DASH `VideoUrl` | `511NY_API_KEY` (or `NY511_API_KEY`) |
| Caltrans CCTV (California) | Built | Snapshot; live video when the camera reports an HLS URL. Twelve large files, read two at a time; slow (35 s on 2026-12-03; 3,626 records in 20.8 s on 2026-12-18). The cameras layer does not wait for it: it shows the other cameras, marks Caltrans "still loading", and adds its cameras when the files have arrived | nothing |
| Public Live Environment Streams | Built | `live_video` strictly for HTTPS `.m3u8` / `.mp4` streams (skips `caltrans` entries to avoid duplicating `caltrans-cctv`); snapshot or external viewer otherwise. CC-BY-4.0, bulk lane (`5,109` records in `935 ms` on 2026-12-18 probe) | nothing |
| Digitraffic road cameras (Finland) | Built | Snapshot. Answered on 2026-12-03 (2,287 records, ~1.5 s) and 2026-12-18 (2,281 records, 800 ms) after earlier 2026-11-23 timeouts. Two large files, one attempt each | nothing |
| TfL JamCams (London) | Built | Snapshot (the short clip is kept separately as a clip; 889 records in 1.3 s on 2026-12-18 probe) | nothing (optional `TFL_APP_KEY`) |
| Hong Kong Transport Dept CCTV | Built | Snapshot only (DATA.GOV.HK XML; 1,015 records in 418 ms on 2026-12-18 probe) | nothing |
| Austin TX Traffic Cameras | Built | Snapshot only (City of Austin Public Domain GeoJSON; skips `REMOVED`/`VOID`/`DESIRED`; 816 records in 3.3 s on 2026-12-18 probe) | nothing |
| YouTube live discovery | Built, needs a key | `youtube_live` only after the Data API says a video is live and embeddable, shown only in YouTube's own player | `YOUTUBE_DATA_API_KEY`; searches are capped by `YOUTUBE_DAILY_SEARCH_BUDGET` because one search costs 100 quota units |
| OpenCCTV directory | Not integrated | Manual discovery only. No scraping, no connecting to listed devices | n/a |
| Official Indian camera feeds (Andhra Pradesh and others) | None found | See "India" in `docs/DATA_SOURCES.md`. "None found" describes the search, not the world. | n/a |

Camera interface: gallery, detail panel, HLS player (hls.js), DASH player (dash.js), the official YouTube embed, a snapshot viewer whose refresh respects the provider's caching, the camera wall, and a URL validator with a server-side SSRF guard. Nothing is proxied, mirrored or stored.

## Aircraft and ships

| Feature | Status | Needs |
|---|---|---|
| adsb.lol aircraft by area | Built | nothing (8 s first-pass timeout so `adsb-fi` backup triggers promptly if one of its DNS IPs hangs) |
| adsb.fi aircraft (backup for adsb.lol; personal/non-commercial open data) | Built | nothing |
| OpenSky aircraft (backup for adsb.lol) | Built | optional `OPENSKY_CLIENT_ID` and `OPENSKY_CLIENT_SECRET` (OAuth2 client credentials, exchanged on the server) for a higher limit |
| AISstream vessels over a server-side WebSocket | Built, needs a key | `AISSTREAM_API_KEY` |
| Digitraffic marine AIS vessels (backup for AISstream; Baltic Sea / Finnish coast) | Built | nothing |

Fields that a provider does not report are shown as "not reported". Stored records and detail panels always report the last confirmed fix and its true age; on the map, aircraft, ships (and satellites) smoothly interpolate between two consecutive confirmed fixes and leave observed-fix breadcrumb trails of up to 8 real session fixes (`src/lib/motion.ts`, disabled under `prefers-reduced-motion: reduce`), resting at the latest reported position with **no dead reckoning or future extrapolation**. Aircraft and ships are queried by map area, and the server refuses an area wider than the layer allows.

## Hazards, news and health

| Source | Layer | Status | Needs |
|---|---|---|---|
| USGS Earthquake Hazards Program | Earthquakes | Built | nothing |
| EMSC SeismicPortal | Earthquakes (automatic backup for USGS; CC-BY-4.0) | Built (probed 150 records on 2026-12-18) | nothing |
| NASA EONET | Natural events | Built | nothing |
| GDACS | Official warnings | Built | nothing |
| US National Weather Service alerts | Official warnings (United States only) | Built | nothing; set `WORLDTRACE_USER_AGENT` with a contact |
| NOAA SWPC Space Weather Alerts | Official warnings (US Public Domain; listed without invented coordinates) | Built (probed 39 records on 2026-12-18) | nothing |
| NASA FIRMS | Fire detections (satellite detections, not confirmed fires) | Built, needs a key | `NASA_FIRMS_MAP_KEY` |
| GDELT DOC 2.0 | News | Built. Refused with HTTP 429 or timed out (`UND_ERR_CONNECT_TIMEOUT`) on the operator's network on 2026-11-23, 12-03, 12-05, and 12-18 (10.6 s); keeps its single-attempt policy and is now backed up automatically by UN News RSS and Spaceflight News API v4 (`docs/TESTING.md`, item 5) | nothing |
| UN News RSS | News (automatic general world-news backup for GDELT) | Built (probed 30 records on 2026-12-18) | nothing |
| Spaceflight News API v4 | News (secondary automatic backup for GDELT) | Built (probed 25 records on 2026-12-18) | nothing |
| WHO Disease Outbreak News | Outbreaks | Built | nothing |

News, official warnings, satellite detections and unverified claims are different record types and are never merged or relabelled.

## Space

| Source | Layer | Status | Needs |
|---|---|---|---|
| WhereTheISS.at | Satellites (live ISS telemetry) | Built (probed 1 record on 2026-12-18) | nothing |
| CelesTrak GP (Space Stations) | Satellites (OMM elements propagated in pure TS via `src/connectors/space/orbit.ts`; strictly labelled `trust: 'calculated'` and `locationBasis: 'calculated'`; `ttlSec: 3600`, `minIntervalMs: 600_000`) | Built (probed 17 records on 2026-12-18) | nothing |
| Launch Library 2 (v2.3.0) | Launches (upcoming launches with exact pad coordinates; Apache-2.0; `ttlSec: 900`, `minIntervalMs: 300_000`) | Built (probed 25 records on 2026-12-18) | nothing |

## Weather, air quality, infrastructure, cyber, economy

| Source | Layer | Status | Needs |
|---|---|---|---|
| Open-Meteo | Weather (a model grid, labelled as a model, not an official observation) | Built | nothing (the free API is non-commercial; `OPEN_METEO_API_KEY` for the paid host) |
| Sensor.Community | Air quality (live observed PM2.5/PM10 sensors in viewport; DbCL-1.0 / ODbL) | Built (probed 28 records in London, `ok_empty` 0 in Andhra Pradesh on 2026-12-18) | nothing |
| Open-Meteo Air Quality | Air quality (automatic CAMS model backup for Sensor.Community; strictly labelled `trust: 'estimated'`) | Built (probed 9 London + 9 Andhra Pradesh on 2026-12-18) | nothing (the free API is non-commercial) |
| OurAirports | Infrastructure (airports, heliports, seaplane bases) | Built | nothing |
| CISA Known Exploited Vulnerabilities | Cybersecurity (a catalogue, not a map) | Built | nothing |
| World Bank Open Data | Economy (country indicators) | Built | nothing |

## Platform

| Feature | Status | Notes |
|---|---|---|
| Typed source registry and `/api/sources` | Built | Every source declares access, limits, freshness rule, licence and attribution. |
| TTL cache, request de-duplication, stale-if-error | Built | Per source; an expired entry served while a provider fails is marked stale. |
| Outbound pacing and failure back-off | Built | Per provider, regardless of how many people are looking. A failure is left alone for 15 s, doubling to 10 minutes (or as long as the provider's `Retry-After` says); a burst of failures from one outage counts once. |
| Cap on open outbound requests | Built | At most 8 requests open to other servers (4 to one host; 3 large downloads in a lane of their own), so opening the page does not start every layer's requests at once. `OUTBOUND_*` in `.env.example`. |
| A slow source does not hold up a layer | Built | A layer answers after `LAYER_SOFT_DEADLINE_SEC` (6 s) with the sources that have answered, names the one that has not ("still loading"), and the page and the live stream read it again soon; the slow source's answer is cached when it arrives. Verified here with synthetic slow sources only; the operator saw it once against the real Caltrans on 2026-12-05 (a cold call answered in 6.6 s, HTTP 200, with Caltrans reported as still loading), with `curl`, not yet in a browser. |
| Pan and zoom reads | Built | A change of view waits 350 ms before anything is read, and a newer read of a layer cancels the one still in flight. Checked in the operator's Chrome on 2026-12-05 (reported): no `/api/*` request while moving, requests 354 to 358 ms after the movement ended, at most one in flight per layer and one stream connection. Phones and slow networks unchecked. |
| Health model | Built | Working, stale, misconfigured, rate limited, unavailable, not configured, disabled, idle; `not_configured` and `disabled` are kept separate from failure problem counts and banners. |
| Unified record with `observedAt`, `publishedAt`, `fetchedAt` and the source's `lastSuccessfulAt` | Built | |
| Trust model (observed, provider-reported, satellite-detected, news-reported, estimated, calculated, unverified) | Built | |
| Live updates over Server-Sent Events | Built | Falls back to polling; per-layer limits aligned to `CLIENT_LIMITS` across SSE and polling. Nothing is requested while the tab is hidden. |
| Optional PostgreSQL storage, with an optional PostGIS migration | Built | Copies with their fetch time; see `docs/ARCHITECTURE.md`. The real `pg` driver and PostGIS have not been run (including on 2026-12-18). |
| Secret handling | Built | Server-side only; redaction in logs and errors; `npm run check:bundle` scans a real build (436 files / 20.4 MB / 8 planted & shell secret values / 0 leaks on 2026-12-18). |
| API rate limiting | Built | Token bucket per caller. |
| Security headers and CSP | Built | In `next.config.ts`. |
| `npm run probe` | Built | Asks each source once and records what came back in `docs/probe-results.json`. Full run on **2026-12-18**: **34 ok, 1 ok_empty, 1 failed (`gdelt-doc`), 7 not_configured, 1 skipped** across 36 sources (29 of 30 reachable keyless/optional-key sources answered). |
| `npm run docs:sources` | Built | Regenerates `docs/DATA_SOURCES.md` (1,166 lines on 2026-12-18); `--check` fails if it is out of date. |

## Not built (documented in `docs/DATA_SOURCES.md`)

| Item | Notes |
|---|---|
| Air quality (OpenAQ) | Requires an API key and is not integrated; keyless Sensor.Community + Open-Meteo Air Quality are built instead. |
| Ports, power plants and other infrastructure (OpenStreetMap Overpass, Natural Earth) | Overpass has strict usage limits that need a caching design first. Only airports are built. |
| UCDP conflict data | Historical research data, not a live feed; would be labelled that way. |
| Prediction markets | A price is what traders pay, not a fact about the world; would never be shown as one. |
| Additional vessel sources (Global Fishing Watch, MarineTraffic, AISHub) | Each has licence and key terms to check first. |
| Indian official sources (NDMA SACHET alerts, CPCB air quality, IMD weather) | Exist as far as is known, but their feeds, fields and terms were not read. |

## Excluded on purpose

- Exposed or unsecured IP cameras, and directories or search engines that list them.
- Scanning IP ranges, probing devices, or any attempt to find a camera that its operator has not published.
- Anything that needs bypassing authentication, defeating DRM, or circumventing a provider's restrictions.
- Scraping a site whose terms forbid it, and copying or mirroring a provider's camera media.
- Treating a directory listing as permission.
