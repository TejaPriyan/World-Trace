import type { Connector } from '../../core/connector.ts';
import type { KevMeta } from '../../core/meta.ts';
import type { SourceDefinition } from '../../core/registry.ts';
import type { WtRecord } from '../../core/types.ts';
import { isCalendarDate } from '../../core/calendar.ts';
import { ConnectorError } from '../../core/errors.ts';
import { toIso } from '../../core/freshness.ts';
import { asArray, isRecord, pickFields, str, truncate } from '../../core/guards.ts';
import { httpRequest } from '../../core/http.ts';
import { SkipCounter, makeRecord } from '../../core/record.ts';
import { iso, providerHttp } from '../_http.ts';

export const KEV_PRIMARY_URL = 'https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json';
export const KEV_MIRROR_URL = 'https://raw.githubusercontent.com/cisagov/kev-data/develop/known_exploited_vulnerabilities.json';
/** The catalogue holds well over a thousand entries; the newest ones are served. */
export const KEV_MAX_RECORDS = 400;

export const KEV_DEF: SourceDefinition = {
  id: 'cisa-kev',
  name: 'CISA Known Exploited Vulnerabilities catalogue',
  category: 'cyber',
  baseUrl: 'https://www.cisa.gov/sites/default/files/feeds/',
  documentationUrl: 'https://www.cisa.gov/known-exploited-vulnerabilities-catalog',
  authType: 'none',
  requiredEnvVars: [],
  dataMode: 'periodic',
  coverage: 'Global software and hardware vulnerabilities that CISA has evidence were exploited. It is not a list of current attacks and has no location.',
  expectedUpdateInterval: 'Updated by CISA when entries are added, typically on US weekdays (per the mirror repository README)',
  licence: 'CC0 (per the cisagov/kev-data mirror README)',
  attribution: 'Known Exploited Vulnerabilities catalogue: CISA',
  commercialUse: 'yes',
  enabled: true,
  trust: 'provider_reported',
  freshness: { basis: 'feed', policy: { liveWithinSec: 2 * 86400, staleAfterSec: 14 * 86400, expireAfterSec: 90 * 86400 } },
  ttlSec: 3600,
  staleIfErrorSec: 86400,
  minIntervalMs: 5000,
  verification: {
    level: 'docs-read',
    checkedOn: '2026-11-02',
    detail:
      'The cisagov/kev-data repository page was read: it mirrors the catalogue as known_exploited_vulnerabilities.json and .csv on the develop branch, updates within minutes of cisa.gov, and is licensed CC0. The JSON itself could not be fetched (cisa.gov refused the request), so the field names used here (cveID, vendorProject, product, vulnerabilityName, dateAdded, shortDescription, requiredAction, dueDate, knownRansomwareCampaignUse, notes, cwes; dateReleased and vulnerabilities at the top) are from memory of the published schema. Nothing has been requested from this build environment.',
  },
  notes: [
    'An entry means the vulnerability has been exploited somewhere. It does not say where, by whom, or whether anything in a given place is affected, so these records have no location.',
    'dateAdded is a calendar date; it is shown as 00:00 UTC.',
    'The cisa.gov file is tried first, then the CISA-run GitHub mirror.',
  ],
};

const CVE = /^CVE-\d{4}-\d{4,}$/i;

export function normalizeKev(
  json: unknown,
  fetchedAt: string,
  filter: { q?: string | null; max?: number } = {},
): { records: WtRecord<KevMeta>[]; providerTimestamp: string | null; skips: SkipCounter; total: number; matched: number } {
  if (!isRecord(json) || !Array.isArray(json.vulnerabilities)) {
    throw new ConnectorError('bad_response', 'The KEV response did not contain a "vulnerabilities" array.', { sourceId: KEV_DEF.id });
  }
  const skips = new SkipCounter();
  const text = filter.q?.toLowerCase() ?? null;
  const seen = new Set<string>();
  const parsed: { dateAdded: string | null; make: () => WtRecord<KevMeta>; hay: string }[] = [];
  for (const v of asArray(json.vulnerabilities)) {
    if (!isRecord(v)) {
      skips.add('malformed entry');
      continue;
    }
    const cveId = str(v.cveID, 30)?.toUpperCase() ?? null;
    if (!cveId || !CVE.test(cveId)) {
      skips.add('invalid CVE id');
      continue;
    }
    if (seen.has(cveId)) {
      skips.add('duplicate CVE id');
      continue;
    }
    seen.add(cveId);
    const dateAdded = str(v.dateAdded, 10);
    const validDate = (d: string | null): string | null => (d !== null && isCalendarDate(d) ? d : null);
    const meta: KevMeta = {
      cveId,
      vendorProject: str(v.vendorProject, 200),
      product: str(v.product, 200),
      vulnerabilityName: str(v.vulnerabilityName, 300),
      dateAdded: validDate(dateAdded),
      dueDate: validDate(str(v.dueDate, 10)),
      requiredAction: str(v.requiredAction, 600),
      knownRansomwareCampaignUse: str(v.knownRansomwareCampaignUse, 20),
      notes: str(v.notes, 600),
      cwes: asArray(v.cwes).map((c) => str(c, 20)).filter((c): c is string => c !== null),
    };
    const description = str(v.shortDescription, 2000);
    parsed.push({
      dateAdded: meta.dateAdded,
      hay: [cveId, meta.vendorProject, meta.product, meta.vulnerabilityName].join(' ').toLowerCase(),
      make: () =>
        makeRecord<KevMeta>(KEV_DEF, fetchedAt, {
          nativeId: cveId,
          title: `${cveId}${meta.vulnerabilityName ? ` · ${meta.vulnerabilityName}` : ''}`,
          summary: truncate([meta.vendorProject, meta.product].filter(Boolean).join(' ') + (description ? `: ${description}` : ''), 600) || null,
          publishedAt: meta.dateAdded ? `${meta.dateAdded}T00:00:00.000Z` : null,
          sourceUrl: `https://nvd.nist.gov/vuln/detail/${cveId}`,
          meta,
          original: pickFields(v, ['cveID', 'vendorProject', 'product', 'vulnerabilityName', 'dateAdded', 'dueDate', 'knownRansomwareCampaignUse']),
          transformations: ['dateAdded is a calendar date; it is shown as 00:00 UTC.', 'The link goes to the National Vulnerability Database page for this CVE id.'],
        }),
    });
  }
  const matched = parsed.filter((p) => text === null || p.hay.includes(text));
  matched.sort((a, b) => (b.dateAdded ?? '').localeCompare(a.dateAdded ?? ''));
  const records = matched.slice(0, filter.max ?? KEV_MAX_RECORDS).map((p) => p.make());
  return { records, providerTimestamp: toIso(json.dateReleased), skips, total: parsed.length, matched: matched.length };
}

export function createKevConnector(): Connector {
  return {
    def: KEV_DEF,
    bboxMode: 'none',
    searchable: true,
    async fetch(ctx, q) {
      let firstError: unknown = null;
      for (const url of [KEV_PRIMARY_URL, KEV_MIRROR_URL]) {
        try {
          const res = await httpRequest(url, providerHttp(ctx, KEV_DEF, { timeoutMs: 20_000, retries: 0, maxBytes: 12 * 1024 * 1024, ...(q.signal ? { signal: q.signal } : {}) }));
          const out = normalizeKev(res.json(), iso(ctx), { q: q.q });
          const notes = [
            `Catalogue source: ${new URL(url).host}. ${out.total} entries; ${out.matched === out.total ? 'showing the newest' : `${out.matched} match; showing the newest`} ${out.records.length}.`,
            'A catalogue entry means the flaw has been exploited somewhere; it says nothing about where, by whom, or whether a given system is affected.',
          ];
          if (url !== KEV_PRIMARY_URL) notes.push('cisa.gov could not be used, so the CISA-run GitHub mirror was read instead.');
          return {
            records: out.records,
            providerTimestamp: out.providerTimestamp,
            skipped: out.skips.total,
            notes,
            ...(out.records.length === 0 ? { emptyReason: 'no_results' as const, message: 'No catalogue entries matched.' } : {}),
          };
        } catch (e) {
          firstError ??= e;
        }
      }
      throw firstError instanceof ConnectorError
        ? new ConnectorError(firstError.kind, `${firstError.message} The GitHub mirror failed as well.`, {
            sourceId: KEV_DEF.id,
            ...(firstError.status !== undefined ? { status: firstError.status } : {}),
            ...(firstError.retryAfterSec !== undefined ? { retryAfterSec: firstError.retryAfterSec } : {}),
            docsUrl: KEV_DEF.documentationUrl,
          })
        : new ConnectorError('unavailable', 'The KEV catalogue could not be fetched.', { sourceId: KEV_DEF.id });
    },
  };
}
