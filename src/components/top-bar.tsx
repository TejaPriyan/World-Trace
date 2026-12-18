'use client';
/**
 * The top bar: the mark, global search, country selector, layer search, UTC clock, connection status, source-health
 * shortcut, alerts and settings. On a phone the less-used controls move into one menu.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, ReactNode } from 'react';
import { COUNTRIES, PLACES, findPlaces, placeById } from '@/core/places';
import type { Place } from '@/core/places';
import type { DataCategory } from '@/core/types';
import { focusRecord } from '@/lib/actions';
import { fetchSearch } from '@/lib/api-client';
import { flyToBox, flyToPoint, toggleLayer } from '@/lib/app-store';
import { cn } from '@/lib/cn';
import { CATEGORY_LABEL, oneLiner } from '@/lib/describe';
import { formatClock, formatCount } from '@/lib/format';
import { TONE_COLOR, connectionChip, sourceTally } from '@/lib/status';
import { PALETTE } from '@/lib/theme';
import { UI_LAYERS } from '@/lib/ui-layers';
import type { SearchData, SearchRecordHit } from '@/server/handlers/search';
import { useApp, useAppState, useNow } from './app-context';
import { Bell, ChevronDown, Gauge, Info, LayerIcon, Layers, LayoutGrid, MapPin, Search, Settings, X } from './icons';
import { Button, Switch } from './ui/primitives';
import { useDismiss } from './use-dismiss';

export function LogoMark({ size = 26 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" fill="none" aria-hidden="true" className="shrink-0 text-fg">
      <circle cx="16" cy="16" r="12.5" stroke="currentColor" strokeWidth="1.6" opacity="0.55" />
      <ellipse cx="16" cy="16" rx="5.5" ry="12.5" stroke="currentColor" strokeWidth="1.2" opacity="0.35" />
      <path d="M3.5 16h25" stroke="currentColor" strokeWidth="1.2" opacity="0.35" />
      <path d="M6 22.5 12 17l4 3.5L26 9" stroke={PALETTE.observed} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="26" cy="9" r="2.6" fill={PALETTE.observed} />
    </svg>
  );
}

function categorySwatch(cat: DataCategory): string {
  const layer = UI_LAYERS.find((l) => l.categories.includes(cat));
  if (layer) return layer.swatch;
  if (cat === 'satellite') return PALETTE.calculated;
  if (cat === 'launch') return PALETTE.reported;
  if (cat === 'air_quality') return PALETTE.observed;
  if (cat === 'conflict') return PALETTE.danger;
  return PALETTE.news;
}

/* ------------------------------------------------------------------ */
/* Global search                                                       */
/* ------------------------------------------------------------------ */

type Option = { key: string; kind: 'place'; place: Place } | { key: string; kind: 'record'; hit: SearchRecordHit };

const MATCH_LABEL = { identifier: 'identifier', title: 'name', text: 'text' } as const;

export const SEARCH_INPUT_ID = 'wt-search';

function GlobalSearch() {
  const { store, deps } = useApp();
  const units = useAppState((s) => s.settings.units);
  const listId = useId();
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [remote, setRemote] = useState<{ q: string; data: SearchData | null; failed: string | null }>({ q: '', data: null, failed: null });
  const nowMs = useNow(60_000);
  const close = useCallback(() => setOpen(false), []);
  const box = useDismiss(open, close);
  const query = q.trim();

  // Records come from the server, after a short pause in typing. Places are matched here, instantly.
  useEffect(() => {
    if (query.length < 2) return;
    const ctl = new AbortController();
    const t = window.setTimeout(() => {
      void fetchSearch(deps, query, ctl.signal).then((res) => {
        if (res.kind === 'aborted') return;
        if (res.kind === 'ok') setRemote({ q: query, data: res.data, failed: null });
        else setRemote({ q: query, data: null, failed: res.errors[0]?.message ?? 'Search is not available.' });
      });
    }, 250);
    return () => {
      window.clearTimeout(t);
      ctl.abort();
    };
  }, [query, deps]);

  const activeRemote = query.length >= 2 && remote.q === query ? remote : null;
  const remoteLoading = query.length >= 2 && activeRemote === null;
  const remoteFailed = activeRemote?.failed ?? null;

  const options = useMemo<Option[]>(() => {
    if (query.length < 2) return [];
    const places = findPlaces(query, 5).map<Option>((h) => ({ key: h.place.id, kind: 'place', place: h.place }));
    const hits = activeRemote?.data ? activeRemote.data.hits.slice(0, 8).map<Option>((h) => ({ key: h.record.id, kind: 'record', hit: h })) : [];
    return [...places, ...hits];
  }, [query, activeRemote]);

  const safeActive = options.length === 0 ? 0 : Math.max(0, Math.min(options.length - 1, active));

  const choose = (o: Option): void => {
    if (o.kind === 'place') {
      store.set({ country: o.place.id });
      flyToBox(store, o.place.bbox);
    } else {
      focusRecord(store, o.hit.record);
    }
    setOpen(false);
    setQ('');
  };

  const onKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setOpen(true);
      setActive((a) => (options.length === 0 ? 0 : Math.max(0, Math.min(options.length - 1, a + 1))));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive((a) => Math.max(0, a - 1));
    } else if (e.key === 'Enter') {
      const o = options[safeActive];
      if (o) {
        e.preventDefault();
        choose(o);
      }
    } else if (e.key === 'Escape') {
      e.preventDefault();
      setOpen(false);
      (e.target as HTMLInputElement).blur();
    }
  };

  const showList = open && query.length > 0;
  return (
    <div ref={box} className="relative min-w-0 flex-1 md:max-w-[440px]">
      <label className="sr-only" htmlFor={SEARCH_INPUT_ID}>
        Search places, aircraft, ships, cameras and events
      </label>
      <div className="relative">
        <Search size={15} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted" aria-hidden="true" />
        <input
          id={SEARCH_INPUT_ID}
          role="combobox"
          aria-expanded={showList}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={showList && options[safeActive] ? `${listId}-${safeActive}` : undefined}
          autoComplete="off"
          spellCheck={false}
          value={q}
          title="Search places and loaded records (/ or Ctrl+K)"
          placeholder="Search a place, callsign, camera, event…"
          onChange={(e) => {
            setQ(e.target.value);
            setActive(0);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          onKeyDown={onKeyDown}
          className="h-8 w-full rounded-md border border-line bg-ink pl-8 pr-10 text-[13px] text-fg placeholder:text-muted transition-colors focus:border-observed/60 md:pr-12"
        />
        {q ? (
          <button
            type="button"
            aria-label="Clear the search"
            className="absolute right-1 top-1/2 grid h-7 w-7 -translate-y-1/2 place-items-center rounded text-muted hover:bg-raised hover:text-fg"
            onClick={() => {
              setQ('');
              setActive(0);
            }}
          >
            <X size={14} />
          </button>
        ) : (
          <kbd
            aria-hidden="true"
            title="Press / or Ctrl+K to focus search"
            className="pointer-events-none absolute right-2 top-1/2 hidden -translate-y-1/2 rounded border border-line bg-panel px-1.5 py-px font-mono text-[10px] text-muted md:block"
          >
            /
          </kbd>
        )}
      </div>

      {showList ? (
        <div
          data-popover-open="true"
          className="panel absolute left-0 right-0 top-10 z-40 max-h-[70dvh] overflow-y-auto p-1.5 max-md:fixed max-md:inset-x-2 max-md:top-13 md:min-w-[420px]"
        >
          {query.length < 2 ? <p className="px-2 py-1.5 text-[12.5px] text-muted">Type at least two letters.</p> : null}
          <ul id={listId} role="listbox" aria-label="Search results">
            {options.map((o, i) => (
              <li
                key={o.key}
                id={`${listId}-${i}`}
                role="option"
                aria-selected={i === safeActive}
                onMouseDown={(e: ReactMouseEvent<HTMLLIElement>) => e.preventDefault()}
                onMouseEnter={() => setActive(i)}
                onClick={() => choose(o)}
                className={cn(
                  'flex min-h-8 w-full cursor-pointer items-start gap-2 rounded-md px-2 py-1.5 text-left transition-colors',
                  i === safeActive ? 'bg-raised text-fg' : 'hover:bg-raised/70',
                )}
              >
                {o.kind === 'place' ? (
                  <>
                    <MapPin size={14} className="mt-0.5 shrink-0 text-muted" aria-hidden="true" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[12.5px] font-medium">{o.place.name}</span>
                      <span className="block text-[11.5px] text-muted">
                        {o.place.kind === 'country' ? 'Country' : `State or territory, ${placeById(`country:${o.place.parent ?? ''}`)?.name ?? o.place.parent ?? ''}`}
                      </span>
                    </span>
                  </>
                ) : (
                  <>
                    <span
                      className="mt-1.5 h-2 w-2 shrink-0 rounded-full"
                      style={{ background: categorySwatch(o.hit.record.category) }}
                      aria-hidden="true"
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[12.5px] font-medium">{o.hit.record.title}</span>
                      <span className="block truncate text-[11.5px] text-muted">
                        {CATEGORY_LABEL[o.hit.record.category]} · {oneLiner(o.hit.record, { units, nowMs })} · matched {MATCH_LABEL[o.hit.matchedOn]}
                      </span>
                    </span>
                  </>
                )}
              </li>
            ))}
          </ul>
          {query.length >= 2 && options.length === 0 && !remoteLoading ? <p className="px-2 py-1.5 text-[12.5px] text-muted">Nothing matches &ldquo;{query}&rdquo;.</p> : null}
          {remoteLoading ? <p className="px-2 py-1 text-[11.5px] text-muted">Searching records…</p> : null}
          {remoteFailed ? <p className="px-2 py-1 text-[11.5px] text-caution">Record search is not available: {remoteFailed} Places still work.</p> : null}
          {query.length >= 2 ? (
            <p className="mt-1 border-t border-line px-2 pb-1 pt-1.5 text-[11.5px] leading-snug text-muted">
              {activeRemote?.data
                ? `Searches places, ${formatCount(activeRemote.data.coverage.indexedRecords)} records the server holds right now${activeRemote.data.coverage.airportsSearched ? ' and airports' : ''}. ${activeRemote.data.coverage.notes.join(' ')}`
                : 'Searches places, records the server holds right now and airports.'}{' '}
              It is not a street or address search.
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Country selector                                                    */
/* ------------------------------------------------------------------ */

const REGIONS = PLACES.filter((p) => p.kind === 'region');

function CountrySelect({ className }: { className?: string }) {
  const { store } = useApp();
  const country = useAppState((s) => s.country);
  // This picker is on the page twice (the top bar and the phone menu), so each copy gets its own id.
  const selectId = useId();
  return (
    <label className={cn('relative', className)}>
      <span className="sr-only">Go to a country or state</span>
      <select
        id={selectId}
        value={country ?? ''}
        onChange={(e) => {
          const id = e.target.value;
          const place = id ? placeById(id) : undefined;
          store.set({ country: place ? place.id : null });
          if (place) flyToBox(store, place.bbox);
          else flyToPoint(store, [15, 25], 1.6);
        }}
        className="h-8 w-full rounded-md border border-line bg-ink px-2 text-[13px] text-fg transition-colors focus:border-observed/60 md:w-[144px] lg:w-[164px]"
      >
        <option value="">World</option>
        <optgroup label="India, by state or territory">
          {REGIONS.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </optgroup>
        <optgroup label="Countries">
          {COUNTRIES.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </optgroup>
      </select>
    </label>
  );
}

/* ------------------------------------------------------------------ */
/* Layer search                                                        */
/* ------------------------------------------------------------------ */

function LayerList({ filter }: { filter: string }) {
  const { store } = useApp();
  const enabled = useAppState((s) => s.enabled);
  const needle = filter.trim().toLowerCase();
  const rows = UI_LAYERS.filter((l) => needle === '' || `${l.label} ${l.blurb} ${l.categories.join(' ')} ${l.group}`.toLowerCase().includes(needle));
  if (rows.length === 0) return <p className="px-2 py-1.5 text-[12.5px] text-muted">No layer matches.</p>;
  return (
    <ul>
      {rows.map((l) => (
        <li key={l.id} className="flex items-center justify-between gap-2 rounded-md px-2 py-1.5 hover:bg-raised">
          <span className="flex min-w-0 items-center gap-2">
            <LayerIcon name={l.icon} size={15} style={{ color: l.swatch }} aria-hidden="true" />
            <span className="truncate text-[12.5px]">{l.label}</span>
            {!l.showsOnMap ? <span className="shrink-0 rounded bg-raised px-1 py-px text-[10px] text-muted">list only</span> : null}
          </span>
          <Switch checked={enabled[l.id]} onChange={(next) => toggleLayer(store, l.id, next)} label={`${l.label} layer`} />
        </li>
      ))}
    </ul>
  );
}

function LayerSearch() {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState('');
  const filterId = useId();
  const btnRef = useRef<HTMLButtonElement>(null);
  const close = useCallback(() => setOpen(false), []);
  const ref = useDismiss(open, close);

  return (
    <div
      ref={ref}
      className="relative"
      onKeyDown={(e) => {
        if (open && e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          setOpen(false);
          btnRef.current?.focus();
        }
      }}
    >
      <Button ref={btnRef} variant="outline" size="md" aria-expanded={open} aria-haspopup="dialog" onClick={() => setOpen((o) => !o)}>
        <Layers size={15} aria-hidden="true" /> Layers
      </Button>
      {open ? (
        <div
          role="dialog"
          aria-label="Find a layer"
          data-popover-open="true"
          className="panel absolute right-0 top-10 z-40 flex max-h-[65dvh] w-[300px] flex-col overflow-hidden p-1.5"
        >
          <input
            id={filterId}
            autoFocus
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="Find a layer…"
            aria-label="Find a layer"
            className="mb-1.5 h-8 w-full shrink-0 rounded-md border border-line bg-ink px-2 text-[13px] text-fg placeholder:text-muted focus:border-observed/60"
          />
          <div className="min-h-0 flex-1 overflow-y-auto">
            <LayerList filter={filter} />
          </div>
        </div>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Status pieces                                                       */
/* ------------------------------------------------------------------ */

function UtcClock() {
  const now = useNow(1000);
  return (
    <time
      className="tnum hidden whitespace-nowrap rounded-md border border-line/60 bg-ink/50 px-2 py-1 font-mono text-[11.5px] text-muted lg:inline-flex lg:items-center lg:gap-1"
      dateTime={new Date(now).toISOString()}
      title="Coordinated Universal Time"
    >
      <span className="text-fg/90">{formatClock(now)}</span>
      <span className="text-[10.5px] text-muted">UTC</span>
    </time>
  );
}

export function ConnectionChip() {
  // Select the state itself (a stable reference) and work the chip out here: a selector that builds a new object on
  // every call would make the store look as if it changed on every read.
  const state = useAppState((s) => s);
  const chip = connectionChip(state);
  return (
    <span
      className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border border-line/60 bg-ink/50 px-2 py-1 text-[12px]"
      title={chip.detail}
      role="status"
    >
      <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: TONE_COLOR[chip.tone] }} aria-hidden="true" />
      <span className="text-muted">{chip.label}</span>
    </span>
  );
}

function healthTone(tally: ReturnType<typeof sourceTally>): string {
  return tally.failing > 0 ? PALETTE.danger : tally.stale + tally.needsSetup > 0 ? PALETTE.caution : tally.working > 0 ? PALETTE.observed : PALETTE.muted;
}

function HealthButton({ showLabel }: { showLabel: boolean }) {
  const { store } = useApp();
  const state = useAppState((s) => s);
  const tally = sourceTally(state);
  const tone = healthTone(tally);
  const text = tally.total === 0 ? 'Sources' : `${tally.working}/${tally.total} sources`;
  return (
    <Button
      variant="ghost"
      size={showLabel ? 'md' : 'icon'}
      aria-label={`Source health: ${text}`}
      title="Source health"
      onClick={() => store.set({ dialog: 'health' })}
      className="px-2"
    >
      <span className="relative inline-flex">
        <Gauge size={16} aria-hidden="true" />
        <span className="absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full ring-2 ring-panel" style={{ background: tone }} aria-hidden="true" />
      </span>
      {showLabel ? <span className="tnum hidden text-[12.5px] lg:inline">{text}</span> : null}
    </Button>
  );
}

function AlertsButton() {
  const { store } = useApp();
  const unread = useAppState((s) => s.alertsUnread);
  return (
    <Button variant="ghost" size="icon" aria-label={unread > 0 ? `Alerts, ${unread} new` : 'Alerts'} title="Alerts" onClick={() => store.set({ dialog: 'alerts' })} className="relative">
      <Bell size={16} aria-hidden="true" />
      {unread > 0 ? <span className="absolute right-0.5 top-0.5 min-w-[15px] rounded-full bg-danger px-1 text-[10px] font-semibold leading-[15px] text-ink">{unread > 99 ? '99+' : unread}</span> : null}
    </Button>
  );
}

function IconButton({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return (
    <Button variant="ghost" size="icon" aria-label={label} title={label} onClick={onClick}>
      {children}
    </Button>
  );
}

/* ------------------------------------------------------------------ */
/* The bar                                                             */
/* ------------------------------------------------------------------ */

function PhoneMenu() {
  const { store } = useApp();
  const state = useAppState((s) => s);
  const tally = sourceTally(state);
  const tone = healthTone(tally);
  const showDot = tally.total > 0;
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState('');
  const filterId = useId();
  const btnRef = useRef<HTMLButtonElement>(null);
  const close = useCallback(() => setOpen(false), []);
  const ref = useDismiss(open, close);
  const go = (dialog: 'health' | 'settings' | 'help' | 'wall'): void => {
    setOpen(false);
    store.set({ dialog });
  };
  return (
    <div
      ref={ref}
      className="relative md:hidden"
      onKeyDown={(e) => {
        if (open && e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          setOpen(false);
          btnRef.current?.focus();
        }
      }}
    >
      <Button ref={btnRef} variant="ghost" size="icon" aria-label="More" aria-expanded={open} aria-haspopup="menu" onClick={() => setOpen((o) => !o)} className="relative">
        <ChevronDown size={17} aria-hidden="true" />
        {showDot ? <span className="absolute right-1 top-1 h-2 w-2 rounded-full ring-2 ring-panel" style={{ background: tone }} aria-hidden="true" /> : null}
      </Button>
      {open ? (
        <div
          data-popover-open="true"
          className="panel absolute right-0 top-10 z-40 max-h-[75dvh] w-[min(320px,calc(100vw-16px))] overflow-y-auto p-2"
        >
          <CountrySelect className="block" />
          <div className="mt-2 flex items-center justify-between gap-2 px-0.5">
            <ConnectionChip />
            <time className="tnum font-mono text-[11.5px] text-muted">
              <PhoneClock />
            </time>
          </div>
          <div className="mt-2 grid grid-cols-2 gap-1.5">
            <Button variant="outline" size="sm" onClick={() => go('health')}>
              <span className="relative inline-flex" aria-hidden="true">
                <Gauge size={14} />
                {showDot ? <span className="absolute -right-0.5 -top-0.5 h-1.5 w-1.5 rounded-full" style={{ background: tone }} /> : null}
              </span>
              Sources
            </Button>
            <Button variant="outline" size="sm" onClick={() => go('wall')}>
              <LayoutGrid size={14} aria-hidden="true" /> Camera wall
            </Button>
            <Button variant="outline" size="sm" onClick={() => go('settings')}>
              <Settings size={14} aria-hidden="true" /> Settings
            </Button>
            <Button variant="outline" size="sm" onClick={() => go('help')}>
              <Info size={14} aria-hidden="true" /> Help
            </Button>
          </div>
          <input
            id={filterId}
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="Find a layer…"
            aria-label="Find a layer"
            className="mt-2 h-8 w-full rounded-md border border-line bg-ink px-2 text-[13px] text-fg placeholder:text-muted focus:border-observed/60"
          />
          <div className="mt-1">
            <LayerList filter={filter} />
          </div>
        </div>
      ) : null}
    </div>
  );
}

function PhoneClock() {
  const now = useNow(1000);
  return <>{formatClock(now)} UTC</>;
}

export function TopBar() {
  const { store } = useApp();
  return (
    <header className="relative z-30 flex h-12 shrink-0 items-center gap-2 border-b border-line bg-panel px-2 md:gap-2.5 md:px-3">
      {/* Zone 1: Brand, global search, region & layer discovery */}
      <div className="flex min-w-0 flex-1 items-center gap-2 md:gap-2.5">
        <div className="flex shrink-0 items-center gap-2">
          <LogoMark />
          <div className="hidden leading-none md:block">
            <p className="text-[14px] font-semibold tracking-[0.14em]">WORLDTRACE</p>
            <p className="mt-0.5 hidden text-[10.5px] text-muted xl:block">The world, in real time.</p>
          </div>
        </div>
        <GlobalSearch />
        <div className="hidden shrink-0 items-center gap-1.5 md:flex">
          <CountrySelect />
          <LayerSearch />
        </div>
      </div>

      {/* Zone 2: Live telemetry (UTC clock, transport status, source health) */}
      <span className="hidden h-5 w-px shrink-0 bg-line/80 md:block" aria-hidden="true" />
      <div className="hidden shrink-0 items-center gap-1.5 md:flex">
        <UtcClock />
        <ConnectionChip />
        <HealthButton showLabel />
      </div>

      {/* Zone 3: Alerts, camera wall, help, settings & phone menu */}
      <span className="hidden h-5 w-px shrink-0 bg-line/80 md:block" aria-hidden="true" />
      <div className="flex shrink-0 items-center gap-0.5">
        <AlertsButton />
        <span className="hidden items-center gap-0.5 md:inline-flex">
          <IconButton label="Camera wall" onClick={() => store.set({ dialog: 'wall' })}>
            <LayoutGrid size={16} aria-hidden="true" />
          </IconButton>
          <IconButton label="Help, legend and trust model" onClick={() => store.set({ dialog: 'help' })}>
            <Info size={16} aria-hidden="true" />
          </IconButton>
          <IconButton label="Settings" onClick={() => store.set({ dialog: 'settings' })}>
            <Settings size={16} aria-hidden="true" />
          </IconButton>
        </span>
        <PhoneMenu />
      </div>
    </header>
  );
}
