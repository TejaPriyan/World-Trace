import type { Connector } from '../../core/connector.ts';
import type { CameraMeta } from '../../core/meta.ts';
import type { SourceDefinition } from '../../core/registry.ts';
import type { WtRecord } from '../../core/types.ts';
import { ConnectorError } from '../../core/errors.ts';
import { toIso } from '../../core/freshness.ts';
import { asArray, bool, httpUrlOrNull, isRecord, num, str } from '../../core/guards.ts';
import { httpRequest } from '../../core/http.ts';
import { SkipCounter } from '../../core/record.ts';
import { iso, providerHttp } from '../_http.ts';
import { buildCameraRecord, reported } from './common.ts';

export const TFL_DEF: SourceDefinition = {
  id: 'tfl-jamcams',
  name: 'TfL JamCams (London)',
  category: 'camera',
  baseUrl: 'https://api.tfl.gov.uk/',
  documentationUrl: 'https://techforum.tfl.gov.uk/t/where-is-the-documentation-for-jam-cams/864',
  registrationUrl: 'https://api-portal.tfl.gov.uk/',
  authType: 'none',
  requiredEnvVars: [],
  optionalEnvVars: ['TFL_APP_KEY'],
  dataMode: 'near_realtime',
  coverage: 'Greater London (Transport for London traffic cameras)',
  expectedUpdateInterval: 'Not stated by TfL',
  licence: 'TfL open data terms (Powered by TfL Open Data)',
  attribution: 'Powered by TfL Open Data',
  commercialUse: 'unknown',
  enabled: true,
  trust: 'directly_observed',
  freshness: { basis: 'observed', policy: { liveWithinSec: 15 * 60, staleAfterSec: 2 * 3600, expireAfterSec: 24 * 3600 } },
  ttlSec: 120,
  staleIfErrorSec: 900,
  minIntervalMs: 5000,
  verification: {
    level: 'search-only',
    checkedOn: '2026-10-31',
    detail:
      'A TfL tech-forum thread names the endpoint https://api.tfl.gov.uk/Place/Type/JamCam (all JamCams) and the additionalProperties key "imageUrl"; the thread says a short clip exists for some cameras but does not name its key. Another TfL forum post states that JamCam images and clips were unavailable through the API because of a technical fault (the post is undated here). The keys videoUrl, view and available, and the "modified" property times, are from memory and unconfirmed.',
  },
  notes: [
    'JamCams are still images with an optional short recorded clip - not a live video stream - so they are classified as snapshots, and the clip is kept separately as a clip. If the API returns no imageUrl, the camera is listed as unverified rather than shown as a working camera.',
    'The "modified" time of the image property is stored as publishedAt (record updated), not as an image time.',
    'An app key is optional; set TFL_APP_KEY to use one.',
  ],
};

interface Prop {
  value: string | null;
  modified: string | null;
}

export function normalizeTfl(json: unknown, fetchedAt: string): { records: WtRecord<CameraMeta>[]; skips: SkipCounter } {
  if (!Array.isArray(json)) {
    throw new ConnectorError('bad_response', 'TfL did not return a JSON array of places.', { sourceId: TFL_DEF.id });
  }
  const skips = new SkipCounter();
  const records: WtRecord<CameraMeta>[] = [];
  for (const p of json as unknown[]) {
    if (!isRecord(p)) {
      skips.add('malformed place');
      continue;
    }
    const id = str(p.id);
    if (!id) {
      skips.add('missing id');
      continue;
    }
    const props = new Map<string, Prop>();
    for (const a of asArray(p.additionalProperties)) {
      if (!isRecord(a)) continue;
      const key = str(a.key);
      if (key) props.set(key.toLowerCase(), { value: str(a.value), modified: toIso(a.modified) });
    }
    const image = props.get('imageurl');
    const available = bool(props.get('available')?.value ?? null);
    const offline = available === false;
    const rec = buildCameraRecord(
      TFL_DEF,
      fetchedAt,
      {
        nativeId: id,
        title: str(p.commonName),
        lon: num(p.lon),
        lat: num(p.lat),
        media: { imageUrl: httpUrlOrNull(image?.value ?? null), offline },
        provider: 'Transport for London',
        operator: 'Transport for London',
        clipUrl: httpUrlOrNull(props.get('videourl')?.value ?? null),
        direction: reported(props.get('view')?.value ?? null),
        country: 'GB',
        region: 'London',
        inService: available,
        publishedAt: image?.modified ?? null,
        playbackNotes: ['A still image, with a short recorded clip for some cameras. It is not a live video stream.'],
        original: { id, commonName: str(p.commonName), available: props.get('available')?.value ?? null },
        transformations: image?.modified ? ['The "modified" time of the imageUrl property was stored as publishedAt; it is not confirmed to be the image capture time.'] : [],
      },
      skips,
    );
    if (rec) records.push(rec);
  }
  return { records, skips };
}

export function createTflConnector(): Connector {
  return {
    def: TFL_DEF,
    bboxMode: 'none',
    async fetch(ctx) {
      const appKey = ctx.env.get('TFL_APP_KEY');
      const url = `${TFL_DEF.baseUrl}Place/Type/JamCam${appKey ? `?${new URLSearchParams({ app_key: appKey }).toString()}` : ''}`;
      const res = await httpRequest(url, providerHttp(ctx, TFL_DEF, { authenticated: appKey !== undefined, maxBytes: 16 * 1024 * 1024, timeoutMs: 25_000 }));
      const { records, skips } = normalizeTfl(res.json(), iso(ctx));
      const notes: string[] = [];
      const withImage = records.filter((r) => r.meta.snapshotUrl !== null).length;
      if (records.length > 0 && withImage === 0) {
        notes.push('The API listed JamCams but none carried an imageUrl, so no images can be shown (TfL has reported image delivery faults).');
      }
      const skipNote = skips.summary();
      if (skipNote) notes.push(skipNote);
      return { records, skipped: skips.total, notes };
    },
  };
}
