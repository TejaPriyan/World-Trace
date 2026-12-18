import type { Connector } from '../../core/connector.ts';
import type { CameraMeta } from '../../core/meta.ts';
import type { SourceDefinition } from '../../core/registry.ts';
import type { WtRecord } from '../../core/types.ts';
import { ConnectorError } from '../../core/errors.ts';
import { toIso } from '../../core/freshness.ts';
import { httpUrlOrNull, isRecord, pickFields, str } from '../../core/guards.ts';
import { httpRequest } from '../../core/http.ts';
import { SkipCounter } from '../../core/record.ts';
import { iso, providerHttp } from '../_http.ts';
import { buildCameraRecord, lonLatOf, reported } from './common.ts';

export const AUSTIN_CAMERAS_URL = 'https://data.austintexas.gov/resource/b4k4-adkb.geojson?$limit=1000';

export const AUSTIN_CAMERAS_DEF: SourceDefinition = {
  id: 'austin-cctv',
  name: 'Austin TX Traffic Cameras (City of Austin Open Data)',
  category: 'camera',
  baseUrl: 'https://data.austintexas.gov/resource/b4k4-adkb.geojson',
  documentationUrl: 'https://data.austintexas.gov/Transportation-and-Mobility/Traffic-Cameras/b4k4-adkb',
  authType: 'none',
  requiredEnvVars: [],
  dataMode: 'near_realtime',
  coverage: 'City of Austin, Texas roadway intersections (active traffic snapshot cameras).',
  expectedUpdateInterval: 'Snapshot images refresh periodically; camera catalogue updates as intersections change.',
  licence: 'Public Domain (City of Austin Open Data)',
  attribution: 'City of Austin Transportation and Public Works',
  commercialUse: 'yes',
  enabled: true,
  trust: 'directly_observed',
  freshness: { basis: 'observed', policy: { liveWithinSec: 15 * 60, staleAfterSec: 2 * 3600, expireAfterSec: 24 * 3600 } },
  ttlSec: 300,
  staleIfErrorSec: 1800,
  minIntervalMs: 5000,
  verification: {
    level: 'sample-seen',
    checkedOn: '2026-12-18',
    detail:
      'GeoJSON FeatureCollection schema confirmed from data.austintexas.gov/resource/b4k4-adkb.geojson (properties: camera_id, id, location_name, primary_st, cross_st, camera_status, screenshot_address, modified_date, location_type, council_district). Live probe outcomes are recorded separately by npm run probe.',
  },
  notes: [
    'All City of Austin traffic cameras are still JPEG snapshots, never live video streams.',
    'Catalogue entries marked REMOVED, VOID or DESIRED (planned) are skipped so only installed cameras are listed.',
  ],
};

const SKIPPED_STATUSES = new Set(['REMOVED', 'VOID', 'DESIRED']);

export function normalizeAustinCameras(
  json: unknown,
  fetchedAt: string,
): { records: WtRecord<CameraMeta>[]; skips: SkipCounter } {
  if (!isRecord(json) || !Array.isArray(json.features)) {
    throw new ConnectorError('bad_response', 'Austin TX traffic cameras response did not contain a GeoJSON features array.', {
      sourceId: AUSTIN_CAMERAS_DEF.id,
    });
  }
  const skips = new SkipCounter();
  const seen = new Set<string>();
  const records: WtRecord<CameraMeta>[] = [];

  for (const f of json.features as unknown[]) {
    if (!isRecord(f) || !isRecord(f.properties)) {
      skips.add('malformed feature');
      continue;
    }
    const p = f.properties;
    const status = str(p.camera_status, 40)?.toUpperCase() ?? null;
    if (status && SKIPPED_STATUSES.has(status)) {
      skips.add('not active');
      continue;
    }
    const id = str(p.camera_id, 40) ?? str(p.id, 60);
    if (!id) {
      skips.add('missing id');
      continue;
    }
    if (seen.has(id)) {
      skips.add('duplicate id');
      continue;
    }
    seen.add(id);

    const offline = status === 'TURNED_OFF';
    const inService = status === 'TURNED_ON' ? true : offline ? false : null;
    const primarySt = reported(p.primary_st, 120);
    const crossSt = reported(p.cross_st, 120);
    const locName = reported(p.location_name, 200);
    const title = locName ?? ([primarySt, crossSt].filter(Boolean).join(' / ') || null);
    const { lon, lat } = lonLatOf(f.geometry);
    const modifiedAt = toIso(p.modified_date);

    const rec = buildCameraRecord(
      AUSTIN_CAMERAS_DEF,
      fetchedAt,
      {
        nativeId: id,
        title,
        lon,
        lat,
        media: { imageUrl: httpUrlOrNull(p.screenshot_address), offline },
        provider: 'City of Austin Open Data',
        operator: 'City of Austin Transportation and Public Works',
        road: primarySt,
        locationName: locName,
        country: 'US',
        region: 'Texas',
        inService,
        publishedAt: modifiedAt,
        playbackNotes: [
          'Still JPEG roadway snapshot from the City of Austin Transportation and Public Works. It is not live video.',
          'The dataset does not state the capture timestamp or refresh interval of each snapshot.',
        ],
        original: pickFields(p, ['camera_id', 'id', 'location_name', 'primary_st', 'cross_st', 'camera_status', 'location_type', 'modified_date']),
        transformations: modifiedAt ? ['Dataset modified_date stored as publishedAt (metadata update time), not as a snapshot capture time.'] : [],
      },
      skips,
    );
    if (rec) records.push(rec);
  }
  return { records, skips };
}

export function createAustinCamerasConnector(): Connector {
  return {
    def: AUSTIN_CAMERAS_DEF,
    bboxMode: 'none',
    async fetch(ctx, q) {
      const res = await httpRequest(
        AUSTIN_CAMERAS_URL,
        providerHttp(ctx, AUSTIN_CAMERAS_DEF, {
          timeoutMs: 15_000,
          maxBytes: 8 * 1024 * 1024,
          ...(q.signal ? { signal: q.signal } : {}),
        }),
      );
      const { records, skips } = normalizeAustinCameras(res.json(), iso(ctx));
      const note = skips.summary();
      return { records, skipped: skips.total, notes: note ? [note] : [] };
    },
  };
}
