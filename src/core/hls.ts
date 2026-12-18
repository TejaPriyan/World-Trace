/**
 * Reads an HLS playlist (RFC 8216) and says what it can and cannot prove about "live".
 * Pure: the caller fetches the text (server side, through the SSRF-safe fetcher) and passes the current time.
 */

export type HlsVerdict =
  | 'live_confirmed' // open-ended playlist whose newest segment ended recently (needs EXT-X-PROGRAM-DATE-TIME)
  | 'live_likely' //    open-ended playlist, but segment recency cannot be established from the text alone
  | 'stalled' //        open-ended playlist whose newest segment ended long ago
  | 'not_live' //       closed playlist (ENDLIST / VOD): a recording
  | 'master_playlist' // lists variants only; the media playlists were not checked
  | 'invalid';

export interface HlsAnalysis {
  verdict: HlsVerdict;
  reason: string;
  kind: 'master' | 'media' | 'unknown';
  variantCount: number;
  ended: boolean;
  playlistType: string | null;
  targetDurationSec: number | null;
  mediaSequence: number | null;
  segmentCount: number;
  newestSegmentEndsAt: string | null;
  newestSegmentAgeSec: number | null;
}

const fmtSec = (s: number): string => (s < 120 ? `${Math.round(s)} s` : s < 7200 ? `${Math.round(s / 60)} min` : `${(s / 3600).toFixed(1)} h`);

export function analyzeHlsPlaylist(text: string, nowMs: number): HlsAnalysis {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/).map((l) => l.trim());
  const base: HlsAnalysis = {
    verdict: 'invalid',
    reason: 'The response is not an HLS playlist (it does not start with #EXTM3U).',
    kind: 'unknown',
    variantCount: 0,
    ended: false,
    playlistType: null,
    targetDurationSec: null,
    mediaSequence: null,
    segmentCount: 0,
    newestSegmentEndsAt: null,
    newestSegmentAgeSec: null,
  };
  if (lines[0] !== '#EXTM3U') return base;

  let variantCount = 0;
  let ended = false;
  let playlistType: string | null = null;
  let target: number | null = null;
  let sequence: number | null = null;
  let segments = 0;
  let pendingPdt: number | null = null;
  let pendingDur: number | null = null;
  let lastEnd: number | null = null;
  let sawPdt = false;

  for (const line of lines) {
    if (line === '') continue;
    if (line.startsWith('#EXT-X-STREAM-INF')) variantCount++;
    else if (line.startsWith('#EXT-X-ENDLIST')) ended = true;
    else if (line.startsWith('#EXT-X-PLAYLIST-TYPE:')) playlistType = line.slice('#EXT-X-PLAYLIST-TYPE:'.length).trim().toUpperCase() || null;
    else if (line.startsWith('#EXT-X-TARGETDURATION:')) {
      const n = Number(line.slice('#EXT-X-TARGETDURATION:'.length));
      target = Number.isFinite(n) ? n : null;
    } else if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      const n = Number(line.slice('#EXT-X-MEDIA-SEQUENCE:'.length));
      sequence = Number.isFinite(n) ? n : null;
    } else if (line.startsWith('#EXT-X-PROGRAM-DATE-TIME:')) {
      const t = Date.parse(line.slice('#EXT-X-PROGRAM-DATE-TIME:'.length).trim());
      if (Number.isFinite(t)) {
        pendingPdt = t;
        sawPdt = true;
      }
    } else if (line.startsWith('#EXTINF:')) {
      const d = Number.parseFloat(line.slice('#EXTINF:'.length));
      pendingDur = Number.isFinite(d) ? d : null;
    } else if (!line.startsWith('#')) {
      segments++;
      const start: number | null = pendingPdt ?? lastEnd;
      lastEnd = start !== null && pendingDur !== null ? start + pendingDur * 1000 : null;
      pendingPdt = null;
      pendingDur = null;
    }
  }

  if (variantCount > 0) {
    return {
      ...base,
      verdict: 'master_playlist',
      reason: `Master playlist with ${variantCount} variant(s). It does not say whether the stream is live; the media playlists were not checked.`,
      kind: 'master',
      variantCount,
    };
  }

  const result: HlsAnalysis = {
    ...base,
    kind: 'media',
    ended,
    playlistType,
    targetDurationSec: target,
    mediaSequence: sequence,
    segmentCount: segments,
  };
  if (ended || playlistType === 'VOD') {
    return { ...result, verdict: 'not_live', reason: 'The playlist is closed (EXT-X-ENDLIST or VOD), so it is a recording, not a live stream.' };
  }
  if (segments === 0) {
    return { ...result, verdict: 'invalid', reason: 'The playlist lists no media segments.' };
  }
  if (sawPdt && lastEnd !== null) {
    const ageSec = Math.round((nowMs - lastEnd) / 1000);
    const limit = Math.max(30, 3 * (target ?? 10));
    const withTime = { ...result, newestSegmentEndsAt: new Date(lastEnd).toISOString(), newestSegmentAgeSec: ageSec };
    return ageSec <= limit
      ? { ...withTime, verdict: 'live_confirmed', reason: `Open-ended playlist; its newest segment ended ${fmtSec(Math.max(0, ageSec))} ago.` }
      : { ...withTime, verdict: 'stalled', reason: `Open-ended playlist, but its newest segment ended ${fmtSec(ageSec)} ago, so the stream looks stalled.` };
  }
  return {
    ...result,
    verdict: 'live_likely',
    reason: 'Open-ended playlist (no EXT-X-ENDLIST), which is how live streams look, but it carries no segment times, so recency cannot be confirmed from the playlist alone.',
  };
}

/** Resolve the first variant playlist URL in an HLS master playlist, or null when none is valid http(s). */
export function firstHlsVariantUrl(text: string, baseUrl: string): string | null {
  const lines = text.replace(/^\ufeff/, '').split(/\r?\n/).map((l) => l.trim());
  if (lines[0] !== '#EXTM3U') return null;
  let expectUri = false;
  for (const line of lines) {
    if (line === '') continue;
    if (line.startsWith('#EXT-X-STREAM-INF')) {
      expectUri = true;
      continue;
    }
    if (!line.startsWith('#') && expectUri) {
      try {
        const resolved = new URL(line, baseUrl);
        return resolved.protocol === 'https:' || resolved.protocol === 'http:' ? resolved.href : null;
      } catch {
        return null;
      }
    }
  }
  return null;
}
