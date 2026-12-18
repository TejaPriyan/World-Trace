'use client';
/**
 * The camera wall: up to nine cameras side by side. Each tile uses the same viewer as the detail panel, so a snapshot
 * is still labelled SNAPSHOT and a stream becomes LIVE only after the server verifies its playlist. Everything is muted.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CameraMeta } from '@/core/meta';
import { describePlayback, isCameraRecord } from '@/core/playback';
import type { CameraPlayback, PlaybackBadge } from '@/core/playback';
import type { WtRecord } from '@/core/types';
import { describeErrors, fetchCameraStream, fetchLayer, fetchRecordDetail } from '@/lib/api-client';
import { MAX_WALL, findRecord, flyToPoint, selectRecord, toggleLayer, toggleWall } from '@/lib/app-store';
import { cn } from '@/lib/cn';
import { recordPosition } from '@/lib/features';
import { PALETTE } from '@/lib/theme';
import { useApp, useAppState, useNow } from '../app-context';
import { Crosshair, LayoutGrid, Maximize2, Minimize2, RefreshCw, Video, X } from '../icons';
import { Button, Dialog, Notice } from '../ui/primitives';
import { CameraViewer } from './camera-viewer';

type WallDensity = '2x2' | '3x2' | '3x3';

interface DensityOption {
  id: WallDensity;
  label: string;
  batchSize: number;
  gridClass: string;
}

const DENSITY_MAP: Readonly<Record<WallDensity, DensityOption>> = {
  '2x2': { id: '2x2', label: '2×2', batchSize: 4, gridClass: 'grid gap-2 sm:grid-cols-2' },
  '3x2': { id: '3x2', label: '3×2', batchSize: 6, gridClass: 'grid gap-2 sm:grid-cols-2 lg:grid-cols-3' },
  '3x3': { id: '3x3', label: '3×3', batchSize: 9, gridClass: 'grid gap-1.5 sm:grid-cols-2 lg:grid-cols-3' },
};

const DENSITY_OPTIONS: readonly DensityOption[] = [DENSITY_MAP['2x2'], DENSITY_MAP['3x2'], DENSITY_MAP['3x3']];

function waitWithSignal(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const onAbort = (): void => {
      window.clearTimeout(timer);
      resolve(false);
    };
    const timer = window.setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Pick up to `count` cameras diversified across providers, countries, and regions so consecutive batches surface
 * distinct operators and geographies rather than clumping on a single alphabetically first source.
 */
function pickDiverseCameras(playable: readonly WtRecord[], count: number, batchIndex: number): WtRecord[] {
  if (playable.length <= count) return [...playable];

  const byGroup = new Map<string, WtRecord[]>();
  for (const r of playable) {
    const m = r.meta as Partial<CameraMeta>;
    const country = (m.country ?? '').trim().toLowerCase();
    const provider = (m.operator ?? m.provider ?? '').trim().toLowerCase();
    const groupKey = `${r.sourceId}|${country}|${provider}`;
    const list = byGroup.get(groupKey);
    if (list) list.push(r);
    else byGroup.set(groupKey, [r]);
  }

  // Spread cameras inside each provider bucket across regions so repeated picks from one provider vary geographically.
  const groups = [...byGroup.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, list]) => {
      const byRegion = new Map<string, WtRecord[]>();
      for (const r of list) {
        const reg = ((r.meta as Partial<CameraMeta>).region ?? '').trim().toLowerCase();
        const rl = byRegion.get(reg);
        if (rl) rl.push(r);
        else byRegion.set(reg, [r]);
      }
      const regLists = [...byRegion.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, rl]) => rl);
      if (regLists.length <= 1) return list;
      const interleaved: WtRecord[] = [];
      const maxLen = regLists.reduce((m, rl) => Math.max(m, rl.length), 0);
      for (let i = 0; i < maxLen; i++) {
        for (const rl of regLists) {
          const item = rl[i];
          if (item) interleaved.push(item);
        }
      }
      return interleaved;
    });

  const picked: WtRecord[] = [];
  const used = new Set<string>();
  const groupCount = groups.length;
  const startGroup = groupCount > 0 ? ((batchIndex % groupCount) + groupCount) % groupCount : 0;
  const cursor = new Array<number>(groupCount).fill(0);

  let round = 0;
  while (picked.length < count && round < playable.length) {
    let addedInRound = false;
    for (let g = 0; g < groupCount && picked.length < count; g++) {
      const idx = (startGroup + g) % groupCount;
      const list = groups[idx];
      if (!list || list.length === 0) continue;
      const stride = Math.max(1, Math.floor(list.length / Math.max(2, Math.ceil(count / groupCount) + 1)));
      const cur = cursor[idx] ?? 0;
      const baseOffset = (batchIndex * 3 + cur * stride) % list.length;
      cursor[idx] = cur + 1;

      for (let step = 0; step < list.length; step++) {
        const candidate = list[(baseOffset + step) % list.length];
        if (candidate && !used.has(candidate.id)) {
          used.add(candidate.id);
          picked.push(candidate);
          addedInRound = true;
          break;
        }
      }
    }
    if (!addedInRound) break;
    round++;
  }

  return picked;
}

/** A camera record for a wall tile: from the loaded layers or wall seed when present, otherwise asked for by id. */
function useCameraRecord(id: string, seed?: WtRecord | undefined): { record: WtRecord | null; state: 'ready' | 'loading' | 'missing'; refresh: () => void } {
  const { deps } = useApp();
  const loaded = useAppState((s) => findRecord(s, id));
  const [kept, setKept] = useState<WtRecord | null>(null);
  const [failedId, setFailedId] = useState<string | null>(null);
  const refreshCtlRef = useRef<AbortController | null>(null);

  // The cameras layer only holds the area in view; remember a camera once it has been seen, and keep the newest copy.
  const remember = useCallback((r: WtRecord): void => {
    setKept((k) => (!k || Date.parse(r.fetchedAt) >= Date.parse(k.fetchedAt) ? r : k));
  }, []);

  const record = useMemo(() => {
    const local = kept ?? seed ?? null;
    if (local && loaded) return Date.parse(loaded.fetchedAt) >= Date.parse(local.fetchedAt) ? loaded : local;
    return local ?? loaded ?? null;
  }, [kept, seed, loaded]);

  useEffect(() => {
    if (record) return;
    const ctl = new AbortController();
    void fetchRecordDetail(deps, id, {}, ctl.signal).then((res) => {
      if (ctl.signal.aborted) return;
      if (res.kind === 'ok') remember(res.data.record);
      else if (res.kind === 'failed') setFailedId(id);
    });
    return () => ctl.abort();
  }, [id, record, deps, remember]);

  useEffect(() => {
    return () => {
      refreshCtlRef.current?.abort();
      refreshCtlRef.current = null;
    };
  }, [id]);

  // A link that expires, or one the page may not change, needs the record again; the server decides whether the provider is asked.
  const refresh = useCallback((): void => {
    refreshCtlRef.current?.abort();
    const ctl = new AbortController();
    refreshCtlRef.current = ctl;
    void fetchRecordDetail(deps, id, { refresh: true }, ctl.signal).then((res) => {
      if (ctl.signal.aborted) return;
      if (refreshCtlRef.current === ctl) refreshCtlRef.current = null;
      if (res.kind === 'ok') remember(res.data.record);
    });
  }, [deps, id, remember]);

  return { record, state: record ? 'ready' : failedId === id ? 'missing' : 'loading', refresh };
}

function Tile({
  id,
  seed,
  spotlight,
  tight,
  onSpotlight,
  onClose,
  onVerifiedBadge,
}: {
  id: string;
  seed?: WtRecord | undefined;
  spotlight: boolean;
  tight: boolean;
  onSpotlight: (cameraId: string | null) => void;
  onClose: () => void;
  onVerifiedBadge: (cameraId: string, fetchedAt: string | null, badge: PlaybackBadge) => void;
}) {
  const { store, deps } = useApp();
  const nowMs = useNow(30_000);
  const { record, state, refresh } = useCameraRecord(id, seed);
  const recFetchedAt = record?.fetchedAt ?? null;
  const [verified, setVerified] = useState<{ forId: string; fetchedAt: string | null; pb: CameraPlayback } | null>(null);
  const basePb = useMemo(() => (record && isCameraRecord(record) ? describePlayback(record, nowMs) : null), [record, nowMs]);
  const pb = verified && verified.forId === id && verified.fetchedAt === recFetchedAt ? verified.pb : basePb;

  const isPlayableHls = basePb?.mode === 'hls' && !basePb.needsHttps;
  useEffect(() => {
    if (!isPlayableHls) return;
    const ctl = new AbortController();
    let followUpTimer = 0;
    void fetchCameraStream(deps, id, { verify: true }, ctl.signal).then((res) => {
      if (res.kind !== 'ok' || ctl.signal.aborted) return;
      setVerified({ forId: id, fetchedAt: recFetchedAt, pb: res.data.playback });
      onVerifiedBadge(id, recFetchedAt, res.data.playback.badge);
      if (res.data.playback.verification?.verdict === 'live_likely') {
        followUpTimer = window.setTimeout(() => {
          void fetchCameraStream(deps, id, { verify: true }, ctl.signal).then((res2) => {
            if (res2.kind === 'ok' && !ctl.signal.aborted) {
              setVerified({ forId: id, fetchedAt: recFetchedAt, pb: res2.data.playback });
              onVerifiedBadge(id, recFetchedAt, res2.data.playback.badge);
            }
          });
        }, 11_500);
      }
    });
    return () => {
      if (followUpTimer) window.clearTimeout(followUpTimer);
      ctl.abort();
    };
  }, [isPlayableHls, deps, id, recFetchedAt, onVerifiedBadge]);

  const title = record?.title ?? id;
  const camMeta = record && isCameraRecord(record) ? record.meta : null;
  const sub = camMeta ? [camMeta.region ?? camMeta.country, camMeta.operator ?? camMeta.provider].filter(Boolean).join(' · ') : null;
  const at = record ? recordPosition(record) : null;

  return (
    <li className={cn('min-w-0 rounded-md border border-line bg-panel', tight && !spotlight ? 'p-1' : 'p-1.5', spotlight && 'border-observed/45 p-2.5')}>
      {pb ? (
        <CameraViewer
          playback={pb}
          compact={!spotlight}
          onPlayback={(next) => {
            setVerified({ forId: id, fetchedAt: recFetchedAt, pb: next });
            onVerifiedBadge(id, recFetchedAt, next.badge);
          }}
          onNeedRecordRefresh={refresh}
        />
      ) : (
        <div className="grid aspect-video place-items-center rounded-md border border-line bg-ink p-3 text-center text-[12px] text-muted">
          {state === 'loading' ? 'Loading this camera…' : 'The server has no record of this camera any more.'}
        </div>
      )}
      <div className="mt-1.5 flex items-center justify-between gap-1">
        <div className="min-w-0 flex-1">
          <span className={cn('block truncate font-medium text-fg', spotlight ? 'text-[13px]' : 'text-[12px]')} title={title}>
            {title}
          </span>
          {sub ? (
            <span className="block truncate text-[11px] text-muted" title={sub}>
              {sub}
            </span>
          ) : null}
        </div>
        <span className="flex shrink-0 gap-0.5">
          <Button
            variant="ghost"
            size="iconSm"
            aria-label={spotlight ? `Exit spotlight for ${title}` : `Expand ${title}`}
            aria-pressed={spotlight}
            onClick={() => onSpotlight(spotlight ? null : id)}
          >
            {spotlight ? <Minimize2 size={14} aria-hidden="true" /> : <Maximize2 size={14} aria-hidden="true" />}
          </Button>
          <Button
            variant="ghost"
            size="iconSm"
            aria-label={`Show ${title} on the map`}
            onClick={() => {
              selectRecord(store, id);
              store.set({ panelOpen: true, openGroup: null });
              if (at) flyToPoint(store, at, 13);
              onClose();
            }}
          >
            <Crosshair size={14} aria-hidden="true" />
          </Button>
          <Button
            variant="ghost"
            size="iconSm"
            aria-label={`Remove ${title} from the wall`}
            onClick={() => {
              if (spotlight) onSpotlight(null);
              toggleWall(store, id);
            }}
          >
            <X size={14} aria-hidden="true" />
          </Button>
        </span>
      </div>
    </li>
  );
}

function CameraWallBody({
  seeded,
  setSeeded,
  density,
  setDensity,
  liveBatch,
  setLiveBatch,
  snapBatch,
  setSnapBatch,
  onClose,
}: {
  seeded: ReadonlyMap<string, WtRecord>;
  setSeeded: (fn: (prev: ReadonlyMap<string, WtRecord>) => ReadonlyMap<string, WtRecord>) => void;
  density: WallDensity;
  setDensity: (d: WallDensity) => void;
  liveBatch: number | null;
  setLiveBatch: (b: number) => void;
  snapBatch: number | null;
  setSnapBatch: (b: number) => void;
  onClose: () => void;
}) {
  const { store, deps } = useApp();
  const state = useAppState((s) => s);
  const wall = state.wall;
  const nowMs = useNow(30_000);
  const [spotlightId, setSpotlightId] = useState<string | null>(null);
  const [verifiedBadges, setVerifiedBadges] = useState<ReadonlyMap<string, { fetchedAt: string | null; badge: PlaybackBadge }>>(() => new Map());
  const [loader, setLoader] = useState<{ status: 'idle' | 'loading' | 'waiting' | 'failed'; message: string | null }>({ status: 'idle', message: null });
  const activeLoad = useRef<AbortController | null>(null);

  const cancelLoad = useCallback((): void => {
    if (!activeLoad.current) return;
    activeLoad.current.abort();
    activeLoad.current = null;
  }, []);

  useEffect(() => {
    return () => cancelLoad();
  }, [cancelLoad]);

  const onVerifiedBadge = useCallback((cameraId: string, fetchedAt: string | null, badge: PlaybackBadge): void => {
    setVerifiedBadges((prev) => {
      const existing = prev.get(cameraId);
      if (existing && existing.fetchedAt === fetchedAt && existing.badge === badge) return prev;
      const next = new Map(prev);
      next.set(cameraId, { fetchedAt, badge });
      return next;
    });
  }, []);

  const tally = useMemo(() => {
    let live = 0;
    let stream = 0;
    let snapshot = 0;
    let other = 0;
    for (const id of wall) {
      const rec = findRecord(state, id) ?? seeded.get(id) ?? null;
      const recFetchedAt = rec?.fetchedAt ?? null;
      const verifiedEntry = verifiedBadges.get(id);
      let badge: PlaybackBadge | null = verifiedEntry && verifiedEntry.fetchedAt === recFetchedAt ? verifiedEntry.badge : null;
      if (!badge && rec && isCameraRecord(rec)) badge = describePlayback(rec, nowMs).badge;
      if (badge === 'LIVE' || badge === 'LIVE · YOUTUBE') live++;
      else if (badge === 'STREAM') stream++;
      else if (badge === 'SNAPSHOT') snapshot++;
      else if (badge !== null) other++;
    }
    return { live, stream, snapshot, other };
  }, [wall, verifiedBadges, state, seeded, nowMs]);

  const batchSize = Math.min(DENSITY_MAP[density].batchSize, MAX_WALL);

  const loadLiveCameras = useCallback(
    async (nextBatch: number): Promise<void> => {
      cancelLoad();
      const ctl = new AbortController();
      activeLoad.current = ctl;
      setLoader({ status: 'loading', message: null });
      toggleLayer(store, 'cameras', true);

      for (let attempt = 0; attempt <= 6; attempt++) {
        const res = await fetchLayer(deps, 'cameras', { limit: 500, extra: { mediaType: 'live_video,youtube_live' } }, ctl.signal);
        if (ctl.signal.aborted) return;

        if (res.kind === 'failed') {
          activeLoad.current = null;
          setLoader({ status: 'failed', message: describeErrors(res.errors) });
          return;
        }
        if (res.kind === 'aborted') return;

        const checkNow = Date.now();
        const playable = res.records.filter(
          (r) => isCameraRecord(r) && (r.meta.mediaType === 'live_video' || r.meta.mediaType === 'youtube_live') && !describePlayback(r, checkNow).needsHttps,
        );

        if (playable.length > 0) {
          const chosen = pickDiverseCameras(playable, batchSize, nextBatch);
          activeLoad.current = null;
          setSeeded((prev) => {
            const next = new Map(prev);
            for (const r of chosen) next.set(r.id, r);
            return next;
          });
          setSpotlightId(null);
          setLiveBatch(nextBatch);
          setLoader({ status: 'idle', message: null });
          store.set({ wall: chosen.map((r) => r.id) });
          return;
        }

        const stillLoading = res.meta.sources.some((s) => s.pending === true);
        if (!stillLoading || attempt === 6) {
          activeLoad.current = null;
          const issues = res.meta.sources
            .filter((s) => s.status === 'unavailable' || s.status === 'rate_limited' || s.status === 'misconfigured')
            .map((s) => `${s.name}: ${s.message ?? s.status}`)
            .slice(0, 2);
          const detail = issues.length > 0 ? ` (${issues.join('; ')})` : '';
          setLoader({
            status: 'failed',
            message: `No playable HTTPS live-video cameras answered right now${detail}. You can retry live video or load active road-camera snapshots (labelled SNAPSHOT, never LIVE).`,
          });
          return;
        }
        setLoader({ status: 'waiting', message: 'Live-video camera feeds are still loading from providers — retrying automatically…' });
        const waited = await waitWithSignal(3000, ctl.signal);
        if (!waited) return;
      }
    },
    [batchSize, cancelLoad, deps, setLiveBatch, setSeeded, store],
  );

  const loadSnapshotCameras = useCallback(
    async (nextBatch: number): Promise<void> => {
      cancelLoad();
      const ctl = new AbortController();
      activeLoad.current = ctl;
      setLoader({ status: 'loading', message: null });
      toggleLayer(store, 'cameras', true);

      const res = await fetchLayer(deps, 'cameras', { limit: 500, extra: { mediaType: 'snapshot' } }, ctl.signal);
      if (ctl.signal.aborted) return;
      activeLoad.current = null;

      if (res.kind === 'failed') {
        setLoader({ status: 'failed', message: describeErrors(res.errors) });
        return;
      }
      if (res.kind === 'aborted') return;

      const checkNow = Date.now();
      const playable = res.records.filter((r) => isCameraRecord(r) && r.meta.mediaType === 'snapshot' && !describePlayback(r, checkNow).needsHttps);
      if (playable.length === 0) {
        setLoader({ status: 'failed', message: 'No playable HTTPS road-camera snapshots are available right now.' });
        return;
      }
      const chosen = pickDiverseCameras(playable, batchSize, nextBatch);
      setSeeded((prev) => {
        const next = new Map(prev);
        for (const r of chosen) next.set(r.id, r);
        return next;
      });
      setSpotlightId(null);
      setSnapBatch(nextBatch);
      setLoader({ status: 'idle', message: null });
      store.set({ wall: chosen.map((r) => r.id) });
    },
    [batchSize, cancelLoad, deps, setSeeded, setSnapBatch, store],
  );

  const busy = loader.status === 'loading' || loader.status === 'waiting';
  const activeSpotlight = spotlightId && wall.includes(spotlightId) ? spotlightId : null;
  const nextLiveBatch = liveBatch === null ? 0 : liveBatch + 1;
  const nextSnapBatch = snapBatch === null ? 0 : snapBatch + 1;

  return (
    <div className="p-3">
      {loader.message ? (
        <div className="mb-2.5">
          <Notice tone={loader.status === 'failed' ? 'caution' : 'info'}>{loader.message}</Notice>
        </div>
      ) : null}

      {wall.length === 0 ? (
        <div className="rounded-md border border-dashed border-line bg-raised/25 p-6 text-center text-[13px] text-muted">
          <p className="font-medium text-fg">No cameras on the wall yet.</p>
          <p className="mt-1">
            Load live video streams directly across public operators, or select any camera on the map and choose &ldquo;Add to camera wall&rdquo; in its panel. Up to {MAX_WALL} fit.
          </p>
          <div className="mt-3 flex flex-wrap justify-center gap-2">
            <Button size="sm" variant="solid" disabled={busy} onClick={() => void loadLiveCameras(0)}>
              <Video size={13} aria-hidden="true" />
              {busy ? 'Loading live video cameras…' : 'Load live video cameras'}
            </Button>
            <Button size="sm" disabled={busy} onClick={() => void loadSnapshotCameras(0)}>
              <RefreshCw size={13} aria-hidden="true" /> Load road snapshots
            </Button>
          </div>
        </div>
      ) : (
        <>
          <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2 rounded-md border border-line/80 bg-raised/35 px-2.5 py-1.5">
            <div className="flex flex-wrap items-center gap-1.5 text-[11.5px]" aria-label="Wall tally">
              <span className="tnum font-medium text-fg">
                {wall.length}/{MAX_WALL} tiles
              </span>
              {tally.live > 0 ? (
                <span className="tnum inline-flex items-center gap-1 rounded-full border border-observed/40 bg-observed/10 px-2 py-0.5 text-[11px] font-medium text-observed">
                  <span className="h-1.5 w-1.5 rounded-full" style={{ background: PALETTE.observed }} aria-hidden="true" />
                  {tally.live} verified live
                </span>
              ) : null}
              {tally.stream > 0 ? (
                <span className="tnum inline-flex items-center gap-1 rounded-full border border-reported/40 bg-reported/10 px-2 py-0.5 text-[11px] font-medium text-reported">
                  <span className="h-1.5 w-1.5 rounded-full" style={{ background: PALETTE.reported }} aria-hidden="true" />
                  {tally.stream} stream
                </span>
              ) : null}
              {tally.snapshot > 0 ? (
                <span className="tnum inline-flex items-center gap-1 rounded-full border border-line bg-ink/70 px-2 py-0.5 text-[11px] text-fg/85">
                  <span className="h-1.5 w-1.5 rounded-full" style={{ background: PALETTE.reported }} aria-hidden="true" />
                  {tally.snapshot} snapshot
                </span>
              ) : null}
              {tally.other > 0 ? (
                <span className="tnum inline-flex items-center gap-1 rounded-full border border-line bg-ink/70 px-2 py-0.5 text-[11px] text-muted">
                  {tally.other} other
                </span>
              ) : null}
            </div>

            <div className="flex items-center gap-1.5">
              {activeSpotlight ? (
                <Button size="sm" variant="outline" onClick={() => setSpotlightId(null)}>
                  <LayoutGrid size={13} aria-hidden="true" /> Back to grid
                </Button>
              ) : (
                <div role="group" aria-label="Wall layout" className="inline-flex overflow-hidden rounded-md border border-line bg-ink/60">
                  {DENSITY_OPTIONS.map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      aria-pressed={density === opt.id}
                      onClick={() => setDensity(opt.id)}
                      className={cn(
                        'tnum h-7 px-2 text-[11.5px] font-medium transition-colors',
                        density === opt.id ? 'bg-observed/15 text-observed' : 'text-muted hover:bg-raised hover:text-fg',
                      )}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>

          {activeSpotlight ? (
            <div className="space-y-2">
              <ul className="grid grid-cols-1">
                <Tile
                  key={activeSpotlight}
                  id={activeSpotlight}
                  seed={seeded.get(activeSpotlight)}
                  spotlight
                  tight={false}
                  onSpotlight={setSpotlightId}
                  onClose={onClose}
                  onVerifiedBadge={onVerifiedBadge}
                />
              </ul>
              {wall.length > 1 ? (
                <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Other cameras on the wall">
                  <span className="kicker mr-1">Switch tile</span>
                  {wall
                    .filter((id) => id !== activeSpotlight)
                    .map((id) => {
                      const rec = findRecord(state, id) ?? seeded.get(id) ?? null;
                      return (
                        <Button key={id} size="sm" variant="outline" className="max-w-[200px]" onClick={() => setSpotlightId(id)}>
                          <span className="truncate">{rec?.title ?? id}</span>
                        </Button>
                      );
                    })}
                </div>
              ) : null}
            </div>
          ) : (
            <ul className={DENSITY_MAP[density].gridClass}>
              {wall.map((id) => (
                <Tile
                  key={id}
                  id={id}
                  seed={seeded.get(id)}
                  spotlight={false}
                  tight={density === '3x3'}
                  onSpotlight={setSpotlightId}
                  onClose={onClose}
                  onVerifiedBadge={onVerifiedBadge}
                />
              ))}
            </ul>
          )}

          <p className="caption mt-2.5">
            {wall.length} of {MAX_WALL} tiles. Every tile loads its media straight from the camera&apos;s provider and uses your bandwidth; remove the ones you do not need. Streams earn LIVE after server playlist verification; snapshots stay labelled as stills.
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <Button size="sm" variant="solid" disabled={busy} onClick={() => void loadLiveCameras(nextLiveBatch)}>
              <Video size={13} aria-hidden="true" />
              {busy ? 'Loading live cameras…' : 'Load live video cameras'}
            </Button>
            <Button size="sm" disabled={busy} onClick={() => void loadSnapshotCameras(nextSnapBatch)}>
              <RefreshCw size={13} aria-hidden="true" /> Next road snapshots
            </Button>
            <Button
              size="sm"
              variant="danger"
              onClick={() => {
                setSpotlightId(null);
                store.set({ wall: [] });
              }}
            >
              Clear the wall
            </Button>
          </div>
        </>
      )}
    </div>
  );
}

export function CameraWallDialog() {
  const { store } = useApp();
  const open = useAppState((s) => s.dialog === 'wall');
  const [seeded, setSeeded] = useState<ReadonlyMap<string, WtRecord>>(() => new Map());
  const [density, setDensity] = useState<WallDensity>('3x2');
  const [liveBatch, setLiveBatch] = useState<number | null>(null);
  const [snapBatch, setSnapBatch] = useState<number | null>(null);
  const close = useCallback((): void => store.set((s) => (s.dialog === 'wall' ? { dialog: null } : {})), [store]);

  return (
    <Dialog open={open} onClose={close} title="Camera wall" wide>
      {open ? (
        <CameraWallBody
          seeded={seeded}
          setSeeded={setSeeded}
          density={density}
          setDensity={setDensity}
          liveBatch={liveBatch}
          setLiveBatch={setLiveBatch}
          snapBatch={snapBatch}
          setSnapBatch={setSnapBatch}
          onClose={close}
        />
      ) : null}
    </Dialog>
  );
}
