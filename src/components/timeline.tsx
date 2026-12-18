'use client';
/**
 * The timeline. It filters event layers whose records carry their own times (earthquakes, natural events, fires,
 * warnings, news, outbreaks, cyber) to "as of" a moment, and plays that forward. It does not replay latest-state or
 * reference layers (aircraft, ships, cameras, weather, airports, economic indicators): this browser does not hold
 * their history, so those always show the latest data, and the bar says so instead of animating invented positions.
 */
import { useEffect, useMemo, useState } from 'react';
import type { CSSProperties } from 'react';
import type { WtRecord } from '@/core/types';
import { formatUtc } from '@/lib/format';
import { PALETTE } from '@/lib/theme';
import { LIVE_LAYERS_NOTE, SPEEDS, WINDOWS, advance, buildHistogram, fractionOf, goLive, isHistorical, scrubTo, startPlayback } from '@/lib/timeline';
import { UI_LAYERS } from '@/lib/ui-layers';
import type { LayerId } from '@/lib/ui-layers';
import { useApp, useAppState } from './app-context';
import { History, Pause, Play, Radio } from './icons';
import { Button } from './ui/primitives';

const EVENT_LAYERS: readonly LayerId[] = UI_LAYERS.filter((l) => l.timeKind === 'events').map((l) => l.id);
const BUCKETS = 72;
const SPEED_LABEL: Readonly<Record<number, string>> = { 60: '1m/s', 600: '10m/s', 3600: '1h/s' };

function formatUtcHm(ms: number): string {
  const d = new Date(ms);
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${p(d.getUTCHours())}:${p(d.getUTCMinutes())} UTC`;
}

export function Timeline() {
  const { store } = useApp();
  const tl = useAppState((s) => s.timeline);
  const enabled = useAppState((s) => s.enabled);
  const layers = useAppState((s) => s.layers);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const historical = isHistorical(tl);

  useEffect(() => {
    const t = window.setInterval(() => setNowMs(Date.now()), tl.playing ? 1000 : 30_000);
    return () => window.clearInterval(t);
  }, [tl.playing]);

  // While playing, move the time forward twice a second in proportion to real time.
  useEffect(() => {
    if (!tl.playing) return;
    let last = Date.now();
    const t = window.setInterval(() => {
      const now = Date.now();
      const dt = now - last;
      last = now;
      setNowMs(now);
      store.set((s) => ({ timeline: advance(s.timeline, dt, now) }));
    }, 500);
    return () => window.clearInterval(t);
  }, [tl.playing, store]);

  const hist = useMemo(() => {
    const records: WtRecord[] = [];
    for (const id of EVENT_LAYERS) if (enabled[id]) records.push(...(layers[id].records as WtRecord[]));
    return buildHistogram(records, { nowMs, windowMs: tl.windowMs, buckets: BUCKETS });
  }, [enabled, layers, nowMs, tl.windowMs]);

  const fraction = fractionOf(tl, nowMs);
  const asOfIso = tl.asOfMs === null ? null : new Date(tl.asOfMs).toISOString();
  const windowLabel = WINDOWS.find((w) => w.ms === tl.windowMs)?.label ?? `${Math.round(tl.windowMs / 3_600_000)} h`;
  const select = 'h-7 rounded-md border border-line bg-ink px-1.5 text-[12px] text-fg transition-colors focus:border-observed/60';

  const handleScrub = (nextFraction: number): void => {
    const now = Date.now();
    setNowMs(now);
    store.set((s) => {
      const scrubbed = scrubTo(s.timeline, nextFraction, now);
      return { timeline: { ...scrubbed, playing: false } };
    });
  };

  const handlePlayToggle = (): void => {
    const now = Date.now();
    setNowMs(now);
    store.set((s) => ({
      timeline: s.timeline.playing ? { ...s.timeline, playing: false } : startPlayback(s.timeline, now),
    }));
  };

  const handleWindowChange = (nextWindowMs: number): void => {
    const now = Date.now();
    setNowMs(now);
    store.set((s) => {
      const prev = s.timeline;
      const clampedAsOf = prev.asOfMs === null ? null : Math.min(now, Math.max(now - nextWindowMs, prev.asOfMs));
      return { timeline: { ...prev, windowMs: nextWindowMs, asOfMs: clampedAsOf } };
    });
  };

  const rangeStyle = {
    '--wt-progress': `${(fraction * 100).toFixed(2)}%`,
    '--wt-track-fill': historical ? PALETTE.caution : PALETTE.observed,
  } as CSSProperties;

  return (
    <section aria-label="Timeline" className="shrink-0 border-t border-line bg-panel px-2 py-1.5 md:px-3">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 sm:flex-nowrap">
        <div className="flex shrink-0 items-center gap-1.5">
          <Button size="sm" variant={historical ? 'outline' : 'solid'} aria-pressed={!historical} onClick={() => store.set((s) => ({ timeline: goLive(s.timeline) }))} title="Return to the present">
            <Radio size={13} aria-hidden="true" /> Live
          </Button>
          <Button
            size="iconSm"
            variant="outline"
            aria-label={tl.playing ? 'Pause the timeline' : 'Play the timeline from the start of the window'}
            onClick={handlePlayToggle}
          >
            {tl.playing ? <Pause size={13} aria-hidden="true" /> : <Play size={13} aria-hidden="true" />}
          </Button>
          {historical && tl.asOfMs !== null ? (
            <span
              title={formatUtc(asOfIso)}
              className="tnum inline-flex h-7 shrink-0 items-center rounded-md border border-caution/45 bg-caution/10 px-2 font-mono text-[11.5px] font-medium text-caution"
            >
              As of {formatUtcHm(tl.asOfMs)}
            </span>
          ) : null}
        </div>

        <div className="relative order-last w-full min-w-0 sm:order-none sm:w-auto sm:flex-1">
          {hist.max > 0 ? (
            <div
              aria-hidden="true"
              title="Click to jump to a moment in the window"
              onClick={(e) => {
                const rect = e.currentTarget.getBoundingClientRect();
                if (rect.width <= 0) return;
                handleScrub((e.clientX - rect.left) / rect.width);
              }}
              className="relative mx-[9px] -mb-1 flex h-5 cursor-pointer items-end gap-px sm:h-7"
            >
              {hist.buckets.map((b, i) => {
                const lit = fraction >= (i + 0.5) / BUCKETS;
                const pct = b.total > 0 ? Math.max(12, (b.total / hist.max) * 100) : 0;
                return (
                  <span
                    key={b.startMs}
                    className="flex-1 rounded-t-[1.5px] transition-opacity hover:opacity-100"
                    style={{
                      height: `${pct}%`,
                      background: lit ? (historical ? PALETTE.caution : PALETTE.reported) : PALETTE.line,
                      opacity: lit ? 0.9 : 0.6,
                    }}
                  />
                );
              })}
              <span
                className="pointer-events-none absolute bottom-0 top-0 w-px"
                style={{ left: `${fraction * 100}%`, background: historical ? PALETTE.caution : PALETTE.observed, opacity: 0.75 }}
              />
            </div>
          ) : null}
          <input
            id="wt-timeline-position"
            type="range"
            min={0}
            max={1000}
            step={1}
            value={Math.round(fraction * 1000)}
            aria-label="Timeline position"
            aria-valuetext={historical ? `As of ${formatUtc(asOfIso)}` : 'Live, now'}
            onChange={(e) => handleScrub(Number(e.target.value) / 1000)}
            style={rangeStyle}
            className="wt-range w-full"
          />
          <div className="tnum hidden justify-between text-[10.5px] leading-none text-muted md:flex" aria-hidden="true">
            <span>{windowLabel} ago</span>
            <span>now</span>
          </div>
        </div>

        <div className="ml-auto flex shrink-0 items-center gap-1.5 sm:ml-0">
          <label className="sr-only" htmlFor="wt-window">
            Timeline window
          </label>
          <select id="wt-window" className={select} value={tl.windowMs} onChange={(e) => handleWindowChange(Number(e.target.value))}>
            {WINDOWS.map((w) => (
              <option key={w.ms} value={w.ms}>
                Window {w.label}
              </option>
            ))}
          </select>
          <label className="sr-only" htmlFor="wt-speed">
            Playback speed
          </label>
          <select id="wt-speed" className={select} value={tl.speed} onChange={(e) => store.set((s) => ({ timeline: { ...s.timeline, speed: Number(e.target.value) } }))}>
            {SPEEDS.map((v) => (
              <option key={v} value={v}>
                {SPEED_LABEL[v] ?? `${v}x`}
              </option>
            ))}
          </select>
        </div>
      </div>

      <p className="mt-1 flex items-start gap-1.5 text-[11px] leading-snug text-muted sm:text-[11.5px]" aria-live="polite">
        <History size={12} className="mt-[2px] shrink-0" aria-hidden="true" />
        {historical ? (
          <span>
            <strong className="font-semibold text-caution">As of {formatUtc(asOfIso)}.</strong> Event layers (earthquakes, hazards, fires, warnings, news, outbreaks and cyber) are filtered to the {windowLabel} before that moment. {LIVE_LAYERS_NOTE}
          </span>
        ) : (
          <span>
            Live. Drag to look back through event layers (earthquakes, hazards, fires, warnings, news, outbreaks and cyber)
            {hist.undated > 0 ? ` (${hist.undated} loaded records have no usable time and are not placed here)` : ''}. {LIVE_LAYERS_NOTE}
          </span>
        )}
      </p>
    </section>
  );
}
