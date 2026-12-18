import type { Connector, ParamDef } from '../../core/connector.ts';
import type { NewsMeta } from '../../core/meta.ts';
import type { SourceDefinition } from '../../core/registry.ts';
import type { WtRecord } from '../../core/types.ts';
import { toIso } from '../../core/freshness.ts';
import { shortHash } from '../../core/hash.ts';
import { asArray, httpUrlOrNull, isRecord, pickFields, str } from '../../core/guards.ts';
import { httpRequest } from '../../core/http.ts';
import { SkipCounter, makeRecord } from '../../core/record.ts';
import { iso, providerHttp } from '../_http.ts';

export const GDELT_DEF: SourceDefinition = {
  id: 'gdelt-doc',
  name: 'GDELT DOC 2.0 (news discovery)',
  category: 'news',
  baseUrl: 'https://api.gdeltproject.org/api/v2/doc/doc',
  documentationUrl: 'https://blog.gdeltproject.org/gdelt-doc-2-0-api-debuts/',
  authType: 'none',
  requiredEnvVars: [],
  dataMode: 'near_realtime',
  coverage: 'Global online news (machine-translated and multilingual); not a verified-incident feed',
  expectedUpdateInterval: 'Index updates roughly every 15 minutes',
  licence: 'GDELT data is free to use with citation; article text/images remain the property of their publishers',
  attribution: 'News discovery: The GDELT Project (gdeltproject.org). Articles belong to their publishers.',
  commercialUse: 'yes',
  commercialNote: 'GDELT states its datasets are free for any use with citation; confirm on https://www.gdeltproject.org/about.html',
  enabled: true,
  trust: 'news_reported',
  freshness: { basis: 'feed', policy: { liveWithinSec: 3600, staleAfterSec: 6 * 3600, expireAfterSec: 24 * 3600 } },
  ttlSec: 300,
  staleIfErrorSec: 3600,
  minIntervalMs: 6000,
  verification: {
    level: 'unverified',
    checkedOn: '2026-10-29',
    detail:
      'Implemented from the documented DOC 2.0 artlist JSON schema; the rate limit (about one request per 5 s) is from prior knowledge, not re-read in this build. Field report (second-hand, 2026-11-23, from the operator who ran this project on Windows with Node v24.22.1 and `npm run probe`; not repeated in the build environment): requests to api.gdeltproject.org were answered with HTTP 429 and, at other times, failed to connect (UND_ERR_CONNECT_TIMEOUT after about 21 s), so the news layer reported the source as down. In response the connector makes ONE attempt per request, waits at least a minute after an HTTP 429 (longer if the provider says so), and keeps its own requests at least 6 s apart; the extra second over the remembered limit is a margin, not a documented figure. On 2026-12-03 the probe is reported to have failed once more, with HTTP 429 and no connection timeout; why that request was refused was not established. The connector answers a 429 with the wait above. A probe of this source alone (`npm run probe -- --only=gdelt-doc --no-write`, run some days later) was refused with HTTP 429 again on 2026-12-05, after 12.4 s, so GDELT has refused in three reported probe runs (2026-11-23, 2026-12-03, 2026-12-05) and the refusal may not depend on the request rate. The same day the operator sent this request by hand with plain curl and then, 1 min 41 s later, with this connector User-Agent: both were answered HTTP 429 with the text "Please limit requests to one every 5 seconds..." after about 13 to 14 s, so neither the User-Agent nor anything else this connector adds is the cause. A trivial one-article query, sent by hand more than five minutes after the previous request, got the same HTTP 429 with the same text after about 11 s, so the weight of this connector query is not the cause either. About ten hours later (2026-12-05, 16:15 UTC) a probe of this source alone got no answer at all: the connection could not be opened within 10.7 s (UND_ERR_CONNECT_TIMEOUT). One request for that trivial query from a different network (the build assistant web-fetch tool, a few minutes earlier, not repeated, answer not kept) was answered with JSON that contained an article. Taken together this points to the operator address or network path, not to GDELT being down everywhere, but that is an inference from one request, not a test; the cause has not been established. Whether the source answers from another network has not been tested (docs/TESTING.md, "What to run next", item 5).',
  },
  notes: [
    'Articles carry no incident location. `publisherCountry` is where the PUBLISHER is, not where the event happened, so news is never plotted from it.',
    'GDELT "seendate" (first crawled) is used as the publication time because the true publication time is not supplied.',
    'GDELT sometimes answers an invalid query with a plain-text/HTML body and HTTP 200; that is reported as a bad response.',
    'GDELT is a shared public service and has been reported (by the operator) to answer HTTP 429 and to time out. When that happens the news layer keeps showing the last good headlines for up to an hour, says how old they are, and tries again later; it does not retry in a loop.',
  ],
};

const DEFAULT_QUERY = '(earthquake OR flood OR wildfire OR cyclone OR volcano OR tsunami OR explosion) sourcelang:english';

export const GDELT_PARAMS: readonly ParamDef[] = [
  {
    name: 'timespan',
    description: 'look-back such as 15min, 1h, 24h, 7d, 2w',
    example: '24h',
    validate: (raw) => (/^\d{1,3}(min|h|d|w|m)$/i.test(raw) ? raw.toLowerCase() : null),
  },
];

function titleKey(t: string): string {
  return t
    .toLowerCase()
    .replace(/\s+[-|–—]\s+[^-|–—]{2,40}$/, '')
    .replace(/[^\p{L}\p{N}\s]/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 90);
}

/** Fold syndicated copies of the same headline into one record (earliest wins). This is not verification. */
export function dedupeNews(records: readonly WtRecord<NewsMeta>[]): WtRecord<NewsMeta>[] {
  const groups = new Map<string, { rep: WtRecord<NewsMeta>; domains: Set<string>; count: number }>();
  const out: Array<{ rep: WtRecord<NewsMeta>; domains: Set<string>; count: number } | WtRecord<NewsMeta>> = [];
  for (const r of records) {
    const key = titleKey(r.title);
    if (key.length < 15) {
      out.push(r);
      continue;
    }
    const g = groups.get(key);
    if (!g) {
      const entry = { rep: r, domains: new Set<string>(), count: 1 };
      groups.set(key, entry);
      out.push(entry);
      continue;
    }
    g.count += 1;
    if (r.meta.domain && r.meta.domain !== g.rep.meta.domain) g.domains.add(r.meta.domain);
    if ((r.publishedAt ?? '') !== '' && (r.publishedAt ?? '') < (g.rep.publishedAt ?? '9')) {
      if (g.rep.meta.domain && g.rep.meta.domain !== r.meta.domain) g.domains.add(g.rep.meta.domain);
      g.rep = r;
    }
  }
  return out.map((e) => {
    if (!('rep' in e)) return e;
    const domains = [...e.domains].filter((d) => d !== e.rep.meta.domain).slice(0, 8);
    return { ...e.rep, meta: { ...e.rep.meta, duplicates: e.count - 1, alsoReportedBy: domains } };
  });
}

export function normalizeGdelt(json: unknown, fetchedAt: string, query: string): { records: WtRecord<NewsMeta>[]; skips: SkipCounter } {
  const skips = new SkipCounter();
  const raw: WtRecord<NewsMeta>[] = [];
  for (const a of asArray(isRecord(json) ? json.articles : null)) {
    if (!isRecord(a)) {
      skips.add('malformed article');
      continue;
    }
    const url = httpUrlOrNull(a.url);
    const title = str(a.title, 300);
    if (!url || !title) {
      skips.add('missing url or title');
      continue;
    }
    raw.push(
      makeRecord(GDELT_DEF, fetchedAt, {
        nativeId: shortHash(url),
        title,
        publishedAt: toIso(a.seendate),
        sourceUrl: url,
        locationBasis: 'none',
        meta: {
          domain: str(a.domain, 200),
          language: str(a.language, 60),
          publisherCountry: str(a.sourcecountry, 80),
          imageUrl: httpUrlOrNull(a.socialimage),
          duplicates: 0,
          alsoReportedBy: [],
          query,
        },
        original: pickFields(a, ['url', 'title', 'seendate', 'domain', 'language', 'sourcecountry']),
        transformations: ['GDELT "seendate" (first crawled) is used as publishedAt; the true publication time is not supplied.'],
      }),
    );
  }
  return { records: dedupeNews(raw), skips };
}

export function createGdeltConnector(): Connector {
  return {
    def: GDELT_DEF,
    bboxMode: 'none',
    searchable: true,
    params: GDELT_PARAMS,
    cacheKey: (q) => `${q.q ?? ''}|${q.params['timespan'] ?? '24h'}|${Math.min(250, q.limit)}`,
    async fetch(ctx, q) {
      const query = q.q && q.q.length >= 3 ? q.q : DEFAULT_QUERY;
      const url =
        `${GDELT_DEF.baseUrl}?query=${encodeURIComponent(query)}&mode=artlist&format=json&sort=datedesc` +
        `&maxrecords=${Math.min(250, Math.max(10, q.limit))}&timespan=${q.params['timespan'] ?? '24h'}`;
      // One attempt. GDELT is rate limited (about one request in five seconds) and sometimes slow to connect: asking
      // twice inside a few seconds would be the very thing it limits. A 429 without a Retry-After means a minute.
      const res = await httpRequest(url, providerHttp(ctx, GDELT_DEF, { timeoutMs: 20_000, maxBytes: 6 * 1024 * 1024, retries: 0, defaultRetryAfterSec: 60 }));
      const json = res.text.trim() === '' ? {} : res.json();
      const { records, skips } = normalizeGdelt(json, iso(ctx), query);
      const note = skips.summary();
      return { records, providerTimestamp: null, skipped: skips.total, notes: note ? [note] : [] };
    },
  };
}
