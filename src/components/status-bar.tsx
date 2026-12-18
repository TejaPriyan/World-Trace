'use client';
/**
 * The status bar: which sources are answering, how many records are held, when data last arrived, what is going wrong,
 * and the basemap's attribution. The attribution is here as well as on the map because a sheet on a phone can cover
 * the map's own attribution control.
 */
import { useCallback, useRef, useState } from 'react';
import { formatAgo, formatCount } from '@/lib/format';
import { DEFAULT_ATTRIBUTION } from '@/lib/map-style';
import { TONE_COLOR, problemLines, sourceTally, totals } from '@/lib/status';
import { PALETTE } from '@/lib/theme';
import { useApp, useAppState, useNow } from './app-context';
import { BASEMAP } from './basemap';
import { TriangleAlert } from './icons';
import { useDismiss } from './use-dismiss';

function Problems() {
  const state = useAppState((s) => s);
  const { store } = useApp();
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  const close = useCallback(() => setOpen(false), []);
  const ref = useDismiss(open, close);
  const lines = problemLines(state);
  if (lines.length === 0) return null;
  return (
    <div
      ref={ref}
      className="relative shrink-0"
      onKeyDown={(e) => {
        if (open && e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          setOpen(false);
          btnRef.current?.focus();
        }
      }}
    >
      <button
        ref={btnRef}
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="tnum inline-flex min-h-7 items-center gap-1 rounded-md border border-caution/40 bg-caution/10 px-2 text-caution transition-colors hover:bg-caution/20"
      >
        <TriangleAlert size={12} aria-hidden="true" />
        <span>
          {lines.length} problem{lines.length === 1 ? '' : 's'}
        </span>
      </button>
      {open ? (
        <div
          data-popover-open="true"
          className="panel absolute bottom-9 right-0 z-40 max-h-[50dvh] w-[min(380px,calc(100vw-16px))] overflow-y-auto p-2.5 text-[12px] text-fg max-sm:fixed max-sm:inset-x-2 max-sm:bottom-11"
        >
          <ul className="space-y-2">
            {lines.map((l) => (
              <li key={`${l.layer}-${l.code}-${l.message}`} className="border-b border-line/60 pb-1.5 last:border-b-0 last:pb-0">
                <span className="font-medium">{l.label}</span>
                <span className="text-muted"> · {l.code.replaceAll('_', ' ')}</span>
                <span className="mt-0.5 block text-muted [overflow-wrap:anywhere]">{l.message}</span>
              </li>
            ))}
          </ul>
          <button
            type="button"
            className="mt-2 inline-flex min-h-7 items-center rounded px-1 text-reported underline hover:bg-raised"
            onClick={() => {
              setOpen(false);
              store.set({ dialog: 'health' });
            }}
          >
            Open source health
          </button>
        </div>
      ) : null}
    </div>
  );
}

function Attribution() {
  if (BASEMAP.custom) return <span title={BASEMAP.note}>Basemap: your own style</span>;
  // On a phone only the OpenStreetMap credit, which the data's licence requires, is kept; the rest appears from sm up.
  const last = DEFAULT_ATTRIBUTION.length - 1;
  return (
    <span className="whitespace-nowrap">
      {DEFAULT_ATTRIBUTION.map((a, i) => (
        <span key={a.url} className={i === last ? undefined : 'hidden sm:inline'}>
          <a href={a.url} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-7 items-center px-0.5 underline decoration-line underline-offset-2 hover:text-fg">
            {a.label}
          </a>
          {i === last ? null : ' · '}
        </span>
      ))}
    </span>
  );
}

export function StatusBar() {
  const { store } = useApp();
  const state = useAppState((s) => s);
  const nowMs = useNow(5000);
  const tally = sourceTally(state);
  const t = totals(state);
  const lastIso = t.lastOkMs === null ? null : new Date(t.lastOkMs).toISOString();
  const chip = (n: number, label: string, color: string) =>
    n > 0 ? (
      <span key={label} className="tnum inline-flex items-center rounded bg-raised/80 px-1.5 py-0.5 text-[11px] font-medium" style={{ color }}>
        {n} {label}
      </span>
    ) : null;
  return (
    <footer className="safe-b flex shrink-0 items-center gap-2 border-t border-line bg-ink px-2 py-1 text-[11.5px] text-muted md:px-3" aria-label="Status">
      {/* On a phone this strip scrolls sideways; the fade on its right edge shows that more is there instead of cutting a word. */}
      <div className="flex min-w-0 flex-1 items-center gap-x-2 overflow-x-auto whitespace-nowrap pr-4 [mask-image:linear-gradient(to_right,#000_calc(100%_-_24px),transparent)] md:pr-0 md:[mask-image:none]">
        <button
          type="button"
          className="tnum inline-flex min-h-7 items-center gap-1.5 rounded-md border border-line/70 bg-panel/80 px-2 transition-colors hover:border-muted/50 hover:bg-raised hover:text-fg"
          onClick={() => store.set({ dialog: 'health' })}
          title="Open source health"
        >
          <span
            className="h-1.5 w-1.5 shrink-0 rounded-full"
            style={{ background: tally.failing > 0 ? PALETTE.danger : tally.stale + tally.needsSetup > 0 ? PALETTE.caution : tally.working > 0 ? TONE_COLOR.ok : PALETTE.muted }}
            aria-hidden="true"
          />
          {tally.total === 0 ? 'No sources contacted yet' : `${tally.working} of ${tally.total} sources reporting`}
        </button>
        {[chip(tally.stale, 'stale', PALETTE.caution), chip(tally.needsSetup, 'need setup', PALETTE.caution), chip(tally.failing, 'failing', PALETTE.danger)]}
        <span className="tnum inline-flex items-center rounded-md bg-panel/70 px-2 py-0.5">
          {formatCount(t.shown)} records · {t.layersOn} layer{t.layersOn === 1 ? '' : 's'} on
        </span>
        <span className="tnum hidden sm:inline">Last update {lastIso ? formatAgo(lastIso, nowMs) : 'none yet'}</span>
      </div>
      <Problems />
      <div className="shrink-0 border-l border-line pl-2.5 text-right text-[10.5px]">
        <Attribution />
      </div>
    </footer>
  );
}
