import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { clearSelection, focusById, focusRecord, resetPersonalData } from '../../src/lib/actions.ts';
import { createAppStore, emptyLayer, setLayer, toggleLayer, toggleSaved, toggleWall, withSnapshot } from '../../src/lib/app-store.ts';
import { isDefaultState } from '../../src/lib/persist.ts';
import { NOW, NOW_MS, point, rec } from './fixtures.ts';

const quake = rec({ id: 'usgs:1', category: 'earthquake', geometry: point(80.2, 13.1), meta: { mag: 5 } });
const news = rec({ id: 'gdelt:1', category: 'news', geometry: null });

function storeWith(...records: ReturnType<typeof rec>[]) {
  const store = createAppStore();
  setLayer(store, 'earthquakes', withSnapshot(emptyLayer('loading'), { records, truncated: false, generatedAt: NOW, sources: [], errors: [] }, 'poll', NOW_MS, null));
  return store;
}

describe('focusRecord', () => {
  it('selects the record, opens the panel and asks the map to move there', () => {
    const store = storeWith(quake);
    store.set({ panelOpen: false, openGroup: 'disasters' });
    focusRecord(store, quake);
    const s = store.get();
    assert.equal(s.selectedId, 'usgs:1');
    assert.equal(s.selected, quake);
    assert.equal(s.panelOpen, true);
    assert.equal(s.openGroup, null);
    assert.deepEqual(s.flyTo?.center, [80.2, 13.1]);
    assert.equal(s.flyTo?.zoom, 6);
  });

  it('does not move the map for a record with no position, such as a news report', () => {
    const store = storeWith(news);
    focusRecord(store, news);
    assert.equal(store.get().selectedId, 'gdelt:1');
    assert.equal(store.get().flyTo, null);
  });

  it('moves the map again when asked for the same place twice', () => {
    const store = storeWith(quake);
    focusRecord(store, quake);
    const first = store.get().flyTo?.seq ?? 0;
    focusRecord(store, quake);
    assert.equal(store.get().flyTo?.seq, first + 1);
  });
});

describe('a record that no layer holds, such as a search result', () => {
  it('is shown at once from the record it came with', () => {
    const store = createAppStore();
    focusRecord(store, quake);
    assert.equal(store.get().selectedId, 'usgs:1');
    assert.equal(store.get().selected, quake);
  });
});

describe('focusById and clearSelection', () => {
  it('selects an id that no layer holds, leaving the record to be loaded from the server', () => {
    const store = createAppStore();
    store.set({ dialog: 'alerts' });
    focusById(store, 'usgs:gone', [10, 20], 7);
    const s = store.get();
    assert.equal(s.selectedId, 'usgs:gone');
    assert.equal(s.selected, null);
    assert.equal(s.dialog, null);
    assert.deepEqual(s.flyTo?.center, [10, 20]);
    assert.equal(s.flyTo?.zoom, 7);
  });

  it('goes back to the overview', () => {
    const store = storeWith(quake);
    focusRecord(store, quake);
    clearSelection(store);
    assert.equal(store.get().selectedId, null);
    assert.equal(store.get().selected, null);
    assert.equal(store.get().detail.status, 'idle');
  });
});

describe('resetPersonalData', () => {
  it('puts every stored choice back to a fresh page and leaves the data on screen alone', () => {
    const store = storeWith(quake);
    assert.equal(isDefaultState(store.get()), true);
    store.set({
      settings: { units: 'imperial', projection: 'mercator', darkBasemap: false, useStream: false },
      alertSeen: ['r|x'],
      alertsUnread: 3,
      timeline: { ...store.get().timeline, windowMs: 3_600_000 },
    });
    toggleLayer(store, 'fires', true);
    toggleSaved(store, quake, NOW_MS);
    toggleWall(store, 'cam:1');
    assert.equal(isDefaultState(store.get()), false);

    resetPersonalData(store);
    const s = store.get();
    assert.equal(isDefaultState(s), true);
    assert.deepEqual(s.saved, []);
    assert.deepEqual(s.wall, []);
    assert.equal(s.alertsUnread, 0);
    assert.equal(s.settings.units, 'metric');
    assert.equal(s.enabled.fires, false);
    assert.equal(s.layers.earthquakes.records.length, 1, 'records already loaded are not discarded');
  });
});
