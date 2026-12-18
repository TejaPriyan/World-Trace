import type { CameraMeta } from '../../core/meta.ts';
import type { SkipCounter } from '../../core/record.ts';
import type { SourceDefinition } from '../../core/registry.ts';
import type { Confidence, LocationBasis, TrustBasis, WtRecord } from '../../core/types.ts';
import type { MediaEvidence } from './classify.ts';
import { pointOrNull } from '../../core/geo.ts';
import { isRecord, num, str, truncate } from '../../core/guards.ts';
import { makeRecord } from '../../core/record.ts';
import { safeUrlOrNull } from '../../core/url-safety.ts';
import { classifyMedia } from './classify.ts';

export type UrlMediaKind = 'hls' | 'dash' | 'video_file' | 'image' | 'other';

/** Guess what a URL points at from its path extension. Used for provider fields that may hold either kind. */
export function mediaKindFromUrl(url: string): UrlMediaKind {
  let path: string;
  try {
    path = new URL(url).pathname.toLowerCase();
  } catch {
    return 'other';
  }
  if (path.endsWith('.m3u8')) return 'hls';
  if (path.endsWith('.mpd')) return 'dash';
  if (/\.(mp4|webm|m4v|mov)$/.test(path)) return 'video_file';
  if (/\.(jpe?g|png|gif|webp)$/.test(path)) return 'image';
  return 'other';
}

/** A provider value that is only "present" when it is real: "Not Reported", "N/A" and similar placeholders become null. */
export function reported(v: unknown, maxLen = 2048): string | null {
  const s = str(v, maxLen);
  if (s === null) return null;
  return /^(not reported|not available|n\/a|na|null|none|undefined|unknown|-+)$/i.test(s) ? null : s;
}

/** A URL held either as a plain string or inside an object (`{ url }`, `{ embed }`, `{ src }`, `{ link }`, `{ href }`). */
export function urlOf(v: unknown): string | null {
  if (typeof v === 'string') return reported(v);
  if (isRecord(v)) return reported(v.url) ?? reported(v.embed) ?? reported(v.src) ?? reported(v.link) ?? reported(v.href);
  return null;
}

/** [lon, lat] of a GeoJSON Point-like value. Anything else gives nulls, which buildCameraRecord rejects. */
export function lonLatOf(g: unknown): { lon: unknown; lat: unknown } {
  if (isRecord(g) && Array.isArray(g.coordinates)) return { lon: g.coordinates[0], lat: g.coordinates[1] };
  return { lon: null, lat: null };
}

const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/;

export interface CameraInput {
  nativeId: string | number;
  title?: string | null;
  lon: unknown;
  lat: unknown;
  /** Exactly what the provider supplied. URLs are safety-checked here before they are stored. */
  media: MediaEvidence;
  provider: string;
  operator?: string | null;
  snapshotRefreshSec?: number | null;
  snapshotExpiresAt?: string | null;
  clipUrl?: string | null;
  thumbnailUrl?: string | null;
  road?: string | null;
  direction?: string | null;
  locationName?: string | null;
  country?: string | null;
  region?: string | null;
  inService?: boolean | null;
  /** Provider-supplied time of the newest image. Leave null when the provider does not say. */
  lastImageAt?: string | null;
  /** Provider-supplied "record updated" time. Not an image time, so it never makes a record look fresh. */
  publishedAt?: string | null;
  sourceUrl?: string | null;
  attribution?: string | null;
  /** How trustworthy the position is. Defaults to "reported" (the operator's own coordinates). */
  locationBasis?: LocationBasis;
  confidence?: Confidence | null;
  /** Keep the record even without valid coordinates (listed in the gallery, not placed on the map). */
  allowNoLocation?: boolean;
  playbackNotes?: string[];
  original?: Record<string, unknown>;
  transformations?: string[];
}

/**
 * Build a camera record. Returns null (and counts a skip) when the camera has no valid coordinates, unless
 * `allowNoLocation` is set. Every URL is passed through the URL safety check; one that fails is dropped with a
 * note, and the media type is then derived from what is left, so an unsafe stream URL can never leave a record
 * claiming "live video".
 */
export function buildCameraRecord(
  def: SourceDefinition,
  fetchedAt: string,
  input: CameraInput,
  skips: SkipCounter,
): WtRecord<CameraMeta> | null {
  const geometry = pointOrNull(num(input.lon), num(input.lat));
  if (!geometry && input.allowNoLocation !== true) {
    skips.add('invalid coordinates');
    return null;
  }
  const transformations = [...(input.transformations ?? [])];
  const clean = (label: string, v: string | null | undefined): string | null => {
    if (v === null || v === undefined || v === '') return null;
    const ok = safeUrlOrNull(v);
    if (!ok) transformations.push(`The ${label} URL supplied by the provider failed the URL safety check and was dropped.`);
    return ok;
  };

  const m = input.media;
  const hlsUrl = clean('HLS stream', m.hlsUrl);
  const dashUrl = clean('DASH stream', m.dashUrl);
  const videoFileUrl = clean('video file', m.videoFileUrl);
  const imageUrl = clean('still image', m.imageUrl);
  const timelapseUrl = clean('time-lapse', m.timelapseUrl);
  const providerEmbed = clean('embed', m.embedUrl);
  const viewerUrl = clean('viewer page', m.viewerUrl);
  const clipUrl = clean('clip', input.clipUrl);
  const thumbnailUrl = clean('thumbnail', input.thumbnailUrl);
  const youtubeVideoId = typeof m.youtubeVideoId === 'string' && YOUTUBE_ID.test(m.youtubeVideoId) ? m.youtubeVideoId : null;

  const { mediaType, basis } = classifyMedia({
    hlsUrl,
    dashUrl,
    videoFileUrl,
    imageUrl,
    timelapseUrl,
    embedUrl: providerEmbed,
    viewerUrl,
    youtubeVideoId,
    youtubeVerifiedLive: youtubeVideoId !== null && m.youtubeVerifiedLive === true,
    offline: m.offline === true,
  });

  const streamUrl = hlsUrl ?? dashUrl;
  const trust: TrustBasis =
    mediaType === 'live_video' || mediaType === 'youtube_live' || mediaType === 'snapshot'
      ? 'directly_observed'
      : mediaType === 'timelapse' || mediaType === 'external_viewer'
        ? 'provider_reported'
        : 'unverified';

  const meta: CameraMeta = {
    mediaType,
    mediaTypeBasis: basis,
    provider: input.provider,
    operator: input.operator ?? null,
    streamUrl,
    streamKind: hlsUrl ? 'hls' : dashUrl ? 'dash' : null,
    snapshotUrl: imageUrl,
    // Refresh interval and expiry describe the still image; they mean nothing once its URL has been dropped.
    snapshotRefreshSec: imageUrl ? (input.snapshotRefreshSec ?? null) : null,
    snapshotExpiresAt: imageUrl ? (input.snapshotExpiresAt ?? null) : null,
    clipUrl,
    embedUrl: youtubeVideoId ? `https://www.youtube.com/embed/${youtubeVideoId}` : providerEmbed,
    viewerUrl,
    youtubeVideoId,
    thumbnailUrl,
    road: input.road ?? null,
    direction: input.direction ?? null,
    locationName: input.locationName ?? null,
    country: input.country ?? null,
    region: input.region ?? null,
    inService: input.inService ?? null,
    lastImageAt: input.lastImageAt ?? null,
    playbackNotes: input.playbackNotes ?? [],
    attribution: input.attribution ?? def.attribution ?? null,
  };

  const title = truncate(input.title?.trim() || input.locationName?.trim() || `Camera ${input.nativeId}`, 200);
  const summary = [input.road, input.direction, input.locationName]
    .filter((x): x is string => Boolean(x) && x !== title)
    .join(' · ');
  return makeRecord<CameraMeta>(def, fetchedAt, {
    nativeId: input.nativeId,
    title,
    summary: summary || null,
    geometry,
    locationBasis: input.locationBasis ?? 'reported',
    observedAt: input.lastImageAt ?? null,
    publishedAt: input.publishedAt ?? null,
    sourceUrl: safeUrlOrNull(input.sourceUrl) ?? viewerUrl,
    trust,
    confidence: input.confidence ?? null,
    meta,
    ...(input.original ? { original: input.original } : {}),
    transformations,
  });
}
