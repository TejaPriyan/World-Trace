import type { Connector } from '../../core/connector.ts';
import type { NewsMeta } from '../../core/meta.ts';
import type { SourceDefinition } from '../../core/registry.ts';
import type { WtRecord } from '../../core/types.ts';
import { ConnectorError } from '../../core/errors.ts';
import { toIso } from '../../core/freshness.ts';
import { shortHash } from '../../core/hash.ts';
import { httpUrlOrNull, stripHtml, truncate } from '../../core/guards.ts';
import { httpRequest } from '../../core/http.ts';
import { SkipCounter, makeRecord } from '../../core/record.ts';
import { iso, providerHttp } from '../_http.ts';
import { xmlBlocks, xmlTagAttr, xmlTagText } from '../_xml.ts';

export const UN_NEWS_URL = 'https://news.un.org/feed/subscribe/en/news/all/rss.xml';

export const UN_NEWS_DEF: SourceDefinition = {
  id: 'un-news',
  name: 'UN News RSS (world news backup)',
  category: 'news',
  baseUrl: UN_NEWS_URL,
  documentationUrl: 'https://news.un.org/en/rss-feeds',
  authType: 'none',
  requiredEnvVars: [],
  fallbackFor: 'gdelt-doc',
  dataMode: 'near_realtime',
  coverage: 'Global English-language world news dispatches published by United Nations News.',
  expectedUpdateInterval: 'Updated throughout the day as UN News publishes dispatches.',
  licence: 'UN Terms of Use (personal / non-commercial; attribution required)',
  attribution: 'UN News (https://news.un.org)',
  commercialUse: 'no',
  commercialNote: 'United Nations website terms permit personal and non-commercial use with attribution; check UN permissions before commercial redistribution.',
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
      'RSS 2.0 XML feed structure confirmed from news.un.org/feed/subscribe/en/news/all/rss.xml: channel lastBuildDate, item title, link, description, pubDate, guid and enclosure url. Live probe outcomes are recorded separately by npm run probe.',
  },
  notes: [
    'General world-news backup for the news layer: asked automatically when GDELT DOC 2.0 cannot answer or is rate-limited.',
    'Headlines carry no map coordinates and are listed in the panel without invented positions.',
  ],
};

export function normalizeUnNews(
  xml: string,
  fetchedAt: string,
  query: string | null = null,
): { records: WtRecord<NewsMeta>[]; providerTimestamp: string | null; skips: SkipCounter } {
  if (!/<rss[\s>]/i.test(xml) && !/<channel[\s>]/i.test(xml)) {
    throw new ConnectorError('bad_response', 'UN News response was not an RSS XML feed.', { sourceId: UN_NEWS_DEF.id });
  }
  const skips = new SkipCounter();
  const seen = new Set<string>();
  const needle = query?.trim().toLowerCase() ?? null;
  const providerTimestamp = toIso(xmlTagText(xml, 'lastBuildDate')) ?? toIso(xmlTagText(xml, 'pubDate'));
  const records: WtRecord<NewsMeta>[] = [];

  for (const item of xmlBlocks(xml, 'item')) {
    const title = xmlTagText(item, 'title');
    const url = httpUrlOrNull(xmlTagText(item, 'link'));
    if (!title || !url) {
      skips.add('missing title or link');
      continue;
    }
    const id = shortHash(xmlTagText(item, 'guid') ?? url);
    if (seen.has(id)) {
      skips.add('duplicate item');
      continue;
    }
    seen.add(id);
    const descRaw = xmlTagText(item, 'description');
    const summary = descRaw ? truncate(stripHtml(descRaw), 500) : null;
    if (needle && !`${title} ${summary ?? ''}`.toLowerCase().includes(needle)) continue;
    const publishedAt = toIso(xmlTagText(item, 'pubDate'));
    const imageUrl = httpUrlOrNull(xmlTagAttr(item, 'enclosure', 'url'));
    let domain = 'news.un.org';
    try {
      domain = new URL(url).hostname;
    } catch {
      /* default domain */
    }
    records.push(
      makeRecord<NewsMeta>(UN_NEWS_DEF, fetchedAt, {
        nativeId: id,
        title: truncate(title, 300),
        summary,
        geometry: null,
        locationBasis: 'none',
        publishedAt,
        sourceUrl: url,
        meta: {
          domain,
          language: 'English',
          publisherCountry: null,
          imageUrl,
          duplicates: 0,
          alsoReportedBy: [],
          query: query ?? 'un-news-all',
        },
        original: { title, link: url, pubDate: xmlTagText(item, 'pubDate') },
        transformations: ['No coordinates: RSS news items carry no incident geometry and are never placed on the map.'],
      }),
    );
  }
  return { records, providerTimestamp, skips };
}

export function createUnNewsConnector(): Connector {
  return {
    def: UN_NEWS_DEF,
    bboxMode: 'none',
    searchable: true,
    async fetch(ctx, q) {
      const res = await httpRequest(
        UN_NEWS_URL,
        providerHttp(ctx, UN_NEWS_DEF, {
          accept: 'application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.5',
          timeoutMs: 12_000,
          maxBytes: 4 * 1024 * 1024,
          ...(q.signal ? { signal: q.signal } : {}),
        }),
      );
      const { records, providerTimestamp, skips } = normalizeUnNews(res.text, iso(ctx), q.q);
      const note = skips.summary();
      return { records, providerTimestamp, skipped: skips.total, notes: note ? [note] : [] };
    },
  };
}
