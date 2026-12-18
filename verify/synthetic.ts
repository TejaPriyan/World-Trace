/**
 * SANDBOX TEST DATA. Every record made here is SYNTHETIC: invented values placed on a map so the interface can be
 * exercised. Titles say so. None of it came from a provider, none of it describes anything real, and none of it is
 * shipped: this folder is test scaffolding and is left out of the package.
 *
 * The real connectors' DEFINITIONS (ids, licences, evidence levels, required keys) are used as they are, so the source
 * list and health screens show real metadata. Only what a connector would FETCH is replaced.
 */
import type { Connector, ConnectorOutput } from '../src/core/connector.ts';
import { ConnectorError } from '../src/core/errors.ts';
import type { AircraftMeta, CameraMeta, DisasterAlertMeta, EarthquakeMeta, EconomyMeta, FireMeta, KevMeta, NaturalEventMeta, NewsMeta, OutbreakMeta, VesselMeta, WarningMeta, WeatherMeta, AirportMeta } from '../src/core/meta.ts';
import { geometryIntersectsBbox } from '../src/core/geo.ts';
import { makeRecord } from '../src/core/record.ts';
import type { RecordDefaults } from '../src/core/record.ts';
import type { Geometry, WtRecord } from '../src/core/types.ts';
import { cameraMeta } from '../tests/lib/fixtures.ts';

type Def = RecordDefaults;

const minsAgo = (m: number): string => new Date(Date.now() - m * 60_000).toISOString();
const hoursAgo = (h: number): string => minsAgo(h * 60);
const pt = (lon: number, lat: number): Geometry => ({ type: 'Point', coordinates: [lon, lat] });

/** A small deterministic generator, so every run draws the same picture. */
function prng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}
const between = (r: () => number, a: number, b: number): number => a + (b - a) * r();

const rec = <M extends Record<string, unknown>>(def: Def, nativeId: string, title: string, geometry: Geometry | null, observedAt: string | null, meta: M, extra: { summary?: string; publishedAt?: string; sourceUrl?: string } = {}): WtRecord => {
  const init: Parameters<typeof makeRecord<M>>[2] = { nativeId, title, geometry, observedAt, meta };
  if (extra.summary) init.summary = extra.summary;
  if (extra.publishedAt) init.publishedAt = extra.publishedAt;
  if (extra.sourceUrl) init.sourceUrl = extra.sourceUrl;
  return makeRecord(def, new Date().toISOString(), init);
};

/* ---------------------------- cameras ---------------------------- */

/** Stills are served by the browser test itself (Playwright answers this made-up host), so the URL passes the same checks a real one would. */
const snap = (n: string): string => `https://snap.harness.test/${n}.svg`;

function camera(def: Def, id: string, title: string, lon: number, lat: number, over: Partial<CameraMeta>): WtRecord {
  const meta = cameraMeta({ provider: def.name, locationName: title.replace('SYNTHETIC camera · ', ''), ...over });
  return rec(def, id, title, pt(lon, lat), over.lastImageAt ?? null, meta, over.viewerUrl ? { sourceUrl: over.viewerUrl } : {});
}

const CAMERAS: Readonly<Record<string, (def: Def) => WtRecord[]>> = {
  'windy-webcams': (d) => [
    camera(d, 'w1', 'SYNTHETIC camera · harbour, live playlist', 80.27, 13.08, { mediaType: 'live_video', mediaTypeBasis: 'the provider supplies an HLS playlist address', streamUrl: 'https://harness.invalid/hls/live1.m3u8', streamKind: 'hls', snapshotUrl: null, viewerUrl: 'https://example.invalid/viewer/w1' }),
    camera(d, 'w2', 'SYNTHETIC camera · beach, closed playlist', 80.9, 15.1, { mediaType: 'live_video', mediaTypeBasis: 'the provider supplies an HLS playlist address', streamUrl: 'https://harness.invalid/hls/vod2.m3u8', streamKind: 'hls', snapshotUrl: null }),
    camera(d, 'w3', 'SYNTHETIC camera · pass, provider refuses check', 77.6, 12.97, { mediaType: 'live_video', mediaTypeBasis: 'the provider supplies an HLS playlist address', streamUrl: 'https://harness.invalid/hls/denied3.m3u8', streamKind: 'hls', snapshotUrl: null }),
    camera(d, 'w4', 'SYNTHETIC camera · bay, YouTube broadcast', 72.87, 19.07, { mediaType: 'youtube_live', mediaTypeBasis: 'the YouTube Data API reported a live, embeddable broadcast', youtubeVideoId: 'HARNESS0001', embedUrl: 'https://www.youtube-nocookie.com/embed/HARNESS0001', snapshotUrl: null, viewerUrl: 'https://example.invalid/viewer/w4' }),
    camera(d, 'w5', 'SYNTHETIC camera · skyline, time-lapse', 78.47, 17.38, { mediaType: 'timelapse', mediaTypeBasis: 'the provider supplies a short recorded clip', clipUrl: 'https://harness.invalid/clip/w5.mp4', snapshotUrl: null }),
    camera(d, 'w6', 'SYNTHETIC camera · square, provider page only', 88.36, 22.57, { mediaType: 'external_viewer', mediaTypeBasis: 'the provider only offers its own page', snapshotUrl: null, viewerUrl: 'https://example.invalid/viewer/w6' }),
  ],
  'lta-traffic-images': (d) => [
    camera(d, 'l1', 'SYNTHETIC camera · expressway 1', 103.85, 1.32, { snapshotUrl: snap('lta1'), snapshotRefreshSec: 20, lastImageAt: minsAgo(1), road: 'SYNTHETIC EXPWY', direction: 'eastbound' }),
    camera(d, 'l2', 'SYNTHETIC camera · expressway 2', 103.78, 1.35, { snapshotUrl: snap('lta2'), snapshotRefreshSec: 20, lastImageAt: minsAgo(2) }),
    camera(d, 'l3', 'SYNTHETIC camera · causeway', 103.77, 1.447, { snapshotUrl: snap('lta3'), snapshotRefreshSec: 20, lastImageAt: minsAgo(1) }),
  ],
  'datagovsg-traffic-images': (d) => [camera(d, 'g1', 'SYNTHETIC camera · bridge', 103.9, 1.3, { snapshotUrl: snap('sg1'), snapshotRefreshSec: 60, lastImageAt: minsAgo(3) }), camera(d, 'g2', 'SYNTHETIC camera · tunnel mouth', 103.82, 1.29, { snapshotUrl: snap('sg2'), snapshotRefreshSec: 60, lastImageAt: minsAgo(3) })],
  '511ny-cameras': (d) => [
    camera(d, 'n1', 'SYNTHETIC camera · avenue', -73.98, 40.75, { snapshotUrl: snap('ny1'), snapshotRefreshSec: null }),
    camera(d, 'n2', 'SYNTHETIC camera · out of service', -74.0, 40.71, { mediaType: 'unavailable', mediaTypeBasis: 'the provider marks it out of service', snapshotUrl: null, inService: false }),
  ],
  'caltrans-cctv': (d) => [camera(d, 'c1', 'SYNTHETIC camera · interchange', -118.25, 34.05, { snapshotUrl: snap('ca1'), snapshotRefreshSec: 120 })],
  'digitraffic-weathercam': (d) => [camera(d, 'd1', 'SYNTHETIC camera · road weather 1', 24.94, 60.17, { snapshotUrl: snap('fi1'), snapshotRefreshSec: 600 }), camera(d, 'd2', 'SYNTHETIC camera · road weather 2', 25.47, 65.01, { snapshotUrl: snap('fi2'), snapshotRefreshSec: 600 })],
  'tfl-jamcams': (d) => [camera(d, 't1', 'SYNTHETIC camera · junction', -0.12, 51.5, { snapshotUrl: snap('uk1'), snapshotRefreshSec: 60 }), camera(d, 't2', 'SYNTHETIC camera · roundabout clip', -0.08, 51.52, { mediaType: 'timelapse', mediaTypeBasis: 'the provider supplies a short recorded clip', clipUrl: 'https://harness.invalid/clip/t2.mp4', snapshotUrl: null })],
  'youtube-live-discovery': (d) => [camera(d, 'y1', 'SYNTHETIC camera · unconfirmed stream', 2.35, 48.86, { mediaType: 'unverified', mediaTypeBasis: 'found by search, not confirmed to be a camera', youtubeVideoId: 'HARNESS0002', embedUrl: null, snapshotUrl: null, viewerUrl: 'https://example.invalid/viewer/y1' })],
};

/* ---------------------------- aircraft & vessels ---------------------------- */

function aircraft(def: Def, provider: string, seed: number, n: number, box: readonly [number, number, number, number], prefix: string): WtRecord[] {
  const r = prng(seed);
  const out: WtRecord[] = [];
  for (let i = 0; i < n; i++) {
    const icao24 = (0xa00000 + seed * 977 + i * 131).toString(16).padStart(6, '0');
    const track = Math.round(between(r, 0, 359));
    // The made-up aircraft move steadily, so two polls a few seconds apart really differ (about 40 m/s, restarting each hour).
    const elapsed = (Date.now() / 1000) % 3600;
    const lon = between(r, box[0], box[2]) + Math.sin((track * Math.PI) / 180) * elapsed * 0.0004;
    const lat = between(r, box[1], box[3]) + Math.cos((track * Math.PI) / 180) * elapsed * 0.0004;
    const missingAlt = i % 9 === 4;
    const emergency = i === 3 && prefix === 'SYN';
    const meta: AircraftMeta = {
      icao24,
      nonIcaoAddress: false,
      callsign: i % 7 === 6 ? null : `${prefix}${100 + i}`,
      registration: null,
      aircraftType: i % 3 === 0 ? 'SYNTH' : null,
      category: 'A3',
      registrationCountry: null,
      onGround: missingAlt ? null : false,
      baroAltitudeM: missingAlt ? null : Math.round(between(r, 3000, 12000)),
      geoAltitudeM: null,
      groundSpeedMs: Math.round(between(r, 120, 250)),
      trackDeg: track,
      verticalRateMs: 0,
      squawk: emergency ? '7700' : '1200',
      emergency: emergency ? 'general' : null,
      military: null,
      positionSource: 'ADS-B',
      positionAgeSec: Math.round(between(r, 1, 40)),
      lastContactAt: null,
      provider,
    };
    out.push(rec(def, icao24, `SYNTHETIC aircraft ${meta.callsign ?? icao24}`, pt(lon, lat), minsAgo(0.2 + (i % 5) * 0.1), meta));
  }
  return out;
}

function vessels(def: Def): WtRecord[] {
  const spots: readonly (readonly [number, number, number, number])[] = [
    [72.6, 18.7, 73.2, 19.2],
    [80.2, 12.9, 80.9, 13.6],
    [103.6, 1.1, 104.2, 1.35],
    [-1.5, 50.0, 1.5, 50.9],
  ];
  const r = prng(77);
  const out: WtRecord[] = [];
  spots.forEach((b, k) => {
    for (let i = 0; i < 6; i++) {
      const mmsi = String(999000000 + k * 100 + i);
      const meta: VesselMeta = {
        mmsi,
        name: i % 5 === 4 ? null : `SYNTH VESSEL ${k}${i}`,
        callSign: null,
        imo: null,
        shipType: i % 2 ? 70 : 80,
        shipTypeLabel: i % 2 ? 'Cargo' : 'Tanker',
        navStatus: 0,
        navStatusLabel: 'Under way using engine',
        sogKnots: Math.round(between(r, 0, 16) * 10) / 10,
        cogDeg: Math.round(between(r, 0, 359)),
        headingDeg: i % 3 === 2 ? null : Math.round(between(r, 0, 359)),
        rateOfTurn: null,
        lengthM: null,
        beamM: null,
        draughtM: null,
        destination: i === 0 ? 'SYNTHETIC PORT' : null,
        etaText: null,
        messageType: 'PositionReport',
        positionAgeSec: Math.round(between(r, 3, 90)),
      };
      out.push(rec(def, mmsi, `SYNTHETIC vessel ${meta.name ?? mmsi}`, pt(between(r, b[0], b[2]), between(r, b[1], b[3])), minsAgo(1 + i), meta));
    }
  });
  return out;
}

/* ---------------------------- hazards ---------------------------- */

const quakeMeta = (mag: number, place: string, depthKm: number): EarthquakeMeta => ({
  mag,
  magType: 'mb',
  place,
  depthKm,
  status: 'automatic',
  alert: null,
  tsunami: null,
  significance: null,
  feltReports: null,
  cdi: null,
  mmi: null,
  network: null,
  stationCount: null,
  eventType: 'earthquake',
  detailUrl: null,
  updatedAt: null,
});

function earthquakes(def: Def): WtRecord[] {
  const fixed: readonly [string, number, number, number, number, number][] = [
    ['q1', 5.1, 93.1, 11.5, 1.2, 12],
    ['q2', 4.6, 87.0, 28.0, 3.0, 33],
    ['q3', 4.9, 86.2, 14.8, 5.0, 10],
    ['q4', 3.9, 70.4, 22.9, 9.0, 15],
    ['q5', 6.3, 142.0, 38.0, 2.0, 40],
    ['q6', 5.6, -72.0, -33.0, 7.0, 70],
    ['q7', 4.2, 26.0, 38.5, 11.0, 8],
  ];
  const r = prng(11);
  const rows = [...fixed];
  for (let i = 0; i < 11; i++) rows.push([`r${i}`, Math.round(between(r, 2.5, 5.2) * 10) / 10, between(r, -170, 170), between(r, -55, 60), between(r, 0.5, 20), Math.round(between(r, 5, 120))]);
  return rows.map(([id, mag, lon, lat, hAgo, depth]) => rec(def, id, `M ${mag} · SYNTHETIC place ${id}`, pt(lon, lat), hoursAgo(hAgo), quakeMeta(mag, `SYNTHETIC place ${id}`, depth)));
}

/**
 * For the rig's stand-in store only: ONE synthetic quake as it would have been saved `ageMs` ago, judged "live" when it was
 * fetched. No provider call ever returns it, so the only way the server can show it is as a stored copy.
 */
export function syntheticStoredQuake(def: Def, ageMs: number): WtRecord {
  const fetchedAt = new Date(Date.now() - ageMs).toISOString();
  const r = makeRecord(def, fetchedAt, { nativeId: 'stored-synthetic-1', title: 'M 3.1 · SYNTHETIC stored place', geometry: pt(78.4, 17.4), observedAt: fetchedAt, meta: quakeMeta(3.1, 'SYNTHETIC stored place', 12) });
  return { ...r, freshness: 'live', freshnessBasis: 'feed' };
}

/**
 * Set by harness-server.ts from `--cluster`. When true the synthetic natural events include one more, a few kilometres
 * from synthetic quake q5 and an hour or so apart from it, so the interface has a group of records "near each other"
 * to show. It is off by default: the other scenarios count the records of this layer.
 */
export const harnessOptions = { cluster: false };

function naturalEvents(def: Def): WtRecord[] {
  const rows: readonly [string, string, string, number, number][] = [
    ['e1', 'SYNTHETIC tropical storm', 'severeStorms', 88.5, 14.0],
    ['e2', 'SYNTHETIC volcano activity', 'volcanoes', 110.4, -7.5],
    ['e3', 'SYNTHETIC wildfire', 'wildfires', -121.0, 38.9],
    ['e4', 'SYNTHETIC flood', 'floods', 90.4, 24.0],
    ['e5', 'SYNTHETIC drought', 'drought', 36.8, 1.3],
  ];
  const out = rows.map(([id, title, cat, lon, lat], i) => {
    const meta: NaturalEventMeta = { eventCategories: [{ id: cat, title: cat }], status: 'open', closedAt: null, magnitudeValue: null, magnitudeUnit: null, sources: [], observationCount: 3 + i, eonetUrl: null };
    return rec(def, id, title, pt(lon, lat), hoursAgo(2 + i * 3), meta);
  });
  if (harnessOptions.cluster) {
    const meta: NaturalEventMeta = { eventCategories: [{ id: 'volcanoes', title: 'volcanoes' }], status: 'open', closedAt: null, magnitudeValue: null, magnitudeUnit: null, sources: [], observationCount: 2, eonetUrl: null };
    out.push(rec(def, 'e-beside-q5', 'SYNTHETIC volcano activity beside a quake', pt(142.03, 38.02), hoursAgo(1.5), meta));
  }
  return out;
}

function gdacs(def: Def): WtRecord[] {
  const rows: readonly [string, string, string, string, number, number][] = [
    ['g1', 'SYNTHETIC flood alert', 'FL', 'Orange', 85.1, 25.6],
    ['g2', 'SYNTHETIC cyclone alert', 'TC', 'Red', 89.9, 16.2],
    ['g3', 'SYNTHETIC earthquake alert', 'EQ', 'Green', 142.2, 38.1],
  ];
  return rows.map(([id, title, type, level, lon, lat], i) => {
    const meta: DisasterAlertMeta = { eventType: type, eventTypeName: title, alertLevel: level, alertScore: 1 + i, country: 'Synthetica', iso3: null, fromDate: hoursAgo(10), toDate: null, dateModified: hoursAgo(1), isCurrent: true, severityValue: null, severityText: null, severityUnit: null, eventId: id, episodeId: null, reportUrl: null, detailsUrl: null };
    return rec(def, id, title, pt(lon, lat), hoursAgo(1 + i), meta);
  });
}

function nws(def: Def): WtRecord[] {
  const poly = (lon: number, lat: number): Geometry => ({ type: 'Polygon', coordinates: [[[lon, lat], [lon + 2, lat], [lon + 2, lat + 1.5], [lon, lat + 1.5], [lon, lat]]] });
  const rows: readonly [string, string, string, number, number][] = [
    ['n1', 'SYNTHETIC severe thunderstorm warning', 'Severe', -97.5, 35.0],
    ['n2', 'SYNTHETIC flood watch', 'Moderate', -90.0, 30.0],
    ['n3', 'SYNTHETIC tornado warning', 'Extreme', -95.0, 38.0],
  ];
  return rows.map(([id, title, severity, lon, lat], i) => {
    const meta: WarningMeta = { issuer: 'SYNTHETIC weather office', event: title, severity, urgency: 'Expected', certainty: 'Likely', status: 'Actual', messageType: 'Alert', areaDesc: 'SYNTHETIC county list', effective: hoursAgo(1), onset: hoursAgo(1), expires: minsAgo(-90 - i * 30), ends: null, senderName: 'SYNTHETIC', instruction: null, response: null, hasGeometry: true };
    return rec(def, id, title, poly(lon, lat), hoursAgo(1), meta, { publishedAt: hoursAgo(1) });
  });
}

function fires(def: Def): WtRecord[] {
  const r = prng(5);
  const out: WtRecord[] = [];
  for (let i = 0; i < 80; i++) {
    const inIndia = i < 55;
    const lon = inIndia ? between(r, 78, 84.5) : between(r, 143, 150);
    const lat = inIndia ? between(r, 18, 23.5) : between(r, -33, -25);
    const meta: FireMeta = { product: 'SYNTHETIC_PRODUCT', satellite: 'SYNTH', instrument: 'SYNTH', confidenceRaw: i % 4 ? 'n' : 'h', frpMw: Math.round(between(r, 2, 95) * 10) / 10, brightnessK: null, brightness2K: null, scanKm: 0.4, trackKm: 0.4, dayNight: 'day', acqDate: null, acqTimeUtc: null, version: null };
    out.push(rec(def, `f${i}`, `SYNTHETIC fire detection ${i}`, pt(lon, lat), hoursAgo(between(r, 0.3, 11)), meta));
  }
  return out;
}

/* ---------------------------- the rest ---------------------------- */

function news(def: Def): WtRecord[] {
  const titles = ['SYNTHETIC headline: river levels rise after heavy rain', 'SYNTHETIC headline: port operations resume after storm', 'SYNTHETIC headline: flights delayed by low visibility', 'SYNTHETIC headline: wildfire smoke affects air quality', 'SYNTHETIC headline: earthquake felt across the region', 'SYNTHETIC headline: grid operator reports record demand', 'SYNTHETIC headline: shipping lane closed for inspection', 'SYNTHETIC headline: vaccination drive extended'];
  return titles.map((t, i) => {
    const meta: NewsMeta = { domain: `example-${i}.invalid`, language: 'English', publisherCountry: i % 2 ? 'India' : 'Singapore', imageUrl: null, duplicates: i % 3, alsoReportedBy: [], query: 'synthetic' };
    return rec(def, `h${i}`, t, null, null, meta, { publishedAt: minsAgo(20 + i * 35), sourceUrl: `https://example-${i}.invalid/article` });
  });
}

function outbreaks(def: Def): WtRecord[] {
  return ['SYNTHETIC outbreak notice: cluster of respiratory illness', 'SYNTHETIC outbreak notice: waterborne disease in a district', 'SYNTHETIC outbreak notice: vector-borne disease rise'].map((t, i) => {
    const meta: OutbreakMeta = { donId: `SYN-${i}`, urlName: null, lastModified: null };
    return rec(def, `o${i}`, t, null, null, meta, { publishedAt: hoursAgo(30 + i * 40) });
  });
}

function weather(def: Def): WtRecord[] {
  const rows: readonly [string, number, number, number, number, number][] = [
    ['Synthetic city A', 80.27, 13.08, 31.2, 74, 3],
    ['Synthetic city B', 72.87, 19.07, 29.0, 80, 61],
    ['Synthetic city C', 77.2, 28.6, 24.5, 40, 0],
    ['Synthetic city D', 103.8, 1.35, 30.1, 85, 80],
    ['Synthetic city E', -74.0, 40.7, 12.0, 55, 1],
    ['Synthetic city F', -0.12, 51.5, 9.0, 88, 3],
  ];
  return rows.map(([name, lon, lat, t, h, code], i) => {
    const meta: WeatherMeta = { temperatureC: t, apparentTemperatureC: t + 1.5, humidityPct: h, precipitationMm: code > 50 ? 4.2 : 0, cloudCoverPct: 40, pressureHpa: 1008, windSpeedKmh: 14, windDirectionDeg: 200, windGustKmh: null, weatherCode: code, conditions: code > 50 ? 'Rain' : 'Partly cloudy', intervalSec: 900, elevationM: null };
    return rec(def, `m${i}`, `${name}: ${t}°C`, pt(lon, lat), minsAgo(8), meta);
  });
}

function airports(def: Def): WtRecord[] {
  const rows: readonly [string, string, number, number, string][] = [
    ['ZZ01', 'SYNTHETIC International Airport (Chennai area)', 80.17, 12.99, 'large_airport'],
    ['ZZ02', 'SYNTHETIC Airport (Visakhapatnam area)', 83.22, 17.72, 'medium_airport'],
    ['ZZ03', 'SYNTHETIC Airport (Vijayawada area)', 80.8, 16.53, 'medium_airport'],
    ['ZZ04', 'SYNTHETIC Airport (Tirupati area)', 79.54, 13.63, 'medium_airport'],
    ['ZZ05', 'SYNTHETIC Airport (Mumbai area)', 72.87, 19.09, 'large_airport'],
    ['ZZ06', 'SYNTHETIC Airport (Delhi area)', 77.1, 28.56, 'large_airport'],
    ['ZZ07', 'SYNTHETIC Heliport', 78.4, 17.4, 'heliport'],
    ['ZZ08', 'SYNTHETIC Airport (Singapore area)', 103.99, 1.36, 'large_airport'],
  ];
  return rows.map(([ident, title, lon, lat, type], i) => {
    const meta: AirportMeta = { kind: 'airport', ident, type, typeLabel: type.replaceAll('_', ' '), icaoCode: null, iataCode: null, gpsCode: null, localCode: null, scheduledService: type !== 'heliport', municipality: 'Synthetic', isoCountry: 'ZZ', isoRegion: null, continent: 'AS', elevationM: 10 + i, homeLink: null, wikipediaLink: null };
    return rec(def, ident, title, pt(lon, lat), null, meta);
  });
}

function kev(def: Def): WtRecord[] {
  return [0, 1, 2, 3, 4, 5].map((i) => {
    const meta: KevMeta = { cveId: `CVE-0000-000${i}`, vendorProject: `SyntheticVendor${i % 3}`, product: `Product ${i}`, vulnerabilityName: `SYNTHETIC vulnerability ${i}`, dateAdded: new Date(Date.now() - i * 86_400_000).toISOString().slice(0, 10), dueDate: null, requiredAction: 'SYNTHETIC action', knownRansomwareCampaignUse: i === 2 ? 'Known' : 'Unknown', notes: null, cwes: [] };
    return rec(def, meta.cveId, `${meta.cveId}: SYNTHETIC vulnerability ${i}`, null, null, meta, { publishedAt: minsAgo(60 * 24 * i + 90) });
  });
}

function economy(def: Def): WtRecord[] {
  const rows: readonly [string, string, string, number][] = [
    ['IN', 'India', 'SYNTHETIC GDP growth (annual %)', 6.1],
    ['SG', 'Singapore', 'SYNTHETIC GDP growth (annual %)', 2.4],
    ['US', 'United States', 'SYNTHETIC GDP growth (annual %)', 2.1],
    ['GB', 'United Kingdom', 'SYNTHETIC GDP growth (annual %)', 0.9],
  ];
  return rows.map(([id, name, ind, v]) => {
    const meta: EconomyMeta = { countryId: id, countryName: name, iso3: null, indicatorId: 'SYN.GDP', indicatorName: ind, period: '2024', value: v, unit: '%', datasetUpdated: null };
    return rec(def, `${id}:SYN.GDP:2024`, `${name}: ${ind} 2024`, null, null, meta);
  });
}

/* ---------------------------- wiring ---------------------------- */

/** What each real source would fetch, replaced by synthetic records. A source with no entry returns nothing. */
const GENERATORS: Readonly<Record<string, (def: Def) => WtRecord[]>> = {
  ...CAMERAS,
  'adsb-lol': (d) => [...aircraft(d, 'adsb.lol (synthetic)', 3, 14, [68, 8, 90, 30], 'SYN'), ...aircraft(d, 'adsb.lol (synthetic)', 4, 8, [-10, 40, 25, 58], 'SYE')],
  opensky: (d) => aircraft(d, 'OpenSky (synthetic)', 9, 6, [70, 10, 88, 28], 'SYO'),
  aisstream: vessels,
  'usgs-earthquakes': earthquakes,
  'nasa-eonet': naturalEvents,
  gdacs,
  'nws-alerts': nws,
  'nasa-firms': fires,
  'gdelt-doc': news,
  'who-don': outbreaks,
  'open-meteo': weather,
  ourairports: airports,
  'cisa-kev': kev,
  worldbank: economy,
};

/** Sources the harness makes fail on purpose, so the interface's failure states are exercised too. */
const FAILING: ReadonlySet<string> = new Set(['gdacs']);

/**
 * What a test can ask of the harness server, over its /harness/gate address, to make one source behave badly ON REQUEST:
 *   - HELD: its fetch does not answer until it is released. This is how a provider that takes a minute to reply looks to the
 *     server. A held source lets go by itself after two minutes, so a test that stops half way cannot leave it hanging.
 *   - FAILING: its fetch answers HTTP 503 (a synthetic one), as `gdacs` always does.
 * Nothing is held or failing unless a test asks. It also counts how often each source's fetch was STARTED, which is how a
 * test sees that several requests for one slow source shared a single call to it.
 */
export interface Gates {
  hold(id: string): void;
  release(id: string): void;
  fail(id: string): void;
  recover(id: string): void;
  /** Releases everything and forgets every failure; the counts are kept. */
  reset(): void;
  held(): string[];
  failing(): string[];
  started(): Record<string, number>;
  /** Called at the start of a fetch: counts it, then waits while the source is held. */
  pass(id: string): Promise<void>;
  isFailing(id: string): boolean;
}

const HOLD_LIMIT_MS = 120_000;

export function createGates(): Gates {
  const holds = new Map<string, { promise: Promise<void>; open: () => void; timer: ReturnType<typeof setTimeout> }>();
  const failing = new Set<string>();
  const counts: Record<string, number> = {};
  const release = (id: string): void => {
    const h = holds.get(id);
    if (!h) return;
    holds.delete(id);
    clearTimeout(h.timer);
    h.open();
  };
  return {
    hold(id) {
      if (holds.has(id)) return;
      let open: () => void = () => undefined;
      const promise = new Promise<void>((resolve) => {
        open = resolve;
      });
      const timer = setTimeout(() => release(id), HOLD_LIMIT_MS);
      timer.unref();
      holds.set(id, { promise, open, timer });
    },
    release,
    fail: (id) => void failing.add(id),
    recover: (id) => void failing.delete(id),
    reset() {
      for (const id of [...holds.keys()]) release(id);
      failing.clear();
    },
    held: () => [...holds.keys()],
    failing: () => [...failing],
    started: () => ({ ...counts }),
    async pass(id) {
      counts[id] = (counts[id] ?? 0) + 1;
      await holds.get(id)?.promise;
    },
    isFailing: (id) => failing.has(id),
  };
}

export function syntheticConnectors(real: readonly Connector[], gates?: Gates): Connector[] {
  return real.map((c) => {
    const gen = GENERATORS[c.def.id];
    return {
      ...c,
      async fetch(_ctx, q): Promise<ConnectorOutput> {
        await gates?.pass(c.def.id);
        if (FAILING.has(c.def.id) || gates?.isFailing(c.def.id)) throw new ConnectorError('unavailable', 'SYNTHETIC failure: the harness makes this source answer HTTP 503.', { status: 503 });
        let records = gen ? gen(c.def) : [];
        if (c.bboxMode === 'native') {
          // A provider that answers for an area returns only that area.
          const box = q.bbox;
          if (box) records = records.filter((r) => r.geometry !== null && geometryIntersectsBbox(r.geometry, box));
          records = records.slice(0, q.limit);
        }
        return { records, notes: ['SYNTHETIC records from the sandbox harness.'] };
      },
    };
  });
}
