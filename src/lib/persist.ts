/**
 * Per-viewer preferences kept in the browser's own storage: units, projection, which layers are on, alert rules,
 * saved items. Storage can be missing, full, blocked or corrupt (private windows, cleared site data), so every read
 * is defensive and every write is allowed to fail. Nothing here is ever needed for the page to work, and nothing
 * secret is stored: only the person's own settings.
 */
import type { AlertEvent, AlertRule } from './alerts.ts';
import { ALERT_CATEGORIES, MAX_RULES, validateRule } from './alerts.ts';
import type { AppState, SavedItem, Settings } from './app-store.ts';
import { initialState } from './app-store.ts';
import { DATA_CATEGORIES } from '../core/types.ts';
import { LAYER_IDS } from './ui-layers.ts';
import type { LayerId } from './ui-layers.ts';

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export const STORAGE_KEY = 'worldtrace.prefs.v1';

export interface Prefs {
  settings: Settings;
  enabled: Partial<Record<LayerId, boolean>>;
  rules: AlertRule[];
  alertEvents: AlertEvent[];
  alertSeen: string[];
  saved: SavedItem[];
  wall: string[];
  timelineWindowMs: number;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown, max = 300): string | null => (typeof v === 'string' && v.length <= max ? v : null);
const finite = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function cleanRule(v: unknown): AlertRule | null {
  if (!isObj(v)) return null;
  const id = str(v.id, 80);
  const name = str(v.name, 120);
  const createdAt = str(v.createdAt, 40);
  const category = str(v.category, 20);
  const maxAgeMin = finite(v.maxAgeMin);
  if (!id || !name || !createdAt || !category || maxAgeMin === null) return null;
  if (!(ALERT_CATEGORIES as readonly string[]).includes(category)) return null;
  const a = v.area;
  let area: AlertRule['area'];
  if (isObj(a) && a.kind === 'anywhere') area = { kind: 'anywhere' };
  else if (isObj(a) && a.kind === 'box' && Array.isArray(a.bbox) && a.bbox.length === 4 && a.bbox.every((n) => finite(n) !== null)) {
    area = { kind: 'box', bbox: a.bbox as [number, number, number, number], label: str(a.label, 120) ?? 'Area' };
  } else if (isObj(a) && a.kind === 'circle' && finite(a.lon) !== null && finite(a.lat) !== null && finite(a.radiusKm) !== null) {
    area = { kind: 'circle', lon: a.lon as number, lat: a.lat as number, radiusKm: a.radiusKm as number, label: str(a.label, 120) ?? 'Area' };
  } else return null;
  const rule: AlertRule = { id, name, enabled: v.enabled !== false, createdAt, category: category as AlertRule['category'], area, maxAgeMin };
  const mag = finite(v.minMagnitude);
  if (mag !== null) rule.minMagnitude = mag;
  const sev = finite(v.minSeverity);
  if (sev !== null) rule.minSeverity = sev;
  const frp = finite(v.minFrpMw);
  if (frp !== null) rule.minFrpMw = frp;
  const kw = str(v.keyword, 120);
  if (kw !== null) rule.keyword = kw;
  return validateRule(rule) === null ? rule : null;
}

function cleanEvent(v: unknown): AlertEvent | null {
  if (!isObj(v)) return null;
  const key = str(v.key, 400);
  const ruleId = str(v.ruleId, 80);
  const recordId = str(v.recordId, 400);
  const category = str(v.category, 30);
  const title = str(v.title, 400);
  const raisedAt = str(v.raisedAt, 40);
  if (!key || !ruleId || !recordId || !category || title === null || !raisedAt) return null;
  if (!(DATA_CATEGORIES as readonly string[]).includes(category)) return null;
  const pos = Array.isArray(v.position) && v.position.length === 2 && finite(v.position[0]) !== null && finite(v.position[1]) !== null ? ([v.position[0], v.position[1]] as [number, number]) : null;
  return {
    key,
    ruleId,
    ruleName: str(v.ruleName, 120) ?? '',
    recordId,
    category: category as AlertEvent['category'],
    title,
    detail: str(v.detail, 600) ?? '',
    trust: (str(v.trust, 30) ?? 'unverified') as AlertEvent['trust'],
    sourceName: str(v.sourceName, 120) ?? '',
    recordTime: str(v.recordTime, 40),
    raisedAt,
    position: pos,
  };
}

function cleanSaved(v: unknown): SavedItem | null {
  if (!isObj(v)) return null;
  const id = str(v.id, 400);
  const title = str(v.title, 400);
  const category = str(v.category, 30);
  const savedAt = str(v.savedAt, 40);
  if (!id || title === null || !category || !savedAt || !(DATA_CATEGORIES as readonly string[]).includes(category)) return null;
  const pos = Array.isArray(v.position) && v.position.length === 2 && finite(v.position[0]) !== null && finite(v.position[1]) !== null ? ([v.position[0], v.position[1]] as [number, number]) : null;
  return { id, title, category: category as SavedItem['category'], sourceName: str(v.sourceName, 120) ?? '', savedAt, position: pos };
}

const list = <T>(v: unknown, clean: (x: unknown) => T | null, max: number): T[] => (Array.isArray(v) ? v.map(clean).filter((x): x is T => x !== null).slice(0, max) : []);

/** What storage holds, checked field by field. Anything missing or wrong is left out. */
export function loadPrefs(storage: StorageLike | null): Partial<Prefs> {
  if (!storage) return {};
  let raw: string | null;
  try {
    raw = storage.getItem(STORAGE_KEY);
  } catch {
    return {};
  }
  if (!raw) return {};
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!isObj(v)) return {};
  const out: Partial<Prefs> = {};
  if (isObj(v.settings)) {
    const s = v.settings;
    const settings: Partial<Settings> = {};
    if (s.units === 'metric' || s.units === 'imperial') settings.units = s.units;
    if (s.projection === 'globe' || s.projection === 'mercator') settings.projection = s.projection;
    if (typeof s.darkBasemap === 'boolean') settings.darkBasemap = s.darkBasemap;
    if (typeof s.useStream === 'boolean') settings.useStream = s.useStream;
    out.settings = settings as Settings;
  }
  if (isObj(v.enabled)) {
    const enabled: Partial<Record<LayerId, boolean>> = {};
    for (const id of LAYER_IDS) if (typeof v.enabled[id] === 'boolean') enabled[id] = v.enabled[id] as boolean;
    out.enabled = enabled;
  }
  out.rules = list(v.rules, cleanRule, MAX_RULES);
  out.alertEvents = list(v.alertEvents, cleanEvent, 100);
  out.alertSeen = Array.isArray(v.alertSeen) ? v.alertSeen.filter((k): k is string => typeof k === 'string' && k.length < 500).slice(-600) : [];
  out.saved = list(v.saved, cleanSaved, 200);
  out.wall = Array.isArray(v.wall) ? v.wall.filter((k): k is string => typeof k === 'string' && k.length < 400).slice(0, 9) : [];
  const w = finite(v.timelineWindowMs);
  if (w !== null && w >= 3_600_000 && w <= 14 * 86_400_000) out.timelineWindowMs = w;
  return out;
}

export function prefsFromState(s: AppState): Prefs {
  return {
    settings: s.settings,
    enabled: s.enabled,
    rules: s.rules,
    alertEvents: s.alertEvents.slice(0, 100),
    alertSeen: s.alertSeen.slice(-600),
    saved: s.saved,
    wall: s.wall,
    timelineWindowMs: s.timeline.windowMs,
  };
}

/**
 * True when nothing the person chose differs from a fresh page. There is then nothing worth keeping in storage, and
 * the page removes what is there instead of writing defaults back (which is what "clear saved data" has to leave).
 */
export function isDefaultState(s: AppState): boolean {
  return JSON.stringify(prefsFromState(s)) === JSON.stringify(prefsFromState(initialState()));
}

/** Returns false when the browser would not store it. The page carries on either way. */
export function savePrefs(storage: StorageLike | null, prefs: Prefs): boolean {
  if (!storage) return false;
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(prefs));
    return true;
  } catch {
    return false;
  }
}

export function clearPrefs(storage: StorageLike | null): void {
  try {
    storage?.removeItem(STORAGE_KEY);
  } catch {
    /* nothing to do */
  }
}

/** Merge what was loaded over a fresh state. */
export function applyPrefs(state: AppState, p: Partial<Prefs>): AppState {
  return {
    ...state,
    settings: { ...state.settings, ...(p.settings ?? {}) },
    enabled: { ...state.enabled, ...(p.enabled ?? {}) },
    rules: p.rules ?? state.rules,
    alertEvents: p.alertEvents ?? state.alertEvents,
    alertSeen: p.alertSeen ?? state.alertSeen,
    saved: p.saved ?? state.saved,
    wall: p.wall ?? state.wall,
    timeline: p.timelineWindowMs ? { ...state.timeline, windowMs: p.timelineWindowMs } : state.timeline,
  };
}
