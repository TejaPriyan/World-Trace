/**
 * Server-side check of an HLS playlist, so the UI can say "live" only when something has looked. It fetches the
 * small playlist text through the SSRF-safe fetcher (never a user-typed URL, never media segments) and reads it with
 * the pure playlist analyser. When a stream points to a master playlist, it follows one variant playlist to inspect
 * the actual media list. When an open-ended media playlist omits EXT-X-PROGRAM-DATE-TIME, a second check after one
 * segment interval confirms liveness if and only if EXT-X-MEDIA-SEQUENCE has advanced. It does not proxy video.
 *
 * A check that could not be completed is reported as "check_failed", which is NOT the same as "not live": the
 * provider may refuse a data-centre address while serving browsers perfectly well.
 */
import type { PlaybackVerification } from '../core/playback.ts';
import type { AppContext, VerifyCacheEntry } from './app.ts';
import { ConnectorError } from '../core/errors.ts';
import { analyzeHlsPlaylist, firstHlsVariantUrl } from '../core/hls.ts';
import { browserPlayableFromCors } from '../core/playback.ts';
import { redactText } from '../core/redact.ts';

const CACHE_MS = 60_000;
const CACHE_MAX = 500;
const SEQ_WINDOW_MS = 120_000;

function combinePlayability(
  a: PlaybackVerification['browserPlayable'],
  b: PlaybackVerification['browserPlayable'],
): PlaybackVerification['browserPlayable'] {
  if (a === 'blocked_by_cors' || b === 'blocked_by_cors') return 'blocked_by_cors';
  if (a === 'likely' && b === 'likely') return 'likely';
  return 'unknown';
}

export async function verifyHls(app: AppContext, url: string, origin: string | null): Promise<PlaybackVerification> {
  const nowMs = app.rt.now();
  const key = `${url}|${origin ?? ''}`;
  const hit = app.verifyCache.get(key);
  if (hit && nowMs - hit.atMs < (hit.ttlMs ?? CACHE_MS)) return hit.value;

  const checkedAt = new Date(nowMs).toISOString();
  const unfinished = (reason: string): PlaybackVerification => ({
    checkedAt,
    method: 'hls-playlist',
    verdict: 'check_failed',
    reason,
    newestSegmentAgeSec: null,
    playlistKind: 'unknown',
    corsAllowOrigin: null,
    browserPlayable: 'unknown',
  });

  const fetchOpts = {
    accept: 'application/vnd.apple.mpegurl, application/x-mpegURL;q=0.9, */*;q=0.5',
    maxBytes: 256 * 1024,
    timeoutMs: 8000,
    userAgent: app.rt.userAgent,
    ...(origin ? { origin } : {}),
  };

  let value: PlaybackVerification;
  let ttlMs = CACHE_MS;
  let nextSeq: VerifyCacheEntry['seq'] = hit?.seq;

  try {
    const res = await app.safeFetch(url, fetchOpts);
    if (res.ok) {
      let cors = res.headers['access-control-allow-origin'] ?? null;
      let playable = browserPlayableFromCors(cors, origin);
      let a = analyzeHlsPlaylist(res.text, nowMs);

      if (a.kind === 'master') {
        const variantUrl = firstHlsVariantUrl(res.text, res.finalUrl || url);
        if (variantUrl) {
          try {
            const varRes = await app.safeFetch(variantUrl, fetchOpts);
            if (varRes.ok) {
              const varCors = varRes.headers['access-control-allow-origin'] ?? null;
              playable = combinePlayability(playable, browserPlayableFromCors(varCors, origin));
              if (varCors) cors = varCors;
              a = analyzeHlsPlaylist(varRes.text, nowMs);
            } else if (varRes.status === 404 || varRes.status === 410) {
              a = {
                ...a,
                verdict: 'not_live',
                reason: `The variant playlist answered HTTP ${varRes.status}: the stream is not there.`,
              };
            }
          } catch {
            // Keep the master playlist analysis when the variant check cannot complete.
          }
        }
      }

      if (a.verdict === 'live_likely' && a.mediaSequence !== null) {
        const seqNum = a.mediaSequence;
        const prev = hit?.seq;
        const stallMs = Math.max(30_000, 3 * (a.targetDurationSec ?? 10) * 1000);
        if (prev && nowMs > prev.atMs && nowMs - prev.atMs <= SEQ_WINDOW_MS) {
          const elapsedSec = Math.max(1, Math.round((nowMs - prev.atMs) / 1000));
          if (seqNum > prev.mediaSequence) {
            a = {
              ...a,
              verdict: 'live_confirmed',
              newestSegmentAgeSec: elapsedSec,
              reason: `Open-ended playlist; media sequence advanced from ${prev.mediaSequence} to ${seqNum} in ${elapsedSec} s.`,
            };
            nextSeq = { mediaSequence: seqNum, targetDurationSec: a.targetDurationSec, atMs: nowMs };
          } else if (nowMs - prev.atMs > stallMs) {
            a = {
              ...a,
              verdict: 'stalled',
              newestSegmentAgeSec: elapsedSec,
              reason: `Open-ended playlist, but media sequence ${seqNum} has not advanced for ${elapsedSec} s.`,
            };
            nextSeq = prev;
          } else {
            ttlMs = 4000;
            nextSeq = prev;
          }
        } else {
          ttlMs = Math.min(12_000, Math.max(4000, Math.round(((a.targetDurationSec ?? 10) * 1000) / 2)));
          nextSeq = { mediaSequence: seqNum, targetDurationSec: a.targetDurationSec, atMs: nowMs };
        }
      }

      value = {
        checkedAt,
        method: 'hls-playlist',
        verdict: a.verdict,
        reason: a.reason,
        newestSegmentAgeSec: a.newestSegmentAgeSec,
        playlistKind: a.kind,
        corsAllowOrigin: cors,
        browserPlayable: playable,
      };
    } else if (res.status === 404 || res.status === 410) {
      value = { ...unfinished(`The provider answered HTTP ${res.status}: the playlist is not there.`), verdict: 'not_live' };
    } else {
      value = unfinished(`The provider answered HTTP ${res.status} to the server-side check. That does not show whether the stream plays in a browser.`);
    }
  } catch (e) {
    if (e instanceof ConnectorError) {
      value = unfinished(`The server-side check could not complete: ${redactText(e.message, app.rt.secrets)}`);
    } else {
      app.rt.log.error('hls verify crashed', { error: e instanceof Error ? { name: e.name, message: e.message, stack: e.stack } : String(e) });
      value = unfinished('The server-side check failed unexpectedly.');
    }
  }

  app.verifyCache.delete(key);
  app.verifyCache.set(key, { atMs: nowMs, ttlMs, value, ...(nextSeq ? { seq: nextSeq } : {}) });
  while (app.verifyCache.size > CACHE_MAX) {
    const oldest = app.verifyCache.keys().next();
    if (oldest.done) break;
    app.verifyCache.delete(oldest.value);
  }
  return value;
}
