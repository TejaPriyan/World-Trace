'use client';
/**
 * The right-hand panel when nothing is selected. "Overview" says what each layer that is on has loaded and how it is
 * doing; "Feed" lists the newest records from the layers that are mostly read rather than looked at on the map
 * (headlines, outbreak notices, vulnerabilities, indicators, earthquakes, events).
 */
import { useId, useMemo, useState } from 'react';
import type { WtRecord } from '@/core/types';
import { focusRecord } from '@/lib/actions';
import { flyToPoint } from '@/lib/app-store';
import { cn } from '@/lib/cn';
import { CORRELATION_NOTE, correlate } from '@/lib/correlate';
import type { Correlation } from '@/lib/correlate';
import { CATEGORY_LABEL } from '@/lib/describe';
import { formatCount } from '@/lib/format';
import type { Units } from '@/lib/format';
import { layerLine, TONE_COLOR } from '@/lib/status';
import { isHistorical, recordTimeMs, visibleAsOf } from '@/lib/timeline';
import { LAYER_BY_ID, LAYER_IDS, UI_LAYERS } from '@/lib/ui-layers';
import type { LayerId } from '@/lib/ui-layers';
import { PALETTE } from '@/lib/theme';
import { useApp, useAppState, useNow } from '../app-context';
import { ChevronRight } from '../icons';
import { Badge, Tabs } from '../ui/primitives';
import { RecordRow, SectionTitle } from './record-list';

/** Layers whose records are worth reading as a list. */
const FEED_LAYERS: readonly LayerId[] = ['events', 'earthquakes', 'news', 'outbreaks', 'cyber', 'economy'];
const FEED_LIMIT = 60;

/* ------------------------------------------------------------------ */

function LoadedLayers() {
  const { store } = useApp();
  const state = useAppState((s) => s);
  const nowMs = useNow(5000);
  const on = LAYER_IDS.filter((id) => state.enabled[id]);
  const historical = isHistorical(state.timeline);
  if (on.length === 0) {
    return (
      <p className="rounded-md border border-dashed border-line px-3 py-2.5 text-[12.5px] text-muted">
        No layer is on. Switch one on in the left rail to start reading data.
      </p>
    );
  }
  return (
    <ul className="space-y-1.5">
      {on.map((id) => {
        const ui = LAYER_BY_ID[id];
        const layer = state.layers[id];
        const line = layerLine(layer, nowMs);
        const shownCount = layer.status === 'ready' || layer.records.length > 0 ? visibleAsOf(layer.records, id, state.timeline).length : null;
        const toneColor = TONE_COLOR[line.tone];
        return (
          <li key={id}>
            <button
              type="button"
              onClick={() => store.set({ openGroup: ui.group })}
              className="group flex min-h-10 w-full items-start gap-2.5 rounded-md border border-line/70 bg-raised/35 px-2.5 py-2 text-left text-[12.5px] transition-colors hover:border-line hover:bg-raised"
            >
              <span
                className="mt-[5px] h-2 w-2 shrink-0 rounded-full"
                style={{ background: ui.swatch, boxShadow: `0 0 0 2px ${ui.swatch}24` }}
                aria-hidden="true"
              />
              <span className="min-w-0 flex-1">
                <span className="flex items-center justify-between gap-2">
                  <span className="truncate font-medium text-fg">{ui.label}</span>
                  <span className="flex shrink-0 items-center gap-1">
                    {shownCount !== null ? (
                      <span
                        className="tnum rounded-full border border-line bg-ink/70 px-1.5 py-px text-[10.5px] font-medium text-fg/85"
                        title={historical && ui.timeKind === 'events' ? 'Visible at the selected timeline moment' : 'Loaded records'}
                      >
                        {formatCount(shownCount)}
                      </span>
                    ) : null}
                    <ChevronRight size={13} className="text-muted transition-transform group-hover:translate-x-0.5 group-hover:text-fg" aria-hidden="true" />
                  </span>
                </span>
                <span className="mt-0.5 block text-[11.5px] leading-snug" style={{ color: toneColor }}>
                  {line.text}
                </span>
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/**
 * One group of records that sit close together in place and time. The row that opens and closes the list and the
 * "Show" button that flies the map there are two separate buttons side by side: a button inside the clickable row
 * of a <details> (its <summary>) is an interactive element inside an interactive element, which Chrome flags and
 * which assistive technology does not announce reliably.
 */
function ClusterRow({ cluster: c, nowMs, units }: { cluster: Correlation; nowMs: number; units: Units }) {
  const { store } = useApp();
  const [open, setOpen] = useState(false);
  const listId = useId();
  const descId = useId();
  const spanLabel = c.spanHours < 1 ? 'under an hour' : `over ${Math.round(c.spanHours)} h`;
  return (
    <li className={cn('overflow-hidden rounded-md border transition-colors', open ? 'border-observed/45 bg-raised/30' : 'border-line')}>
      <div className="flex items-center gap-1.5 pr-2 hover:bg-raised">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          className="flex min-h-10 min-w-0 flex-1 cursor-pointer items-center gap-1.5 px-2 py-1.5 text-left text-[12.5px]"
          onClick={() => setOpen((o) => !o)}
        >
          <ChevronRight size={13} className={cn('shrink-0 text-muted transition-transform', open && 'rotate-90 text-observed')} aria-hidden="true" />
          <span id={descId} className="min-w-0 flex-1">
            <span className="tnum font-medium">{c.total} records</span>
            <span className="text-muted"> · {c.categories.map((k) => CATEGORY_LABEL[k]).join(', ')}</span>
            <span className="block text-[11.5px] text-muted">
              within {c.radiusKm} km, {spanLabel}
            </span>
          </span>
        </button>
        <button
          type="button"
          aria-describedby={descId}
          className="min-h-7 shrink-0 rounded border border-line bg-ink/50 px-2 py-0.5 text-[11px] font-medium text-fg transition-colors hover:border-observed/50 hover:bg-raised"
          onClick={() => flyToPoint(store, [c.centre.lon, c.centre.lat], 7)}
        >
          Show
        </button>
      </div>
      {open ? (
        <ul id={listId} className="border-t border-line bg-ink/35 py-1">
          {c.members.map((m) => (
            <RecordRow key={m.id} rec={m} nowMs={nowMs} units={units} onSelect={(r) => focusRecord(store, r)} />
          ))}
          {c.total > c.members.length ? <li className="px-2 py-1 text-[11.5px] text-muted">and {c.total - c.members.length} more</li> : null}
        </ul>
      ) : null}
    </li>
  );
}

function Correlations({ nowMs }: { nowMs: number }) {
  const units = useAppState((s) => s.settings.units);
  const earthquakes = useAppState((s) => s.layers.earthquakes.records);
  const events = useAppState((s) => s.layers.events.records);
  const fires = useAppState((s) => s.layers.fires.records);
  const timeline = useAppState((s) => s.timeline);
  const clusters = useMemo(() => {
    const records: WtRecord[] = [
      ...visibleAsOf(earthquakes, 'earthquakes', timeline),
      ...visibleAsOf(events, 'events', timeline),
      ...visibleAsOf(fires, 'fires', timeline),
    ];
    return correlate(records, { radiusKm: 50, windowHours: 24, maxMembers: 6, maxClusters: 12 });
  }, [earthquakes, events, fires, timeline]);

  return (
    <section>
      <SectionTitle count={clusters.length}>Near each other</SectionTitle>
      <p className="caption mb-2">{CORRELATION_NOTE}</p>
      {clusters.length === 0 ? (
        <p className="rounded-md border border-dashed border-line px-3 py-2.5 text-[12.5px] text-muted">
          No records of different kinds are close together in place and time in the data loaded now.
        </p>
      ) : (
        <ul className="space-y-1.5">
          {clusters.map((c) => (
            <ClusterRow key={c.id} cluster={c} nowMs={nowMs} units={units} />
          ))}
        </ul>
      )}
    </section>
  );
}

/* ------------------------------------------------------------------ */

function Feed({ nowMs }: { nowMs: number }) {
  const { store } = useApp();
  const units = useAppState((s) => s.settings.units);
  const selectedId = useAppState((s) => s.selectedId);
  const [chip, setChip] = useState<'all' | LayerId>('all');
  const enabled = useAppState((s) => s.enabled);
  const layers = useAppState((s) => s.layers);
  const timeline = useAppState((s) => s.timeline);

  const { rows, counts } = useMemo(() => {
    const counts = new Map<LayerId, number>();
    const items: { rec: WtRecord; t: number | null; layer: LayerId }[] = [];
    for (const id of FEED_LAYERS) {
      if (!enabled[id]) continue;
      const visible = visibleAsOf(layers[id].records, id, timeline);
      counts.set(id, visible.length);
      for (const rec of visible) items.push({ rec, t: recordTimeMs(rec), layer: id });
    }
    items.sort((a, b) => (b.t ?? -Infinity) - (a.t ?? -Infinity));
    return { rows: items, counts };
  }, [enabled, layers, timeline]);

  const present = FEED_LAYERS.filter((id) => counts.has(id));
  if (present.length === 0) {
    return <p className="px-3 py-3 text-[12.5px] text-muted">Switch on News, Disasters, Health, Cybersecurity or Economy in the left rail to fill this feed.</p>;
  }
  const activeChip: 'all' | LayerId = chip === 'all' || counts.has(chip) ? chip : 'all';
  const filteredRows = activeChip === 'all' ? rows : rows.filter((r) => r.layer === activeChip);
  const shown = filteredRows.slice(0, FEED_LIMIT);
  const chipClass = (active: boolean): string =>
    `min-h-7 rounded-full border px-2.5 py-0.5 text-[11.5px] transition-colors ${active ? 'border-observed/60 bg-observed/15 text-fg' : 'border-line text-muted hover:bg-raised hover:text-fg'}`;
  return (
    <div className="py-2">
      <div className="flex flex-wrap gap-1 px-3 pb-2" role="group" aria-label="Filter the feed">
        <button type="button" className={chipClass(activeChip === 'all')} aria-pressed={activeChip === 'all'} onClick={() => setChip('all')}>
          All <span className="tnum text-muted">{formatCount(rows.length)}</span>
        </button>
        {present.map((id) => (
          <button key={id} type="button" className={chipClass(activeChip === id)} aria-pressed={activeChip === id} onClick={() => setChip(id)}>
            {LAYER_BY_ID[id].label} <span className="tnum text-muted">{formatCount(counts.get(id) ?? 0)}</span>
          </button>
        ))}
      </div>
      {shown.length === 0 ? (
        <p className="px-3 text-[12.5px] text-muted">Nothing in this part of the feed for the view and time window shown.</p>
      ) : (
        <ul className="space-y-0.5 px-1">
          {shown.map(({ rec }) => (
            <RecordRow key={rec.id} rec={rec} nowMs={nowMs} units={units} selected={rec.id === selectedId} onSelect={(r) => focusRecord(store, r)} />
          ))}
        </ul>
      )}
      <p className="caption px-3 pt-2">
        Newest first{filteredRows.length > FEED_LIMIT ? `, the first ${FEED_LIMIT} of ${formatCount(filteredRows.length)}` : ''}. Headlines have no position on the map: they are reports about places, not sightings.
      </p>
    </div>
  );
}

/* ------------------------------------------------------------------ */

export function OverviewPanel() {
  const [tab, setTab] = useState('overview');
  const nowMs = useNow(30_000);
  const timeline = useAppState((s) => s.timeline);
  const historical = isHistorical(timeline);
  const onMapCount = useAppState((s) =>
    UI_LAYERS.filter((l) => l.showsOnMap && s.enabled[l.id]).reduce((n, l) => n + visibleAsOf(s.layers[l.id].records, l.id, s.timeline).length, 0),
  );
  const onCount = useAppState((s) => LAYER_IDS.filter((id) => s.enabled[id]).length);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="px-3 pb-0 pt-3">
        <div className="lg:pr-9">
          <div className="flex items-center gap-2">
            <h2 className="text-[15px] font-semibold leading-snug">Intelligence panel</h2>
            {historical ? (
              <Badge color={PALETTE.caution} title="Event layers are filtered to the selected timeline moment">
                Timeline
              </Badge>
            ) : null}
          </div>
          <p className="caption mt-0.5">
            {onMapCount > 0 ? (
              <>
                <span className="tnum font-medium text-fg/90">{formatCount(onMapCount)}</span> records on the map.
              </>
            ) : (
              'Nothing on the map yet.'
            )}{' '}
            Select a marker or a list item to see exactly what its source reported.
          </p>
        </div>
        <div className="mt-2">
          <Tabs
            tabs={[
              { id: 'overview', label: 'Overview' },
              { id: 'feed', label: 'Feed' },
            ]}
            value={tab}
            onChange={setTab}
            label="Panel sections"
          />
        </div>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {tab === 'overview' ? (
          <div className="space-y-5 px-3 py-3">
            <section>
              <SectionTitle count={onCount}>Layers that are on</SectionTitle>
              <LoadedLayers />
            </section>
            <Correlations nowMs={nowMs} />
          </div>
        ) : (
          <Feed nowMs={nowMs} />
        )}
      </div>
    </div>
  );
}
