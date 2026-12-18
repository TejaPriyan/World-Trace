/**
 * Which viewer a camera gets, and when its still image is reloaded. The server has already decided what the camera
 * is (`CameraPlayback`); this only decides how the browser shows it, and falls back to "open at the provider" rather
 * than showing something that will not work or that the provider has not allowed.
 *
 * WORLDTRACE never proxies or mirrors camera media: the browser loads every stream, image and clip straight from
 * the provider.
 */
import type { CameraPlayback } from '../core/playback.ts';

/** Hosts whose official embeds may be framed. Mirrored in next.config.ts (a test keeps the two together). */
export const EMBED_HOSTS: readonly string[] = ['www.youtube.com', 'www.youtube-nocookie.com', 'webcams.windy.com'];

export interface EmbedSrc {
  src: string;
  host: string;
}

/** An embed URL that may be framed, or null. YouTube embeds use YouTube's own privacy-enhanced domain. */
export function embedSrc(url: string | null | undefined): EmbedSrc | null {
  if (!url) return null;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.username || u.password) return null;
  if (!EMBED_HOSTS.includes(u.hostname)) return null;
  if (u.hostname === 'www.youtube.com' || u.hostname === 'www.youtube-nocookie.com') {
    const m = /^\/embed\/([A-Za-z0-9_-]{6,20})$/.exec(u.pathname);
    if (!m) return null;
    const q = new URLSearchParams({ autoplay: '1', mute: '1', playsinline: '1', rel: '0' });
    return { src: `https://www.youtube-nocookie.com/embed/${m[1]}?${q.toString()}`, host: 'www.youtube-nocookie.com' };
  }
  return { src: u.toString(), host: u.hostname };
}

export interface SnapshotPlan {
  /** Milliseconds between reloads of the image. */
  everyMs: number;
  /**
   * True when the image address can carry a reload stamp, so the browser really fetches the image again. When false the
   * address is signed or fixed and is never changed; the page asks WORLDTRACE for a fresh link instead.
   */
  stampable: boolean;
  /** Whether the interval is the provider's own or WORLDTRACE's default. */
  basis: 'provider' | 'default';
  /** True when the URL expires, so the camera record must be read again to get a working link. */
  reloadRecord: boolean;
  /** When to read the record again, in milliseconds from now; null when it does not expire. */
  reloadRecordInMs: number | null;
  label: string;
}

export const MIN_SNAPSHOT_MS = 5_000;
export const DEFAULT_SNAPSHOT_MS = 60_000;

/**
 * An image address that is safe to change: plain http(s), no query string, no fragment, no credentials. A query string
 * often carries a signature or a token, and changing it can make the provider refuse the link, so those are never touched.
 */
export function canStampUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return (u.protocol === 'https:' || u.protocol === 'http:') && u.search === '' && u.hash === '' && !u.username && !u.password;
  } catch {
    return false;
  }
}

/**
 * The same address with a reload stamp. A browser reuses an image it already holds for an identical address, whatever
 * the provider's cache headers say, so without a changing address a "reload" would never reach the provider.
 */
export function withReloadStamp(url: string, stamp: number): string {
  if (!canStampUrl(url)) return url;
  const u = new URL(url);
  u.searchParams.set('_wt', String(Math.trunc(stamp)));
  return u.toString();
}

export function snapshotPlan(pb: Pick<CameraPlayback, 'refreshSec' | 'expiresAt' | 'expired' | 'url'>, nowMs: number): SnapshotPlan {
  const provider = typeof pb.refreshSec === 'number' && pb.refreshSec > 0;
  const everyMs = provider ? Math.max(MIN_SNAPSHOT_MS, Math.round((pb.refreshSec as number) * 1000)) : DEFAULT_SNAPSHOT_MS;
  const stampable = !pb.expiresAt && typeof pb.url === 'string' && canStampUrl(pb.url);
  const every = Math.round(everyMs / 1000);
  const fixed = " This provider's link is signed or fixed, so the picture changes only when the provider issues a new one.";
  const label = stampable
    ? provider
      ? `Reloads every ${every} s, the interval the provider states.`
      : `The provider does not state a refresh interval, so this page reloads every ${every} s.`
    : provider
      ? `Asks WORLDTRACE for a fresh image link every ${every} s, the interval the provider states.${fixed}`
      : `The provider does not state a refresh interval, so this page asks WORLDTRACE for a fresh image link every ${every} s.${fixed}`;
  let reloadRecordInMs: number | null = null;
  if (pb.expiresAt) {
    const t = Date.parse(pb.expiresAt);
    if (Number.isFinite(t)) reloadRecordInMs = pb.expired ? 0 : Math.max(MIN_SNAPSHOT_MS, t - nowMs - 30_000);
  }
  return { everyMs, stampable, basis: provider ? 'provider' : 'default', reloadRecord: reloadRecordInMs !== null, reloadRecordInMs, label };
}

export type ViewerPlan =
  | { kind: 'hls'; url: string }
  | { kind: 'dash'; url: string }
  | { kind: 'embed'; src: string; host: string }
  | { kind: 'snapshot'; url: string; refresh: SnapshotPlan }
  | { kind: 'clip'; url: string }
  /** Nothing to show inside the page; the provider's own page can be opened. */
  | { kind: 'link'; url: string; why: string }
  | { kind: 'none'; why: string };

const HTTP_BLOCKED = 'The provider serves this over plain http, which browsers block on an https page.';
const CORS_BLOCKED = "The provider's server does not allow other sites to play this stream, so it can only be watched on the provider's own page.";

export function planViewer(pb: CameraPlayback, nowMs: number): ViewerPlan {
  const out = (url: string | null, why: string): ViewerPlan => (url ? { kind: 'link', url, why } : { kind: 'none', why });
  const fallback = pb.viewerUrl ?? pb.embedUrl ?? pb.url;
  switch (pb.mode) {
    case 'hls':
    case 'dash':
      if (!pb.url) return { kind: 'none', why: 'The provider gave no stream address.' };
      if (pb.needsHttps) return out(pb.viewerUrl, HTTP_BLOCKED);
      if (pb.verification?.browserPlayable === 'blocked_by_cors') return out(pb.viewerUrl, CORS_BLOCKED);
      return { kind: pb.mode, url: pb.url };
    case 'youtube':
    case 'embed': {
      const e = embedSrc(pb.embedUrl);
      if (e) return { kind: 'embed', src: e.src, host: e.host };
      return out(pb.viewerUrl ?? pb.embedUrl, "This player is not on WORLDTRACE's list of embeddable providers, so it opens on the provider's page instead.");
    }
    case 'snapshot':
      if (!pb.url) return { kind: 'none', why: 'The provider gave no image address.' };
      if (pb.needsHttps) return out(pb.viewerUrl, HTTP_BLOCKED);
      return { kind: 'snapshot', url: pb.url, refresh: snapshotPlan(pb, nowMs) };
    case 'clip':
      if (!pb.url) return { kind: 'none', why: 'The provider gave no clip address.' };
      if (pb.needsHttps) return out(pb.viewerUrl, HTTP_BLOCKED);
      return { kind: 'clip', url: pb.url };
    case 'link':
      return out(fallback, "This camera is only available on the provider's own page.");
    default:
      return { kind: 'none', why: pb.label };
  }
}
