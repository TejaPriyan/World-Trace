/**
 * What a camera record can honestly be shown as. Pure: no network, no DOM. The API route and the browser UI both
 * use it, so the words on screen come from one place.
 *
 * The rules (spec: cameras are the highest priority, and a snapshot must never be labelled live video):
 *  - A still image is "SNAPSHOT". It is never "LIVE", whatever the provider's marketing says.
 *  - "LIVE" needs evidence: a server-side playlist check that found a current open-ended playlist, or YouTube's
 *    own live flag. A provider-supplied stream URL that has not been checked is only "STREAM".
 *  - "NOT LIVE" is shown when the playlist check says the stream is a recording or has stalled.
 *  - WORLDTRACE never proxies or mirrors camera media: the browser loads it straight from the provider.
 */
import type { HlsAnalysis, HlsVerdict } from './hls.ts';
import type { CameraMediaType, CameraMeta } from './meta.ts';
import type { WtRecord } from './types.ts';

export type PlaybackMode = 'hls' | 'dash' | 'youtube' | 'embed' | 'snapshot' | 'clip' | 'link' | 'none';
export type PlaybackBadge = 'LIVE' | 'STREAM' | 'LIVE · YOUTUBE' | 'SNAPSHOT' | 'TIME-LAPSE' | 'PLAYER LINK' | 'OFFLINE' | 'UNVERIFIED' | 'NOT LIVE';
/**
 * confirmed       a playlist check found an open-ended playlist whose newest segment is recent
 * reported        a source other than us says it is live (YouTube Data API, at its last check)
 * unconfirmed     the provider offers a stream; nobody has checked that it is playing
 * not_live        the playlist check found a recording or a stalled stream
 * not_applicable  not a video stream (snapshot, link, ...)
 */
export type LiveStatus = 'confirmed' | 'reported' | 'unconfirmed' | 'not_live' | 'not_applicable';

export interface PlaybackVerification {
  checkedAt: string;
  method: 'hls-playlist';
  /**
   * The playlist reader's verdict, or "check_failed" when the server could not complete the check (the provider
   * refused our request, a network error, the safety check refused the address). A failed check says nothing about
   * whether the stream plays in a browser, so it never turns a stream into "NOT LIVE".
   */
  verdict: HlsVerdict | 'check_failed';
  reason: string;
  newestSegmentAgeSec: number | null;
  playlistKind: HlsAnalysis['kind'];
  /** The Access-Control-Allow-Origin value the provider sent for the playlist (null when it sent none). */
  corsAllowOrigin: string | null;
  /** Whether a browser on the WORLDTRACE origin is likely to be allowed to read the playlist. */
  browserPlayable: 'likely' | 'blocked_by_cors' | 'unknown';
}

export interface CameraPlayback {
  id: string;
  title: string;
  mediaType: CameraMediaType;
  mediaTypeBasis: string;
  mode: PlaybackMode;
  badge: PlaybackBadge;
  liveStatus: LiveStatus;
  /** One honest sentence for the viewer. */
  label: string;
  /** Media URL the BROWSER loads directly from the provider (stream, still image or clip). */
  url: string | null;
  embedUrl: string | null;
  viewerUrl: string | null;
  refreshSec: number | null;
  expiresAt: string | null;
  /** True when the still's URL has passed its stated expiry and the record must be reloaded. */
  expired: boolean;
  lastImageAt: string | null;
  imageAgeSec: number | null;
  /** True when the media URL is plain http: an https page's browser will refuse it as mixed content. */
  needsHttps: boolean;
  /** Always false. WORLDTRACE does not proxy or mirror camera media. */
  proxied: false;
  verification: PlaybackVerification | null;
  notes: string[];
  attribution: string | null;
}

export function formatDuration(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  if (s < 90) return `${s} s`;
  if (s < 5400) return `${Math.round(s / 60)} min`;
  if (s < 129_600) return `${(s / 3600).toFixed(1)} h`;
  return `${(s / 86_400).toFixed(1)} d`;
}

/** Would a browser on `origin` be allowed to read a response that carried this Access-Control-Allow-Origin value? */
export function browserPlayableFromCors(allowOrigin: string | null | undefined, origin: string | null): PlaybackVerification['browserPlayable'] {
  if (allowOrigin === '*') return 'likely';
  if (origin === null) return 'unknown';
  if (!allowOrigin) return 'blocked_by_cors';
  return allowOrigin.split(',').map((s) => s.trim()).includes(origin) ? 'likely' : 'blocked_by_cors';
}

function liveStatusForVerdict(v: PlaybackVerification['verdict']): LiveStatus {
  switch (v) {
    case 'live_confirmed':
      return 'confirmed';
    case 'stalled':
    case 'not_live':
    case 'invalid':
      return 'not_live';
    default:
      return 'unconfirmed'; // live_likely, master_playlist, check_failed
  }
}

/** True for a record the camera connectors produced (they always fill the camera meta). */
export function isCameraRecord(rec: WtRecord): rec is WtRecord<CameraMeta> {
  const m = rec.meta as Record<string, unknown>;
  return rec.category === 'camera' && typeof m.mediaType === 'string' && Array.isArray(m.playbackNotes);
}

export function describePlayback(rec: WtRecord<CameraMeta>, nowMs: number, verification: PlaybackVerification | null = null): CameraPlayback {
  const m = rec.meta;
  const notes = [...m.playbackNotes, 'WORLDTRACE does not proxy or mirror camera media: your browser loads it directly from the provider.'];
  const expiresMs = m.snapshotExpiresAt ? Date.parse(m.snapshotExpiresAt) : NaN;
  const lastImageMs = m.lastImageAt ? Date.parse(m.lastImageAt) : NaN;
  const base = {
    id: rec.id,
    title: rec.title,
    mediaType: m.mediaType,
    mediaTypeBasis: m.mediaTypeBasis,
    embedUrl: m.embedUrl,
    viewerUrl: m.viewerUrl,
    refreshSec: null as number | null,
    expiresAt: null as string | null,
    expired: false,
    lastImageAt: m.lastImageAt,
    imageAgeSec: Number.isFinite(lastImageMs) ? Math.max(0, Math.round((nowMs - lastImageMs) / 1000)) : null,
    proxied: false as const,
    verification,
    notes,
    attribution: m.attribution,
  };
  const http = (u: string | null): boolean => u !== null && u.startsWith('http:');

  switch (m.mediaType) {
    case 'live_video': {
      const status = verification ? liveStatusForVerdict(verification.verdict) : 'unconfirmed';
      const url = m.streamUrl;
      const badge: PlaybackBadge = status === 'confirmed' ? 'LIVE' : status === 'not_live' ? 'NOT LIVE' : 'STREAM';
      let label: string;
      if (status === 'confirmed') {
        label = `Live video. The stream's playlist was checked and its newest segment is ${verification?.newestSegmentAgeSec !== null && verification?.newestSegmentAgeSec !== undefined ? formatDuration(verification.newestSegmentAgeSec) : 'recent'} old.`;
      } else if (status === 'not_live') {
        label = `The provider offers a stream, but it does not look live: ${verification?.reason ?? 'the playlist check failed'}`;
      } else if (verification) {
        label = `The provider offers a stream. ${verification.reason}`;
      } else {
        label = 'The provider offers a live stream. Whether it is playing right now is only known once the player loads it.';
      }
      return { ...base, mode: m.streamKind === 'dash' ? 'dash' : 'hls', badge, liveStatus: status, label, url, needsHttps: http(url) };
    }
    case 'youtube_live':
      return {
        ...base,
        mode: 'youtube',
        badge: 'LIVE · YOUTUBE',
        liveStatus: 'reported',
        label: 'A YouTube live broadcast that allows embedding. YouTube reported it live when it was last checked; it may have ended since.',
        url: null,
        needsHttps: false,
      };
    case 'snapshot': {
      const url = m.snapshotUrl;
      const expired = Number.isFinite(expiresMs) && expiresMs <= nowMs;
      const refresh = m.snapshotRefreshSec;
      const age = base.imageAgeSec;
      const parts = ['A still image, not a video stream.'];
      if (refresh !== null) parts.push(`The provider refreshes it about every ${formatDuration(refresh)}.`);
      else parts.push('The provider does not say how often it is refreshed.');
      if (age !== null) parts.push(`The image is ${formatDuration(age)} old.`);
      else parts.push('The provider does not say when the image was taken.');
      if (expired) parts.push('Its link has expired; reload this camera to get a new one.');
      return {
        ...base,
        mode: 'snapshot',
        badge: 'SNAPSHOT',
        liveStatus: 'not_applicable',
        label: parts.join(' '),
        url,
        refreshSec: refresh,
        expiresAt: m.snapshotExpiresAt,
        expired,
        needsHttps: http(url),
      };
    }
    case 'timelapse':
      return {
        ...base,
        mode: m.clipUrl ? 'clip' : 'link',
        badge: 'TIME-LAPSE',
        liveStatus: 'not_applicable',
        label: 'A time-lapse the provider made from past images. It is not live.',
        url: m.clipUrl,
        needsHttps: http(m.clipUrl),
      };
    case 'external_viewer':
      return {
        ...base,
        mode: m.embedUrl ? 'embed' : 'link',
        badge: 'PLAYER LINK',
        liveStatus: 'not_applicable',
        label: m.embedUrl
          ? "The provider's own player. What it shows has not been verified here."
          : "Opens the provider's own page. What it shows has not been verified here.",
        url: null,
        needsHttps: false,
      };
    case 'unavailable':
      return { ...base, mode: 'none', badge: 'OFFLINE', liveStatus: 'not_applicable', label: 'The provider marks this camera as offline or out of service.', url: null, needsHttps: false };
    default:
      return {
        ...base,
        mode: m.viewerUrl ? 'link' : 'none',
        badge: 'UNVERIFIED',
        liveStatus: 'not_applicable',
        label: 'Nothing confirms what this camera offers, so it is not shown as live video.',
        url: null,
        needsHttps: false,
      };
  }
}
