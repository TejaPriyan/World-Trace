import type { Connector } from '../../core/connector.ts';
import type { CameraMeta } from '../../core/meta.ts';
import type { SourceDefinition } from '../../core/registry.ts';
import type { WtRecord } from '../../core/types.ts';
import { ConnectorError } from '../../core/errors.ts';
import { asArray, httpUrlOrNull, isRecord, num, pickFields, str } from '../../core/guards.ts';
import { httpRequest } from '../../core/http.ts';
import { SkipCounter } from '../../core/record.ts';
import { iso, providerHttp } from '../_http.ts';
import { buildCameraRecord } from './common.ts';

export const LTA_DEF: SourceDefinition = {
  id: 'lta-traffic-images',
  name: 'LTA DataMall traffic images (Singapore)',
  category: 'camera',
  baseUrl: 'https://datamall2.mytransport.sg/ltaodataservice/',
  documentationUrl: 'https://datamall.lta.gov.sg/content/datamall/en/dynamic-data.html',
  registrationUrl: 'https://datamall.lta.gov.sg/content/datamall/en/request-for-api.html',
  authType: 'api_key_header',
  requiredEnvVars: ['LTA_DATAMALL_ACCOUNT_KEY'],
  dataMode: 'near_realtime',
  coverage: 'Singapore expressways and the Woodlands and Tuas checkpoints',
  expectedUpdateInterval: 'Listed as "Real-Time" by LTA; the interval is not stated on the page that was read',
  licence: 'LTA DataMall terms of use',
  attribution: 'Traffic images: Land Transport Authority (LTA) DataMall',
  commercialUse: 'unknown',
  commercialNote: 'The DataMall terms of use and any open-data licence were not read.',
  enabled: true,
  trust: 'directly_observed',
  freshness: { basis: 'observed', policy: { liveWithinSec: 10 * 60, staleAfterSec: 2 * 3600, expireAfterSec: 24 * 3600 } },
  ttlSec: 60,
  staleIfErrorSec: 300,
  minIntervalMs: 5000,
  verification: {
    level: 'search-only',
    checkedOn: '2026-10-31',
    detail:
      'The DataMall page was read: "Traffic Images ... links to images of live traffic conditions along expressways and Woodlands & Tuas Checkpoints", frequency "Real-Time", API access by request. The endpoint /ltaodataservice/Traffic-Images, the AccountKey header, the "value" array and $skip paging were seen in a third-party R client; the newer Traffic-Imagesv2 path and the field names CameraID, Latitude, Longitude, ImageLink are from memory and unconfirmed. The connector tries v2 first and falls back to the older path on 404.',
  },
  notes: [
    'Still images only (snapshots). ImageLink values are short-lived links supplied by LTA, so the list is cached for only 60 seconds. LTA gives no image time, so none is shown.',
    'The same underlying images are also published through data.gov.sg; that connector is used only as a fallback for this one.',
  ],
};

const PAGE_LIMIT = 6;

export function normalizeLta(rows: unknown[], fetchedAt: string, skips: SkipCounter): WtRecord<CameraMeta>[] {
  const out: WtRecord<CameraMeta>[] = [];
  for (const r of rows) {
    if (!isRecord(r)) {
      skips.add('malformed camera');
      continue;
    }
    const id = str(r.CameraID);
    if (!id) {
      skips.add('missing CameraID');
      continue;
    }
    const rec = buildCameraRecord(
      LTA_DEF,
      fetchedAt,
      {
        nativeId: id,
        title: `Traffic camera ${id}`,
        lon: num(r.Longitude),
        lat: num(r.Latitude),
        media: { imageUrl: httpUrlOrNull(r.ImageLink) },
        provider: 'LTA DataMall',
        operator: 'Land Transport Authority',
        country: 'SG',
        playbackNotes: ['Still image link supplied by LTA. It is a snapshot, not video, and the link is short-lived.'],
        original: pickFields(r, ['CameraID']),
      },
      skips,
    );
    if (rec) out.push(rec);
  }
  return out;
}

export function createLtaConnector(): Connector {
  return {
    def: LTA_DEF,
    bboxMode: 'none',
    async fetch(ctx) {
      const key = ctx.env.get('LTA_DATAMALL_ACCOUNT_KEY');
      if (!key) throw new ConnectorError('not_configured', 'LTA_DATAMALL_ACCOUNT_KEY is not set.', { sourceId: LTA_DEF.id });
      const opts = providerHttp(ctx, LTA_DEF, { headers: { AccountKey: key, accept: 'application/json' }, authenticated: true, timeoutMs: 15_000 });
      let endpoint = 'Traffic-Imagesv2';
      let legacy = false;
      const rows = new Map<string, unknown>();
      let skip = 0;
      for (let page = 0; page < PAGE_LIMIT; page++) {
        const url = `${LTA_DEF.baseUrl}${endpoint}${skip > 0 ? `?$skip=${skip}` : ''}`;
        let body: unknown;
        try {
          body = (await httpRequest(url, opts)).json();
        } catch (e) {
          if (page === 0 && !legacy && e instanceof ConnectorError && e.kind === 'not_found') {
            endpoint = 'Traffic-Images';
            legacy = true;
            page = -1;
            continue;
          }
          throw e;
        }
        if (!isRecord(body) || !Array.isArray(body.value)) {
          throw new ConnectorError('bad_response', 'LTA response did not contain a "value" array.', { sourceId: LTA_DEF.id });
        }
        const batch = asArray(body.value);
        let added = 0;
        for (const r of batch) {
          const id = isRecord(r) ? str(r.CameraID) : null;
          const k = id ?? `row-${rows.size}`;
          if (!rows.has(k)) {
            rows.set(k, r);
            added++;
          }
        }
        if (batch.length === 0 || added === 0) break;
        skip += batch.length;
      }
      const skips = new SkipCounter();
      const records = normalizeLta([...rows.values()], iso(ctx), skips);
      const notes: string[] = [];
      if (legacy) notes.push('Traffic-Imagesv2 returned 404, so the older Traffic-Images path was used.');
      const skipNote = skips.summary();
      if (skipNote) notes.push(skipNote);
      return { records, skipped: skips.total, notes };
    },
  };
}
