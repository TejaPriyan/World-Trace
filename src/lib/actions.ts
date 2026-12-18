/**
 * Things the interface does to the shared state that more than one screen needs: pointing at a record (from the map,
 * a list, a search result, a saved item, an alert) and moving the map to it. Kept here, with tests, so every screen
 * does it the same way.
 */
import type { DataCategory, WtRecord } from '../core/types.ts';
import { flyToPoint, initialState, selectRecord } from './app-store.ts';
import type { AppStore } from './app-store.ts';
import { recordPosition } from './features.ts';

/** How far in to zoom when going to a record of this kind: a camera or an aircraft needs a close view, a storm does not. */
export const FOCUS_ZOOM: Readonly<Partial<Record<DataCategory, number>>> = {
  camera: 12,
  aircraft: 9,
  vessel: 10,
  earthquake: 6,
  natural_event: 6,
  warning: 6,
  fire: 10,
  weather: 8,
  infrastructure: 11,
};

/**
 * Select a record, open the panel on it and move the map to it (when it has a position). The record may come from a
 * layer or from somewhere else (a search result); either way the panel shows it at once and then reads the source
 * details from the server.
 */
export function focusRecord(store: AppStore, rec: WtRecord): void {
  selectRecord(store, rec.id);
  if (store.get().selected === null) store.set({ selected: rec });
  store.set({ panelOpen: true, openGroup: null });
  const at = recordPosition(rec);
  if (at) flyToPoint(store, at, FOCUS_ZOOM[rec.category] ?? 8);
}

/** Select a record by id when it may not be held any more (a saved item, an alert). The panel asks the server for it. */
export function focusById(store: AppStore, id: string, position: [number, number] | null, zoom = 9): void {
  selectRecord(store, id);
  store.set({ panelOpen: true, openGroup: null, dialog: null });
  if (position) flyToPoint(store, position, zoom);
}

/** Close the record panel's current record and go back to the overview. */
export function clearSelection(store: AppStore): void {
  selectRecord(store, null);
}

/**
 * Put everything the person chose back to a fresh page's values: settings, which layers are on, alert rules and
 * events, saved items and the camera wall. The records on screen and the selection are not touched.
 */
export function resetPersonalData(store: AppStore): void {
  const fresh = initialState();
  store.set((s) => ({
    settings: fresh.settings,
    enabled: fresh.enabled,
    rules: [],
    alertEvents: [],
    alertSeen: [],
    alertsUnread: 0,
    saved: [],
    wall: [],
    timeline: { ...s.timeline, windowMs: fresh.timeline.windowMs },
  }));
}
