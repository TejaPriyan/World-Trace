import type { Connector, ParamDef } from '../../core/connector.ts';
import type { WarningMeta } from '../../core/meta.ts';
import type { SourceDefinition } from '../../core/registry.ts';
import type { WtRecord } from '../../core/types.ts';
import { ConnectorError } from '../../core/errors.ts';
import { toIso } from '../../core/freshness.ts';
import { parseGeometry } from '../../core/geometry.ts';
import { httpUrlOrNull, isRecord, pickFields, str, stripHtml, truncate } from '../../core/guards.ts';
import { httpRequest } from '../../core/http.ts';
import { csvOneOf } from '../../core/params.ts';
import { SkipCounter, makeRecord } from '../../core/record.ts';
import { iso, providerHttp } from '../_http.ts';

export const NWS_DEF: SourceDefinition = {
  id: 'nws-alerts',
  name: 'US National Weather Service alerts',
  category: 'warning',
  baseUrl: 'https://api.weather.gov/alerts/active',
  documentationUrl: 'https://www.weather.gov/documentation/services-web-api',
  authType: 'none',
  requiredEnvVars: [],
  optionalEnvVars: ['WORLDTRACE_USER_AGENT'],
  dataMode: 'near_realtime',
  coverage: 'United States and territories only',
  expectedUpdateInterval: 'Alerts are issued continuously by NWS offices; the active list changes within minutes',
  licence: 'US Government work (public domain)',
  attribution: 'Weather alerts: US National Weather Service',
  commercialUse: 'yes',
  enabled: true,
  trust: 'provider_reported',
  freshness: { basis: 'feed', policy: { liveWithinSec: 10 * 60, staleAfterSec: 3600, expireAfterSec: 6 * 3600 } },
  ttlSec: 120,
  staleIfErrorSec: 1800,
  minIntervalMs: 2000,
  verification: {
    level: 'unverified',
    checkedOn: '2026-10-29',
    detail: 'Implemented from the documented api.weather.gov alerts GeoJSON schema; not yet confirmed in this build.',
  },
  notes: [
    'NWS requires an identifying User-Agent: set WORLDTRACE_USER_AGENT to include a contact URL or e-mail.',
    'Many alerts are zone-based and carry no polygon; they are listed but cannot be drawn on the map.',
  ],
};

const SEVERITIES = ['Extreme', 'Severe', 'Moderate', 'Minor', 'Unknown'] as const;

export const NWS_PARAMS: readonly ParamDef[] = [
  { name: 'severity', description: 'comma-separated: Extreme, Severe, Moderate, Minor, Unknown', example: 'Severe,Extreme', validate: csvOneOf(SEVERITIES) },
  {
    name: 'area',
    description: 'two-letter US state/territory code',
    example: 'TX',
    validate: (raw) => (/^[A-Za-z]{2}$/.test(raw) ? raw.toUpperCase() : null),
  },
];

export function normalizeNws(json: unknown, fetchedAt: string): { records: WtRecord<WarningMeta>[]; providerTimestamp: string | null; skips: SkipCounter } {
  if (!isRecord(json) || !Array.isArray(json.features)) {
    throw new ConnectorError('bad_response', 'NWS response did not contain a features array.', { sourceId: NWS_DEF.id });
  }
  const skips = new SkipCounter();
  const records: WtRecord<WarningMeta>[] = [];
  for (const f of json.features as unknown[]) {
    if (!isRecord(f) || !isRecord(f.properties)) {
      skips.add('malformed feature');
      continue;
    }
    const p = f.properties;
    const id = str(p.id) ?? str(f.id);
    if (!id) {
      skips.add('missing id');
      continue;
    }
    const event = str(p.event);
    const areaDesc = str(p.areaDesc, 600);
    const geometry = parseGeometry(f.geometry);
    const description = str(p.description, 6000);
    const meta: WarningMeta = {
      issuer: 'US National Weather Service',
      event,
      severity: str(p.severity),
      urgency: str(p.urgency),
      certainty: str(p.certainty),
      status: str(p.status),
      messageType: str(p.messageType),
      areaDesc,
      effective: toIso(p.effective),
      onset: toIso(p.onset),
      expires: toIso(p.expires),
      ends: toIso(p.ends),
      senderName: str(p.senderName),
      instruction: str(p.instruction, 800),
      response: str(p.response),
      hasGeometry: geometry !== null,
    };
    records.push(
      makeRecord(NWS_DEF, fetchedAt, {
        nativeId: id,
        title: str(p.headline, 300) ?? `${event ?? 'Alert'}${areaDesc ? ` — ${truncate(areaDesc, 120)}` : ''}`,
        summary: description ? truncate(stripHtml(description), 600) : null,
        geometry,
        locationBasis: geometry ? 'reported' : 'none',
        observedAt: meta.onset ?? meta.effective ?? toIso(p.sent),
        publishedAt: toIso(p.sent),
        sourceUrl: httpUrlOrNull(f.id) ?? httpUrlOrNull(p.id),
        meta,
        original: pickFields(p, ['id', 'event', 'severity', 'urgency', 'certainty', 'status', 'messageType', 'sent', 'effective', 'onset', 'expires', 'ends', 'areaDesc', 'senderName', 'headline']),
        transformations: [
          'Alert text is shown as plain text (HTML removed, truncated).',
          geometry ? 'Polygon geometry supplied by NWS.' : 'No polygon supplied: the alert is zone-based and is not placed on the map.',
        ],
      }),
    );
  }
  const providerTimestamp = toIso(json.updated);
  return { records, providerTimestamp, skips };
}

export function createNwsConnector(): Connector {
  return {
    def: NWS_DEF,
    bboxMode: 'none',
    params: NWS_PARAMS,
    async fetch(ctx, q) {
      const severity = q.params['severity'] ?? 'Severe,Extreme';
      const area = q.params['area'];
      const url = `${NWS_DEF.baseUrl}?status=actual&severity=${encodeURIComponent(severity)}${area ? `&area=${area}` : ''}`;
      const res = await httpRequest(
        url,
        providerHttp(ctx, NWS_DEF, { accept: 'application/geo+json', maxBytes: 16 * 1024 * 1024, timeoutMs: 25_000 }),
      );
      const { records, providerTimestamp, skips } = normalizeNws(res.json(), iso(ctx));
      const noGeom = records.filter((r) => r.geometry === null).length;
      const notes: string[] = [];
      const s = skips.summary();
      if (s) notes.push(s);
      if (noGeom > 0) notes.push(`${noGeom} of ${records.length} alert(s) are zone-based and have no map geometry.`);
      return { records, providerTimestamp, skipped: skips.total, notes };
    },
  };
}
