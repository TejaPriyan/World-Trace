import type { Connector, ConnectorContext } from '../../core/connector.ts';
import type { CameraMeta } from '../../core/meta.ts';
import type { SourceDefinition } from '../../core/registry.ts';
import type { BBox, WtRecord } from '../../core/types.ts';
import { ConnectorError } from '../../core/errors.ts';
import { toIso } from '../../core/freshness.ts';
import { bboxContains, splitBbox } from '../../core/geo.ts';
import { asArray, isRecord, num, pickFields, str } from '../../core/guards.ts';
import { httpRequest } from '../../core/http.ts';
import { SkipCounter } from '../../core/record.ts';
import { iso, providerHttp } from '../_http.ts';
import { buildCameraRecord, mediaKindFromUrl, urlOf } from './common.ts';

export const WINDY_DEF: SourceDefinition = {
  id: 'windy-webcams',
  name: 'Windy Webcams API v3',
  category: 'camera',
  baseUrl: 'https://api.windy.com/webcams/api/v3/',
  documentationUrl: 'https://api.windy.com/webcams/docs',
  registrationUrl: 'https://api.windy.com/keys',
  authType: 'api_key_header',
  requiredEnvVars: ['WINDY_WEBCAMS_API_KEY'],
  optionalEnvVars: ['WINDY_WEBCAMS_PLAN'],
  dataMode: 'near_realtime',
  coverage: 'Worldwide; density varies. Webcams listed by Windy (operator and community hosted).',
  expectedUpdateInterval: 'Per webcam; Windy does not state one. Most are still images or time-lapse rather than video.',
  licence: 'Windy Webcams API terms',
  attribution: 'Webcams provided by windy.com',
  commercialUse: 'unknown',
  commercialNote: 'Windy offers a free and a professional plan; the terms page was not read, so check it before any commercial use.',
  enabled: true,
  trust: 'directly_observed',
  freshness: { basis: 'observed', policy: { liveWithinSec: 20 * 60, staleAfterSec: 3 * 3600, expireAfterSec: 24 * 3600 } },
  ttlSec: 240,
  // Image tokens last 10 minutes on the free plan, so a stale copy must never outlive them.
  staleIfErrorSec: 300,
  minIntervalMs: 1000,
  verification: {
    level: 'docs-read',
    checkedOn: '2026-10-31',
    detail:
      "Read in Windy's v3 documentation and migration guide: endpoint paths, the x-windy-api-key header, bbox order (north latitude, east longitude, south latitude, west longitude), nearby, limit (max 50), offset, include, the response layout (webcamId, status, title, lastUpdatedOn, images, location, player, urls) and image-token expiry (10 minutes free, 24 hours professional; an expired URL returns 401). Sub-fields of images and player are parsed defensively. No live request has been made.",
  },
  notes: [
    'Windy does not say whether a webcam is video, a refreshed still or a time-lapse, so records are classified as snapshot (when a still image is supplied) or external viewer; never as live video unless an HLS URL is supplied.',
    'lastUpdatedOn is stored as publishedAt (when Windy updated the record). It is NOT treated as the image time, so Windy cameras have no observation time and show as "freshness unknown".',
    'Image URLs are tokenised and expire; the detail view re-reads the single webcam to get a fresh link. Windy asks for attribution: "Webcams provided by windy.com".',
    'Plan: set WINDY_WEBCAMS_PLAN=professional if your key is a professional key (24 h token expiry); otherwise 10 minutes is assumed.',
  ],
};

export type WindyPlan = 'free' | 'professional';
const TOKEN_LIFETIME_MS: Record<WindyPlan, number> = { free: 10 * 60_000, professional: 24 * 3_600_000 };
const PAGE_SIZE = 50;
const MAX_PAGES_PER_PART = 2;
const INCLUDE = 'images,location,player,urls';

export function windyPlan(raw: string | undefined): WindyPlan {
  return raw && /^pro/i.test(raw) ? 'professional' : 'free';
}

/** Windy v3 wants north latitude, east longitude, south latitude, west longitude. */
export function windyBboxParam(b: BBox): string {
  const f = (n: number): string => String(Number(n.toFixed(5)));
  const [west, south, east, north] = b;
  return `${f(north)},${f(east)},${f(south)},${f(west)}`;
}

export function normalizeWindyWebcam(
  raw: unknown,
  fetchedAt: string,
  tokenExpiresAt: string,
  skips: SkipCounter,
): WtRecord<CameraMeta> | null {
  if (!isRecord(raw)) {
    skips.add('malformed webcam');
    return null;
  }
  const id = str(raw.webcamId);
  if (!id) {
    skips.add('missing webcamId');
    return null;
  }
  const loc = isRecord(raw.location) ? raw.location : {};
  const images = isRecord(raw.images) ? raw.images : {};
  const current = isRecord(images.current) ? images.current : {};
  const player = isRecord(raw.player) ? raw.player : {};
  const urls = isRecord(raw.urls) ? raw.urls : {};
  const status = str(raw.status)?.toLowerCase() ?? null;

  const still = urlOf(current.preview) ?? urlOf(current.thumbnail) ?? urlOf(current.icon);
  const live = urlOf(player.live);
  const liveKind = live ? mediaKindFromUrl(live) : null;
  const place = [str(loc.city), str(loc.region), str(loc.country)].filter((x): x is string => x !== null).join(', ');

  const notes: string[] = [
    'Windy image links are tokenised and expire (10 minutes on the free plan, 24 hours on the professional plan); the app refreshes them from the API.',
  ];
  if (live && liveKind !== 'hls') {
    notes.push('The "live" player is Windy\'s own embed. Windy does not say whether it shows video, a refreshed still or a time-lapse.');
  }

  return buildCameraRecord(
    WINDY_DEF,
    fetchedAt,
    {
      nativeId: id,
      title: str(raw.title),
      lon: num(loc.longitude),
      lat: num(loc.latitude),
      media: {
        imageUrl: still,
        hlsUrl: liveKind === 'hls' ? live : null,
        embedUrl: live && liveKind !== 'hls' ? live : null,
        viewerUrl: urlOf(urls.detail),
        offline: status === 'inactive',
      },
      provider: 'Windy Webcams',
      operator: null,
      clipUrl: urlOf(player.day),
      thumbnailUrl: urlOf(current.thumbnail) ?? urlOf(current.icon),
      locationName: place || null,
      country: str(loc.country_code) ?? str(loc.country),
      region: str(loc.region),
      inService: status === 'active' ? true : status === 'inactive' ? false : null,
      snapshotExpiresAt: still ? tokenExpiresAt : null,
      publishedAt: toIso(raw.lastUpdatedOn),
      playbackNotes: notes,
      original: pickFields(raw, ['webcamId', 'status', 'viewCount', 'lastUpdatedOn']),
      transformations: ['lastUpdatedOn was stored as publishedAt; Windy does not say it is the time of the image.'],
    },
    skips,
  );
}

export interface WindyPage {
  total: number | null;
  webcams: unknown[];
}

export function parseWindyList(json: unknown): WindyPage {
  if (!isRecord(json) || !Array.isArray(json.webcams)) {
    throw new ConnectorError('bad_response', 'Windy response did not contain a "webcams" array.', { sourceId: WINDY_DEF.id });
  }
  return { total: num(json.total), webcams: json.webcams };
}

function requireKey(ctx: ConnectorContext): string {
  const key = ctx.env.get('WINDY_WEBCAMS_API_KEY');
  if (!key) {
    throw new ConnectorError('not_configured', 'WINDY_WEBCAMS_API_KEY is not set.', {
      sourceId: WINDY_DEF.id,
      hint: 'Create a key at https://api.windy.com/keys and set WINDY_WEBCAMS_API_KEY.',
    });
  }
  return key;
}

export function createWindyConnector(): Connector {
  return {
    def: WINDY_DEF,
    bboxMode: 'native',
    async fetch(ctx, q) {
      const key = requireKey(ctx);
      if (!q.bbox) {
        throw new ConnectorError('invalid_request', 'The Windy webcams layer needs a map area (bbox).', { sourceId: WINDY_DEF.id, hint: 'bbox=west,south,east,north' });
      }
      const bbox = q.bbox;
      const parts = splitBbox(bbox);
      const raw: unknown[] = [];
      const seen = new Set<string>();
      let total = 0;
      let totalKnown = true;
      for (const part of parts) {
        let fetched = 0;
        for (let page = 0; page < MAX_PAGES_PER_PART; page++) {
          const params = new URLSearchParams({
            bbox: windyBboxParam(part),
            limit: String(PAGE_SIZE),
            offset: String(page * PAGE_SIZE),
            include: INCLUDE,
            lang: 'en',
            sortKey: 'popularity',
            sortDirection: 'desc',
          });
          const res = await httpRequest(
            `${WINDY_DEF.baseUrl}webcams?${params.toString()}`,
            providerHttp(ctx, WINDY_DEF, { headers: { 'x-windy-api-key': key }, authenticated: true, timeoutMs: 15_000, ...(q.signal ? { signal: q.signal } : {}) }),
          );
          const list = parseWindyList(res.json());
          if (list.total === null) totalKnown = false;
          if (page === 0) total += list.total ?? list.webcams.length;
          for (const w of list.webcams) {
            const id = isRecord(w) ? str(w.webcamId) : null;
            if (id !== null) {
              if (seen.has(id)) continue;
              seen.add(id);
            }
            raw.push(w);
          }
          fetched += list.webcams.length;
          if (list.webcams.length < PAGE_SIZE || (list.total !== null && fetched >= list.total)) break;
        }
      }

      const fetchedAt = iso(ctx);
      const expiresAt = new Date(ctx.now() + TOKEN_LIFETIME_MS[windyPlan(ctx.env.get('WINDY_WEBCAMS_PLAN'))]).toISOString();
      const skips = new SkipCounter();
      const records: WtRecord[] = [];
      let outside = 0;
      for (const w of raw) {
        const rec = normalizeWindyWebcam(w, fetchedAt, expiresAt, skips);
        if (!rec) continue;
        const pt = rec.geometry?.type === 'Point' ? rec.geometry.coordinates : null;
        if (pt && !bboxContains(bbox, pt[0], pt[1])) {
          outside++;
          continue;
        }
        records.push(rec);
      }

      const notes: string[] = [];
      const skipNote = skips.summary();
      if (skipNote) notes.push(skipNote);
      if (outside > 0) {
        notes.push(
          `${outside} webcam(s) returned by Windy lay outside the requested area and were dropped. If this is every result, the provider's bbox ordering may differ from the documented one - run "npm run probe".`,
        );
      }
      if (totalKnown && records.length + outside < total) {
        notes.push(`Showing the ${records.length + outside} most popular of ${total} webcams in this area. Zoom in to see more.`);
      }
      return { records, skipped: skips.total + outside, notes };
    },

    async lookup(ctx, nativeId, signal) {
      const key = requireKey(ctx);
      if (!/^\d{1,12}$/.test(nativeId)) {
        throw new ConnectorError('invalid_request', 'Windy webcam ids are numeric.', { sourceId: WINDY_DEF.id });
      }
      const params = new URLSearchParams({ include: INCLUDE, lang: 'en' });
      const res = await httpRequest(
        `${WINDY_DEF.baseUrl}webcams/${nativeId}?${params.toString()}`,
        providerHttp(ctx, WINDY_DEF, { headers: { 'x-windy-api-key': key }, authenticated: true, timeoutMs: 15_000, ...(signal ? { signal } : {}) }),
      );
      const body = res.json();
      const webcam = isRecord(body) && Array.isArray(body.webcams) ? asArray(body.webcams)[0] : body;
      const expiresAt = new Date(ctx.now() + TOKEN_LIFETIME_MS[windyPlan(ctx.env.get('WINDY_WEBCAMS_PLAN'))]).toISOString();
      return normalizeWindyWebcam(webcam, iso(ctx), expiresAt, new SkipCounter());
    },
  };
}
