/**
 * GET /api/search?q=...[&limit=20][&categories=aircraft,vessel]
 *
 * Global search, kept honest about what it covers:
 *  - places: countries and Indian states from a small built-in list (approximate extents, no street or town search);
 *  - records this server has ALREADY loaded from the layers opened since it started (a layer nobody has opened is
 *    not searched, and the response says so);
 *  - airports, by asking the OurAirports index directly (not through the shared cache, so typing does not churn it).
 * News is not searched here: the news layer takes its own `q` (`/api/news?q=...`).
 */
import type { SourceReport, ApiError, BBox, DataCategory, WtRecord } from '../../core/types.ts';
import type { Handler } from '../http-util.ts';
import type { SearchHit } from '../record-index.ts';
import { buildItemEnvelope, envelopeResponse } from '../../core/envelope.ts';
import { ConnectorError } from '../../core/errors.ts';
import { restampFreshness } from '../../core/freshness.ts';
import { cleanText } from '../../core/params.ts';
import { bboxCentre, findPlaces } from '../../core/places.ts';
import { DATA_CATEGORIES } from '../../core/types.ts';
import { badRequest, guard } from '../http-util.ts';
import { stripOriginal } from '../layers.ts';
import { recordMentions, scoreRecord } from '../record-index.ts';
import { apiErrorFor, sourceReportFor } from '../record-lookup.ts';

const AIRPORT_SOURCE_ID = 'ourairports';
const MIN_CHARS = 2;
const AIRPORT_MIN_CHARS = 3;

export interface SearchPlace {
  id: string;
  kind: 'country' | 'region';
  code: string;
  name: string;
  parent: string | null;
  /** Approximate extent, for fitting the map. Not a boundary. */
  bbox: BBox;
  centre: { lon: number; lat: number };
  score: number;
}

export interface SearchRecordHit {
  record: WtRecord;
  score: number;
  matchedOn: SearchHit['matchedOn'];
}

export interface SearchData {
  query: string;
  places: SearchPlace[];
  hits: SearchRecordHit[];
  coverage: { indexedRecords: number; airportsSearched: boolean; notes: string[] };
}

const isCategory = (s: string): s is DataCategory => (DATA_CATEGORIES as readonly string[]).includes(s);

export const searchHandler: Handler = async (req, app) => {
  const limited = guard(req, app, 2);
  if (limited) return limited;
  const sp = new URL(req.url).searchParams;

  const rawQ = sp.get('q');
  if (rawQ === null) return badRequest(app, 'q is required.', 'q=jfk');
  const q = cleanText(rawQ, 100);

  let limit = 20;
  const rawLimit = sp.get('limit');
  if (rawLimit !== null && rawLimit !== '') {
    if (!/^\d{1,3}$/.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > 50) {
      return badRequest(app, 'limit must be an integer between 1 and 50.', 'limit=20');
    }
    limit = Number(rawLimit);
  }

  let categories: DataCategory[] | undefined;
  const rawCats = sp.get('categories');
  if (rawCats !== null && rawCats !== '') {
    const list = rawCats.split(',').map((s) => s.trim()).filter(Boolean);
    if (list.length === 0 || !list.every(isCategory)) {
      return badRequest(app, `categories must be a comma-separated list of: ${DATA_CATEGORIES.join(', ')}.`);
    }
    categories = list.filter(isCategory);
  }

  const notes = [
    'Searches place names (countries and Indian states), the records this server has already loaded from the layers opened since it started, and airports. A layer that has not been opened yet is not searched.',
    'Street, town and landmark search is not available in this build.',
  ];
  const query: Record<string, string> = { q, limit: String(limit) };
  if (categories) query.categories = categories.join(',');

  if (q.length < MIN_CHARS) {
    notes.push(`Type at least ${MIN_CHARS} characters to search.`);
    const data: SearchData = { query: q, places: [], hits: [], coverage: { indexedRecords: app.index.size, airportsSearched: false, notes } };
    return envelopeResponse(buildItemEnvelope({ data, nowMs: app.rt.now(), query }));
  }

  const needle = q.toLowerCase();
  const places: SearchPlace[] = findPlaces(q, 8).map(({ place, score }) => ({
    id: place.id,
    kind: place.kind,
    code: place.code,
    name: place.name,
    parent: place.parent,
    bbox: place.bbox,
    centre: bboxCentre(place.bbox),
    score,
  }));

  // Held copies get older: judge each one by its source's rule at this moment, not as it was when it was fetched.
  const nowMs = app.rt.now();
  const byId = new Map<string, SearchRecordHit>();
  for (const h of app.index.search(q, { ...(categories ? { categories } : {}), limit: limit * 2 })) {
    const aged = restampFreshness(h.record, app.rt.registry.get(h.record.sourceId)?.def.freshness, nowMs);
    byId.set(h.record.id, { record: stripOriginal(aged), score: h.score, matchedOn: h.matchedOn });
  }

  const errors: ApiError[] = [];
  const sources: SourceReport[] = [];
  let airportsSearched = false;
  const airports = q.length >= AIRPORT_MIN_CHARS && (!categories || categories.includes('infrastructure')) ? app.rt.registry.get(AIRPORT_SOURCE_ID) : undefined;
  if (airports && app.rt.isEnabled(airports.def)) {
    try {
      const out = await airports.fetch(app.rt.ctx(), { bbox: null, limit: 30, q, params: {} });
      airportsSearched = true;
      app.index.put(out.records, app.rt.now());
      for (const rec of out.records) {
        if (byId.has(rec.id)) continue;
        // The source was asked to filter by the text. A provider-side substring match (the "JFK" in "KJFK") scores low
        // but still counts; a record that does not mention the text anywhere is not listed as though it matched.
        const s = scoreRecord(rec, needle) ?? (recordMentions(rec, needle) ? { score: 10, matchedOn: 'text' as const } : null);
        if (s === null) continue;
        byId.set(rec.id, { record: stripOriginal(rec), score: s.score, matchedOn: s.matchedOn });
      }
      sources.push(sourceReportFor(app, airports.def, out.records.length, out.records[0]?.fetchedAt ?? null));
      for (const n of out.notes ?? []) if (n.includes('failed')) notes.push(n);
    } catch (e) {
      const err = e instanceof ConnectorError ? e : new ConnectorError('internal', 'Unexpected error while searching airports.', { sourceId: airports.def.id });
      if (err.kind === 'internal') {
        app.rt.log.error('airport search crashed', { error: e instanceof Error ? { name: e.name, message: e.message, stack: e.stack } : String(e) });
      }
      errors.push(apiErrorFor(airports.def, err, app.rt.secrets));
      notes.push('Airports could not be searched this time.');
    }
  }

  const hits = [...byId.values()].sort((a, b) => b.score - a.score || a.record.title.localeCompare(b.record.title)).slice(0, limit);
  const data: SearchData = { query: q, places, hits, coverage: { indexedRecords: app.index.size, airportsSearched, notes } };
  const env = buildItemEnvelope({ data, sources, errors, nowMs: app.rt.now(), query });
  env.meta.count = places.length + hits.length;
  return envelopeResponse(env);
};
