import type { Connector, ParamDef } from '../../core/connector.ts';
import type { NaturalEventMeta } from '../../core/meta.ts';
import type { SourceDefinition } from '../../core/registry.ts';
import type { Geometry, WtRecord } from '../../core/types.ts';
import { ConnectorError } from '../../core/errors.ts';
import { toIso } from '../../core/freshness.ts';
import { parseGeometry } from '../../core/geometry.ts';
import { asArray, httpUrlOrNull, isRecord, num, pickFields, str, truncate } from '../../core/guards.ts';
import { httpRequest } from '../../core/http.ts';
import { numberInRange, oneOf } from '../../core/params.ts';
import { SkipCounter, makeRecord } from '../../core/record.ts';
import { iso, providerHttp } from '../_http.ts';

export const EONET_DEF: SourceDefinition = {
  id: 'nasa-eonet',
  name: 'NASA EONET (natural events)',
  category: 'natural_event',
  baseUrl: 'https://eonet.gsfc.nasa.gov/api/v3/events',
  documentationUrl: 'https://eonet.gsfc.nasa.gov/docs/v3',
  authType: 'none',
  requiredEnvVars: [],
  dataMode: 'near_realtime',
  coverage: 'Global; curated natural events (not exhaustive, not a warning service)',
  expectedUpdateInterval: 'As NASA curators ingest events (typically hours); not stated by the provider',
  licence: 'NASA open data (no usage restrictions; please credit NASA)',
  attribution: 'Natural events: NASA Earth Observatory Natural Event Tracker (EONET)',
  commercialUse: 'yes',
  enabled: true,
  trust: 'provider_reported',
  freshness: { basis: 'feed', policy: { liveWithinSec: 6 * 3600, staleAfterSec: 48 * 3600, expireAfterSec: 7 * 86400 } },
  ttlSec: 600,
  staleIfErrorSec: 6 * 3600,
  minIntervalMs: 1000,
  verification: {
    level: 'unverified',
    checkedOn: '2026-10-29',
    detail: 'Implemented from the documented EONET v3 events schema (docs URL listed in the project brief); not yet confirmed in this build.',
  },
  notes: [
    'EONET lists events curated from public sources. A listed event is provider-reported, not independently verified by WORLDTRACE.',
    'The EONET "earthquakes" category overlaps the USGS layer.',
  ],
};

export const EONET_PARAMS: readonly ParamDef[] = [
  { name: 'status', description: 'open, closed or all', example: 'open', validate: oneOf(['open', 'closed', 'all']) },
  { name: 'days', description: 'look-back window in days, 1 to 365', example: '30', validate: numberInRange(1, 365) },
];

export function normalizeEonet(json: unknown, fetchedAt: string): { records: WtRecord<NaturalEventMeta>[]; skips: SkipCounter } {
  if (!isRecord(json) || !Array.isArray(json.events)) {
    throw new ConnectorError('bad_response', 'EONET response did not contain an events array.', { sourceId: EONET_DEF.id });
  }
  const skips = new SkipCounter();
  const records: WtRecord<NaturalEventMeta>[] = [];
  for (const ev of json.events as unknown[]) {
    if (!isRecord(ev)) {
      skips.add('malformed event');
      continue;
    }
    const id = str(ev.id);
    const title = str(ev.title, 300);
    if (!id || !title) {
      skips.add('missing id or title');
      continue;
    }
    // Use the most recent observation that has valid geometry.
    const obs = asArray(ev.geometry)
      .filter(isRecord)
      .map((g) => ({ g, t: toIso(g.date) }))
      .sort((a, b) => (Date.parse(b.t ?? '') || 0) - (Date.parse(a.t ?? '') || 0));
    let geometry: Geometry | null = null;
    let latest: { g: Record<string, unknown>; t: string | null } | null = null;
    for (const o of obs) {
      const parsed = parseGeometry({ type: o.g.type, coordinates: o.g.coordinates });
      if (parsed) {
        geometry = parsed;
        latest = o;
        break;
      }
    }
    if (!geometry || !latest) {
      skips.add('no valid geometry');
      continue;
    }
    const closed = toIso(ev.closed);
    const sources = asArray(ev.sources)
      .filter(isRecord)
      .map((s) => ({ id: str(s.id) ?? '', url: httpUrlOrNull(s.url) ?? '' }))
      .filter((s) => s.url !== '');
    const meta: NaturalEventMeta = {
      eventCategories: asArray(ev.categories)
        .filter(isRecord)
        .map((c) => ({ id: str(c.id) ?? '', title: str(c.title) ?? '' }))
        .filter((c) => c.id !== ''),
      status: closed ? 'closed' : 'open',
      closedAt: closed,
      magnitudeValue: num(latest.g.magnitudeValue),
      magnitudeUnit: str(latest.g.magnitudeUnit),
      sources,
      observationCount: obs.length,
      eonetUrl: httpUrlOrNull(ev.link),
    };
    const description = str(ev.description, 2000);
    records.push(
      makeRecord(EONET_DEF, fetchedAt, {
        nativeId: id,
        title,
        summary: description ? truncate(description, 500) : null,
        geometry,
        locationBasis: 'reported',
        observedAt: latest.t,
        sourceUrl: sources[0]?.url ?? httpUrlOrNull(ev.link),
        meta,
        original: pickFields(ev, ['id', 'title', 'link', 'closed', 'categories', 'sources']),
        transformations: ['Position and time are those of the most recent EONET observation that carries valid coordinates.'],
      }),
    );
  }
  return { records, skips };
}

export function createEonetConnector(): Connector {
  return {
    def: EONET_DEF,
    bboxMode: 'none',
    params: EONET_PARAMS,
    async fetch(ctx, q) {
      const status = q.params['status'] ?? 'open';
      const days = q.params['days'];
      // Fixed upstream limit: the cache key does not include the caller's limit, so every caller shares one response.
      const url = `${EONET_DEF.baseUrl}?status=${status}&limit=500${days ? `&days=${days}` : ''}`;
      const res = await httpRequest(url, providerHttp(ctx, EONET_DEF, { maxBytes: 12 * 1024 * 1024, timeoutMs: 20_000 }));
      const { records, skips } = normalizeEonet(res.json(), iso(ctx));
      const note = skips.summary();
      return { records, providerTimestamp: null, skipped: skips.total, notes: note ? [note] : [] };
    },
  };
}
