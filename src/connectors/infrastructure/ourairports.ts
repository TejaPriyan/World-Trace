import type { Connector, ConnectorContext, ParamDef } from '../../core/connector.ts';
import type { AirportMeta } from '../../core/meta.ts';
import type { SourceDefinition } from '../../core/registry.ts';
import type { BBox, WtRecord } from '../../core/types.ts';
import { feetToMetres } from '../../core/aviation.ts';
import { cell, parseCsvTable } from '../../core/csv.ts';
import { ConnectorError } from '../../core/errors.ts';
import { bboxContains, bboxHeightDeg, bboxWidthDeg, pointOrNull } from '../../core/geo.ts';
import { httpUrlOrNull, num } from '../../core/guards.ts';
import { httpRequest } from '../../core/http.ts';
import { oneOf } from '../../core/params.ts';
import { SkipCounter, makeRecord } from '../../core/record.ts';
import { iso, providerHttp } from '../_http.ts';

export const OURAIRPORTS_CSV_URL = 'https://davidmegginson.github.io/ourairports-data/airports.csv';

export const OURAIRPORTS_DEF: SourceDefinition = {
  id: 'ourairports',
  name: 'OurAirports (airports, heliports, seaplane bases)',
  category: 'infrastructure',
  baseUrl: 'https://davidmegginson.github.io/ourairports-data/',
  documentationUrl: 'https://ourairports.com/data/',
  authType: 'none',
  requiredEnvVars: [],
  dataMode: 'static_reference',
  coverage: 'Worldwide, maintained by a volunteer community. Completeness and accuracy vary by country; it is reference data, not live status.',
  expectedUpdateInterval: 'The data files are regenerated nightly (per the data page); WORLDTRACE re-downloads airports.csv once a day',
  licence: 'Public Domain (per ourairports.com/data)',
  attribution: 'Airport data: OurAirports (public domain)',
  commercialUse: 'yes',
  commercialNote: 'The data page releases it to the public domain "with no guarantee of accuracy or fitness for use".',
  enabled: true,
  trust: 'provider_reported',
  freshness: null,
  ttlSec: 3600,
  staleIfErrorSec: 7 * 86400,
  minIntervalMs: 0,
  verification: {
    level: 'docs-read',
    checkedOn: '2026-11-02',
    detail:
      'The data page and the data dictionary were read: file URL (about 12.7 MB), nightly regeneration, the public-domain statement, the 19 airports.csv columns and the type values (large_airport, medium_airport, small_airport, heliport, seaplane_base, balloonport, closed_airport). The file itself could not be downloaded from this build environment, so no real rows have been parsed here; the parser is header-driven and is tested on synthetic rows only. Field reports (second-hand, from the operator who ran this project on Windows with `npm run probe`; not repeated in the build environment): on 2026-11-23 davidmegginson.github.io timed out while connecting (UND_ERR_CONNECT_TIMEOUT) on repeated runs, and the infrastructure layer answered HTTP 502 each time; one run that did not time out is reported to have returned 18 airports. On 2026-12-03, after the second-round changes, the probe is reported to have returned 18 records in about 1.3 s, so the download and parse worked in two reported runs. Whether the earlier timeouts came from this provider or from the operator machine and network was not established, and they may return.',
  },
  notes: [
    'The whole airports.csv file is downloaded once a day and kept in server memory; map requests are answered from that copy.',
    'Zoomed-out views show only large airports, mid-zoom adds medium ones, and close-up views add small airfields, heliports and seaplane bases. Closed airfields are never shown.',
    'Airport links (OurAirports page) use the ident field, which the data dictionary says is used in OurAirports URLs.',
    'The download is requested once (no retry inside the request) through the shared "bulk" lane of the outbound request limiter. If it fails, every map request in the next ten minutes gets the same answer at once instead of starting another download, so panning and zooming cannot pile up requests against a host that is not answering; after ten minutes it tries again. Airports that were already downloaded stay in use for up to a week.',
  ],
};

const TYPE_RANK: Readonly<Record<string, number>> = {
  large_airport: 0,
  medium_airport: 1,
  small_airport: 2,
  heliport: 3,
  seaplane_base: 4,
  balloonport: 5,
  closed_airport: 6,
};
const TYPE_LABEL: Readonly<Record<string, string>> = {
  large_airport: 'Large airport',
  medium_airport: 'Medium airport',
  small_airport: 'Small airport',
  heliport: 'Heliport',
  seaplane_base: 'Seaplane base',
  balloonport: 'Balloonport',
  closed_airport: 'Closed airport',
};

export type AirportDetail = 'major' | 'regional' | 'all';
const DETAIL_TYPES: Readonly<Record<AirportDetail, ReadonlySet<string>>> = {
  major: new Set(['large_airport']),
  regional: new Set(['large_airport', 'medium_airport']),
  all: new Set(['large_airport', 'medium_airport', 'small_airport', 'heliport', 'seaplane_base', 'balloonport']),
};

export const OURAIRPORTS_PARAMS: readonly ParamDef[] = [
  { name: 'detail', description: 'major (large airports), regional (large and medium) or all', example: 'regional', validate: oneOf(['major', 'regional', 'all']) },
];

/** More detail the closer the view: over 3000 square degrees only large airports, over 300 add medium ones. */
export function autoAirportDetail(b: BBox): AirportDetail {
  const area = bboxWidthDeg(b) * bboxHeightDeg(b);
  return area > 3000 ? 'major' : area > 300 ? 'regional' : 'all';
}

export interface AirportEntry {
  ident: string;
  type: string;
  name: string;
  lat: number;
  lon: number;
  elevationFt: number | null;
  continent: string | null;
  isoCountry: string | null;
  isoRegion: string | null;
  municipality: string | null;
  scheduled: boolean | null;
  icao: string | null;
  iata: string | null;
  gps: string | null;
  local: string | null;
  home: string | null;
  wiki: string | null;
}

export function parseAirports(csv: string): { entries: AirportEntry[]; skips: SkipCounter } {
  const table = parseCsvTable(csv);
  if (!table || !['ident', 'type', 'name', 'latitude_deg', 'longitude_deg'].every((c) => table.index.has(c))) {
    throw new ConnectorError('bad_response', 'The OurAirports file did not have the expected ident, type, name, latitude_deg and longitude_deg columns.', {
      sourceId: OURAIRPORTS_DEF.id,
    });
  }
  const skips = new SkipCounter();
  const entries: AirportEntry[] = [];
  const seen = new Set<string>();
  for (const row of table.rows) {
    const ident = cell(table, row, 'ident');
    const type = cell(table, row, 'type');
    const name = cell(table, row, 'name');
    const lat = num(cell(table, row, 'latitude_deg'));
    const lon = num(cell(table, row, 'longitude_deg'));
    if (!ident || !name) {
      skips.add('missing ident or name');
      continue;
    }
    // Own keys only: a garbage type such as "constructor" must not be accepted because Object.prototype has it.
    if (!type || !Object.hasOwn(TYPE_RANK, type)) {
      skips.add('unrecognised type');
      continue;
    }
    if (lat === null || lon === null || pointOrNull(lon, lat) === null) {
      skips.add('no usable coordinates');
      continue;
    }
    if (seen.has(ident)) {
      skips.add('duplicate ident');
      continue;
    }
    seen.add(ident);
    const service = cell(table, row, 'scheduled_service');
    entries.push({
      ident,
      type,
      name,
      lat,
      lon,
      elevationFt: num(cell(table, row, 'elevation_ft')),
      continent: cell(table, row, 'continent'),
      isoCountry: cell(table, row, 'iso_country'),
      isoRegion: cell(table, row, 'iso_region'),
      municipality: cell(table, row, 'municipality'),
      scheduled: service === 'yes' ? true : service === 'no' ? false : null,
      icao: cell(table, row, 'icao_code'),
      iata: cell(table, row, 'iata_code'),
      gps: cell(table, row, 'gps_code'),
      local: cell(table, row, 'local_code'),
      home: httpUrlOrNull(cell(table, row, 'home_link')),
      wiki: httpUrlOrNull(cell(table, row, 'wikipedia_link')),
    });
  }
  return { entries, skips };
}

function airportRecord(e: AirportEntry, fetchedAt: string): WtRecord<AirportMeta> {
  const meta: AirportMeta = {
    kind: 'airport',
    ident: e.ident,
    type: e.type,
    typeLabel: TYPE_LABEL[e.type] ?? e.type,
    icaoCode: e.icao,
    iataCode: e.iata,
    gpsCode: e.gps,
    localCode: e.local,
    scheduledService: e.scheduled,
    municipality: e.municipality,
    isoCountry: e.isoCountry,
    isoRegion: e.isoRegion,
    continent: e.continent,
    elevationM: e.elevationFt !== null ? feetToMetres(e.elevationFt) : null,
    homeLink: e.home,
    wikipediaLink: e.wiki,
  };
  const codes = [e.iata, e.icao ?? e.gps ?? e.local].filter((c): c is string => c !== null);
  return makeRecord<AirportMeta>(OURAIRPORTS_DEF, fetchedAt, {
    nativeId: e.ident,
    title: e.name,
    summary: [meta.typeLabel, [e.municipality, e.isoCountry].filter(Boolean).join(', '), codes.join(' / ')].filter((s) => s !== '').join(' · ') || null,
    geometry: pointOrNull(e.lon, e.lat),
    locationBasis: 'exact',
    sourceUrl: `https://ourairports.com/airports/${encodeURIComponent(e.ident)}/`,
    meta,
    transformations: ['Elevation (feet) was converted to metres.', 'Reference data: the record describes the airfield, not its current operating status.'],
  });
}

const INDEX_TTL_MS = 24 * 3_600_000;
const REFRESH_RETRY_MS = 10 * 60_000;
export const AIRPORT_RESULT_CAP = 5000;

export interface AirportIndex {
  builtAtMs: number;
  entries: AirportEntry[];
  skipped: number;
}

export function createOurAirportsConnector(): Connector {
  let index: AirportIndex | null = null;
  let loading: Promise<AirportIndex> | null = null;
  let failed: { atMs: number; message: string; error: ConnectorError | null } | null = null;

  async function load(ctx: ConnectorContext): Promise<AirportIndex> {
    // A 12.7 MB file read once a day: the bulk lane, one attempt (a second download after a failure would only double the
    // wait), and a long timeout, because on a slow link the whole file really can take a couple of minutes. The timeout
    // covers reading the body; opening the connection has its own, shorter limit. Nothing waits for it: map requests
    // answer "still loading" until the file is here.
    const res = await httpRequest(
      OURAIRPORTS_CSV_URL,
      providerHttp(ctx, OURAIRPORTS_DEF, {
        timeoutMs: 150_000,
        maxBytes: 40 * 1024 * 1024,
        lane: 'bulk',
        retries: 0,
        accept: 'text/csv, text/plain;q=0.9, */*;q=0.5',
      }),
    );
    const { entries, skips } = parseAirports(res.text);
    if (entries.length === 0) throw new ConnectorError('bad_response', 'The OurAirports file contained no usable airports.', { sourceId: OURAIRPORTS_DEF.id });
    return { builtAtMs: ctx.now(), entries, skipped: skips.total };
  }

  async function current(ctx: ConnectorContext): Promise<{ index: AirportIndex; refreshError: string | null }> {
    const now = ctx.now();
    if (index && now - index.builtAtMs < INDEX_TTL_MS) return { index, refreshError: null };
    // After a failed refresh the old copy keeps being served and the host is left alone for a while, so a provider
    // outage does not turn every map pan into another slow download attempt.
    if (index && failed && now - failed.atMs < REFRESH_RETRY_MS) return { index, refreshError: failed.message };
    // With no copy at all the same holds: after a failed download the file is not requested again for a while, however
    // many map areas are asked for in the meantime. Each of them gets the same answer at once, instead of starting a
    // download of its own that could take a minute to fail.
    if (!index && failed?.error && now - failed.atMs < REFRESH_RETRY_MS) {
      const err = failed.error;
      const again = Math.max(1, Math.ceil((REFRESH_RETRY_MS - (now - failed.atMs)) / 60_000));
      throw new ConnectorError(err.kind, `${err.message} The file is not requested again for about ${again} min.`, {
        sourceId: OURAIRPORTS_DEF.id,
        ...(err.hint ? { hint: err.hint } : {}),
        ...(err.docsUrl ? { docsUrl: err.docsUrl } : {}),
      });
    }
    loading ??= load(ctx).finally(() => {
      loading = null;
    });
    try {
      index = await loading;
      failed = null;
      return { index, refreshError: null };
    } catch (e) {
      // A failed refresh keeps serving the copy we have, and says so.
      failed = {
        atMs: ctx.now(),
        message: e instanceof ConnectorError ? e.message : 'The refresh failed.',
        error: e instanceof ConnectorError ? e : null,
      };
      if (index) return { index, refreshError: failed.message };
      throw e;
    }
  }

  return {
    def: OURAIRPORTS_DEF,
    bboxMode: 'native',
    searchable: true,
    params: OURAIRPORTS_PARAMS,
    async fetch(ctx, q) {
      if (!q.bbox && !q.q) {
        throw new ConnectorError('invalid_request', 'The airport layer needs a map area (bbox) or a search text (q).', { sourceId: OURAIRPORTS_DEF.id, hint: 'bbox=west,south,east,north' });
      }
      const { index: idx, refreshError } = await current(ctx);
      const text = q.q?.toLowerCase() ?? null;
      const detail = (q.params.detail as AirportDetail | undefined) ?? (q.bbox ? autoAirportDetail(q.bbox) : 'all');
      const types = text ? new Set([...DETAIL_TYPES.all, 'closed_airport']) : DETAIL_TYPES[detail];
      const matches = idx.entries.filter((e) => {
        if (!types.has(e.type)) return false;
        if (q.bbox && !bboxContains(q.bbox, e.lon, e.lat)) return false;
        if (text === null) return true;
        return [e.name, e.ident, e.icao, e.iata, e.municipality].some((f) => f?.toLowerCase().includes(text));
      });
      matches.sort((a, b) => (TYPE_RANK[a.type] ?? 9) - (TYPE_RANK[b.type] ?? 9) || a.name.localeCompare(b.name));
      const cap = Math.min(AIRPORT_RESULT_CAP, Math.max(1, q.limit));
      const fetchedAt = iso(ctx);
      const records = matches.slice(0, cap).map((e) => airportRecord(e, fetchedAt));
      const notes = [`Airport data was downloaded from OurAirports at ${new Date(idx.builtAtMs).toISOString()} (${idx.entries.length} airfields in the index).`];
      if (!text) notes.push(`Showing ${detail === 'major' ? 'large airports' : detail === 'regional' ? 'large and medium airports' : 'all open airfields'} for this zoom level; zoom in for more.`);
      if (matches.length > records.length) notes.push(`${matches.length - records.length} more airfields match; showing the first ${records.length} by size.`);
      if (refreshError) notes.push(`The daily refresh of the airport file failed (${refreshError}); the previous copy is being used.`);
      return {
        records,
        providerTimestamp: null,
        skipped: idx.skipped,
        notes,
        ...(records.length === 0 ? { emptyReason: 'no_results' as const, message: 'No airfields of this size were found in this area.' } : {}),
      };
    },
  };
}
