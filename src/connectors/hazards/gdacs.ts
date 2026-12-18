import type { Connector, ParamDef } from '../../core/connector.ts';
import type { DisasterAlertMeta } from '../../core/meta.ts';
import type { SourceDefinition } from '../../core/registry.ts';
import type { WtRecord } from '../../core/types.ts';
import { ConnectorError } from '../../core/errors.ts';
import { toIso } from '../../core/freshness.ts';
import { parseGeometry } from '../../core/geometry.ts';
import { bool, httpUrlOrNull, isRecord, num, pickFields, str, stripHtml, truncate } from '../../core/guards.ts';
import { httpRequest } from '../../core/http.ts';
import { csvOneOf } from '../../core/params.ts';
import { SkipCounter, makeRecord } from '../../core/record.ts';
import { iso, providerHttp } from '../_http.ts';

export const GDACS_DEF: SourceDefinition = {
  id: 'gdacs',
  name: 'GDACS (Global Disaster Alert and Coordination System)',
  category: 'warning',
  baseUrl: 'https://www.gdacs.org/gdacsapi/api/Events/geteventlist/events4app',
  documentationUrl: 'https://www.gdacs.org/gdacsapi/swagger/index.html',
  authType: 'none',
  requiredEnvVars: [],
  dataMode: 'near_realtime',
  coverage: 'Global: earthquakes, tropical cyclones, floods, volcanoes, droughts, wildfires',
  expectedUpdateInterval: 'Collections are cached by GDACS and refreshed when new data arrives',
  licence: 'Free to use; acknowledge "Global Disaster Alert and Coordination System, GDACS" (see GDACS terms of use)',
  attribution: 'Global Disaster Alert and Coordination System (GDACS)',
  commercialUse: 'unknown',
  commercialNote: 'GDACS terms of use (PDF linked from the API quickstart) were not read in full; check them before commercial use.',
  enabled: true,
  trust: 'provider_reported',
  freshness: { basis: 'feed', policy: { liveWithinSec: 2 * 3600, staleAfterSec: 12 * 3600, expireAfterSec: 48 * 3600 } },
  ttlSec: 600,
  staleIfErrorSec: 6 * 3600,
  minIntervalMs: 2000,
  verification: {
    level: 'docs-read',
    checkedOn: '2026-10-29',
    detail:
      'GDACS API quickstart (data.gdacs.org, 2025) read: endpoints geteventlist/SEARCH and geteventlist/events4app, GeoJSON, max 100 records per request, attribution text. Property names of an event were NOT listed in that document; they are from prior knowledge and handled defensively.',
  },
  notes: [
    'Alert levels (Green/Orange/Red) are GDACS automatic impact estimates, not official government warnings.',
    'Rate limits are not stated by GDACS; WORLDTRACE caches for 10 minutes.',
  ],
};

export const GDACS_PARAMS: readonly ParamDef[] = [
  { name: 'alertlevel', description: 'comma-separated: Green, Orange, Red', example: 'Orange,Red', validate: csvOneOf(['Green', 'Orange', 'Red']) },
];

const TYPE_NAMES: Record<string, string> = {
  EQ: 'Earthquake', TC: 'Tropical cyclone', FL: 'Flood', VO: 'Volcano', DR: 'Drought', WF: 'Wildfire', TS: 'Tsunami',
};

function nested(v: unknown, key: string): unknown {
  return isRecord(v) ? v[key] : undefined;
}

export function normalizeGdacs(json: unknown, fetchedAt: string): { records: WtRecord<DisasterAlertMeta>[]; skips: SkipCounter } {
  if (!isRecord(json) || !Array.isArray(json.features)) {
    throw new ConnectorError('bad_response', 'GDACS response did not contain a GeoJSON features array.', { sourceId: GDACS_DEF.id });
  }
  const skips = new SkipCounter();
  const records: WtRecord<DisasterAlertMeta>[] = [];
  for (const f of json.features as unknown[]) {
    if (!isRecord(f) || !isRecord(f.properties)) {
      skips.add('malformed feature');
      continue;
    }
    const p = f.properties;
    const type = str(p.eventtype);
    const eventId = str(p.eventid);
    const geometry = parseGeometry(f.geometry);
    if (!type || !eventId) {
      skips.add('missing event type or id');
      continue;
    }
    if (!geometry) {
      skips.add('invalid coordinates');
      continue;
    }
    const sev = isRecord(p.severitydata) ? p.severitydata : null;
    const alert = str(p.alertlevel);
    const meta: DisasterAlertMeta = {
      eventType: type,
      eventTypeName: TYPE_NAMES[type] ?? type,
      alertLevel: alert,
      alertScore: num(p.alertscore),
      country: str(p.country),
      iso3: str(p.iso3),
      fromDate: toIso(p.fromdate, { assumeUtc: true }),
      toDate: toIso(p.todate, { assumeUtc: true }),
      dateModified: toIso(p.datemodified, { assumeUtc: true }),
      isCurrent: bool(p.iscurrent),
      severityValue: sev ? num(sev.severity) : null,
      severityText: sev ? str(sev.severitytext) : null,
      severityUnit: sev ? str(sev.severityunit) : null,
      eventId,
      episodeId: str(p.episodeid),
      reportUrl: httpUrlOrNull(nested(p.url, 'report')),
      detailsUrl: httpUrlOrNull(nested(p.url, 'details')),
    };
    const desc = str(p.description, 1500) ?? str(p.htmldescription, 1500);
    records.push(
      makeRecord(GDACS_DEF, fetchedAt, {
        nativeId: `${type}-${eventId}`,
        title: str(p.name, 300) ?? str(p.eventname, 300) ?? `${meta.eventTypeName}${meta.country ? ` — ${meta.country}` : ''}`,
        summary: desc ? truncate(stripHtml(desc), 500) : null,
        geometry,
        locationBasis: 'reported',
        observedAt: meta.fromDate,
        publishedAt: meta.dateModified,
        sourceUrl: meta.reportUrl ?? `https://www.gdacs.org/report.aspx?eventid=${encodeURIComponent(eventId)}&eventtype=${encodeURIComponent(type)}`,
        confidence: alert ? { level: 'medium', note: `Alert level ${alert} is an automatic GDACS impact estimate.` } : null,
        meta,
        original: pickFields(p, ['eventtype', 'eventid', 'episodeid', 'name', 'alertlevel', 'alertscore', 'country', 'iso3', 'fromdate', 'todate', 'datemodified', 'iscurrent', 'severitydata']),
        transformations: ['GDACS date-times without a zone designator are interpreted as UTC (GDACS publishes UTC).'],
      }),
    );
  }
  return { records, skips };
}

export function createGdacsConnector(): Connector {
  return {
    def: GDACS_DEF,
    bboxMode: 'none',
    params: GDACS_PARAMS,
    async fetch(ctx, q) {
      const res = await httpRequest(GDACS_DEF.baseUrl, providerHttp(ctx, GDACS_DEF, { maxBytes: 12 * 1024 * 1024, timeoutMs: 25_000 }));
      const { records, skips } = normalizeGdacs(res.json(), iso(ctx));
      const wanted = q.params['alertlevel']?.toLowerCase().split(',');
      const kept = wanted ? records.filter((r) => r.meta.alertLevel !== null && wanted.includes(r.meta.alertLevel.toLowerCase())) : records;
      const note = skips.summary();
      return { records: kept, providerTimestamp: null, skipped: skips.total, notes: note ? [note] : [] };
    },
  };
}
