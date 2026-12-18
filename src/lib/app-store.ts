/**
 * Everything the screen shows, in one state object, and the small pure steps that change a layer's records.
 * The rules these steps keep:
 *   - a failed read never empties a layer (the person keeps the last good data, marked with the error);
 *   - an unreachable network never empties a layer;
 *   - a layer that is switched off, or is blocked because the view is too wide, holds no records at all, so
 *     nothing out of date can be mistaken for current.
 */
import type { ApiError, BBox, EmptyReason, SourceReport, WtRecord } from '../core/types.ts';
import type { HealthData } from '../server/handlers/health.ts';
import type { RecordDetail } from '../server/handlers/records.ts';
import type { SourcesData } from '../server/handlers/sources.ts';
import type { StreamLayerEvent } from '../server/handlers/stream.ts';
import type { AlertEvent, AlertRule } from './alerts.ts';
import type { ClientError } from './api-client.ts';
import type { Units } from './format.ts';
import type { TimelineState } from './timeline.ts';
import type { LayerId, RailGroupId } from './ui-layers.ts';
import { initialTimeline } from './timeline.ts';
import { LAYER_IDS, defaultEnabled } from './ui-layers.ts';
import { createStore } from './store.ts';
import type { Store } from './store.ts';

export interface MapView {
  center: [number, number];
  zoom: number;
  bbox: BBox;
  bearing: number;
  pitch: number;
}

export type LayerStatus = 'off' | 'idle' | 'loading' | 'ready' | 'error' | 'blocked';

export interface LayerState {
  status: LayerStatus;
  records: readonly WtRecord[];
  byId: ReadonlyMap<string, WtRecord>;
  /** Increases whenever `records` changes, so the map knows when to redraw. */
  version: number;
  total: number | null;
  truncated: boolean;
  /** Browser clock: when the records were last read successfully. */
  okAtMs: number | null;
  /** Server clock for the same read. */
  generatedAt: string | null;
  via: 'poll' | 'stream' | null;
  sources: readonly SourceReport[];
  notes: readonly string[];
  errors: readonly (ApiError | ClientError)[];
  emptyReason: EmptyReason | null;
  emptyDetail: string | null;
  /** Why nothing is requested right now ("Zoom in to load ships."). */
  blockedReason: string | null;
  /** The area the held records were requested for. */
  requestBox: BBox | null;
}

export const emptyLayer = (status: LayerStatus = 'off'): LayerState => ({
  status,
  records: [],
  byId: new Map(),
  version: 0,
  total: null,
  truncated: false,
  okAtMs: null,
  generatedAt: null,
  via: null,
  sources: [],
  notes: [],
  errors: [],
  emptyReason: null,
  emptyDetail: null,
  blockedReason: null,
  requestBox: null,
});

function indexOf(records: readonly WtRecord[]): Map<string, WtRecord> {
  return new Map(records.map((r) => [r.id, r]));
}

/** Replace a layer's records with a fresh full read. */
export function withSnapshot(
  prev: LayerState,
  read: { records: readonly WtRecord[]; total?: number; truncated: boolean; generatedAt: string; sources: readonly SourceReport[]; notes?: readonly string[]; errors: readonly ApiError[]; emptyReason?: EmptyReason; emptyDetail?: string },
  via: 'poll' | 'stream',
  nowMs: number,
  requestBox: BBox | null,
): LayerState {
  return {
    status: 'ready',
    records: read.records,
    byId: indexOf(read.records),
    version: prev.version + 1,
    total: read.total ?? (read.truncated ? null : read.records.length),
    truncated: read.truncated,
    okAtMs: nowMs,
    generatedAt: read.generatedAt,
    via,
    sources: read.sources,
    notes: read.notes ?? [],
    errors: read.errors,
    emptyReason: read.records.length === 0 ? (read.emptyReason ?? 'no_results') : null,
    emptyDetail: read.records.length === 0 ? (read.emptyDetail ?? null) : null,
    blockedReason: null,
    requestBox,
  };
}

/** Apply a stream "delta": records that appeared or changed, and ids that left the view. */
export function withDelta(prev: LayerState, ev: Pick<StreamLayerEvent, 'upserts' | 'removed' | 'generatedAt' | 'sources' | 'notes' | 'errors' | 'truncated' | 'total' | 'emptyReason' | 'emptyDetail'>, nowMs: number): LayerState {
  const byId = new Map(prev.byId);
  for (const id of ev.removed) byId.delete(id);
  for (const r of ev.upserts) byId.set(r.id, r);
  const records = [...byId.values()];
  return {
    ...prev,
    status: 'ready',
    records,
    byId,
    version: prev.version + 1,
    total: ev.total,
    truncated: ev.truncated,
    okAtMs: nowMs,
    generatedAt: ev.generatedAt,
    via: 'stream',
    sources: ev.sources,
    notes: ev.notes,
    errors: ev.errors,
    emptyReason: records.length === 0 ? (ev.emptyReason ?? 'no_results') : null,
    emptyDetail: records.length === 0 ? (ev.emptyDetail ?? null) : null,
    blockedReason: null,
  };
}

/** A read failed: keep the records, say what went wrong. */
export function withFailure(prev: LayerState, errors: readonly (ApiError | ClientError)[]): LayerState {
  return { ...prev, status: 'error', errors, blockedReason: null };
}

/** The layer is switched on but cannot ask yet or right now. Holds nothing, so nothing stale is shown. */
export function withBlocked(reason: string): LayerState {
  return { ...emptyLayer('blocked'), blockedReason: reason };
}

export type StreamState = 'off' | 'connecting' | 'open' | 'failed';
export type Dialog = 'health' | 'settings' | 'wall' | 'help' | 'alerts' | null;
export type LoadState = 'idle' | 'loading' | 'ready' | 'failed';

export interface Settings {
  units: Units;
  projection: 'globe' | 'mercator';
  /** Recolour the default light basemap to the dark palette. Ignored for a custom style. */
  darkBasemap: boolean;
  useStream: boolean;
}

export interface SavedItem {
  id: string;
  title: string;
  category: WtRecord['category'];
  sourceName: string;
  savedAt: string;
  position: [number, number] | null;
}

export interface AppState {
  view: MapView | null;
  enabled: Record<LayerId, boolean>;
  layers: Record<LayerId, LayerState>;
  settings: Settings;
  selectedId: string | null;
  /** The selected record as last seen, kept even when its layer no longer holds it. */
  selected: WtRecord | null;
  detail: { id: string | null; status: LoadState; data: RecordDetail | null; error: string | null; atMs: number | null };
  dialog: Dialog;
  openGroup: RailGroupId | null;
  /** The right-hand panel (overview, or the selected record). Starts closed on a phone. */
  panelOpen: boolean;
  online: boolean;
  stream: StreamState;
  health: { status: LoadState; data: HealthData | null; sources: SourcesData | null; error: string | null; atMs: number | null };
  country: string | null;
  /** A request to the map. `seq` changes with every request so asking twice for the same place still moves it. */
  flyTo: { seq: number; bbox?: BBox; center?: [number, number]; zoom?: number } | null;
  timeline: TimelineState;
  rules: AlertRule[];
  alertEvents: AlertEvent[];
  alertSeen: string[];
  alertsUnread: number;
  saved: SavedItem[];
  /** Camera ids on the camera wall. */
  wall: string[];
}

export const MAX_WALL = 9;

export function initialState(): AppState {
  return {
    view: null,
    enabled: defaultEnabled(),
    layers: Object.fromEntries(LAYER_IDS.map((id) => [id, emptyLayer()])) as Record<LayerId, LayerState>,
    settings: { units: 'metric', projection: 'globe', darkBasemap: true, useStream: true },
    selectedId: null,
    selected: null,
    detail: { id: null, status: 'idle', data: null, error: null, atMs: null },
    dialog: null,
    openGroup: null,
    panelOpen: true,
    online: true,
    stream: 'off',
    health: { status: 'idle', data: null, sources: null, error: null, atMs: null },
    country: null,
    flyTo: null,
    timeline: initialTimeline(),
    rules: [],
    alertEvents: [],
    alertSeen: [],
    alertsUnread: 0,
    saved: [],
    wall: [],
  };
}

export type AppStore = Store<AppState>;
export const createAppStore = (initial: AppState = initialState()): AppStore => createStore(initial);

/* ------------------------------------------------------------------ */
/* Actions: small, pure, and easy to test                              */
/* ------------------------------------------------------------------ */

export function findRecord(state: AppState, id: string): WtRecord | null {
  for (const l of LAYER_IDS) {
    const r = state.layers[l].byId.get(id);
    if (r) return r;
  }
  return null;
}

export function allRecords(state: AppState): WtRecord[] {
  return LAYER_IDS.flatMap((l) => (state.layers[l].records as WtRecord[]));
}

export function selectRecord(store: AppStore, id: string | null): void {
  if (id === null) {
    store.set({ selectedId: null, selected: null, detail: { id: null, status: 'idle', data: null, error: null, atMs: null } });
    return;
  }
  const rec = findRecord(store.get(), id);
  store.set((s) => ({
    selectedId: id,
    selected: rec ?? (s.selectedId === id ? s.selected : null),
    detail: s.detail.id === id ? s.detail : { id, status: 'idle', data: null, error: null, atMs: null },
  }));
}

export function flyToBox(store: AppStore, bbox: BBox): void {
  store.set((s) => ({ flyTo: { seq: (s.flyTo?.seq ?? 0) + 1, bbox } }));
}
export function flyToPoint(store: AppStore, center: [number, number], zoom = 9): void {
  store.set((s) => ({ flyTo: { seq: (s.flyTo?.seq ?? 0) + 1, center, zoom } }));
}

export function toggleLayer(store: AppStore, id: LayerId, on?: boolean): void {
  store.set((s) => ({ enabled: { ...s.enabled, [id]: on ?? !s.enabled[id] } }));
}

export function toggleWall(store: AppStore, cameraId: string): 'added' | 'removed' | 'full' {
  const wall = store.get().wall;
  if (wall.includes(cameraId)) {
    store.set({ wall: wall.filter((w) => w !== cameraId) });
    return 'removed';
  }
  if (wall.length >= MAX_WALL) return 'full';
  store.set({ wall: [...wall, cameraId] });
  return 'added';
}

export function toggleSaved(store: AppStore, rec: WtRecord, nowMs: number): boolean {
  const saved = store.get().saved;
  if (saved.some((x) => x.id === rec.id)) {
    store.set({ saved: saved.filter((x) => x.id !== rec.id) });
    return false;
  }
  const g = rec.geometry && rec.geometry.type === 'Point' ? ([rec.geometry.coordinates[0], rec.geometry.coordinates[1]] as [number, number]) : null;
  store.set({ saved: [{ id: rec.id, title: rec.title, category: rec.category, sourceName: rec.sourceName, savedAt: new Date(nowMs).toISOString(), position: g }, ...saved].slice(0, 200) });
  return true;
}

export function setLayer(store: AppStore, id: LayerId, next: LayerState): void {
  store.set((s) => {
    const sel = s.selectedId ? next.byId.get(s.selectedId) : undefined;
    return { layers: { ...s.layers, [id]: next }, ...(sel ? { selected: sel } : {}) };
  });
}
