'use client';
/**
 * Shows one camera the way its record says it can honestly be shown:
 *   live video (HLS or DASH)  -> a video element; HLS uses hls.js, or the browser's own player where it has one
 *   YouTube / provider embed  -> the provider's official iframe, sandboxed, on the hosts the page's CSP allows
 *   snapshot                  -> an image, reloaded at the provider's stated interval, always labelled SNAPSHOT
 *   clip (time-lapse)         -> a looping video, labelled as not live
 *   anything else             -> the reason, and a link to the provider's own page
 * The page never proxies or mirrors camera media: the browser loads it straight from the provider.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { httpUrlOrNull } from '@/core/guards';
import type { CameraPlayback } from '@/core/playback';
import { describeErrors, fetchCameraStream } from '@/lib/api-client';
import { cn } from '@/lib/cn';
import { formatAgo, formatUtc } from '@/lib/format';
import { planViewer, withReloadStamp } from '@/lib/media';
import type { SnapshotPlan } from '@/lib/media';
import { PALETTE } from '@/lib/theme';
import { MEDIA_BADGE_COLOR } from '@/lib/trust';
import { useApp, useNow } from '../app-context';
import { ExternalLink, RefreshCw, Video } from '../icons';
import { Badge, Button, Notice } from '../ui/primitives';

/* ------------------------------------------------------------------ */
/* Video playback (HLS and DASH)                                       */
/* ------------------------------------------------------------------ */

export interface PlayerState {
  phase: 'loading' | 'playing' | 'error';
  message: string | null;
}

interface HlsErrorData {
  fatal?: boolean;
  type?: string;
  details?: string;
  response?: { code?: number };
}

/** The part of dash.js that is used here. */
interface DashPlayer {
  initialize(view: HTMLVideoElement, source: string, autoPlay: boolean): void;
  on(event: string, handler: (e: unknown) => void): void;
  reset(): void;
}
interface DashModule {
  MediaPlayer(): { create(): DashPlayer };
}

const NATIVE_HLS = 'application/vnd.apple.mpegurl';

function hlsMessage(d: HlsErrorData): string {
  const code = d.response?.code;
  if (d.details === 'manifestLoadError' || d.details === 'levelLoadError') {
    return code ? `The provider answered HTTP ${code} for the stream's playlist.` : "The stream's playlist could not be loaded. The provider may be offline or may not allow other sites to play it.";
  }
  if (d.type === 'mediaError') return 'The video data could not be decoded.';
  return `The stream stopped (${d.details ?? 'unknown error'}).`;
}

/** Attach a stream to a <video>. Cleans up fully when the address changes or the viewer goes away. */
export function useStreamPlayer(
  kind: 'hls' | 'dash' | null,
  url: string | null,
  videoRef: RefObject<HTMLVideoElement | null>,
  retryKey = 0,
): PlayerState {
  const streamKey = kind && url ? `${kind}:${url}#${retryKey}` : null;
  const [raw, setRaw] = useState<{ key: string | null; phase: PlayerState['phase']; message: string | null }>({
    key: null,
    phase: 'loading',
    message: null,
  });

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !kind || !url || !streamKey) return;
    let disposed = false;
    let cleanup: (() => void) | null = null;
    const fail = (message: string): void => {
      if (!disposed) setRaw({ key: streamKey, phase: 'error', message });
    };
    const onPlaying = (): void => {
      if (!disposed) setRaw({ key: streamKey, phase: 'playing', message: null });
    };
    const onVideoError = (): void => fail('The browser could not play this stream.');
    video.addEventListener('playing', onPlaying);
    video.addEventListener('error', onVideoError);

    const start = async (): Promise<void> => {
      if (kind === 'hls') {
        const { default: Hls } = await import('hls.js');
        if (disposed) return;
        if (Hls.isSupported()) {
          // Prefer hls.js over canPlayType("application/vnd.apple.mpegurl") === "maybe": desktop Chrome 158+ reports
          // "maybe" even though its built-in demuxer rejects .m3u8 playlists with DEMUXER_ERROR_COULD_NOT_PARSE.
          const hls = new Hls({ lowLatencyMode: true, backBufferLength: 30 });
          let hlsDestroyed = false;
          const destroyHls = (): void => {
            if (hlsDestroyed) return;
            hlsDestroyed = true;
            hls.destroy();
          };
          let recoveries = 0;
          hls.on(Hls.Events.ERROR, (_event: unknown, data: HlsErrorData) => {
            if (!data.fatal) return;
            if (data.type === Hls.ErrorTypes.NETWORK_ERROR && recoveries < 2) {
              recoveries++;
              hls.startLoad();
              return;
            }
            if (data.type === Hls.ErrorTypes.MEDIA_ERROR && recoveries < 4) {
              recoveries++;
              hls.recoverMediaError();
              return;
            }
            fail(hlsMessage(data));
            destroyHls();
          });
          hls.loadSource(url);
          hls.attachMedia(video);
          void video.play().catch(() => undefined);
          cleanup = destroyHls;
          return;
        }
        if (video.canPlayType(NATIVE_HLS)) {
          video.src = url; // iOS Safari (where MediaSource is unavailable) plays HLS natively
          void video.play().catch(() => undefined);
          cleanup = () => {
            video.removeAttribute('src');
            video.load();
          };
          return;
        }
        return fail('This browser cannot play HLS video.');
      }
      const mod = (await import('dashjs')) as unknown as { default?: DashModule } & Partial<DashModule>;
      if (disposed) return;
      const dash = (mod.default ?? mod) as DashModule;
      const player = dash.MediaPlayer().create();
      player.on('error', () => fail('The DASH stream could not be played.'));
      player.initialize(video, url, true);
      cleanup = () => player.reset();
    };
    start().catch(() => fail('The player could not be started.'));

    return () => {
      disposed = true;
      video.removeEventListener('playing', onPlaying);
      video.removeEventListener('error', onVideoError);
      cleanup?.();
    };
  }, [kind, url, videoRef, streamKey]);

  if (!streamKey || raw.key !== streamKey) return { phase: 'loading', message: null };
  return { phase: raw.phase, message: raw.message };
}

/* ------------------------------------------------------------------ */
/* The pieces                                                          */
/* ------------------------------------------------------------------ */

const FRAME = 'relative aspect-video w-full overflow-hidden rounded-md border border-line bg-ink';

function VideoView({ kind, url, title, compact }: { kind: 'hls' | 'dash'; url: string; title: string; compact: boolean }) {
  const ref = useRef<HTMLVideoElement>(null);
  const [attempt, setAttempt] = useState(0);
  const state = useStreamPlayer(kind, url, ref, attempt);
  return (
    <div className={FRAME}>
      <video ref={ref} aria-label={title} className="h-full w-full object-contain" muted playsInline autoPlay controls={!compact} />
      {state.phase === 'loading' ? <div className="absolute inset-0 grid place-items-center text-[12px] text-muted">Connecting to the stream…</div> : null}
      {state.phase === 'error' ? (
        <div className={cn('absolute inset-0 grid place-items-center overflow-y-auto bg-ink/90 text-center', compact ? 'p-2 text-[11.5px]' : 'p-3 text-[12.5px]')}>
          <div>
            <p className="font-medium text-caution">Not playing</p>
            <p className="mt-0.5 text-muted">{state.message}</p>
            <Button className="mt-2" size="sm" onClick={() => setAttempt((n) => n + 1)}>
              <RefreshCw size={13} /> Try again
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function EmbedView({ src, host, title }: { src: string; host: string; title: string }) {
  return (
    <div>
      <div className={FRAME}>
        <iframe
          src={src}
          title={title}
          className="absolute inset-0 h-full w-full border-0"
          sandbox="allow-scripts allow-same-origin allow-presentation allow-popups"
          allow="autoplay; encrypted-media; picture-in-picture; fullscreen"
          referrerPolicy="strict-origin-when-cross-origin"
          loading="lazy"
        />
      </div>
      <p className="caption mt-1">Official player from {host}. It runs on the provider&apos;s page, under the provider&apos;s terms.</p>
    </div>
  );
}

function SnapshotView({ url, plan, title, compact, lastImageAt, onNeedRecordRefresh }: { url: string; plan: SnapshotPlan; title: string; compact: boolean; lastImageAt: string | null; onNeedRecordRefresh?: () => void }) {
  const [reload, setReload] = useState({ n: 0, at: 0 });
  const [loadedAtMs, setLoadedAtMs] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);
  const now = useNow(5000);

  // At the provider's interval, and not while the tab is hidden. An address that can carry a reload stamp is fetched
  // again with a new stamp; one that cannot (signed or fixed) is left alone and WORLDTRACE is asked for a fresh link.
  // Any prior transient load error is cleared so the tile recovers automatically on the next interval tick.
  useEffect(() => {
    const t = window.setInterval(() => {
      if (document.hidden) return;
      setFailed(false);
      if (plan.stampable) setReload((r) => ({ n: r.n + 1, at: Date.now() }));
      else onNeedRecordRefresh?.();
    }, plan.everyMs);
    return () => window.clearInterval(t);
  }, [plan.everyMs, plan.stampable, url, onNeedRecordRefresh]);

  // An expiring link: ask for the record again shortly before it expires.
  useEffect(() => {
    if (plan.reloadRecordInMs === null || !onNeedRecordRefresh) return;
    const t = window.setTimeout(onNeedRecordRefresh, plan.reloadRecordInMs);
    return () => window.clearTimeout(t);
  }, [plan.reloadRecordInMs, onNeedRecordRefresh, url]);

  const src = plan.stampable && reload.n > 0 ? withReloadStamp(url, reload.at) : url;

  return (
    <div>
      <div className={FRAME}>
        {failed ? (
          <div className={cn('absolute inset-0 grid place-items-center overflow-y-auto text-center', compact ? 'p-2 text-[11.5px]' : 'p-3 text-[12.5px]')}>
            <div>
              <p className="font-medium text-caution">The image did not load</p>
              <p className="mt-0.5 text-muted">The provider may have removed it, the link may have expired, or the provider may not allow other sites to show it.</p>
              <Button
                className="mt-2"
                size="sm"
                onClick={() => {
                  setFailed(false);
                  setReload((r) => ({ n: r.n + 1, at: Date.now() }));
                  onNeedRecordRefresh?.();
                }}
              >
                <RefreshCw size={13} /> Try again
              </Button>
            </div>
          </div>
        ) : (
          // eslint-disable-next-line @next/next/no-img-element -- a provider's still, loaded straight from the provider; updated in-place without a changing key so refreshes do not flash blank
          <img
            src={src}
            alt={`Latest still image from ${title}`}
            referrerPolicy="no-referrer"
            decoding="async"
            className="h-full w-full object-contain"
            onLoad={() => {
              setFailed(false);
              setLoadedAtMs(Date.now());
            }}
            onError={() => setFailed(true)}
          />
        )}
      </div>
      {compact ? null : (
        <div className="caption mt-1 space-y-0.5">
          <p>
            <strong className="font-semibold text-caution">Still image, not live video.</strong> {plan.label}
          </p>
          <p>
            Image time at the provider: {lastImageAt ? `${formatUtc(lastImageAt)} (${formatAgo(lastImageAt, now)})` : 'not reported'}.
            {loadedAtMs !== null ? ` Requested by your browser ${formatAgo(new Date(loadedAtMs).toISOString(), now)}.` : ''}
          </p>
        </div>
      )}
    </div>
  );
}

function ClipView({ url, title, compact }: { url: string; title: string; compact: boolean }) {
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  return (
    <div>
      <div className={FRAME}>
        {failed ? (
          <div className={cn('absolute inset-0 grid place-items-center overflow-y-auto text-center', compact ? 'p-2 text-[11.5px]' : 'p-3 text-[12.5px]')}>
            <div>
              <p className="font-medium text-caution">The clip did not load</p>
              <p className="mt-0.5 text-muted">The link may have expired, or the provider may not allow other sites to play it.</p>
              <Button
                className="mt-2"
                size="sm"
                onClick={() => {
                  setFailed(false);
                  setAttempt((n) => n + 1);
                }}
              >
                <RefreshCw size={13} /> Try again
              </Button>
            </div>
          </div>
        ) : (
          <video key={`${url}#${attempt}`} src={url} aria-label={title} className="h-full w-full object-contain" muted loop playsInline autoPlay controls={!compact} onError={() => setFailed(true)} />
        )}
      </div>
      {compact ? null : <p className="caption mt-1">A recorded time-lapse. It is not live.</p>}
    </div>
  );
}

function LinkBox({ why, url, compact }: { why: string; url: string | null; compact: boolean }) {
  const href = httpUrlOrNull(url);
  return (
    <div className={cn(FRAME, 'grid place-items-center p-4 text-center')}>
      <div className="max-w-[34ch]">
        <Video size={compact ? 18 : 24} className="mx-auto text-muted" aria-hidden="true" />
        <p className="mt-2 text-[12.5px] leading-snug text-muted">{why}</p>
        {href ? (
          <a className="mt-2 inline-flex h-7 items-center gap-1.5 rounded-md border border-line px-2 text-[12.5px] font-medium text-fg hover:bg-raised" href={href} target="_blank" rel="noopener noreferrer">
            Open on the provider&apos;s page <ExternalLink size={13} />
          </a>
        ) : null}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* The viewer                                                          */
/* ------------------------------------------------------------------ */

export interface CameraViewerProps {
  playback: CameraPlayback;
  /** Smaller chrome, for the camera wall. */
  compact?: boolean;
  /** The server was asked to check an HLS stream; this is the new description. */
  onPlayback?: (next: CameraPlayback) => void;
  /** A snapshot link is about to expire: read the record again for a fresh one. */
  onNeedRecordRefresh?: () => void;
}

export function CameraViewer({ playback: pb, compact = false, onPlayback, onNeedRecordRefresh }: CameraViewerProps) {
  const { deps } = useApp();
  const nowMs = useNow(15_000);
  const [check, setCheck] = useState<{ forId: string; state: 'idle' | 'checking' | 'failed'; message: string | null }>({
    forId: '',
    state: 'idle',
    message: null,
  });
  const checkRef = useRef<{ ctl: AbortController; timer: number | null } | null>(null);
  const plan = useMemo(() => planViewer(pb, nowMs), [pb, nowMs]);
  const badgeColor = MEDIA_BADGE_COLOR[pb.badge] ?? PALETTE.muted;
  const viewerHref = httpUrlOrNull(pb.viewerUrl);
  const canCheck = pb.mode === 'hls' && (pb.verification === null || pb.verification.verdict === 'live_likely') && !!onPlayback;
  const activeCheck = check.forId === pb.id ? check : { state: 'idle' as const, message: null };

  const abortCheck = useCallback((): void => {
    const active = checkRef.current;
    if (!active) return;
    if (active.timer !== null) window.clearTimeout(active.timer);
    active.ctl.abort();
    checkRef.current = null;
  }, []);

  useEffect(() => {
    return () => abortCheck();
  }, [pb.id, abortCheck]);

  const runCheck = async (): Promise<void> => {
    abortCheck();
    const targetId = pb.id;
    const ctl = new AbortController();
    checkRef.current = { ctl, timer: null };
    setCheck({ forId: targetId, state: 'checking', message: null });

    const res = await fetchCameraStream(deps, targetId, { verify: true }, ctl.signal);
    if (ctl.signal.aborted || checkRef.current?.ctl !== ctl) return;

    if (res.kind === 'ok') {
      const next = res.data.playback;
      onPlayback?.(next);
      if (next.verification?.verdict === 'live_likely') {
        const timer = window.setTimeout(() => {
          if (ctl.signal.aborted || checkRef.current?.ctl !== ctl) return;
          checkRef.current = { ctl, timer: null };
          void fetchCameraStream(deps, targetId, { verify: true }, ctl.signal).then((res2) => {
            if (ctl.signal.aborted || checkRef.current?.ctl !== ctl) return;
            checkRef.current = null;
            if (res2.kind === 'ok') {
              onPlayback?.(res2.data.playback);
              setCheck({ forId: targetId, state: 'idle', message: null });
            } else if (res2.kind === 'failed') {
              setCheck({ forId: targetId, state: 'failed', message: describeErrors(res2.errors) });
            } else {
              setCheck({ forId: targetId, state: 'idle', message: null });
            }
          });
        }, 11_500);
        checkRef.current = { ctl, timer };
      } else {
        checkRef.current = null;
        setCheck({ forId: targetId, state: 'idle', message: null });
      }
    } else if (res.kind === 'failed') {
      checkRef.current = null;
      setCheck({ forId: targetId, state: 'failed', message: describeErrors(res.errors) });
    } else {
      checkRef.current = null;
      setCheck({ forId: targetId, state: 'idle', message: null });
    }
  };

  let media;
  switch (plan.kind) {
    case 'hls':
    case 'dash':
      media = <VideoView kind={plan.kind} url={plan.url} title={pb.title} compact={compact} />;
      break;
    case 'embed':
      media = <EmbedView src={plan.src} host={plan.host} title={pb.title} />;
      break;
    case 'snapshot':
      media = <SnapshotView key={plan.url} url={plan.url} plan={plan.refresh} title={pb.title} compact={compact} lastImageAt={pb.lastImageAt} {...(onNeedRecordRefresh ? { onNeedRecordRefresh } : {})} />;
      break;
    case 'clip':
      media = <ClipView key={plan.url} url={plan.url} title={pb.title} compact={compact} />;
      break;
    case 'link':
      media = <LinkBox why={plan.why} url={plan.url} compact={compact} />;
      break;
    default:
      media = <LinkBox why={plan.why} url={null} compact={compact} />;
  }

  return (
    <section aria-label={`${pb.title}: ${pb.badge}`}>
      <div className="relative">
        {media}
        <div className="pointer-events-none absolute left-2 top-2 flex gap-1">
          <Badge color={badgeColor} title={pb.label} className="bg-ink/80">
            {pb.badge}
          </Badge>
        </div>
      </div>
      {compact ? null : (
        <div className="mt-2 space-y-1.5">
          <p className="text-[12.5px] leading-snug">{pb.label}</p>
          {pb.verification ? (
            <p className="caption">
              Stream check by the WORLDTRACE server, {formatAgo(pb.verification.checkedAt, nowMs)}: {pb.verification.reason}
            </p>
          ) : null}
          {pb.expired ? <Notice tone="caution">The link to this image has expired. It is being requested again.</Notice> : null}
          {activeCheck.message ? <Notice tone="caution">{activeCheck.message}</Notice> : null}
          <div className="flex flex-wrap items-center gap-1.5">
            {canCheck ? (
              <Button size="sm" disabled={activeCheck.state === 'checking'} onClick={() => void runCheck()}>
                <RefreshCw size={13} className={activeCheck.state === 'checking' ? 'animate-spin' : ''} />
                {activeCheck.state === 'checking' ? 'Checking the playlist…' : 'Check that it is live'}
              </Button>
            ) : null}
            {viewerHref && plan.kind !== 'link' ? (
              <a className="inline-flex h-7 items-center gap-1.5 rounded-md border border-line px-2 text-[12.5px] font-medium text-fg hover:bg-raised" href={viewerHref} target="_blank" rel="noopener noreferrer">
                Open on the provider&apos;s page <ExternalLink size={13} />
              </a>
            ) : null}
          </div>
          <details className="text-[12px] text-muted">
            <summary className="cursor-pointer select-none hover:text-fg">How this camera is classified</summary>
            <ul className="mt-1 list-disc space-y-0.5 pl-4">
              <li>{pb.mediaTypeBasis}</li>
              {pb.notes.map((n) => (
                <li key={n}>{n}</li>
              ))}
              {pb.attribution ? <li>Attribution: {pb.attribution}</li> : null}
            </ul>
          </details>
        </div>
      )}
    </section>
  );
}
