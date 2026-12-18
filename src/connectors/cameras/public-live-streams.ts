import type { Connector } from '../../core/connector.ts';
import type { CameraMeta } from '../../core/meta.ts';
import type { SourceDefinition } from '../../core/registry.ts';
import type { WtRecord } from '../../core/types.ts';
import { ConnectorError } from '../../core/errors.ts';
import { toIso } from '../../core/freshness.ts';
import { shortHash } from '../../core/hash.ts';
import { isRecord, pickFields, str } from '../../core/guards.ts';
import { httpRequest } from '../../core/http.ts';
import { SkipCounter } from '../../core/record.ts';
import { safeUrlOrNull } from '../../core/url-safety.ts';
import { iso, providerHttp } from '../_http.ts';
import { buildCameraRecord, lonLatOf, mediaKindFromUrl, reported } from './common.ts';

export const PUBLIC_LIVE_STREAMS_URL =
  'https://raw.githubusercontent.com/william-ricchiuti/Live-Environment-Streams/main/streams.geojson';

export const PUBLIC_LIVE_STREAMS_DEF: SourceDefinition = {
  id: 'public-live-streams',
  name: 'Public Live Environment Streams (DOT & municipal HLS index)',
  category: 'camera',
  baseUrl: PUBLIC_LIVE_STREAMS_URL,
  documentationUrl: 'https://github.com/william-ricchiuti/Live-Environment-Streams',
  authType: 'none',
  requiredEnvVars: [],
  dataMode: 'near_realtime',
  coverage:
    'Multi-region public DOT and municipal traffic streams (US states including VA, MN, IA, MD, WA, LA, DE, HI; Norway Vegvesen; Germany Hessen; Taiwan; Indonesia). Caltrans entries are skipped to avoid duplicating caltrans-cctv.',
  expectedUpdateInterval: 'Index is maintained in git; HLS stream playlists update continuously from each public operator.',
  licence: 'CC-BY-4.0 (curated GeoJSON index; each stream remains subject to its public operator terms)',
  attribution: 'Live-Environment-Streams index (CC BY 4.0) and respective public camera operators',
  commercialUse: 'conditional',
  commercialNote:
    'The GeoJSON index is licensed under CC BY 4.0; commercial use of individual streams depends on each underlying public-sector operator terms.',
  enabled: true,
  trust: 'directly_observed',
  freshness: { basis: 'observed', policy: { liveWithinSec: 15 * 60, staleAfterSec: 2 * 3600, expireAfterSec: 24 * 3600 } },
  ttlSec: 1800,
  staleIfErrorSec: 7200,
  minIntervalMs: 30_000,
  verification: {
    level: 'sample-seen',
    checkedOn: '2026-12-18',
    detail:
      'GeoJSON FeatureCollection schema confirmed from streams.geojson (properties: name, url, display_name, country_code, environment, source_family, quality_tier, scene_type, url_type, resolution, coordinates_quality, status, last_verified, source_url_requires, attribution). Live probe outcomes are recorded separately by npm run probe.',
  },
  notes: [
    'Features with source_family "caltrans" are excluded because WORLDTRACE already reads Caltrans CWWP2 directly.',
    'Only HTTPS stream URLs that pass the public-host URL safety check are kept. HLS (.m3u8) and DASH (.mpd) streams are classified as live_video (shown as STREAM until a player plays them or playlist verification passes); direct .mp4 files stay unverified, and non-HLS links become external viewers.',
    'The index file is about 6 MB and is downloaded through the outbound limiter bulk lane with retries disabled.',
  ],
};

const OFFLINE_STATUSES = new Set(['offline', 'inactive', 'dead', 'down', 'broken', 'disabled']);

export function normalizePublicLiveStreams(
  json: unknown,
  fetchedAt: string,
): { records: WtRecord<CameraMeta>[]; skips: SkipCounter } {
  if (!isRecord(json) || !Array.isArray(json.features)) {
    throw new ConnectorError('bad_response', 'Public Live Environment Streams did not return a GeoJSON features array.', {
      sourceId: PUBLIC_LIVE_STREAMS_DEF.id,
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
    const family = str(p.source_family, 80);
    if (family && family.toLowerCase() === 'caltrans') {
      skips.add('caltrans duplicate');
      continue;
    }
    const rawUrl = str(p.url, 2048);
    if (!rawUrl) {
      skips.add('missing url');
      continue;
    }
    const safeHttps = safeUrlOrNull(rawUrl, { httpsOnly: true });
    if (!safeHttps) {
      skips.add('non-https or unsafe url');
      continue;
    }
    const nativeId = `${family ? family.toLowerCase().replace(/[^a-z0-9_-]/g, '_') : 'stream'}-${shortHash(safeHttps)}`;
    if (seen.has(nativeId)) {
      skips.add('duplicate stream');
      continue;
    }
    seen.add(nativeId);

    const kind = mediaKindFromUrl(safeHttps);
    const statusRaw = str(p.status, 40)?.toLowerCase() ?? null;
    const offline = statusRaw !== null && OFFLINE_STATUSES.has(statusRaw);
    const inService = statusRaw === 'active' ? true : offline ? false : null;
    const attribution = reported(p.attribution, 300) ?? PUBLIC_LIVE_STREAMS_DEF.attribution ?? null;
    const operator = reported(p.attribution, 200) ?? family;
    const { lon, lat } = lonLatOf(f.geometry);
    const lastVerified = toIso(p.last_verified);
    const requires = reported(p.source_url_requires, 120);

    const playbackNotes: string[] = [];
    if (kind === 'hls') {
      playbackNotes.push('Public HTTPS HLS (.m3u8) stream listed in Live-Environment-Streams (CC BY 4.0). Whether it is playing right now is only known once a player loads it or playlist verification succeeds.');
    } else if (kind === 'dash') {
      playbackNotes.push('Public HTTPS DASH (.mpd) stream listed in Live-Environment-Streams (CC BY 4.0). Whether it is playing right now is only known once a player loads it.');
    } else if (kind === 'video_file') {
      playbackNotes.push('Direct HTTPS video file (.mp4) supplied by the operator. It is not classified as live video because a file URL does not confirm a live broadcast.');
    } else if (kind === 'image') {
      playbackNotes.push('Public HTTPS still image listed in Live-Environment-Streams (CC BY 4.0). It is a snapshot, not live video.');
    } else {
      playbackNotes.push('Stream URL is not an HLS (.m3u8) or DASH (.mpd) manifest, so it is offered only as a link to the operator.');
    }
    if (requires) {
      playbackNotes.push(`The index notes a playback requirement: ${requires}.`);
    }

    const rec = buildCameraRecord(
      PUBLIC_LIVE_STREAMS_DEF,
      fetchedAt,
      {
        nativeId,
        title: reported(p.name, 200) ?? reported(p.display_name, 200),
        lon,
        lat,
        media: {
          hlsUrl: kind === 'hls' ? safeHttps : null,
          dashUrl: kind === 'dash' ? safeHttps : null,
          videoFileUrl: kind === 'video_file' ? safeHttps : null,
          imageUrl: kind === 'image' ? safeHttps : null,
          viewerUrl: kind === 'other' ? safeHttps : null,
          offline,
        },
        clipUrl: kind === 'video_file' ? safeHttps : null,
        provider: family ?? 'Public Live Environment Streams',
        operator,
        locationName: reported(p.display_name, 200),
        country: reported(p.country_code, 8)?.toUpperCase() ?? null,
        inService,
        publishedAt: lastVerified,
        attribution,
        playbackNotes,
        original: pickFields(p, [
          'name',
          'display_name',
          'country_code',
          'source_family',
          'url_type',
          'resolution',
          'quality_tier',
          'scene_type',
          'coordinates_quality',
          'status',
          'last_verified',
          'attribution',
        ]),
        transformations: [
          'Caltrans entries skipped to avoid duplicating caltrans-cctv.',
          ...(lastVerified ? ['Index last_verified timestamp stored as publishedAt, not as a live frame capture time.'] : []),
        ],
      },
      skips,
    );
    if (rec) records.push(rec);
  }
  return { records, skips };
}

export function createPublicLiveStreamsConnector(): Connector {
  return {
    def: PUBLIC_LIVE_STREAMS_DEF,
    bboxMode: 'none',
    async fetch(ctx, q) {
      const res = await httpRequest(
        PUBLIC_LIVE_STREAMS_URL,
        providerHttp(ctx, PUBLIC_LIVE_STREAMS_DEF, {
          lane: 'bulk',
          maxBytes: 12 * 1024 * 1024,
          timeoutMs: 20_000,
          retries: 0,
          ...(q.signal ? { signal: q.signal } : {}),
        }),
      );
      const { records, skips } = normalizePublicLiveStreams(res.json(), iso(ctx));
      const note = skips.summary();
      return { records, skipped: skips.total, notes: note ? [note] : [] };
    },
  };
}
