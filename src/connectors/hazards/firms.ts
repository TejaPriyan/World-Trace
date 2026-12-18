import type { Connector, ParamDef } from '../../core/connector.ts';
import type { FireMeta } from '../../core/meta.ts';
import type { SourceDefinition } from '../../core/registry.ts';
import type { BBox, Confidence, WtRecord } from '../../core/types.ts';
import { isCalendarDate } from '../../core/calendar.ts';
import { cell, parseCsvTable } from '../../core/csv.ts';
import { ConnectorError } from '../../core/errors.ts';
import type { ConnectorErrorKind } from '../../core/errors.ts';
import { bboxHeightDeg, bboxWidthDeg, pointOrNull, splitBbox } from '../../core/geo.ts';
import { num } from '../../core/guards.ts';
import { httpRequest } from '../../core/http.ts';
import { oneOf } from '../../core/params.ts';
import { SkipCounter, makeRecord } from '../../core/record.ts';
import { iso, providerHttp } from '../_http.ts';

export const FIRMS_BASE = 'https://firms.modaps.eosdis.nasa.gov/api/area/csv';
export const FIRMS_SOURCES = ['VIIRS_SNPP_NRT', 'VIIRS_NOAA20_NRT', 'VIIRS_NOAA21_NRT', 'MODIS_NRT'] as const;
/** The most detections returned for one request; the ones with the highest fire radiative power are kept. */
export const FIRMS_MAX_RECORDS = 20_000;

export const FIRMS_DEF: SourceDefinition = {
  id: 'nasa-firms',
  name: 'NASA FIRMS (satellite thermal anomalies)',
  category: 'fire',
  baseUrl: 'https://firms.modaps.eosdis.nasa.gov/api/area/csv/',
  documentationUrl: 'https://firms.modaps.eosdis.nasa.gov/api/area/',
  registrationUrl: 'https://firms.modaps.eosdis.nasa.gov/api/area/',
  authType: 'api_key_path',
  requiredEnvVars: ['NASA_FIRMS_MAP_KEY'],
  dataMode: 'near_realtime',
  coverage: 'Global for MODIS and VIIRS. A location is seen only a few times a day, and clouds hide fires from the satellites.',
  expectedUpdateInterval: 'New detections arrive as the satellites pass; near-real-time products trail the overpass by some hours (exact latency not confirmed)',
  licence: 'NASA FIRMS data use terms (not stated on the Area API page)',
  attribution: 'Active fire data: NASA FIRMS (LANCE / EOSDIS). Detections are not confirmed fires.',
  commercialUse: 'unknown',
  enabled: true,
  trust: 'satellite_detected',
  freshness: { basis: 'observed', policy: { liveWithinSec: 3 * 3600, staleAfterSec: 24 * 3600, expireAfterSec: 5 * 86400 } },
  ttlSec: 600,
  staleIfErrorSec: 3600,
  minIntervalMs: 1000,
  verification: {
    level: 'docs-read',
    checkedOn: '2026-11-02',
    detail:
      'The Area API page was read: the URL pattern /api/area/csv/{MAP_KEY}/{SOURCE}/{west,south,east,north | world}/{DAY_RANGE 1-5}[/{DATE}], the SOURCE names, the limit of 5,000 transactions per 10 minutes and the free MAP_KEY. The page does not list the CSV columns, licence terms or the key-status URL, so the column names used here (latitude, longitude, bright_ti4 / brightness, acq_date, acq_time, satellite, instrument, confidence, frp, daynight ...) are from memory and are read by header name; a missing required column is reported as a bad response. Nothing has been requested from FIRMS from this build environment.',
  },
  notes: [
    'Each record is a thermal anomaly seen by a satellite instrument, not a confirmed fire. Gas flares, industrial heat and sun glint can trigger it, clouds can hide a real fire, and "no detection" does not mean "no fire".',
    'The position is the centre of the satellite pixel (about 375 m for VIIRS, about 1 km for MODIS), not the exact location of flames.',
    'The key is part of the request URL. WORLDTRACE keeps it on the server and masks it in logs, errors and the source inspector.',
    'When an area holds more detections than can be shown, the ones with the highest fire radiative power are kept.',
  ],
};

export const FIRMS_PARAMS: readonly ParamDef[] = [
  { name: 'source', description: `FIRMS product, one of ${FIRMS_SOURCES.join(', ')}`, example: 'VIIRS_SNPP_NRT', validate: oneOf(FIRMS_SOURCES) },
  { name: 'days', description: 'days of detections, 1 to 5', example: '1', validate: (raw) => (/^[1-5]$/.test(raw.trim()) ? raw.trim() : null) },
];

/** Combine the acquisition date (YYYY-MM-DD) and time (HHMM, UTC). Null whenever either is missing or impossible. */
export function firmsObservedAt(date: string | null, time: string | null): string | null {
  if (!date || !time || !isCalendarDate(date) || !/^\d{1,4}$/.test(time)) return null;
  const t = time.padStart(4, '0');
  if (Number(t.slice(0, 2)) > 23 || Number(t.slice(2)) > 59) return null;
  const d = new Date(`${date}T${t.slice(0, 2)}:${t.slice(2)}:00.000Z`);
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

/** VIIRS writes l / n / h (or low / nominal / high); MODIS writes a percentage (under 30 low, 30-79 nominal, 80+ high). */
export function firmsConfidence(raw: string | null): Confidence | null {
  if (raw === null) return null;
  const t = raw.trim().toLowerCase();
  if (/^\d+(\.\d+)?$/.test(t)) {
    const n = Number(t);
    if (n > 100) return null;
    return { level: n < 30 ? 'low' : n < 80 ? 'medium' : 'high', note: `FIRMS confidence ${t}%` };
  }
  if (t === 'l' || t === 'low') return { level: 'low', note: 'FIRMS confidence: low' };
  if (t === 'n' || t === 'nominal') return { level: 'medium', note: 'FIRMS confidence: nominal' };
  if (t === 'h' || t === 'high') return { level: 'high', note: 'FIRMS confidence: high' };
  return null;
}

interface Candidate {
  row: string[];
  lat: number;
  lon: number;
  frp: number | null;
  date: string | null;
  time: string | null;
}

export function normalizeFirms(
  csv: string,
  product: string,
  fetchedAt: string,
  maxRecords = FIRMS_MAX_RECORDS,
): { records: WtRecord<FireMeta>[]; skips: SkipCounter; rows: number; omitted: number } {
  const table = parseCsvTable(csv, 600_000);
  if (!table || !['latitude', 'longitude', 'acq_date'].every((c) => table.index.has(c))) {
    throw new ConnectorError('bad_response', 'The FIRMS response was not a CSV with latitude, longitude and acq_date columns.', { sourceId: FIRMS_DEF.id });
  }
  const skips = new SkipCounter();
  const seen = new Set<string>();
  const candidates: Candidate[] = [];
  for (const row of table.rows) {
    const lat = num(cell(table, row, 'latitude'));
    const lon = num(cell(table, row, 'longitude'));
    if (lat === null || lon === null || pointOrNull(lon, lat) === null) {
      skips.add('invalid coordinates');
      continue;
    }
    const date = cell(table, row, 'acq_date');
    const time = cell(table, row, 'acq_time');
    const key = `${date}|${time}|${lat.toFixed(5)}|${lon.toFixed(5)}|${cell(table, row, 'satellite')}`;
    if (seen.has(key)) {
      skips.add('duplicate detection');
      continue;
    }
    seen.add(key);
    candidates.push({ row, lat, lon, frp: num(cell(table, row, 'frp')), date, time });
  }
  // Strongest first, so a cap keeps the most intense detections.
  candidates.sort((a, b) => (b.frp ?? Number.NEGATIVE_INFINITY) - (a.frp ?? Number.NEGATIVE_INFINITY));
  const kept = candidates.slice(0, Math.max(1, maxRecords));

  const records: WtRecord<FireMeta>[] = [];
  for (const c of kept) {
    const col = (name: string): string | null => cell(table, c.row, name);
    const observedAt = firmsObservedAt(c.date, c.time);
    const confidenceRaw = col('confidence');
    const instrument = col('instrument');
    const satellite = col('satellite');
    const dn = col('daynight')?.toUpperCase();
    const meta: FireMeta = {
      product,
      satellite,
      instrument,
      confidenceRaw,
      frpMw: c.frp,
      brightnessK: num(col('bright_ti4')) ?? num(col('brightness')),
      brightness2K: num(col('bright_ti5')) ?? num(col('bright_t31')),
      scanKm: num(col('scan')),
      trackKm: num(col('track')),
      dayNight: dn === 'D' ? 'day' : dn === 'N' ? 'night' : null,
      acqDate: c.date,
      acqTimeUtc: c.time ? c.time.padStart(4, '0') : null,
      version: col('version'),
    };
    const kind = instrument ?? product.split('_')[0] ?? 'satellite';
    const transformations = ['The position is the centre of the satellite pixel (about 375 m for VIIRS, about 1 km for MODIS), not the exact location of flames.'];
    transformations.push(
      observedAt
        ? 'The acquisition date and time (UTC) were combined into the observation time.'
        : 'FIRMS gave no usable acquisition date and time, so the detection time is unknown.',
    );
    if (confidenceRaw) transformations.push('Confidence is FIRMS\'s own value: VIIRS letters and MODIS percentages are mapped to low / medium / high (MODIS: under 30, 30 to 79, 80 and over).');
    records.push(
      makeRecord<FireMeta>(FIRMS_DEF, fetchedAt, {
        nativeId: `${product}_${c.date ?? 'nodate'}_${c.time ?? 'notime'}_${c.lat.toFixed(4)}_${c.lon.toFixed(4)}`,
        title: `Thermal anomaly (${kind})`,
        summary: `Detected by ${satellite ?? kind}${observedAt ? ` at ${observedAt.slice(0, 16).replace('T', ' ')} UTC` : ''}${c.frp !== null ? `, fire radiative power ${c.frp} MW` : ''}. A satellite thermal anomaly is not a confirmed fire.`,
        geometry: pointOrNull(c.lon, c.lat),
        locationBasis: 'reported',
        observedAt,
        confidence: firmsConfidence(confidenceRaw),
        meta,
        transformations,
      }),
    );
  }
  return { records, skips, rows: table.rows.length, omitted: candidates.length - kept.length };
}

function classifyFirms(status: number, body: string): { kind: ConnectorErrorKind; message: string; retryAfterSec?: number } | null {
  const t = body.slice(0, 400);
  if (/invalid[^.\n]{0,40}(map[_\s-]?key|key)|(map[_\s-]?key|key)[^.\n]{0,40}invalid/i.test(t)) {
    return { kind: 'auth', message: 'FIRMS rejected NASA_FIRMS_MAP_KEY.' };
  }
  if (/exceed|too many|rate limit|limit reached/i.test(t) || status === 429) {
    return { kind: 'rate_limited', message: 'FIRMS transaction limit reached (the documented limit is 5,000 per 10 minutes).', retryAfterSec: 600 };
  }
  return null;
}

const r3 = (n: number): string => String(Math.round(n * 1000) / 1000);
const areaString = (b: BBox): string => `${r3(b[0])},${r3(b[1])},${r3(b[2])},${r3(b[3])}`;
const isWorld = (b: BBox): boolean => bboxWidthDeg(b) >= 350 && bboxHeightDeg(b) >= 170;

export function createFirmsConnector(): Connector {
  return {
    def: FIRMS_DEF,
    bboxMode: 'native',
    params: FIRMS_PARAMS,
    async fetch(ctx, q) {
      const key = ctx.env.get('NASA_FIRMS_MAP_KEY');
      if (!key) {
        throw new ConnectorError('not_configured', 'NASA_FIRMS_MAP_KEY is not set.', {
          sourceId: FIRMS_DEF.id,
          hint: 'Request a free MAP_KEY from the FIRMS Area API page and set NASA_FIRMS_MAP_KEY.',
          docsUrl: FIRMS_DEF.documentationUrl,
        });
      }
      if (!q.bbox) {
        throw new ConnectorError('invalid_request', 'The fire layer needs a map area (bbox).', { sourceId: FIRMS_DEF.id, hint: 'bbox=west,south,east,north' });
      }
      const product = q.params.source ?? 'VIIRS_SNPP_NRT';
      const days = q.params.days ?? '1';
      const areas = isWorld(q.bbox) ? ['world'] : splitBbox(q.bbox).map(areaString);
      const fetchedAt = iso(ctx);

      const merged = new Map<string, WtRecord<FireMeta>>();
      const skips = new SkipCounter();
      let omitted = 0;
      for (const area of areas) {
        const res = await httpRequest(
          `${FIRMS_BASE}/${encodeURIComponent(key)}/${product}/${area}/${days}`,
          providerHttp(ctx, FIRMS_DEF, {
            secrets: [...ctx.secrets, key],
            authenticated: true,
            timeoutMs: 45_000,
            maxBytes: 25 * 1024 * 1024,
            accept: 'text/csv, text/plain;q=0.9, */*;q=0.5',
            classifyError: classifyFirms,
            ...(q.signal ? { signal: q.signal } : {}),
          }),
        );
        const firstLine = res.text.slice(0, 300).split(/\r?\n/, 1)[0]?.toLowerCase() ?? '';
        if (!firstLine.includes('latitude')) {
          const c = classifyFirms(res.status, res.text);
          if (c) throw new ConnectorError(c.kind, c.message, { sourceId: FIRMS_DEF.id, ...(c.retryAfterSec ? { retryAfterSec: c.retryAfterSec } : {}) });
          throw new ConnectorError('bad_response', 'FIRMS did not return CSV data.', { sourceId: FIRMS_DEF.id });
        }
        const out = normalizeFirms(res.text, product, fetchedAt);
        omitted += out.omitted;
        for (const [reason, n] of Object.entries(out.skips.reasons)) for (let i = 0; i < n; i++) skips.add(reason);
        for (const r of out.records) merged.set(r.id, r);
      }
      let records = [...merged.values()].sort((a, b) => (b.meta.frpMw ?? Number.NEGATIVE_INFINITY) - (a.meta.frpMw ?? Number.NEGATIVE_INFINITY));
      if (records.length > FIRMS_MAX_RECORDS) {
        omitted += records.length - FIRMS_MAX_RECORDS;
        records = records.slice(0, FIRMS_MAX_RECORDS);
      }
      const notes = [
        'Each record is a satellite thermal-anomaly detection, not a confirmed fire. Clouds and overpass times limit what is seen, so no detection does not mean no fire.',
        `Used ${areas.length} FIRMS request${areas.length === 1 ? '' : 's'} (the documented limit is 5,000 transactions per 10 minutes).`,
      ];
      if (omitted > 0) notes.push(`${omitted} weaker detections were left out; the ${records.length} with the highest fire radiative power are shown. Zoom in to see more.`);
      const newest = records.map((r) => r.observedAt).filter((t): t is string => t !== null).sort().at(-1);
      if (newest) notes.push(`Newest detection in this area: ${newest}.`);
      return {
        records,
        providerTimestamp: null,
        skipped: skips.total,
        notes,
        ...(records.length === 0
          ? {
              emptyReason: 'no_results' as const,
              message: `FIRMS reported no thermal anomalies for this area in the last ${days} day${days === '1' ? '' : 's'} (${product}). That does not prove there is no fire: satellites see an area only a few times a day and cannot see through cloud.`,
            }
          : {}),
      };
    },
  };
}
