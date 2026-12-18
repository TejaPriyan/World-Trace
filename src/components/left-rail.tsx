'use client';
/**
 * The layer groups (the rail) and the panel that opens beside it (the layer controls). Each layer card says what the
 * layer is, whether it is working right now, why it is empty when it is empty, and which sources feed it.
 */
import { useEffect } from 'react';
import type { SourceDescriptor } from '@/core/registry';
import type { BBox } from '@/core/types';
import { focusById } from '@/lib/actions';
import { fetchSources } from '@/lib/api-client';
import { MAX_WALL, flyToBox, toggleLayer } from '@/lib/app-store';
import { cn } from '@/lib/cn';
import { CATEGORY_LABEL } from '@/lib/describe';
import { formatAgo, formatCount } from '@/lib/format';
import { TONE_COLOR, errorsNotInLine, layerLine } from '@/lib/status';
import { HEALTH_INFO } from '@/lib/trust';
import { LAYER_BY_ID, RAIL_GROUPS } from '@/lib/ui-layers';
import type { LayerId, RailGroup, RailGroupId } from '@/lib/ui-layers';
import { useApp, useAppState, useMediaQuery, useNow } from './app-context';
import { Bell, LayerIcon, LayoutGrid, MapPin, RefreshCw, Trash2, X } from './icons';
import { Badge, Button, Notice, Switch } from './ui/primitives';

/** The rail is narrow; a few names are shortened there (the full name is the button's accessible label). */
const RAIL_NAME: Readonly<Partial<Record<RailGroupId, string>>> = { infrastructure: 'Infra', cyber: 'Cyber', saved: 'Saved' };

function RailButton({ group, variant }: { group: RailGroup; variant: 'side' | 'bottom' }) {
  const { store } = useApp();
  const active = useAppState((s) => s.openGroup === group.id);
  const groupHealth = useAppState((s): 'bad' | 'warn' | 'ok' | 'off' => {
    let hasOn = false;
    let hasBad = false;
    let hasWarn = false;
    for (const id of group.layers) {
      if (!s.enabled[id]) continue;
      hasOn = true;
      const l = s.layers[id];
      if (l.status === 'error') {
        hasBad = true;
      } else if (l.status === 'blocked') {
        hasWarn = true;
      } else {
        for (const e of l.errors) {
          if (e.code === 'not_configured' || e.code === 'disabled') continue;
          if (e.code === 'rate_limited') hasWarn = true;
          else hasBad = true;
        }
        if (l.sources.some((src) => src.stale)) hasWarn = true;
      }
    }
    if (!hasOn) return 'off';
    if (hasBad) return 'bad';
    if (hasWarn) return 'warn';
    return 'ok';
  });
  const unread = useAppState((s) => (group.id === 'saved' ? s.alertsUnread : 0));
  const emptyUnbuilt = group.layers.length === 0 && group.id !== 'saved';
  const dotClass = groupHealth === 'bad' ? 'bg-danger' : groupHealth === 'warn' ? 'bg-caution' : 'bg-observed';
  const dotLabel = groupHealth === 'bad' ? 'Layer has a problem' : groupHealth === 'warn' ? 'Layer needs attention' : 'Layer is on';

  return (
    <button
      type="button"
      aria-pressed={active}
      aria-label={group.label}
      title={group.label}
      onClick={() => store.set((s) => ({ openGroup: s.openGroup === group.id ? null : group.id }))}
      className={cn(
        'relative flex shrink-0 flex-col items-center justify-center gap-0.5 rounded-md text-[10px] leading-tight transition-colors',
        variant === 'side' ? 'h-[52px] w-full' : 'h-[46px] w-[66px]',
        active
          ? 'bg-observed/12 text-fg'
          : groupHealth !== 'off'
            ? 'text-fg/85 hover:bg-raised hover:text-fg'
            : emptyUnbuilt
              ? 'text-muted/65 hover:bg-raised/70 hover:text-fg'
              : 'text-muted hover:bg-raised hover:text-fg',
      )}
    >
      {active ? (
        <span
          aria-hidden="true"
          className={cn(
            'absolute bg-observed',
            variant === 'side' ? 'bottom-2 left-0 top-2 w-[2.5px] rounded-r-full' : 'left-2 right-2 top-0 h-[2px] rounded-b-full',
          )}
        />
      ) : null}
      <LayerIcon name={group.icon} size={19} aria-hidden="true" />
      <span className="max-w-full truncate px-0.5">{RAIL_NAME[group.id] ?? group.label}</span>
      {groupHealth !== 'off' && unread === 0 ? <span className={cn('absolute right-2 top-1.5 h-1.5 w-1.5 rounded-full', dotClass)} role="img" aria-label={dotLabel} /> : null}
      {unread > 0 ? <span className="absolute right-1 top-0.5 min-w-[15px] rounded-full bg-danger px-1 text-[10px] font-semibold leading-[15px] text-ink">{unread > 99 ? '99+' : unread}</span> : null}
    </button>
  );
}

export function LeftRail({ variant }: { variant: 'side' | 'bottom' }) {
  if (variant === 'side') {
    return (
      <nav aria-label="Layers" className="panel absolute bottom-3 left-3 top-3 z-20 flex w-[64px] flex-col gap-0.5 overflow-y-auto p-1">
        {RAIL_GROUPS.map((g) => (
          <RailButton key={g.id} group={g} variant="side" />
        ))}
      </nav>
    );
  }
  return (
    <nav
      aria-label="Layers"
      className="flex h-[54px] shrink-0 gap-0.5 overflow-x-auto border-t border-line bg-panel px-1.5 py-1 pr-6 [mask-image:linear-gradient(to_right,#000_calc(100%_-_28px),transparent)]"
    >
      {RAIL_GROUPS.map((g) => (
        <RailButton key={g.id} group={g} variant="bottom" />
      ))}
    </nav>
  );
}

/* ------------------------------------------------------------------ */

const TIME_TEXT = {
  live: 'Shows the latest state. The timeline cannot rewind it.',
  events: 'Records carry their own times, so the timeline can filter them.',
  reference: 'Reference data. It changes slowly and is not filtered by the timeline.',
} as const;

const NO_SOURCES: readonly SourceDescriptor[] = [];

const QUICK_REGIONS: Readonly<Partial<Record<string, readonly { label: string; bbox: BBox }[]>>> = {
  flights: [
    { label: 'London airspace', bbox: [-0.8, 51.2, 0.4, 51.75] },
    { label: 'Baltic Sea', bbox: [23.3, 59.35, 25.6, 60.35] },
  ],
  vessels: [{ label: 'Baltic Sea (keyless AIS)', bbox: [23.3, 59.35, 25.6, 60.35] }],
  airquality: [{ label: 'Central Europe', bbox: [5.5, 47.0, 15.5, 54.0] }],
};

/**
 * The server's source list, read once when a layer panel opens. A layer that can only be asked for a small area makes no
 * request until the map is zoomed in, so without this a missing key would stay unmentioned until then.
 */
function useSourceList(): readonly SourceDescriptor[] {
  const { store, deps } = useApp();
  const sources = useAppState((s) => s.health.sources);
  useEffect(() => {
    if (sources !== null) return;
    const ctl = new AbortController();
    void fetchSources(deps, ctl.signal).then((r) => {
      if (r.kind === 'ok') store.set((s) => ({ health: { ...s.health, sources: r.data } }));
    });
    return () => ctl.abort();
  }, [sources, deps, store]);
  return sources?.sources ?? NO_SOURCES;
}

function LayerCard({ id, sources }: { id: LayerId; sources: readonly SourceDescriptor[] }) {
  const { store, refresh } = useApp();
  const ui = LAYER_BY_ID[id];
  const on = useAppState((s) => s.enabled[id]);
  const layer = useAppState((s) => s.layers[id]);
  const useStream = useAppState((s) => s.settings.useStream);
  const nowMs = useNow(5000);
  const line = layerLine(layer, nowMs);
  const pollLabel = ui.pollSec >= 120 ? `${Math.round(ui.pollSec / 60)} min` : `${ui.pollSec} s`;
  const how = ui.streamable && useStream ? `Read over the live stream when it is available, otherwise every ${pollLabel}.` : `Read every ${pollLabel}.`;
  const area = ui.usesArea ? 'Only the area in view is requested.' : 'Read for the whole world.';
  // The status line above already says the first error in full when the layer has failed; it is not repeated in a box.
  const errors = errorsNotInLine(layer.errors, line.text).slice(0, 3);
  // Sources of this layer that need a key on the server, and that no response has already said so about.
  const told = new Set(layer.errors.map((e) => e.sourceId).filter((x): x is string => typeof x === 'string'));
  const needSetup = sources.filter((s) => ui.categories.includes(s.category) && s.healthStatus === 'not_configured' && !told.has(s.id));
  const regions = QUICK_REGIONS[id] ?? [];

  return (
    <section
      className={cn('rounded-md border p-2.5 transition-colors', on ? 'border-line bg-raised/35' : 'border-line/75 bg-ink/25')}
      aria-label={ui.label}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="grid h-7 w-7 shrink-0 place-items-center rounded-md border border-line/70 bg-raised/80" aria-hidden="true">
            <LayerIcon name={ui.icon} size={15} style={{ color: ui.swatch }} />
          </span>
          <h3 className="truncate text-[13px] font-semibold">{ui.label}</h3>
        </div>
        <Switch checked={on} onChange={(next) => toggleLayer(store, id, next)} label={`${ui.label} layer`} />
      </div>
      <p className="mt-1.5 text-[12px] leading-snug text-muted">{ui.blurb}</p>
      <p className="mt-2 text-[12px] leading-snug font-medium" style={{ color: TONE_COLOR[line.tone] }} aria-live="polite">
        {line.text}
      </p>

      {ui.legend.length > 0 ? (
        <ul className="mt-2 space-y-1 rounded-md bg-ink/45 px-2 py-1.5" aria-label={`${ui.label} legend`}>
          {ui.legend.map((e) => (
            <li key={e.label} className="flex items-center gap-2 text-[11.5px] text-muted">
              <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: e.color }} aria-hidden="true" />
              <span>{e.label}</span>
            </li>
          ))}
        </ul>
      ) : null}

      {on && needSetup.length > 0 ? (
        <div className="mt-2 space-y-1">
          {needSetup.map((s) => (
            <Notice key={s.id} tone="caution">
              {s.name} needs {s.missingEnvVars.join(' and ')} to be set.
              <span className="block text-muted">
                Set {s.missingEnvVars.join(', ')} on the server{s.registrationUrl ? ` (register at ${s.registrationUrl})` : ''}; see docs/DATA_SOURCES.md.
              </span>
            </Notice>
          ))}
        </div>
      ) : null}

      {on && errors.length > 0 ? (
        <div className="mt-2 space-y-1">
          {errors.map((e, i) => (
            <Notice key={`${e.code}-${i}`} tone={e.code === 'not_configured' || e.code === 'rate_limited' ? 'caution' : e.code === 'disabled' ? 'neutral' : 'danger'}>
              {e.message}
              {e.hint ? <span className="block text-muted">{e.hint}</span> : null}
            </Notice>
          ))}
        </div>
      ) : null}

      <div className="mt-2 flex flex-wrap items-center gap-1 text-[10.5px] text-muted">
        <span className="tnum rounded border border-line/60 bg-ink/50 px-1.5 py-0.5" title={how}>
          {ui.streamable && useStream ? `Stream · ${pollLabel}` : `Every ${pollLabel}`}
        </span>
        <span className="rounded border border-line/60 bg-ink/50 px-1.5 py-0.5" title={area}>
          {ui.usesArea ? 'In-view area' : 'Worldwide'}
        </span>
        {!ui.showsOnMap ? <span className="rounded border border-line/60 bg-ink/50 px-1.5 py-0.5">List only</span> : null}
      </div>
      <p className="caption mt-1">{TIME_TEXT[ui.timeKind]}</p>

      {on && layer.sources.length > 0 ? (
        <details className="mt-2 border-t border-line/60 pt-1.5 text-[12px]">
          <summary className="cursor-pointer select-none text-muted hover:text-fg">Sources ({layer.sources.length})</summary>
          <ul className="mt-1.5 space-y-1.5">
            {layer.sources.map((s) => (
              <li key={s.sourceId} className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                {s.pending ? (
                  <Badge color={TONE_COLOR.idle} title="This source has not finished answering. It keeps loading in the background and appears here as soon as it does.">
                    Loading
                  </Badge>
                ) : (
                  <Badge color={HEALTH_INFO[s.status].color} title={HEALTH_INFO[s.status].explanation}>
                    {HEALTH_INFO[s.status].label}
                  </Badge>
                )}
                <span className="font-medium">{s.name}</span>
                <span className="tnum text-muted">
                  {formatCount(s.recordCount)} records{s.lastSuccessfulAt ? ` · last success ${formatAgo(s.lastSuccessfulAt, nowMs)}` : ''}
                </span>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      {on && layer.notes.length > 0 ? (
        <details className="mt-1.5 border-t border-line/60 pt-1.5 text-[12px]">
          <summary className="cursor-pointer select-none text-muted hover:text-fg">Notes from the server</summary>
          <ul className="mt-1 list-disc space-y-0.5 pl-4 text-muted">
            {layer.notes.map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
        </details>
      ) : null}

      <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
        <Button size="sm" disabled={!on || layer.status === 'loading'} onClick={() => refresh(id)}>
          <RefreshCw size={13} className={layer.status === 'loading' ? 'animate-spin' : ''} aria-hidden="true" /> Refresh now
        </Button>
        {regions.map((r) => (
          <Button
            key={r.label}
            size="sm"
            variant="outline"
            onClick={() => {
              toggleLayer(store, id, true);
              flyToBox(store, r.bbox);
            }}
          >
            <MapPin size={13} className="text-observed" aria-hidden="true" /> {r.label}
          </Button>
        ))}
      </div>
    </section>
  );
}

/* ------------------------------------------------------------------ */

function WallEntry() {
  const { store } = useApp();
  const count = useAppState((s) => s.wall.length);
  return (
    <section className="rounded-md border border-line bg-ink/30 p-2.5">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-[13px] font-semibold">Camera wall</h3>
        <span className="tnum rounded bg-raised px-1.5 py-0.5 text-[11px] text-muted">
          {count} of {MAX_WALL}
        </span>
      </div>
      <p className="mt-1 text-[12px] text-muted">Watch several cameras at once. Add a camera from its panel.</p>
      <Button className="mt-2" size="sm" onClick={() => store.set({ dialog: 'wall' })}>
        <LayoutGrid size={13} aria-hidden="true" /> Open the camera wall
      </Button>
    </section>
  );
}

function SavedPanel() {
  const { store } = useApp();
  const saved = useAppState((s) => s.saved);
  const rules = useAppState((s) => s.rules);
  const unread = useAppState((s) => s.alertsUnread);
  const active = rules.filter((r) => r.enabled).length;
  return (
    <>
      <section className="rounded-md border border-line bg-ink/30 p-2.5">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-[13px] font-semibold">Alerts</h3>
          <span className="tnum rounded bg-raised px-1.5 py-0.5 text-[11px] text-muted">
            {active} active rule{active === 1 ? '' : 's'}
          </span>
        </div>
        <p className="mt-1 text-[12px] text-muted">Alerts are checked in this browser while WORLDTRACE is open. Nothing runs when the page is closed.</p>
        <Button className="mt-2" size="sm" onClick={() => store.set({ dialog: 'alerts' })}>
          <Bell size={13} aria-hidden="true" /> {unread > 0 ? `Open alerts (${unread} new)` : 'Open alerts'}
        </Button>
      </section>
      <WallEntry />
      <section>
        <h3 className="kicker mb-1">Saved records ({saved.length})</h3>
        {saved.length === 0 ? (
          <p className="text-[12.5px] text-muted">Nothing saved yet. Select a record and choose Save.</p>
        ) : (
          <ul className="space-y-0.5">
            {saved.map((item) => (
              <li key={item.id} className="flex items-center gap-1 rounded-md hover:bg-raised">
                <button type="button" className="min-w-0 flex-1 px-2 py-1.5 text-left" onClick={() => focusById(store, item.id, item.position, 9)}>
                  <span className="block truncate text-[12.5px] font-medium">{item.title}</span>
                  <span className="block truncate text-[11.5px] text-muted">
                    {CATEGORY_LABEL[item.category]} · {item.sourceName}
                  </span>
                </button>
                <Button variant="ghost" size="iconSm" aria-label={`Remove ${item.title} from saved`} onClick={() => store.set((s) => ({ saved: s.saved.filter((x) => x.id !== item.id) }))}>
                  <Trash2 size={14} />
                </Button>
              </li>
            ))}
          </ul>
        )}
        <p className="caption mt-2">Saved records, alert rules and settings live only in this browser. They are not sent to a server.</p>
      </section>
    </>
  );
}

function LayerCards({ ids }: { ids: readonly LayerId[] }) {
  const sources = useSourceList();
  return (
    <>
      {ids.map((id) => (
        <LayerCard key={id} id={id} sources={sources} />
      ))}
    </>
  );
}

function EmptyGroupCard({ group }: { group: RailGroup }) {
  return (
    <section className="rounded-md border border-line/80 bg-ink/30 p-3">
      <div className="flex items-center gap-2">
        <span className="grid h-7 w-7 shrink-0 place-items-center rounded-md border border-line bg-raised/70 text-muted" aria-hidden="true">
          <LayerIcon name={group.icon} size={15} />
        </span>
        <div>
          <h3 className="text-[13px] font-semibold">{group.label}</h3>
          <p className="text-[11px] text-muted">Not active in this build</p>
        </div>
      </div>
      <Notice tone="neutral" className="mt-2.5">
        {group.note ?? 'Nothing is built for this group.'}
      </Notice>
    </section>
  );
}

export function LayerFlyout() {
  const { store } = useApp();
  const open = useAppState((s) => s.openGroup);
  const desktop = useMediaQuery('(min-width: 1024px)');
  const group = open ? RAIL_GROUPS.find((g) => g.id === open) : undefined;
  const activeCount = useAppState((s) => (group ? group.layers.filter((id) => s.enabled[id]).length : 0));
  if (!group) return null;
  const shell = desktop
    ? 'panel absolute bottom-3 left-[84px] top-3 z-20 flex w-[320px] flex-col overflow-hidden'
    : 'panel absolute inset-x-2 bottom-2 z-20 flex max-h-[62dvh] min-h-[160px] flex-col overflow-hidden';
  return (
    <aside aria-label={`${group.label} layers`} className={shell}>
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-line bg-raised/35 px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <LayerIcon name={group.icon} size={16} className="shrink-0 text-observed" aria-hidden="true" />
          <h2 className="truncate text-[14px] font-semibold">{group.label}</h2>
          {group.layers.length > 1 ? (
            <span className="tnum shrink-0 rounded-full bg-raised px-1.5 py-px text-[10.5px] text-muted">
              {activeCount}/{group.layers.length} on
            </span>
          ) : null}
        </div>
        <Button variant="ghost" size="iconSm" aria-label="Close" onClick={() => store.set({ openGroup: null })}>
          <X size={16} />
        </Button>
      </header>
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
        {group.id === 'saved' ? (
          <SavedPanel />
        ) : group.layers.length === 0 ? (
          <EmptyGroupCard group={group} />
        ) : (
          <LayerCards ids={group.layers} />
        )}
        {group.id === 'cameras' ? <WallEntry /> : null}
      </div>
    </aside>
  );
}
