import type { Connector } from '../../core/connector.ts';
import type { OutbreakMeta } from '../../core/meta.ts';
import type { SourceDefinition } from '../../core/registry.ts';
import type { WtRecord } from '../../core/types.ts';
import { ConnectorError } from '../../core/errors.ts';
import { toIso } from '../../core/freshness.ts';
import { asArray, isRecord, pickFields, str, stripHtml, truncate } from '../../core/guards.ts';
import { httpRequest } from '../../core/http.ts';
import { SkipCounter, makeRecord } from '../../core/record.ts';
import { iso, providerHttp } from '../_http.ts';

export const WHO_DON_URL = 'https://www.who.int/api/news/diseaseoutbreaknews';
const ITEM_BASE = 'https://www.who.int/emergencies/disease-outbreak-news/item';

export const WHO_DON_DEF: SourceDefinition = {
  id: 'who-don',
  name: 'WHO Disease Outbreak News',
  category: 'outbreak',
  baseUrl: WHO_DON_URL,
  documentationUrl: 'https://www.who.int/emergencies/disease-outbreak-news',
  authType: 'none',
  requiredEnvVars: [],
  dataMode: 'periodic',
  coverage: 'Global. WHO publishes a few reports a month about events it has verified or is following; most countries have none at any time.',
  expectedUpdateInterval: 'Irregular, a few reports a month',
  licence: 'WHO website terms (not re-read this session)',
  attribution: 'Disease Outbreak News: World Health Organization',
  commercialUse: 'unknown',
  enabled: true,
  trust: 'provider_reported',
  freshness: { basis: 'feed', policy: { liveWithinSec: 7 * 86400, staleAfterSec: 30 * 86400, expireAfterSec: 365 * 86400 } },
  ttlSec: 3600,
  staleIfErrorSec: 86400,
  minIntervalMs: 5000,
  verification: {
    level: 'sample-seen',
    checkedOn: '2026-11-02',
    detail:
      'The API response was seen through WebFetch (which can serve a cached copy, so liveness is not proven): an OData object with a "value" array whose items carry Id, Title, OverrideTitle, UseOverrideTitle, PublicationDateAndTime, PublicationDate, LastModified, DonId, UrlName, ItemDefaultUrl, Summary and long HTML sections. Nothing has been requested from this build environment.',
  },
  notes: [
    'A report is a WHO statement about an event. It is not a live case count and it has no coordinates; the affected country is named only in the title and text, and WORLDTRACE does not guess a position from it.',
    'The report link is built from ItemDefaultUrl and the standard Disease Outbreak News path; the API did not return a full URL.',
  ],
};

const MAX_ITEMS = 25;

export function normalizeWhoDon(
  json: unknown,
  fetchedAt: string,
  q: string | null = null,
): { records: WtRecord<OutbreakMeta>[]; providerTimestamp: string | null; skips: SkipCounter } {
  if (!isRecord(json) || !Array.isArray(json.value)) {
    throw new ConnectorError('bad_response', 'The WHO response did not contain a "value" array.', { sourceId: WHO_DON_DEF.id });
  }
  const skips = new SkipCounter();
  const seen = new Set<string>();
  const text = q?.toLowerCase() ?? null;
  const records: WtRecord<OutbreakMeta>[] = [];
  let newestModified: string | null = null;
  for (const item of asArray(json.value)) {
    if (!isRecord(item)) {
      skips.add('malformed item');
      continue;
    }
    const id = str(item.Id, 80) ?? str(item.DonId, 40);
    const title = str(item.Title, 300) ?? str(item.OverrideTitle, 300);
    if (!id || !title) {
      skips.add('missing id or title');
      continue;
    }
    if (seen.has(id)) {
      skips.add('duplicate id');
      continue;
    }
    seen.add(id);
    const lastModified = toIso(item.LastModified);
    if (lastModified && (newestModified === null || lastModified > newestModified)) newestModified = lastModified;
    const summaryRaw = str(item.Summary, 4000);
    const summary = summaryRaw ? truncate(stripHtml(summaryRaw), 600) : null;
    if (text && !`${title} ${summary ?? ''}`.toLowerCase().includes(text)) continue;
    const itemPath = str(item.ItemDefaultUrl, 300);
    const urlName = str(item.UrlName, 200);
    const link = itemPath?.startsWith('/') && !itemPath.includes('..') ? `${ITEM_BASE}${itemPath}` : null;
    const transformations = ['No coordinates: WHO does not give a location for these reports, and none is inferred from the title.'];
    if (link) transformations.push('The link was built from ItemDefaultUrl and the standard Disease Outbreak News path.');
    records.push(
      makeRecord<OutbreakMeta>(WHO_DON_DEF, fetchedAt, {
        nativeId: id,
        title,
        summary,
        publishedAt: toIso(item.PublicationDateAndTime) ?? toIso(item.PublicationDate),
        sourceUrl: link,
        meta: { donId: str(item.DonId, 40), urlName, lastModified },
        original: pickFields(item, ['Id', 'DonId', 'Title', 'OverrideTitle', 'UseOverrideTitle', 'PublicationDateAndTime', 'PublicationDate', 'LastModified', 'UrlName', 'ItemDefaultUrl']),
        transformations,
      }),
    );
  }
  records.sort((a, b) => (b.publishedAt ?? '').localeCompare(a.publishedAt ?? ''));
  return { records, providerTimestamp: newestModified, skips };
}

export function createWhoDonConnector(): Connector {
  return {
    def: WHO_DON_DEF,
    bboxMode: 'none',
    searchable: true,
    async fetch(ctx, q) {
      const url = `${WHO_DON_URL}?$top=${MAX_ITEMS}&$orderby=PublicationDateAndTime%20desc`;
      const res = await httpRequest(url, providerHttp(ctx, WHO_DON_DEF, { timeoutMs: 20_000, maxBytes: 12 * 1024 * 1024, ...(q.signal ? { signal: q.signal } : {}) }));
      const out = normalizeWhoDon(res.json(), iso(ctx), q.q);
      return {
        records: out.records,
        providerTimestamp: out.providerTimestamp,
        skipped: out.skips.total,
        notes: ['WHO reports are statements about events, not live case counts, and have no location. The newest ' + MAX_ITEMS + ' reports are requested.'],
        ...(out.records.length === 0 ? { emptyReason: 'no_results' as const, message: 'No recent WHO Disease Outbreak News reports matched.' } : {}),
      };
    },
  };
}
