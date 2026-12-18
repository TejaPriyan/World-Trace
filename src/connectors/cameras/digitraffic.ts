import type { Connector } from '../../core/connector.ts';
import type { CameraMeta } from '../../core/meta.ts';
import type { SourceDefinition } from '../../core/registry.ts';
import type { WtRecord } from '../../core/types.ts';
import { ConnectorError } from '../../core/errors.ts';
import { toIso } from '../../core/freshness.ts';
import { asArray, isRecord, pickFields, str } from '../../core/guards.ts';
import { httpRequest } from '../../core/http.ts';
import { SkipCounter } from '../../core/record.ts';
import { iso, providerHttp } from '../_http.ts';
import { buildCameraRecord, lonLatOf } from './common.ts';

export const DIGITRAFFIC_CAMS_DEF: SourceDefinition = {
  id: 'digitraffic-weathercam',
  name: 'Digitraffic road weather cameras (Finland)',
  category: 'camera',
  baseUrl: 'https://tie.digitraffic.fi/api/weathercam/v1/',
  documentationUrl: 'https://tie.digitraffic.fi/swagger/',
  authType: 'none',
  requiredEnvVars: [],
  dataMode: 'near_realtime',
  coverage: 'Finland: cameras along the Finnish road network (operator: Fintraffic). Each camera preset (viewing direction) is one record.',
  expectedUpdateInterval: 'Images are refreshed about every 10 minutes (provider documentation)',
  licence: 'CC-BY-4.0 (as stated by the operator; not re-verified)',
  attribution: 'Source: Fintraffic / digitraffic.fi, license CC 4.0 BY',
  commercialUse: 'unknown',
  commercialNote: 'The operator publishes this as open data under a Creative Commons attribution licence; the licence page was not re-read, so confirm before commercial use.',
  enabled: true,
  trust: 'directly_observed',
  freshness: { basis: 'observed', policy: { liveWithinSec: 25 * 60, staleAfterSec: 2 * 3600, expireAfterSec: 24 * 3600 } },
  ttlSec: 300,
  staleIfErrorSec: 1800,
  minIntervalMs: 5000,
  verification: {
    level: 'docs-read',
    checkedOn: '2026-10-30',
    detail:
      'Endpoint paths (/stations, /stations/data), the image URL pattern https://weathercam.digitraffic.fi/{presetId}.jpg, the ~10 minute image interval and the state / collectionStatus / inCollection flags were read in the provider documentation. The JSON property layout is parsed defensively and has not been compared with a live response; the hotlinking terms were not stated on the page that was read. Field reports (second-hand, from the operator who ran this project on Windows with `npm run probe`; not repeated in the build environment): on 2026-11-23 tie.digitraffic.fi failed to connect in every probe run (UND_ERR_CONNECT_TIMEOUT after about 21.5 s); on 2026-12-03, after the second-round changes to this connector and to the outbound request limiter, the probe is reported to have returned 2,287 records in about 1.5 s. Nothing here establishes why the first runs timed out or why the later one did not, and one successful run does not show that the earlier failures are gone. Connection timeouts reported for several unrelated hosts from one machine can come from that machine\'s network path (IPv6/DNS, a proxy or a firewall) as well as from a provider (see docs/DEPLOYMENT.md, "Slow or timing-out providers").',
  },
  notes: [
    'These are still images (snapshots), not video. Images are loaded by the browser straight from weathercam.digitraffic.fi; WORLDTRACE does not copy or proxy them.',
    'The image URL is built from the documented pattern; image times come from /stations/data joined by preset id. If that second call fails the cameras are still listed, with no image time.',
    'Both files are large downloads. Each is requested once per read (no retry inside the request) through the shared "bulk" lane of the outbound request limiter, so a slow Digitraffic cannot hold up other cameras: the cameras layer answers without it after the layer wait (LAYER_SOFT_DEADLINE_SEC) and shows it as still loading.',
  ],
};

const IMAGE_BASE = 'https://weathercam.digitraffic.fi/';
const OFFLINE_STATUS = /REMOVED|STOPPED|INACTIVE|OFFLINE|DISABLED/i;

export interface DigitrafficNormalized {
  records: WtRecord<CameraMeta>[];
  providerTimestamp: string | null;
  skips: SkipCounter;
  /** How many records got an observation time from the /stations/data join. */
  withImageTime: number;
}

export function normalizeDigitraffic(stations: unknown, data: unknown, fetchedAt: string): DigitrafficNormalized {
  if (!isRecord(stations) || !Array.isArray(stations.features)) {
    throw new ConnectorError('bad_response', 'Digitraffic weather camera response did not contain a GeoJSON features array.', {
      sourceId: DIGITRAFFIC_CAMS_DEF.id,
    });
  }
  const times = new Map<string, string>();
  let dataTimestamp: string | null = null;
  if (isRecord(data)) {
    dataTimestamp = toIso(data.dataUpdatedTime);
    for (const s of asArray(data.stations)) {
      if (!isRecord(s)) continue;
      for (const p of asArray(s.presets)) {
        if (!isRecord(p)) continue;
        const id = str(p.id);
        const t = toIso(p.measuredTime);
        if (id && t) times.set(id, t);
      }
    }
  }

  const skips = new SkipCounter();
  const records: WtRecord<CameraMeta>[] = [];
  let withImageTime = 0;
  for (const f of stations.features as unknown[]) {
    if (!isRecord(f) || !isRecord(f.properties)) {
      skips.add('malformed feature');
      continue;
    }
    const p = f.properties;
    const stationId = str(p.id) ?? str(f.id);
    if (!stationId) {
      skips.add('missing station id');
      continue;
    }
    const presets = asArray(p.presets).filter(isRecord);
    if (presets.length === 0) {
      skips.add('station without presets');
      continue;
    }
    const { lon, lat } = lonLatOf(f.geometry);
    const status = str(p.collectionStatus);
    const stationOffline = status !== null && OFFLINE_STATUS.test(status);
    const stationName = str(p.name) ?? `Station ${stationId}`;
    presets.forEach((preset, index) => {
      const presetId = str(preset.id);
      if (!presetId) {
        skips.add('preset without id');
        return;
      }
      const offline = stationOffline || preset.inCollection === false;
      const view = str(preset.presentationName);
      const image = `${IMAGE_BASE}${encodeURIComponent(presetId)}.jpg`;
      const lastImageAt = times.get(presetId) ?? null;
      const rec = buildCameraRecord(
        DIGITRAFFIC_CAMS_DEF,
        fetchedAt,
        {
          nativeId: presetId,
          title: view ? `${stationName} · ${view}` : presets.length > 1 ? `${stationName} · view ${index + 1}` : stationName,
          lon,
          lat,
          media: { imageUrl: image, offline },
          provider: 'Digitraffic (Fintraffic)',
          operator: 'Fintraffic',
          snapshotRefreshSec: 600,
          thumbnailUrl: `${image}?thumbnail=true`,
          country: 'FI',
          inService: offline ? false : null,
          lastImageAt,
          playbackNotes: ['Still image that the provider refreshes about every 10 minutes. It is not a video stream.'],
          original: { ...pickFields(p, ['id', 'name', 'cameraType', 'collectionStatus', 'state', 'nearestWeatherStationId']), preset: pickFields(preset, ['id', 'inCollection', 'presentationName']) },
          transformations: [`Image URL built from the documented pattern ${IMAGE_BASE}{presetId}.jpg.`],
        },
        skips,
      );
      if (rec) {
        if (lastImageAt) withImageTime++;
        records.push(rec);
      }
    });
  }
  const providerTimestamp = dataTimestamp ?? toIso(stations.dataUpdatedTime);
  return { records, providerTimestamp, skips, withImageTime };
}

export function createDigitrafficCamerasConnector(): Connector {
  return {
    def: DIGITRAFFIC_CAMS_DEF,
    bboxMode: 'none',
    async fetch(ctx) {
      // Two large files, read in the limiter's bulk lane so they cannot use up the places the small API calls need.
      // One attempt each: a failure is retried by the source runner after its own wait, not by a second download now.
      const opts = providerHttp(ctx, DIGITRAFFIC_CAMS_DEF, {
        maxBytes: 12 * 1024 * 1024,
        timeoutMs: 25_000,
        lane: 'bulk',
        retries: 0,
        headers: { 'Digitraffic-User': 'WORLDTRACE' },
      });
      const stationsReq = httpRequest(`${DIGITRAFFIC_CAMS_DEF.baseUrl}stations`, opts);
      const dataReq = httpRequest(`${DIGITRAFFIC_CAMS_DEF.baseUrl}stations/data`, opts).then(
        (r) => ({ ok: true as const, json: r.json() as unknown }),
        (e: unknown) => ({ ok: false as const, message: e instanceof Error ? e.message : 'request failed' }),
      );
      const [stations, data] = await Promise.all([stationsReq, dataReq]);
      const { records, providerTimestamp, skips, withImageTime } = normalizeDigitraffic(stations.json(), data.ok ? data.json : null, iso(ctx));
      const notes: string[] = [];
      const skipNote = skips.summary();
      if (skipNote) notes.push(skipNote);
      if (!data.ok) notes.push(`Image times are unavailable because /stations/data failed: ${data.message}`);
      else notes.push(`${withImageTime} of ${records.length} cameras have a provider-supplied image time.`);
      return { records, providerTimestamp, skipped: skips.total, notes };
    },
  };
}
