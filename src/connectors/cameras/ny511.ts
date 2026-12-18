import type { Connector } from '../../core/connector.ts';
import type { CameraMeta } from '../../core/meta.ts';
import type { SourceDefinition } from '../../core/registry.ts';
import type { WtRecord } from '../../core/types.ts';
import { ConnectorError } from '../../core/errors.ts';
import { bool, httpUrlOrNull, isRecord, num, pickFields, str } from '../../core/guards.ts';
import { httpRequest } from '../../core/http.ts';
import { SkipCounter } from '../../core/record.ts';
import { iso, providerHttp } from '../_http.ts';
import { buildCameraRecord, mediaKindFromUrl, reported } from './common.ts';

export const NY511_DEF: SourceDefinition = {
  id: '511ny-cameras',
  name: '511NY traffic cameras (NYSDOT)',
  category: 'camera',
  baseUrl: 'https://511ny.org/api/',
  documentationUrl: 'https://511ny.org/developers/help',
  registrationUrl: 'https://511ny.org/developers/doc',
  authType: 'api_key_query',
  requiredEnvVars: ['511NY_API_KEY'],
  dataMode: 'near_realtime',
  coverage: 'New York State (cameras shared by NYSDOT and partner agencies on 511NY)',
  expectedUpdateInterval: 'Not stated by the provider',
  licence: '511NY developer terms',
  attribution: 'Cameras: 511NY / New York State DOT',
  commercialUse: 'unknown',
  commercialNote: 'The 511NY developer terms and redistribution rules could not be read (the documentation pages did not return their text).',
  enabled: true,
  trust: 'directly_observed',
  freshness: { basis: 'observed', policy: { liveWithinSec: 10 * 60, staleAfterSec: 2 * 3600, expireAfterSec: 24 * 3600 } },
  ttlSec: 120,
  staleIfErrorSec: 900,
  minIntervalMs: 10_000,
  verification: {
    level: 'search-only',
    checkedOn: '2026-10-31',
    detail:
      "The endpoint form https://511ny.org/api/getcameras?key=...&format=json comes from 511NY's own documentation URL as listed in search results (get-api-getcameras_key_format); its page body could not be read. The field names (ID, Name, RoadwayName, DirectionOfTravel, Latitude, Longitude, Url, VideoUrl, Disabled, Blocked) were read in the same vendor platform's documentation for 511WI. 511NY itself may use Id/Roadway/Direction, so both spellings are accepted. Not yet confirmed against a live 511NY response.",
  },
  notes: [
    'Url is documented as the still-image URL and VideoUrl as the live-video URL. A VideoUrl is only treated as a stream when it is an HLS (.m3u8) or DASH (.mpd) URL; anything else is offered as a link to the provider, never as live video.',
    'The provider does not say how often images refresh, so no refresh interval is claimed. Rate limits were not stated either; keep polling gentle.',
    'Request a developer key from the 511NY developer pages. Name the variable 511NY_API_KEY (or NY511_API_KEY if your shell/host rejects names starting with a digit).',
  ],
};

export function normalizeNy511(json: unknown, fetchedAt: string): { records: WtRecord<CameraMeta>[]; skips: SkipCounter } {
  if (!Array.isArray(json)) {
    throw new ConnectorError('bad_response', '511NY did not return a JSON array of cameras.', { sourceId: NY511_DEF.id });
  }
  const skips = new SkipCounter();
  const records: WtRecord<CameraMeta>[] = [];
  for (const c of json as unknown[]) {
    if (!isRecord(c)) {
      skips.add('malformed camera');
      continue;
    }
    const id = str(c.Id) ?? str(c.ID) ?? str(c.id);
    if (!id) {
      skips.add('missing id');
      continue;
    }
    const imageUrl = httpUrlOrNull(c.Url);
    const video = httpUrlOrNull(c.VideoUrl);
    const kind = video ? mediaKindFromUrl(video) : null;
    const offline = bool(c.Disabled) === true || bool(c.Blocked) === true;
    const rec = buildCameraRecord(
      NY511_DEF,
      fetchedAt,
      {
        nativeId: id,
        title: str(c.Name),
        lon: num(c.Longitude),
        lat: num(c.Latitude),
        media: {
          imageUrl,
          hlsUrl: kind === 'hls' ? video : null,
          dashUrl: kind === 'dash' ? video : null,
          videoFileUrl: kind === 'video_file' ? video : null,
          viewerUrl: kind === 'other' ? video : null,
          offline,
        },
        provider: '511NY',
        operator: reported(c.Source) ?? 'New York State DOT (via 511NY)',
        road: reported(c.Roadway) ?? reported(c.RoadwayName),
        direction: reported(c.Direction) ?? reported(c.DirectionOfTravel),
        country: 'US',
        region: 'New York',
        inService: offline ? false : null,
        playbackNotes: [
          'The provider does not state an image refresh interval.',
          ...(kind === 'other' ? ['VideoUrl is not an HLS or DASH URL, so it is offered only as a link to the provider.'] : []),
        ],
        original: pickFields(c, ['Id', 'ID', 'Source', 'SourceId', 'Roadway', 'RoadwayName', 'Direction', 'DirectionOfTravel', 'Disabled', 'Blocked']),
        transformations: imageUrl ? ['Url was treated as a still-image URL, as the platform documentation describes; its content type is not checked here.'] : [],
      },
      skips,
    );
    if (rec) records.push(rec);
  }
  return { records, skips };
}

export function createNy511Connector(): Connector {
  return {
    def: NY511_DEF,
    bboxMode: 'none',
    async fetch(ctx) {
      const key = ctx.env.get('511NY_API_KEY');
      if (!key) {
        throw new ConnectorError('not_configured', '511NY_API_KEY is not set.', { sourceId: NY511_DEF.id });
      }
      const url = `${NY511_DEF.baseUrl}getcameras?${new URLSearchParams({ key, format: 'json' }).toString()}`;
      const res = await httpRequest(url, providerHttp(ctx, NY511_DEF, { authenticated: true, maxBytes: 16 * 1024 * 1024, timeoutMs: 25_000 }));
      const { records, skips } = normalizeNy511(res.json(), iso(ctx));
      const note = skips.summary();
      return { records, skipped: skips.total, notes: note ? [note] : [] };
    },
  };
}
