/**
 * What the interface says about the state of the data: the connection chip, one line per layer, the tally of sources.
 * Pure functions of the app state, so the wording can be tested. The rule these keep: a layer that has nothing to show
 * says why (no key, provider down, nothing in view); it never shows a bare zero that could be read as "all clear".
 */
import type { ApiError, EmptyReason, HealthStatus, SourceReport } from '../core/types.ts';
import { describeErrors } from './api-client.ts';
import type { ClientError } from './api-client.ts';
import type { AppState, LayerState } from './app-store.ts';
import { formatAgo, formatCount } from './format.ts';
import { PALETTE } from './theme.ts';
import { LAYER_BY_ID, LAYER_IDS } from './ui-layers.ts';
import type { LayerId } from './ui-layers.ts';

export type Tone = 'ok' | 'warn' | 'bad' | 'idle';

export const TONE_COLOR: Readonly<Record<Tone, string>> = {
  ok: PALETTE.observed,
  warn: PALETTE.caution,
  bad: PALETTE.danger,
  idle: PALETTE.muted,
};

export interface Chip {
  label: string;
  tone: Tone;
  detail: string;
}

const enabledLayers = (s: AppState): LayerId[] => LAYER_IDS.filter((id) => s.enabled[id]);

/** How this browser is receiving data. */
export function connectionChip(s: AppState): Chip {
  if (!s.online) {
    return { label: 'Offline', tone: 'bad', detail: 'Your browser reports no network connection. What is on screen is the last data received.' };
  }
  const on = enabledLayers(s);
  if (on.some((id) => s.layers[id].errors.some((e) => e.code === 'server_unreachable'))) {
    return { label: 'Server unreachable', tone: 'bad', detail: 'The WORLDTRACE server did not answer. What is on screen is the last data received.' };
  }
  if (on.length === 0) return { label: 'No layers on', tone: 'idle', detail: 'Switch a layer on in the left rail to start reading data.' };
  switch (s.stream) {
    case 'open':
      return { label: 'Live stream', tone: 'ok', detail: 'Connected to the live stream for fast-changing layers. The other layers are read on a timer.' };
    case 'connecting':
      return { label: 'Connecting', tone: 'warn', detail: 'Opening the live stream.' };
    case 'failed':
      return { label: 'Polling', tone: 'warn', detail: 'The live stream is not available, so every layer is read on a timer. The stream is tried again every two minutes.' };
    default:
      return { label: 'Polling', tone: 'ok', detail: 'Layers are read on a timer. The live stream is used for fast-changing layers when it is switched on in Settings.' };
  }
}

const NORMAL_ERROR_CODES: ReadonlySet<string> = new Set(['not_configured', 'disabled']);
const isProblemError = (e: ApiError | ClientError): boolean => !NORMAL_ERROR_CODES.has(e.code);

const EMPTY_TEXT: Readonly<Record<EmptyReason, { text: string; tone: Tone }>> = {
  missing_credentials: { text: 'Needs a key on the server. Nothing is shown.', tone: 'warn' },
  provider_unavailable: { text: 'The provider is unavailable. Nothing is shown.', tone: 'bad' },
  rate_limited: { text: 'The provider is limiting requests. Backing off.', tone: 'warn' },
  no_coverage: { text: 'This source has no coverage for this view.', tone: 'idle' },
  no_results: { text: 'Nothing reported for this view.', tone: 'idle' },
  disabled: { text: 'Switched off on the server.', tone: 'idle' },
  loading: { text: 'Still loading.', tone: 'idle' },
};

const agoFromMs = (ms: number, nowMs: number): string => formatAgo(new Date(ms).toISOString(), nowMs);

export interface LayerLine {
  text: string;
  tone: Tone;
}

/** One sentence about one layer's state. */
export function layerLine(l: LayerState, nowMs: number): LayerLine {
  switch (l.status) {
    case 'off':
      return { text: 'Off', tone: 'idle' };
    case 'blocked':
      return { text: l.blockedReason ?? 'Not loaded for this view.', tone: 'warn' };
    case 'idle':
      return { text: 'Waiting for the map.', tone: 'idle' };
    case 'loading':
      return { text: 'Loading.', tone: 'idle' };
    case 'error': {
      const why = describeErrors(l.errors);
      if (l.records.length === 0 || l.okAtMs === null) return { text: why, tone: 'bad' };
      return { text: `Showing the last good data, from ${agoFromMs(l.okAtMs, nowMs)}. ${why}`, tone: 'bad' };
    }
    case 'ready': {
      if (l.records.length === 0) {
        const e = EMPTY_TEXT[l.emptyReason ?? 'no_results'];
        return { text: l.emptyDetail ? `${e.text} ${l.emptyDetail}` : e.text, tone: e.tone };
      }
      const shown = l.records.length;
      const of = l.total !== null && l.total > shown ? ` of ${formatCount(l.total)}` : '';
      const more = l.truncated && l.total === null ? ' (more exist than were loaded)' : '';
      const age = l.okAtMs === null ? '' : ` · updated ${agoFromMs(l.okAtMs, nowMs)}`;
      const via = l.via === 'stream' ? ' · live stream' : l.via === 'poll' ? ' · polled' : '';
      const stale = l.sources.some((x) => x.stale);
      const problems = l.errors.filter(isProblemError).length;
      const loading = l.sources.filter((x) => x.pending === true).length;
      let tail = '';
      if (stale) tail = ' · some data is from an older read';
      else if (problems > 0) tail = ` · ${problems} source problem${problems === 1 ? '' : 's'}`;
      if (loading > 0) tail += ` · ${loading} source${loading === 1 ? '' : 's'} still loading`;
      return { text: `${formatCount(shown)}${of} shown${more}${age}${via}${tail}`, tone: stale || problems > 0 ? 'warn' : loading > 0 ? 'idle' : 'ok' };
    }
  }
}

/**
 * The errors a layer card still has to show in boxes of their own. When a layer has failed, the status line above them
 * already says the first error in full (message and hint), and a second copy of it is only noise.
 */
export function errorsNotInLine(errors: readonly (ApiError | ClientError)[], lineText: string): (ApiError | ClientError)[] {
  return errors.filter((e) => !lineText.includes(describeErrors([e])));
}

export interface SourceTally {
  total: number;
  working: number;
  stale: number;
  needsSetup: number;
  failing: number;
  other: number;
}

const SETUP: ReadonlySet<HealthStatus> = new Set<HealthStatus>(['not_configured']);
const FAILING: ReadonlySet<HealthStatus> = new Set<HealthStatus>(['misconfigured', 'unavailable', 'rate_limited']);

/** The most recent report for each source that a switched-on layer has heard from. */
export function sourceReports(s: AppState): SourceReport[] {
  const latest = new Map<string, SourceReport>();
  for (const id of enabledLayers(s)) {
    for (const r of s.layers[id].sources) {
      const prev = latest.get(r.sourceId);
      if (!prev || (r.fetchedAt ?? '') >= (prev.fetchedAt ?? '')) latest.set(r.sourceId, r);
    }
  }
  return [...latest.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function sourceTally(s: AppState): SourceTally {
  const t: SourceTally = { total: 0, working: 0, stale: 0, needsSetup: 0, failing: 0, other: 0 };
  for (const r of sourceReports(s)) {
    t.total++;
    if (r.status === 'working') t.working++;
    else if (r.status === 'stale') t.stale++;
    else if (SETUP.has(r.status)) t.needsSetup++;
    else if (FAILING.has(r.status)) t.failing++;
    else t.other++;
  }
  return t;
}

export interface Totals {
  layersOn: number;
  /** Records held by layers that are switched on. */
  shown: number;
  /** Layers on that are reporting a problem. */
  problems: number;
  /** Browser clock: the most recent successful read of any layer. */
  lastOkMs: number | null;
}

export function totals(s: AppState): Totals {
  const on = enabledLayers(s);
  let shown = 0;
  let problems = 0;
  let lastOkMs: number | null = null;
  for (const id of on) {
    const l = s.layers[id];
    shown += l.records.length;
    if (l.status === 'error' || (l.status === 'ready' && l.errors.some(isProblemError))) problems++;
    if (l.okAtMs !== null && (lastOkMs === null || l.okAtMs > lastOkMs)) lastOkMs = l.okAtMs;
  }
  return { layersOn: on.length, shown, problems, lastOkMs };
}

export interface ProblemLine {
  layer: LayerId;
  label: string;
  code: string;
  message: string;
  sourceId: string | null;
}

/** Every distinct problem the layers that are on have reported, for the status bar. */
export function problemLines(s: AppState): ProblemLine[] {
  const out: ProblemLine[] = [];
  const seen = new Set<string>();
  for (const id of enabledLayers(s)) {
    const l = s.layers[id];
    for (const e of l.errors as readonly (ApiError | ClientError)[]) {
      if (!isProblemError(e)) continue;
      const message = e.hint ? `${e.message} ${e.hint}` : e.message;
      const key = `${e.sourceId ?? id}|${e.code}|${message}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ layer: id, label: LAYER_BY_ID[id].label, code: e.code, message, sourceId: e.sourceId ?? null });
    }
  }
  return out;
}
