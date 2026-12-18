import type { Connector } from '../../core/connector.ts';
import type { WarningMeta } from '../../core/meta.ts';
import type { SourceDefinition } from '../../core/registry.ts';
import type { WtRecord } from '../../core/types.ts';
import { ConnectorError } from '../../core/errors.ts';
import { toIso } from '../../core/freshness.ts';
import { shortHash } from '../../core/hash.ts';
import { isRecord, pickFields, str, truncate } from '../../core/guards.ts';
import { httpRequest } from '../../core/http.ts';
import { SkipCounter, makeRecord } from '../../core/record.ts';
import { iso, providerHttp } from '../_http.ts';

export const NOAA_SWPC_URL = 'https://services.swpc.noaa.gov/products/alerts.json';

export const NOAA_SWPC_DEF: SourceDefinition = {
  id: 'noaa-swpc',
  name: 'NOAA SWPC Space Weather Alerts',
  category: 'warning',
  baseUrl: NOAA_SWPC_URL,
  documentationUrl: 'https://www.swpc.noaa.gov/content/data-access',
  authType: 'none',
  requiredEnvVars: [],
  dataMode: 'near_realtime',
  coverage: 'Global geomagnetic, solar radiation and radio-blackout space weather alerts issued by NOAA/NWS SWPC.',
  expectedUpdateInterval: 'Alerts are published as solar and geomagnetic thresholds are crossed or forecast.',
  licence: 'US Government work (public domain)',
  attribution: 'NOAA/NWS Space Weather Prediction Center',
  commercialUse: 'yes',
  enabled: true,
  trust: 'provider_reported',
  freshness: { basis: 'feed', policy: { liveWithinSec: 6 * 3600, staleAfterSec: 24 * 3600, expireAfterSec: 72 * 3600 } },
  ttlSec: 300,
  staleIfErrorSec: 3600,
  minIntervalMs: 5000,
  verification: {
    level: 'sample-seen',
    checkedOn: '2026-12-18',
    detail:
      'SWPC alerts JSON array shape confirmed from services.swpc.noaa.gov/products/alerts.json: product_id, issue_datetime (UTC without zone designator) and plain-text message with Message Code, Serial Number and WATCH/ALERT/WARNING/SUMMARY lines. Live probe outcomes are recorded separately by npm run probe.',
  },
  notes: [
    'Space weather alerts affect geomagnetic latitudes, satellite operations or HF radio rather than a single point on Earth, so they carry no coordinates and are listed in the panel without invented geometry.',
    'Duplicate revisions sharing a Space Weather Message Code and Serial Number are folded to keep the latest revision.',
  ],
};

function severityFromMessage(message: string): string {
  const m = /\b([GSR])([1-5])\b/.exec(message);
  if (m && m[2]) {
    const level = Number(m[2]);
    if (level >= 4) return 'Extreme';
    if (level === 3) return 'Severe';
    if (level === 2) return 'Moderate';
    return 'Minor';
  }
  if (/^\s*(?:EXTENDED\s+)?ALERT:/im.test(message)) return 'Moderate';
  if (/^\s*(?:EXTENDED\s+)?WARNING:/im.test(message)) return 'Moderate';
  if (/^\s*WATCH:/im.test(message)) return 'Minor';
  return 'Unknown';
}

function parseSwpcMessage(message: string, productId: string): {
  code: string | null;
  serial: string | null;
  event: string;
  headline: string;
  summary: string;
  severity: string;
  urgency: string | null;
  areaDesc: string;
} {
  const normalized = message.replace(/\r\n/g, '\n');
  const code = /^Space Weather Message Code:\s*(.+)$/im.exec(normalized)?.[1]?.trim() ?? null;
  const serial = /^Serial Number:\s*(.+)$/im.exec(normalized)?.[1]?.trim() ?? null;
  const actionMatch = /^(EXTENDED\s+WARNING|WARNING|WATCH|ALERT|SUMMARY|CANCEL[^:]*):\s*(.+)$/im.exec(normalized);
  const kind = actionMatch?.[1]?.trim() ?? null;
  const body = actionMatch?.[2]?.trim() ?? null;
  const event = body ? `${kind}: ${body}` : `Space weather notice (${code ?? productId})`;
  const headline = truncate(event, 200);
  const impacts = /^Potential Impacts:\s*(.+)$/im.exec(normalized)?.[1]?.trim() ?? null;
  const comment = /^Comment:\s*(.+)$/im.exec(normalized)?.[1]?.trim() ?? null;
  const summaryParts = [comment, impacts].filter((x): x is string => Boolean(x));
  const summary = truncate(summaryParts.length > 0 ? summaryParts.join(' ') : normalized.replace(/\s+/g, ' ').trim(), 600);
  const urgency = kind?.toUpperCase().includes('ALERT') ? 'Immediate' : kind?.toUpperCase().includes('WARNING') ? 'Expected' : kind?.toUpperCase().includes('WATCH') ? 'Future' : null;
  const areaDesc = impacts ? truncate(impacts, 300) : 'Global space weather (no surface map geometry)';
  return { code, serial, event, headline, summary, severity: severityFromMessage(normalized), urgency, areaDesc };
}

export function normalizeNoaaSwpc(
  json: unknown,
  fetchedAt: string,
): { records: WtRecord<WarningMeta>[]; providerTimestamp: string | null; skips: SkipCounter } {
  if (!Array.isArray(json)) {
    throw new ConnectorError('bad_response', 'NOAA SWPC response did not contain a JSON array of alerts.', { sourceId: NOAA_SWPC_DEF.id });
  }
  const skips = new SkipCounter();
  const byKey = new Map<string, { issuedAt: string | null; rec: WtRecord<WarningMeta> }>();
  let newestIssue: string | null = null;
  for (const item of json as unknown[]) {
    if (!isRecord(item)) {
      skips.add('malformed alert');
      continue;
    }
    const productId = str(item.product_id, 40);
    const message = str(item.message, 8000);
    if (!productId || !message) {
      skips.add('missing product_id or message');
      continue;
    }
    const issuedAt = toIso(item.issue_datetime, { assumeUtc: true });
    if (issuedAt && (newestIssue === null || issuedAt > newestIssue)) newestIssue = issuedAt;
    const parsed = parseSwpcMessage(message, productId);
    const dedupeKey = parsed.code && parsed.serial ? `${parsed.code}-${parsed.serial}` : `${productId}-${shortHash(`${issuedAt ?? ''}|${message}`)}`;
    const existing = byKey.get(dedupeKey);
    if (existing && (existing.issuedAt ?? '') >= (issuedAt ?? '')) {
      skips.add('superseded revision');
      continue;
    }
    const meta: WarningMeta = {
      issuer: 'NOAA Space Weather Prediction Center',
      event: parsed.event,
      severity: parsed.severity,
      urgency: parsed.urgency,
      certainty: null,
      status: 'Actual',
      messageType: parsed.code,
      areaDesc: parsed.areaDesc,
      effective: issuedAt,
      onset: null,
      expires: null,
      ends: null,
      senderName: 'NOAA/NWS Space Weather Prediction Center',
      instruction: null,
      response: null,
      hasGeometry: false,
    };
    const rec = makeRecord<WarningMeta>(NOAA_SWPC_DEF, fetchedAt, {
      nativeId: dedupeKey,
      title: parsed.headline,
      summary: parsed.summary,
      geometry: null,
      locationBasis: 'none',
      observedAt: issuedAt,
      publishedAt: issuedAt,
      sourceUrl: 'https://www.swpc.noaa.gov/products/alerts-watches-and-warnings',
      meta,
      original: pickFields(item, ['product_id', 'issue_datetime']),
      transformations: [
        'SWPC issue_datetime without a timezone offset was interpreted as UTC (matching the UTC Issue Time inside the bulletin).',
        'No surface coordinates: space weather alerts carry no map geometry and are listed in the panel without invented locations.',
      ],
    });
    byKey.set(dedupeKey, { issuedAt, rec });
  }
  const records = [...byKey.values()].map((x) => x.rec).sort((a, b) => (b.publishedAt ?? '').localeCompare(a.publishedAt ?? ''));
  return { records, providerTimestamp: newestIssue, skips };
}

export function createNoaaSwpcConnector(): Connector {
  return {
    def: NOAA_SWPC_DEF,
    bboxMode: 'none',
    async fetch(ctx, q) {
      const res = await httpRequest(NOAA_SWPC_URL, providerHttp(ctx, NOAA_SWPC_DEF, { timeoutMs: 15_000, maxBytes: 4 * 1024 * 1024, ...(q.signal ? { signal: q.signal } : {}) }));
      const { records, providerTimestamp, skips } = normalizeNoaaSwpc(res.json(), iso(ctx));
      const note = skips.summary();
      return {
        records,
        providerTimestamp,
        skipped: skips.total,
        notes: [
          ...(note ? [note] : []),
          'Space weather alerts carry no surface map coordinates and are listed in the panel.',
        ],
      };
    },
  };
}
