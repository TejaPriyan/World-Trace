import type { Connector } from '../../core/connector.ts';
import type { NewsMeta } from '../../core/meta.ts';
import type { SourceDefinition } from '../../core/registry.ts';
import type { WtRecord } from '../../core/types.ts';
import { ConnectorError } from '../../core/errors.ts';
import { toIso } from '../../core/freshness.ts';
import { asArray, httpUrlOrNull, isRecord, pickFields, str, stripHtml, truncate } from '../../core/guards.ts';
import { httpRequest } from '../../core/http.ts';
import { SkipCounter, makeRecord } from '../../core/record.ts';
import { iso, providerHttp } from '../_http.ts';

export const SPACEFLIGHT_NEWS_URL = 'https://api.spaceflightnewsapi.net/v4/articles/';

export const SPACEFLIGHT_NEWS_DEF: SourceDefinition = {
  id: 'spaceflight-news',
  name: 'Spaceflight News API v4 (secondary news backup)',
  category: 'news',
  baseUrl: SPACEFLIGHT_NEWS_URL,
  documentationUrl: 'https://api.spaceflightnewsapi.net/v4/docs/',
  authType: 'none',
  requiredEnvVars: [],
  fallbackFor: 'gdelt-doc',
  dataMode: 'near_realtime',
  coverage: 'Global spaceflight, launch, satellite and aerospace news aggregated from public publishers.',
  expectedUpdateInterval: 'Continuously updated as aerospace publications release articles.',
  licence: 'Free public API (The Space Devs); linked articles and images remain the property of their publishers',
  attribution: 'Spaceflight News API / The Space Devs. Articles belong to their publishers.',
  commercialUse: 'conditional',
  commercialNote: 'The API index is free to use with attribution; linked article text and images remain subject to each publisher terms.',
  enabled: true,
  trust: 'news_reported',
  freshness: { basis: 'feed', policy: { liveWithinSec: 3600, staleAfterSec: 12 * 3600, expireAfterSec: 48 * 3600 } },
  ttlSec: 300,
  staleIfErrorSec: 3600,
  minIntervalMs: 5000,
  verification: {
    level: 'sample-seen',
    checkedOn: '2026-12-18',
    detail:
      'Spaceflight News API v4 JSON response confirmed from api.spaceflightnewsapi.net/v4/articles/: results[] items with id, title, url, image_url, news_site, summary, published_at, updated_at. Live probe outcomes are recorded separately by npm run probe.',
  },
  notes: [
    'Secondary backup for the news layer (asked automatically only if both GDELT DOC 2.0 and UN News RSS fail, or when requested explicitly by source id).',
    'Scope is spaceflight and aerospace reporting only. Articles carry no map coordinates.',
  ],
};

export function normalizeSpaceflightNews(
  json: unknown,
  fetchedAt: string,
  query: string | null = null,
): { records: WtRecord<NewsMeta>[]; providerTimestamp: string | null; skips: SkipCounter } {
  if (!isRecord(json) || !Array.isArray(json.results)) {
    throw new ConnectorError('bad_response', 'Spaceflight News API response did not contain a "results" array.', { sourceId: SPACEFLIGHT_NEWS_DEF.id });
  }
  const skips = new SkipCounter();
  const seen = new Set<string>();
  const records: WtRecord<NewsMeta>[] = [];
  let newest: string | null = null;
  for (const item of asArray(json.results)) {
    if (!isRecord(item)) {
      skips.add('malformed article');
      continue;
    }
    const id = str(item.id, 40);
    const title = str(item.title, 300);
    const url = httpUrlOrNull(item.url);
    if (!id || !title || !url) {
      skips.add('missing id, title or url');
      continue;
    }
    if (seen.has(id)) {
      skips.add('duplicate id');
      continue;
    }
    seen.add(id);
    const publishedAt = toIso(item.published_at) ?? toIso(item.updated_at);
    if (publishedAt && (newest === null || publishedAt > newest)) newest = publishedAt;
    const rawSummary = str(item.summary, 2000);
    const summary = rawSummary ? truncate(stripHtml(rawSummary), 500) : null;
    const site = str(item.news_site, 120);
    let domain = site;
    if (!domain) {
      try {
        domain = new URL(url).hostname;
      } catch {
        domain = null;
      }
    }
    records.push(
      makeRecord<NewsMeta>(SPACEFLIGHT_NEWS_DEF, fetchedAt, {
        nativeId: id,
        title,
        summary,
        geometry: null,
        locationBasis: 'none',
        publishedAt,
        sourceUrl: url,
        meta: {
          domain,
          language: 'English',
          publisherCountry: null,
          imageUrl: httpUrlOrNull(item.image_url),
          duplicates: 0,
          alsoReportedBy: [],
          query: query ?? 'spaceflight-news',
        },
        original: pickFields(item, ['id', 'title', 'url', 'news_site', 'published_at', 'updated_at', 'featured']),
        transformations: ['No coordinates: news items carry no incident geometry and are never placed on the map.'],
      }),
    );
  }
  return { records, providerTimestamp: newest, skips };
}

export function createSpaceflightNewsConnector(): Connector {
  return {
    def: SPACEFLIGHT_NEWS_DEF,
    bboxMode: 'none',
    searchable: true,
    cacheKey: (q) => `${q.q ?? ''}|${Math.min(50, q.limit)}`,
    async fetch(ctx, q) {
      const sp = new URLSearchParams({ limit: String(Math.min(50, Math.max(10, q.limit))) });
      if (q.q && q.q.trim().length >= 2) sp.set('search', q.q.trim());
      const url = `${SPACEFLIGHT_NEWS_URL}?${sp.toString()}`;
      const res = await httpRequest(url, providerHttp(ctx, SPACEFLIGHT_NEWS_DEF, { timeoutMs: 12_000, maxBytes: 4 * 1024 * 1024, ...(q.signal ? { signal: q.signal } : {}) }));
      const { records, providerTimestamp, skips } = normalizeSpaceflightNews(res.json(), iso(ctx), q.q);
      const note = skips.summary();
      return { records, providerTimestamp, skipped: skips.total, notes: note ? [note] : [] };
    },
  };
}
