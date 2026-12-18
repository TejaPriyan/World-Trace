import type { Connector, ConnectorContext, ParamDef } from '../../core/connector.ts';
import type { CameraMeta } from '../../core/meta.ts';
import type { HttpOptions } from '../../core/http.ts';
import type { SourceDefinition } from '../../core/registry.ts';
import type { WtRecord } from '../../core/types.ts';
import { ConnectorError } from '../../core/errors.ts';
import { toIso } from '../../core/freshness.ts';
import { asArray, httpUrlOrNull, isRecord, num, pickFields, str } from '../../core/guards.ts';
import { httpRequest } from '../../core/http.ts';
import { numberInRange } from '../../core/params.ts';
import { SkipCounter } from '../../core/record.ts';
import { iso, providerHttp } from '../_http.ts';
import { buildCameraRecord } from './common.ts';

export const YOUTUBE_DEF: SourceDefinition = {
  id: 'youtube-live-discovery',
  name: 'YouTube live-stream discovery (Data API v3)',
  category: 'camera',
  baseUrl: 'https://www.googleapis.com/youtube/v3/',
  documentationUrl: 'https://developers.google.com/youtube/v3/docs/search/list',
  registrationUrl: 'https://console.cloud.google.com/apis/library/youtube.googleapis.com',
  authType: 'api_key_query',
  requiredEnvVars: ['YOUTUBE_DATA_API_KEY'],
  optionalEnvVars: ['YOUTUBE_DAILY_SEARCH_BUDGET'],
  dataMode: 'directory',
  coverage: 'Worldwide, but only streams that YouTube reports as live and embeddable. A position exists only when the uploader entered one.',
  expectedUpdateInterval: 'On demand. A search costs 100 of the default 10,000 daily quota units, so results are cached for 6 hours.',
  licence: 'YouTube API Services Terms of Service',
  attribution: 'Video: YouTube (official embedded player)',
  commercialUse: 'conditional',
  commercialNote: 'Use is governed by the YouTube API Services Terms of Service. Videos are only ever shown in YouTube\'s official embedded player; WORLDTRACE does not extract or re-stream video.',
  enabled: true,
  trust: 'unverified',
  freshness: { basis: 'feed', policy: { liveWithinSec: 30 * 60, staleAfterSec: 6 * 3600, expireAfterSec: 24 * 3600 } },
  ttlSec: 6 * 3600,
  staleIfErrorSec: 24 * 3600,
  minIntervalMs: 2000,
  verification: {
    level: 'docs-read',
    checkedOn: '2026-10-31',
    detail:
      'The quota documentation was read: default 10,000 units per day, search.list 100 units, videos.list 1 unit, reset at midnight Pacific Time. The request parameters (eventType=live, type=video, videoEmbeddable, location/locationRadius) and the response fields (snippet.liveBroadcastContent, status.embeddable, liveStreamingDetails, recordingDetails.location) are from prior knowledge of the public API and are unconfirmed here.',
  },
  notes: [
    'This is a discovery workflow, not a camera directory: it needs a search term, runs only on request, and every candidate is checked with videos.list before it is called "youtube_live".',
    'A result is kept only if YouTube says it is live, embeddable and not ended. Uploader titles and locations are not verified: records carry an "approximate" location and low confidence, and results without a location are listed but not placed on the map.',
    'A local daily budget (YOUTUBE_DAILY_SEARCH_BUDGET, default 50 searches) protects the quota.',
  ],
};

export const YOUTUBE_PARAMS: readonly ParamDef[] = [
  { name: 'lat', description: 'latitude of the search centre, -90 to 90 (needs lon)', example: '35.68', validate: numberInRange(-90, 90) },
  { name: 'lon', description: 'longitude of the search centre, -180 to 180 (needs lat)', example: '139.76', validate: numberInRange(-180, 180) },
  { name: 'radiusKm', description: 'search radius in km, 1 to 1000 (default 50)', example: '50', validate: numberInRange(1, 1000) },
];

const PACIFIC = 'America/Los_Angeles';

export function pacificDay(ms: number): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: PACIFIC, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
}

/** YouTube's daily quota resets at midnight Pacific Time. DST-change days are off by an hour at most. */
export function secondsUntilPacificMidnight(ms: number): number {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: PACIFIC, hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(ms));
  const get = (type: string): number => Number(parts.find((p) => p.type === type)?.value ?? '0');
  const elapsed = (get('hour') % 24) * 3600 + get('minute') * 60 + get('second');
  return Math.max(60, 86_400 - elapsed);
}

function classifier(ctx: ConnectorContext): NonNullable<HttpOptions['classifyError']> {
  return (status, body) => {
    if (status === 403 && /quotaExceeded|dailyLimitExceeded|rateLimitExceeded/.test(body)) {
      return { kind: 'rate_limited', message: 'The YouTube Data API quota is exhausted.', retryAfterSec: secondsUntilPacificMidnight(ctx.now()) };
    }
    if ((status === 400 && /API key not valid|keyInvalid/.test(body)) || (status === 403 && /ipRefererBlocked|keyExpired/.test(body))) {
      return { kind: 'auth', message: 'YouTube rejected the API key (invalid, expired or restricted).' };
    }
    if (status === 403 && /accessNotConfigured|SERVICE_DISABLED|has not been used in project/.test(body)) {
      return { kind: 'auth', message: 'The YouTube Data API v3 is not enabled for the project that owns this key.' };
    }
    return null;
  };
}

export interface YoutubeNormalized {
  records: WtRecord<CameraMeta>[];
  skips: SkipCounter;
}

/** `videos` is the parsed videos.list response. Only broadcasts YouTube reports as live, embeddable and not ended survive. */
export function normalizeYoutubeVideos(videos: unknown, fetchedAt: string): YoutubeNormalized {
  if (!isRecord(videos) || !Array.isArray(videos.items)) {
    throw new ConnectorError('bad_response', 'YouTube videos.list response did not contain an "items" array.', { sourceId: YOUTUBE_DEF.id });
  }
  const skips = new SkipCounter();
  const records: WtRecord<CameraMeta>[] = [];
  for (const v of videos.items as unknown[]) {
    if (!isRecord(v)) {
      skips.add('malformed video');
      continue;
    }
    const id = str(v.id);
    if (!id) {
      skips.add('missing video id');
      continue;
    }
    const snippet = isRecord(v.snippet) ? v.snippet : {};
    const status = isRecord(v.status) ? v.status : {};
    const live = isRecord(v.liveStreamingDetails) ? v.liveStreamingDetails : {};
    const recording = isRecord(v.recordingDetails) ? v.recordingDetails : {};
    const loc = isRecord(recording.location) ? recording.location : {};
    const verified =
      str(snippet.liveBroadcastContent) === 'live' &&
      status.embeddable === true &&
      str(live.actualStartTime) !== null &&
      str(live.actualEndTime) === null;
    if (!verified) {
      skips.add('not a live, embeddable broadcast');
      continue;
    }
    const viewers = num(live.concurrentViewers);
    const thumbs = isRecord(snippet.thumbnails) ? snippet.thumbnails : {};
    const thumb = isRecord(thumbs.medium) ? thumbs.medium : isRecord(thumbs.default) ? thumbs.default : {};
    const hasLocation = num(loc.latitude) !== null && num(loc.longitude) !== null;
    const rec = buildCameraRecord(
      YOUTUBE_DEF,
      fetchedAt,
      {
        nativeId: id,
        title: str(snippet.title),
        lon: num(loc.longitude),
        lat: num(loc.latitude),
        allowNoLocation: true,
        locationBasis: 'approximate',
        confidence: { level: 'low', note: 'Title and location were entered by the uploader; WORLDTRACE has not verified that this is a fixed public camera.' },
        media: { youtubeVideoId: id, youtubeVerifiedLive: true, viewerUrl: `https://www.youtube.com/watch?v=${id}` },
        provider: 'YouTube',
        operator: str(snippet.channelTitle),
        thumbnailUrl: httpUrlOrNull(thumb.url),
        locationName: str(recording.locationDescription),
        publishedAt: toIso(live.actualStartTime),
        playbackNotes: [
          'Shown only in YouTube\'s official embedded player.',
          ...(viewers !== null ? [`YouTube reported ${viewers} concurrent viewer(s) when this was checked.`] : []),
          ...(hasLocation ? [] : ['The uploader gave no location, so this stream is listed but not placed on the map.']),
        ],
        original: { ...pickFields(snippet, ['channelId', 'channelTitle', 'publishedAt']), actualStartTime: str(live.actualStartTime) },
        transformations: hasLocation ? ['The position is the uploader-supplied recordingDetails.location; it is not verified.'] : [],
      },
      skips,
    );
    if (rec) records.push(rec);
  }
  return { records, skips };
}

export function createYoutubeConnector(): Connector {
  let budgetDay = '';
  let used = 0;
  return {
    def: YOUTUBE_DEF,
    bboxMode: 'none',
    searchable: true,
    params: YOUTUBE_PARAMS,
    async fetch(ctx, q) {
      const key = ctx.env.get('YOUTUBE_DATA_API_KEY');
      if (!key) throw new ConnectorError('not_configured', 'YOUTUBE_DATA_API_KEY is not set.', { sourceId: YOUTUBE_DEF.id });
      const term = q.q;
      if (!term) {
        throw new ConnectorError('invalid_request', 'YouTube discovery needs a search term (q), for example q=harbour.', {
          sourceId: YOUTUBE_DEF.id,
          hint: 'q=harbour&lat=35.68&lon=139.76&radiusKm=50',
        });
      }
      const lat = q.params['lat'];
      const lon = q.params['lon'];
      if ((lat === undefined) !== (lon === undefined)) {
        throw new ConnectorError('invalid_request', 'lat and lon must be given together.', { sourceId: YOUTUBE_DEF.id });
      }

      const day = pacificDay(ctx.now());
      if (day !== budgetDay) {
        budgetDay = day;
        used = 0;
      }
      const budget = ctx.env.number('YOUTUBE_DAILY_SEARCH_BUDGET', 50, { min: 1, max: 95 });
      if (used >= budget) {
        throw new ConnectorError('rate_limited', `The local daily YouTube search budget (${budget}) is used up; each search costs 100 quota units.`, {
          sourceId: YOUTUBE_DEF.id,
          retryAfterSec: secondsUntilPacificMidnight(ctx.now()),
          hint: 'Raise YOUTUBE_DAILY_SEARCH_BUDGET (max 95) only if this key has quota to spare.',
        });
      }
      used++;

      const http = providerHttp(ctx, YOUTUBE_DEF, {
        authenticated: true,
        timeoutMs: 15_000,
        retries: 0,
        classifyError: classifier(ctx),
        ...(q.signal ? { signal: q.signal } : {}),
      });
      const sp = new URLSearchParams({
        part: 'snippet',
        type: 'video',
        eventType: 'live',
        videoEmbeddable: 'true',
        maxResults: String(Math.min(25, Math.max(1, q.limit))),
        q: term,
        key,
      });
      if (lat !== undefined && lon !== undefined) {
        sp.set('location', `${lat},${lon}`);
        sp.set('locationRadius', `${q.params['radiusKm'] ?? '50'}km`);
      }
      const search = (await httpRequest(`${YOUTUBE_DEF.baseUrl}search?${sp.toString()}`, http)).json();
      if (!isRecord(search) || !Array.isArray(search.items)) {
        throw new ConnectorError('bad_response', 'YouTube search response did not contain an "items" array.', { sourceId: YOUTUBE_DEF.id });
      }
      const ids: string[] = [];
      for (const it of asArray(search.items)) {
        const id = isRecord(it) && isRecord(it.id) ? str(it.id.videoId) : null;
        if (id && /^[A-Za-z0-9_-]{11}$/.test(id) && !ids.includes(id)) ids.push(id);
      }
      const costNote = 'This search used about 101 YouTube quota units (search.list 100 + videos.list 1).';
      if (ids.length === 0) return { records: [], notes: [costNote], emptyReason: 'no_results' };

      const vp = new URLSearchParams({ part: 'snippet,status,liveStreamingDetails,recordingDetails', id: ids.join(','), key });
      const videos = (await httpRequest(`${YOUTUBE_DEF.baseUrl}videos?${vp.toString()}`, http)).json();
      const { records, skips } = normalizeYoutubeVideos(videos, iso(ctx));
      const notes = [`${records.length} of ${ids.length} search results were confirmed live and embeddable by videos.list.`, costNote];
      return { records, skipped: skips.total, notes, ...(records.length === 0 ? { emptyReason: 'no_results' as const } : {}) };
    },
  };
}
