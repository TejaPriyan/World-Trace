import type { Connector, ParamDef } from '../../core/connector.ts';
import type { EconomyMeta } from '../../core/meta.ts';
import type { SourceDefinition } from '../../core/registry.ts';
import type { WtRecord } from '../../core/types.ts';
import { isCalendarDate } from '../../core/calendar.ts';
import { ConnectorError } from '../../core/errors.ts';
import { asArray, isRecord, num, str } from '../../core/guards.ts';
import { httpRequest } from '../../core/http.ts';
import { csvOneOf } from '../../core/params.ts';
import { makeRecord } from '../../core/record.ts';
import { iso, providerHttp } from '../_http.ts';

export const WORLDBANK_BASE = 'https://api.worldbank.org/v2';

/** A short, curated list of widely used indicators. The ids are World Bank indicator codes. */
export const WORLDBANK_INDICATORS: Readonly<Record<string, string>> = {
  'NY.GDP.MKTP.CD': 'GDP (current US$)',
  'NY.GDP.MKTP.KD.ZG': 'GDP growth (annual %)',
  'NY.GDP.PCAP.CD': 'GDP per capita (current US$)',
  'FP.CPI.TOTL.ZG': 'Inflation, consumer prices (annual %)',
  'SP.POP.TOTL': 'Population, total',
  'SL.UEM.TOTL.ZS': 'Unemployment (% of labour force, modelled ILO estimate)',
};

export const WORLDBANK_DEF: SourceDefinition = {
  id: 'worldbank',
  name: 'World Bank Open Data (country indicators)',
  category: 'economy',
  baseUrl: `${WORLDBANK_BASE}/`,
  documentationUrl: 'https://datahelpdesk.worldbank.org/knowledgebase/articles/889392-about-the-indicators-api-documentation',
  authType: 'none',
  requiredEnvVars: [],
  dataMode: 'periodic',
  coverage: 'Countries and aggregates. Most indicators are annual and published months after the year they describe, so the newest value is usually from last year or earlier.',
  expectedUpdateInterval: 'Annual indicators; the source dataset carries its own "last updated" date',
  licence: 'World Bank Open Data terms (CC BY 4.0, recalled and not read this session)',
  attribution: 'Economic indicators: World Bank Open Data',
  commercialUse: 'unknown',
  enabled: true,
  trust: 'provider_reported',
  freshness: null,
  ttlSec: 6 * 3600,
  staleIfErrorSec: 7 * 86400,
  minIntervalMs: 200,
  verification: {
    level: 'sample-seen',
    checkedOn: '2026-11-02',
    detail:
      'A response for /country/IND/indicator/NY.GDP.MKTP.CD?format=json&per_page=3 was seen through WebFetch (which can serve a cached copy): a two-element array, [paging metadata with page, pages, per_page, total, sourceid, lastupdated] and then data objects with indicator{id,value}, country{id,value}, countryiso3code, date, value, unit, obs_status, decimal. The error-body shape handled here (a message array with id 120 for an invalid value) is from memory. Nothing has been requested from this build environment.',
  },
  notes: [
    'Each record is one country and one indicator: the newest year with a published value. The year is shown, because these are annual statistics, not live figures.',
    'These are statistics, so the records have no location and no observation time; the period they describe is in the record.',
  ],
};

export const WORLDBANK_PARAMS: readonly ParamDef[] = [
  {
    name: 'country',
    description: 'ISO 3166 alpha-2 or alpha-3 country code, or a World Bank aggregate code such as WLD',
    example: 'IN',
    validate: (raw) => (/^[A-Za-z]{2,3}$/.test(raw.trim()) ? raw.trim().toUpperCase() : null),
  },
  { name: 'indicators', description: `comma-separated list of ${Object.keys(WORLDBANK_INDICATORS).join(', ')}`, example: 'NY.GDP.MKTP.CD,SP.POP.TOTL', validate: csvOneOf(Object.keys(WORLDBANK_INDICATORS), 10) },
];

function humanValue(v: number, name: string | null): string {
  if (name?.includes('%')) return `${Math.round(v * 100) / 100}%`;
  const abs = Math.abs(v);
  const fmt = (n: number, unit: string): string => `${Math.round(n * 100) / 100} ${unit}`;
  if (abs >= 1e12) return fmt(v / 1e12, 'trillion');
  if (abs >= 1e9) return fmt(v / 1e9, 'billion');
  if (abs >= 1e6) return fmt(v / 1e6, 'million');
  return String(Math.round(v * 100) / 100);
}

/** Pick the newest published value from one indicator response. Throws on the World Bank's error body shape. */
export function normalizeWorldBank(json: unknown, countryParam: string, indicatorId: string, fetchedAt: string): WtRecord<EconomyMeta> | null {
  if (!Array.isArray(json)) throw new ConnectorError('bad_response', 'The World Bank response was not an array.', { sourceId: WORLDBANK_DEF.id });
  const head = json[0];
  if (isRecord(head) && Array.isArray(head.message)) {
    const first = head.message[0];
    const id = isRecord(first) ? str(first.id, 10) : null;
    throw new ConnectorError(
      id === '120' || id === '175' ? 'invalid_request' : 'bad_response',
      `The World Bank did not accept the request for ${countryParam} / ${indicatorId}.`,
      { sourceId: WORLDBANK_DEF.id, hint: 'Check the country code (ISO alpha-2 or alpha-3) and indicator id.' },
    );
  }
  if (!isRecord(head) || !Array.isArray(json[1])) {
    // The documented shape for "no data" is a metadata element followed by null.
    if (isRecord(head) && json[1] === null) return null;
    throw new ConnectorError('bad_response', 'The World Bank response did not have the expected two elements.', { sourceId: WORLDBANK_DEF.id });
  }
  const datasetUpdated = str(head.lastupdated, 20);
  // Newest first: take the first row that actually has a value.
  for (const row of asArray(json[1])) {
    if (!isRecord(row)) continue;
    const value = num(row.value);
    const period = str(row.date, 12);
    if (value === null || period === null) continue;
    const country = isRecord(row.country) ? row.country : {};
    const indicator = isRecord(row.indicator) ? row.indicator : {};
    const countryId = str(country.id, 10) ?? countryParam;
    const indicatorName = str(indicator.value, 200) ?? WORLDBANK_INDICATORS[indicatorId] ?? null;
    const countryName = str(country.value, 120);
    const meta: EconomyMeta = {
      countryId,
      countryName,
      iso3: str(row.countryiso3code, 3),
      indicatorId,
      indicatorName,
      period,
      value,
      unit: str(row.unit, 40),
      datasetUpdated,
    };
    return makeRecord<EconomyMeta>(WORLDBANK_DEF, fetchedAt, {
      nativeId: `${countryId}:${indicatorId}`,
      title: `${countryName ?? countryId} · ${indicatorName ?? indicatorId}`,
      summary: `${humanValue(value, indicatorName)} (${period})`,
      publishedAt: datasetUpdated && isCalendarDate(datasetUpdated) ? `${datasetUpdated}T00:00:00.000Z` : null,
      sourceUrl: `https://data.worldbank.org/indicator/${encodeURIComponent(indicatorId)}?locations=${encodeURIComponent(meta.iso3 ?? countryId)}`,
      meta,
      transformations: [`The newest year with a published value is shown (${period}). It describes that year, not today.`, 'The dataset "last updated" date is the World Bank\'s, shown as the publication time at 00:00 UTC.'],
    });
  }
  return null;
}

export function createWorldBankConnector(): Connector {
  return {
    def: WORLDBANK_DEF,
    bboxMode: 'none',
    params: WORLDBANK_PARAMS,
    async fetch(ctx, q) {
      const country = q.params.country ?? 'WLD';
      const wanted = (q.params.indicators ?? Object.keys(WORLDBANK_INDICATORS).join(',')).split(',');
      const fetchedAt = iso(ctx);
      const settled = await Promise.allSettled(
        wanted.map(async (id) => {
          const res = await httpRequest(
            `${WORLDBANK_BASE}/country/${encodeURIComponent(country)}/indicator/${encodeURIComponent(id)}?format=json&per_page=8`,
            providerHttp(ctx, WORLDBANK_DEF, { timeoutMs: 15_000, ...(q.signal ? { signal: q.signal } : {}) }),
          );
          return normalizeWorldBank(res.json(), country, id, fetchedAt);
        }),
      );
      const records: WtRecord[] = [];
      const failures: ConnectorError[] = [];
      const noValue: string[] = [];
      settled.forEach((s, i) => {
        if (s.status === 'fulfilled') {
          if (s.value) records.push(s.value);
          else noValue.push(wanted[i] ?? '');
        } else failures.push(s.reason instanceof ConnectorError ? s.reason : new ConnectorError('unavailable', 'A World Bank request failed.', { sourceId: WORLDBANK_DEF.id }));
      });
      if (records.length === 0 && failures.length > 0) throw failures[0] as ConnectorError;
      const notes = ['These are annual statistics: each value is the newest year the World Bank has published, not a live figure.'];
      if (failures.length > 0) notes.push(`${failures.length} of ${wanted.length} indicator requests failed (${[...new Set(failures.map((f) => f.kind))].join(', ')}).`);
      if (noValue.length > 0) notes.push(`No published value was found for: ${noValue.join(', ')}.`);
      return {
        records,
        providerTimestamp: null,
        skipped: noValue.length,
        notes,
        ...(records.length === 0 ? { emptyReason: 'no_results' as const, message: `The World Bank has no published values for ${country} for the requested indicators.` } : {}),
      };
    },
  };
}
