/**
 * The page's two background jobs: checking alert rules, and saving the person's choices. Both are driven here with a
 * hand-turned clock and in-memory storage. The records are SYNTHETIC.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ALERT_THROTTLE_MS, MAX_ALERT_EVENTS, checkAlerts, startAlertEngine } from '../../src/lib/alert-engine.ts';
import type { AlertRule } from '../../src/lib/alerts.ts';
import { MAX_EVENTS_PER_RULE } from '../../src/lib/alerts.ts';
import { createAppStore, setLayer, toggleLayer, toggleSaved, toggleWall, withSnapshot } from '../../src/lib/app-store.ts';
import type { AppStore } from '../../src/lib/app-store.ts';
import { STORAGE_KEY, loadPrefs } from '../../src/lib/persist.ts';
import type { StorageLike } from '../../src/lib/persist.ts';
import { SAVE_DEBOUNCE_MS, startPersistence } from '../../src/lib/persist-sync.ts';
import { HOUR } from '../../src/lib/timeline.ts';
import { FakeClock } from './live-helpers.ts';
import { NOW, NOW_MS, point, rec } from './fixtures.ts';

const ago = (h: number): string => new Date(NOW_MS - h * HOUR).toISOString();
const quake = (id: string, mag: number, hoursAgo: number) => rec({ id, category: 'earthquake', geometry: point(10, 20), observedAt: ago(hoursAgo), meta: { mag, place: 'Synthetic place' } });
const rule = (over: Partial<AlertRule> = {}): AlertRule => ({
  id: 'r1',
  name: 'Big quakes',
  enabled: true,
  createdAt: NOW,
  category: 'earthquake',
  area: { kind: 'anywhere' },
  minMagnitude: 5,
  maxAgeMin: 24 * 60,
  ...over,
});

function load(store: AppStore, ...records: ReturnType<typeof quake>[]): void {
  const prev = store.get().layers.earthquakes;
  setLayer(store, 'earthquakes', withSnapshot(prev, { records, truncated: false, generatedAt: NOW, sources: [], errors: [] }, 'poll', NOW_MS, null));
}

describe('checkAlerts', () => {
  it('raises an alert for a matching record, counts it unread, and does not raise it twice', () => {
    const store = createAppStore();
    store.set({ rules: [rule()] });
    load(store, quake('q1', 5.5, 1), quake('q2', 4.1, 1));
    assert.equal(checkAlerts(store, NOW_MS), 1);
    const s = store.get();
    assert.deepEqual(s.alertEvents.map((e) => e.recordId), ['q1']);
    assert.equal(s.alertsUnread, 1);
    assert.deepEqual(s.alertSeen, ['r1|q1']);
    assert.equal(checkAlerts(store, NOW_MS), 0, 'the same record does not alert again');
    assert.equal(store.get().alertEvents.length, 1);
    assert.equal(store.get().alertsUnread, 1);
  });

  it('puts new alerts in front, newest provider time first', () => {
    const store = createAppStore();
    store.set({ rules: [rule()] });
    load(store, quake('old', 6, 5));
    checkAlerts(store, NOW_MS);
    load(store, quake('old', 6, 5), quake('a', 6, 3), quake('b', 6, 1));
    checkAlerts(store, NOW_MS);
    assert.deepEqual(store.get().alertEvents.map((e) => e.recordId), ['b', 'a', 'old']);
  });

  it('does not count alerts as unread while the alerts list is open', () => {
    const store = createAppStore();
    store.set({ rules: [rule()], dialog: 'alerts' });
    load(store, quake('q1', 6, 1));
    checkAlerts(store, NOW_MS);
    assert.equal(store.get().alertEvents.length, 1);
    assert.equal(store.get().alertsUnread, 0);
  });

  it('does nothing without an enabled rule, and leaves the state object alone', () => {
    const store = createAppStore();
    load(store, quake('q1', 6, 1));
    const before = store.get();
    assert.equal(checkAlerts(store, NOW_MS), 0);
    store.set({ rules: [rule({ enabled: false })] });
    assert.equal(checkAlerts(store, NOW_MS), 0);
    assert.deepEqual(store.get().alertEvents, []);
    assert.equal(store.get().layers, before.layers);
  });

  it('keeps only the most recent alerts', () => {
    const store = createAppStore();
    store.set({ rules: [rule({ id: 'a' }), rule({ id: 'b' })] });
    const records = Array.from({ length: 30 }, (_, i) => quake(`q${i}`, 6, 1 + i / 100));
    load(store, ...records);
    checkAlerts(store, NOW_MS);
    assert.equal(store.get().alertEvents.length, 2 * MAX_EVENTS_PER_RULE, 'each rule raises at most its own cap at once');
    const many = createAppStore();
    many.set({ rules: [rule()], alertEvents: Array.from({ length: MAX_ALERT_EVENTS }, (_, i) => ({ key: `k${i}`, ruleId: 'r1', ruleName: 'x', recordId: `e${i}`, category: 'earthquake' as const, title: 't', detail: 'd', trust: 'directly_observed' as const, sourceName: 's', recordTime: null, raisedAt: NOW, position: null })) });
    load(many, quake('fresh', 6, 1));
    checkAlerts(many, NOW_MS);
    assert.equal(many.get().alertEvents.length, MAX_ALERT_EVENTS);
    assert.equal(many.get().alertEvents[0]?.recordId, 'fresh');
  });
});

describe('startAlertEngine', () => {
  it('checks once at the start, then once per burst of changes', async () => {
    const clock = new FakeClock();
    const store = createAppStore();
    store.set({ rules: [rule()] });
    load(store, quake('q1', 6, 1));
    const stop = startAlertEngine(store, clock);
    assert.equal(store.get().alertEvents.length, 0, 'not before the throttle has passed');
    await clock.advance(ALERT_THROTTLE_MS);
    assert.deepEqual(store.get().alertEvents.map((e) => e.recordId), ['q1']);

    load(store, quake('q1', 6, 1), quake('q2', 6, 1));
    load(store, quake('q1', 6, 1), quake('q2', 6, 1), quake('q3', 6, 1));
    assert.equal(clock.pending, 1, 'two reads in one burst wait for one check');
    await clock.advance(ALERT_THROTTLE_MS);
    assert.deepEqual(store.get().alertEvents.map((e) => e.recordId).sort(), ['q1', 'q2', 'q3']);
    stop();
  });

  it('is not woken by changes that cannot matter, such as the map moving', async () => {
    const clock = new FakeClock();
    const store = createAppStore();
    store.set({ rules: [rule()] });
    const stop = startAlertEngine(store, clock);
    await clock.advance(ALERT_THROTTLE_MS);
    assert.equal(clock.pending, 0);
    store.set({ panelOpen: false, selectedId: 'x' });
    store.set({ view: { center: [0, 0], zoom: 3, bbox: [-10, -10, 10, 10], bearing: 0, pitch: 0 } });
    assert.equal(clock.pending, 0);
    stop();
  });

  it('checks again when a rule is added, and stops when told to', async () => {
    const clock = new FakeClock();
    const store = createAppStore();
    load(store, quake('q1', 6, 1));
    const stop = startAlertEngine(store, clock);
    await clock.advance(ALERT_THROTTLE_MS);
    assert.equal(store.get().alertEvents.length, 0);
    store.set({ rules: [rule()] });
    await clock.advance(ALERT_THROTTLE_MS);
    assert.equal(store.get().alertEvents.length, 1);
    stop();
    store.set({ rules: [rule(), rule({ id: 'r2' })] });
    assert.equal(clock.pending, 0, 'a stopped engine schedules nothing');
  });

  it('cancels a pending check when stopped', async () => {
    const clock = new FakeClock();
    const store = createAppStore();
    store.set({ rules: [rule()] });
    load(store, quake('q1', 6, 1));
    const stop = startAlertEngine(store, clock);
    assert.equal(clock.pending, 1);
    stop();
    assert.equal(clock.pending, 0);
    await clock.advance(ALERT_THROTTLE_MS * 2);
    assert.equal(store.get().alertEvents.length, 0);
  });
});

describe('startPersistence', () => {
  const memory = (): StorageLike & { data: Map<string, string>; writes: number; removes: number } => {
    const data = new Map<string, string>();
    const m = {
      data,
      writes: 0,
      removes: 0,
      getItem: (k: string) => data.get(k) ?? null,
      setItem(k: string, v: string) {
        m.writes++;
        data.set(k, v);
      },
      removeItem(k: string) {
        m.removes++;
        data.delete(k);
      },
    };
    return m;
  };

  it('writes nothing until something the person chose has changed', async () => {
    const clock = new FakeClock();
    const store = createAppStore();
    const mem = memory();
    const p = startPersistence(store, mem, clock);
    await clock.advance(SAVE_DEBOUNCE_MS * 3);
    assert.equal(mem.writes, 0);
    assert.equal(mem.removes, 0, 'and does not wipe what is stored before the saved choices have been loaded');
    store.set({ view: { center: [0, 0], zoom: 3, bbox: [-10, -10, 10, 10], bearing: 0, pitch: 0 }, panelOpen: false, selectedId: 'x', dialog: 'help' });
    await clock.advance(SAVE_DEBOUNCE_MS * 3);
    assert.equal(mem.writes + mem.removes, 0, 'moving the map or opening a panel is not a choice to save, so storage is not touched at all');
    p.stop();
  });

  it('turns a burst of changes into one write, after a pause', async () => {
    const clock = new FakeClock();
    const store = createAppStore();
    const mem = memory();
    const p = startPersistence(store, mem, clock);
    toggleLayer(store, 'fires', true);
    toggleLayer(store, 'news', true);
    store.set((s) => ({ settings: { ...s.settings, units: 'imperial' } }));
    toggleWall(store, 'cam:1');
    await clock.advance(SAVE_DEBOUNCE_MS - 1);
    assert.equal(mem.writes, 0);
    await clock.advance(2);
    assert.equal(mem.writes, 1);
    const back = loadPrefs(mem);
    assert.equal(back.settings?.units, 'imperial');
    assert.equal(back.enabled?.fires, true);
    assert.deepEqual(back.wall, ['cam:1']);
    p.stop();
  });

  it('keeps the saved record of a place but never the records loaded on screen', async () => {
    const clock = new FakeClock();
    const store = createAppStore();
    const mem = memory();
    const p = startPersistence(store, mem, clock);
    const q = quake('q9', 6, 1);
    load(store, q);
    toggleSaved(store, q, NOW_MS);
    await clock.advance(SAVE_DEBOUNCE_MS);
    const text = mem.data.get(STORAGE_KEY) ?? '';
    assert.match(text, /q9/, 'the saved item is stored');
    assert.doesNotMatch(text, /"records"|"byId"|Synthetic place/, 'what was loaded is not');
    p.stop();
  });

  it('removes what is stored when the person is back at the defaults', async () => {
    const clock = new FakeClock();
    const store = createAppStore();
    const mem = memory();
    const p = startPersistence(store, mem, clock);
    toggleWall(store, 'cam:1');
    await clock.advance(SAVE_DEBOUNCE_MS);
    assert.ok(mem.data.has(STORAGE_KEY));
    toggleWall(store, 'cam:1');
    await clock.advance(SAVE_DEBOUNCE_MS);
    assert.equal(mem.data.has(STORAGE_KEY), false);
    p.stop();
  });

  it('writes a pending change at once on flush and on stop, and then watches nothing', async () => {
    const clock = new FakeClock();
    const store = createAppStore();
    const mem = memory();
    const p = startPersistence(store, mem, clock);
    p.flush();
    assert.equal(mem.writes + mem.removes, 0, 'nothing pending, nothing written');
    toggleWall(store, 'cam:1');
    p.flush();
    assert.equal(mem.writes, 1);
    assert.equal(clock.pending, 0);
    toggleWall(store, 'cam:2');
    p.stop();
    assert.equal(mem.writes, 2, 'stop saves what was pending');
    toggleWall(store, 'cam:3');
    await clock.advance(SAVE_DEBOUNCE_MS * 2);
    assert.equal(mem.writes, 2, 'a stopped job writes nothing more');
  });

  it('does nothing when the browser has no storage', async () => {
    const clock = new FakeClock();
    const store = createAppStore();
    const p = startPersistence(store, null, clock);
    toggleWall(store, 'cam:1');
    assert.equal(clock.pending, 0);
    assert.doesNotThrow(() => {
      p.flush();
      p.stop();
    });
  });

  it('carries on when storage refuses to write', async () => {
    const clock = new FakeClock();
    const store = createAppStore();
    const full: StorageLike = {
      getItem: () => null,
      setItem: () => {
        throw new Error('quota');
      },
      removeItem: () => {
        throw new Error('blocked');
      },
    };
    const p = startPersistence(store, full, clock);
    toggleWall(store, 'cam:1');
    await assert.doesNotReject(clock.advance(SAVE_DEBOUNCE_MS));
    toggleWall(store, 'cam:1');
    await assert.doesNotReject(clock.advance(SAVE_DEBOUNCE_MS));
    p.stop();
  });
});
