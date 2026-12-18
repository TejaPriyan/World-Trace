import type { Connector } from '../../core/connector.ts';
import type { CameraMeta } from '../../core/meta.ts';
import type { SourceDefinition } from '../../core/registry.ts';
import type { WtRecord } from '../../core/types.ts';
import { ConnectorError } from '../../core/errors.ts';
import { toIso } from '../../core/freshness.ts';
import { asArray, httpUrlOrNull, isRecord, num, pickFields, str } from '../../core/guards.ts';
import { httpRequest } from '../../core/http.ts';
import { SkipCounter } from '../../core/record.ts';
import { iso, providerHttp } from '../_http.ts';
import { buildCameraRecord } from './common.ts';

export const DATAGOVSG_DEF: SourceDefinition = {
  id: 'datagovsg-traffic-images',
  name: 'data.gov.sg traffic images (Singapore)',
  category: 'camera',
  baseUrl: 'https://api.data.gov.sg/v1/transport/',
  documentationUrl: 'https://beta.data.gov.sg/collections/354',
  authType: 'none',
  requiredEnvVars: [],
  optionalEnvVars: ['DATA_GOV_SG_API_KEY'],
  dataMode: 'near_realtime',
  coverage: 'Singapore expressways and checkpoints (the same LTA cameras that LTA DataMall serves)',
  expectedUpdateInterval: 'Not stated on the pages that were read; the feed carries a timestamp per camera image',
  licence: 'Singapore Open Data Licence (not re-read)',
  attribution: 'Traffic images: Land Transport Authority via data.gov.sg',
  commercialUse: 'unknown',
  enabled: true,
  trust: 'directly_observed',
  freshness: { basis: 'observed', policy: { liveWithinSec: 10 * 60, staleAfterSec: 2 * 3600, expireAfterSec: 24 * 3600 } },
  ttlSec: 60,
  staleIfErrorSec: 300,
  minIntervalMs: 5000,
  fallbackFor: 'lta-traffic-images',
  verification: {
    level: 'unverified',
    checkedOn: '2026-11-23',
    detail:
      'Field report from the operator who ran this project on Windows (Node v24.22.1, `npm run probe`, 2026-11-23). It is second-hand and has not been repeated in the build environment: the v1 endpoint https://api.data.gov.sg/v1/transport/traffic-images answered HTTP 200 in about 200 ms with real camera records, while the v2 address https://api-open.data.gov.sg/v2/real-time/api/traffic-images answered HTTP 404 ({"code":28,"name":"NOT_FOUND","errorMsg":"Route not found"}). So v1 is asked first and v2 is only the backup. The v2 address came from memory and has not been confirmed in the provider documentation: the data.gov.sg developer guide page read on 2026-11-28 does not list endpoint paths. Earlier (2026-10-31) only a third-party dataset README had been seen. Both response shapes (items[].cameras[] with camera_id, image, location.latitude/longitude, timestamp) are accepted. On 2026-12-03 the probe is reported to have returned 8 records in 385 ms (second-hand; v1 asked first). The author expected more for a country-wide list but has no verified figure for how many cameras the feed lists, so whether the provider returned few cameras or the connector skipped some was not known. On 2026-12-05 the operator counted the entries of items[0].cameras in the raw v1 response (one item) and found 8, so the connector returned everything v1 held that day. Whether 8 is all the provider has is not known: the v2 address answered 404 on 2026-11-23, and the keyed lta-traffic-images source has not been tested against this one.',
  },
  notes: [
    'Used only when LTA DataMall is not configured or failing (it serves the same cameras), or when requested by id. Still images only.',
    'Camera image times come from the feed. A timestamp without a UTC offset is not guessed; it becomes "no image time".',
  ],
};

/** The two addresses this connector knows. The operator's field report (2026-11-23) found v1 answering and v2 not found, so v1 comes first. */
export const DATAGOVSG_ENDPOINTS = {
  v1: `${DATAGOVSG_DEF.baseUrl}traffic-images`,
  v2: 'https://api-open.data.gov.sg/v2/real-time/api/traffic-images',
} as const;
type Endpoint = keyof typeof DATAGOVSG_ENDPOINTS;

export function normalizeDataGovSg(
  json: unknown,
  fetchedAt: string,
): { records: WtRecord<CameraMeta>[]; providerTimestamp: string | null; skips: SkipCounter } {
  const root = isRecord(json) ? json : null;
  if (root && typeof root.code === 'number' && root.code !== 0) {
    throw new ConnectorError('unavailable', `data.gov.sg reported an error: ${str(root.errorMsg) ?? `code ${root.code}`}.`, { sourceId: DATAGOVSG_DEF.id });
  }
  const items = root && isRecord(root.data) && Array.isArray(root.data.items) ? root.data.items : root && Array.isArray(root.items) ? root.items : null;
  if (!items) {
    throw new ConnectorError('bad_response', 'data.gov.sg response did not contain an "items" array.', { sourceId: DATAGOVSG_DEF.id });
  }
  let latest: Record<string, unknown> | null = null;
  let latestMs = -Infinity;
  for (const it of items) {
    if (!isRecord(it)) continue;
    const ms = Date.parse(toIso(it.timestamp) ?? '');
    const key = Number.isFinite(ms) ? ms : -Infinity;
    if (latest === null || key >= latestMs) {
      latest = it;
      latestMs = key;
    }
  }
  const skips = new SkipCounter();
  if (!latest) return { records: [], providerTimestamp: null, skips };

  const batchTime = toIso(latest.timestamp);
  const records: WtRecord<CameraMeta>[] = [];
  for (const c of asArray(latest.cameras)) {
    if (!isRecord(c)) {
      skips.add('malformed camera');
      continue;
    }
    const id = str(c.camera_id);
    if (!id) {
      skips.add('missing camera_id');
      continue;
    }
    const loc = isRecord(c.location) ? c.location : {};
    const own = toIso(c.timestamp);
    const rec = buildCameraRecord(
      DATAGOVSG_DEF,
      fetchedAt,
      {
        nativeId: id,
        title: `Traffic camera ${id}`,
        lon: num(loc.longitude),
        lat: num(loc.latitude),
        media: { imageUrl: httpUrlOrNull(c.image) },
        provider: 'data.gov.sg (LTA)',
        operator: 'Land Transport Authority',
        country: 'SG',
        lastImageAt: own ?? batchTime,
        playbackNotes: ['Still image supplied through data.gov.sg. It is a snapshot, not video.'],
        original: pickFields(c, ['camera_id', 'timestamp', 'image_metadata']),
        transformations: own === null && batchTime !== null ? ['The camera supplied no timestamp, so the batch timestamp was used as its image time.'] : [],
      },
      skips,
    );
    if (rec) records.push(rec);
  }
  return { records, providerTimestamp: batchTime, skips };
}

/**
 * One error that says what happened at every endpoint that was tried, so the real failure of the first is never hidden
 * behind the (often less telling) failure of the second. A route that is simply not found says little about the provider's
 * health, so the lead failure is the first one that is anything other than "not found".
 */
function combinedFailure(failures: readonly { endpoint: Endpoint; error: ConnectorError }[]): ConnectorError {
  const lead = failures.find((f) => f.error.kind !== 'not_found') ?? failures[0];
  const allNotFound = failures.every((f) => f.error.kind === 'not_found');
  const detail = failures.map((f) => `${f.endpoint}: ${f.error.message}`).join(' ');
  const retryAfterSec = Math.max(0, ...failures.map((f) => f.error.retryAfterSec ?? 0));
  const status = lead?.error.status;
  return new ConnectorError(allNotFound ? 'unavailable' : (lead?.error.kind ?? 'unavailable'), `Both data.gov.sg endpoints failed. ${detail}`, {
    sourceId: DATAGOVSG_DEF.id,
    ...(status !== undefined ? { status } : {}),
    ...(retryAfterSec > 0 ? { retryAfterSec } : {}),
    ...(lead?.error.docsUrl !== undefined ? { docsUrl: lead.error.docsUrl } : {}),
  });
}

export function createDataGovSgConnector(): Connector {
  // The endpoint that answered last is asked first, so a provider that has dropped one address costs one request per
  // refresh instead of two.
  let preferred: Endpoint = 'v1';
  return {
    def: DATAGOVSG_DEF,
    bboxMode: 'none',
    async fetch(ctx) {
      const apiKey = ctx.env.get('DATA_GOV_SG_API_KEY');
      const headers: Record<string, string> = apiKey ? { 'x-api-key': apiKey } : {};
      const attempt = (url: string) =>
        httpRequest(url, providerHttp(ctx, DATAGOVSG_DEF, { headers, authenticated: apiKey !== undefined, timeoutMs: 15_000 }));
      const order: Endpoint[] = preferred === 'v1' ? ['v1', 'v2'] : ['v2', 'v1'];
      const failures: { endpoint: Endpoint; error: ConnectorError }[] = [];
      let parsed: ReturnType<typeof normalizeDataGovSg> | null = null;
      let used: Endpoint | null = null;
      for (const endpoint of order) {
        try {
          // The body is read here too: an error document or an HTML page sent with a success status counts as a failure of this endpoint.
          parsed = normalizeDataGovSg((await attempt(DATAGOVSG_ENDPOINTS[endpoint])).json(), iso(ctx));
          used = endpoint;
          break;
        } catch (e) {
          if (!(e instanceof ConnectorError) || e.kind === 'rate_limited') throw e;
          failures.push({ endpoint, error: e });
        }
      }
      if (!parsed || !used) throw combinedFailure(failures);
      preferred = used;
      const { records, providerTimestamp, skips } = parsed;
      const notes: string[] = [];
      const first = failures[0];
      if (first) notes.push(`The ${first.endpoint} endpoint failed (${first.error.message.replace(/\.$/, '')}), so the ${used} endpoint was used.`);
      const skipNote = skips.summary();
      if (skipNote) notes.push(skipNote);
      return { records, providerTimestamp, skipped: skips.total, notes };
    },
  };
}
