/**
 * The timeline. It is honest about what a browser can replay: layers whose records carry their own time
 * (earthquakes, fires, headlines, warnings) can be filtered to "as of" a moment, because the provider's timestamps
 * are on the records. Layers that only show the latest state (aircraft, ships, cameras, weather) are not rewound:
 * this browser does not hold their history, and the interface says so instead of animating invented positions.
 */
import type { DataCategory, WtRecord } from '../core/types.ts';
import type { LayerId } from './ui-layers.ts';
import { LAYER_BY_ID } from './ui-layers.ts';

export interface TimelineState {
  /** null means "now": the timeline is live and filters nothing. */
  asOfMs: number | null;
  windowMs: number;
  playing: boolean;
  /** How many seconds of record time pass per second of real time while playing. */
  speed: number;
}

export const HOUR = 3_600_000;
export const WINDOWS: readonly { label: string; ms: number }[] = [
  { label: '6 h', ms: 6 * HOUR },
  { label: '24 h', ms: 24 * HOUR },
  { label: '3 d', ms: 72 * HOUR },
  { label: '7 d', ms: 168 * HOUR },
];
export const SPEEDS: readonly number[] = [60, 600, 3600];

export const initialTimeline = (): TimelineState => ({ asOfMs: null, windowMs: 24 * HOUR, playing: false, speed: 600 });

/** The record's own time: when it was observed, else when it was published. null when it has neither. */
export function recordTimeMs(rec: WtRecord): number | null {
  for (const iso of [rec.observedAt, rec.publishedAt]) {
    if (iso) {
      const t = Date.parse(iso);
      if (Number.isFinite(t)) return t;
    }
  }
  return null;
}

/** Categories the histogram counts. Layers that show the latest state are left out. */
export const TIMELINE_CATEGORIES: readonly DataCategory[] = ['earthquake', 'natural_event', 'warning', 'fire', 'news', 'outbreak', 'cyber'];

export interface Bucket {
  startMs: number;
  endMs: number;
  counts: Partial<Record<DataCategory, number>>;
  total: number;
}
export interface Histogram {
  buckets: Bucket[];
  max: number;
  /** Records with no usable time. They are not placed on the timeline. */
  undated: number;
  /** Records dated outside the window. */
  outside: number;
}

export function buildHistogram(records: readonly WtRecord[], opts: { nowMs: number; windowMs: number; buckets: number; endMs?: number }): Histogram {
  const n = Math.max(1, Math.floor(opts.buckets));
  const end = opts.endMs ?? opts.nowMs;
  const start = end - opts.windowMs;
  const width = opts.windowMs / n;
  const buckets: Bucket[] = Array.from({ length: n }, (_, i) => ({ startMs: start + i * width, endMs: start + (i + 1) * width, counts: {}, total: 0 }));
  let undated = 0;
  let outside = 0;
  for (const rec of records) {
    if (!TIMELINE_CATEGORIES.includes(rec.category)) continue;
    const t = recordTimeMs(rec);
    if (t === null) {
      undated++;
      continue;
    }
    if (t < start || t > end) {
      outside++;
      continue;
    }
    const b = buckets[Math.min(n - 1, Math.floor((t - start) / width))];
    if (!b) continue;
    b.counts[rec.category] = (b.counts[rec.category] ?? 0) + 1;
    b.total++;
  }
  return { buckets, max: buckets.reduce((m, b) => Math.max(m, b.total), 0), undated, outside };
}

/**
 * What a layer shows at this moment of the timeline. Live and reference layers are never filtered. For event layers
 * with the timeline at a past moment, only records dated inside [asOf - window, asOf] remain; records with no usable
 * time are hidden then, because there is no way to say they belonged to that moment.
 */
export function visibleAsOf(records: readonly WtRecord[], layer: LayerId, tl: TimelineState): readonly WtRecord[] {
  if (tl.asOfMs === null) return records;
  if (LAYER_BY_ID[layer].timeKind !== 'events') return records;
  const lo = tl.asOfMs - tl.windowMs;
  return records.filter((r) => {
    const t = recordTimeMs(r);
    return t !== null && t >= lo && t <= (tl.asOfMs ?? 0);
  });
}

/** Whether the timeline is holding some layers back, and which kinds stay at the latest state. */
export function isHistorical(tl: TimelineState): boolean {
  return tl.asOfMs !== null;
}

export function scrubTo(tl: TimelineState, fraction: number, nowMs: number): TimelineState {
  const f = Math.min(1, Math.max(0, fraction));
  if (f >= 0.999) return { ...tl, asOfMs: null, playing: false };
  return { ...tl, asOfMs: Math.round(nowMs - tl.windowMs + f * tl.windowMs) };
}

export function fractionOf(tl: TimelineState, nowMs: number): number {
  if (tl.asOfMs === null) return 1;
  return Math.min(1, Math.max(0, (tl.asOfMs - (nowMs - tl.windowMs)) / tl.windowMs));
}

/** Move a playing timeline forward by `dtMs` of real time. Reaching the present returns it to live. */
export function advance(tl: TimelineState, dtMs: number, nowMs: number): TimelineState {
  if (!tl.playing || tl.asOfMs === null) return tl;
  const next = tl.asOfMs + dtMs * tl.speed;
  if (next >= nowMs) return { ...tl, asOfMs: null, playing: false };
  return { ...tl, asOfMs: Math.round(next) };
}

export function startPlayback(tl: TimelineState, nowMs: number): TimelineState {
  // Playing from "now" has nothing to play, so start at the beginning of the window.
  const asOfMs = tl.asOfMs === null ? nowMs - tl.windowMs : tl.asOfMs;
  return { ...tl, asOfMs, playing: true };
}

export const goLive = (tl: TimelineState): TimelineState => ({ ...tl, asOfMs: null, playing: false });

export const LIVE_LAYERS_NOTE =
  'Aircraft, ships, cameras, satellites, weather, air quality, launches, airports and economic indicators always show their latest or reference state. This browser does not keep their history, so they are not replayed.';
