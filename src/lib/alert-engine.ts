/**
 * Runs the person's alert rules against the records the page holds. It runs in the browser, only while the page is
 * open, and only when the rules or the loaded records have changed. It sends nothing anywhere: an alert is an entry in
 * the alerts list and a count on the rail.
 */
import type { AlertEvent } from './alerts.ts';
import { evaluateRules } from './alerts.ts';
import type { AppState, AppStore } from './app-store.ts';
import { allRecords } from './app-store.ts';
import type { TimerEnv } from './timers.ts';
import { LAYER_IDS } from './ui-layers.ts';

/** How many raised alerts are kept. */
export const MAX_ALERT_EVENTS = 100;
/** Layer reads arrive in bursts; checking once per burst is enough. */
export const ALERT_THROTTLE_MS = 1500;

const eventTime = (e: AlertEvent): number => {
  const t = e.recordTime ? Date.parse(e.recordTime) : Number.NaN;
  return Number.isFinite(t) ? t : 0;
};

/**
 * One pass: check every enabled rule against the records held now, and keep what is new. Returns how many alerts were
 * raised. New alerts go to the front, newest provider time first.
 */
export function checkAlerts(store: AppStore, nowMs: number): number {
  const s = store.get();
  if (!s.rules.some((r) => r.enabled)) return 0;
  const result = evaluateRules(s.rules, allRecords(s), s.alertSeen, nowMs, { units: s.settings.units, nowMs });
  if (result.events.length === 0 && result.seen.length === s.alertSeen.length) return 0;
  const batch = [...result.events].sort((a, b) => eventTime(b) - eventTime(a));
  store.set((cur) => ({
    alertEvents: [...batch, ...cur.alertEvents].slice(0, MAX_ALERT_EVENTS),
    alertSeen: result.seen,
    // Alerts that arrive while the person is looking at the list are read as they arrive.
    alertsUnread: cur.dialog === 'alerts' ? 0 : cur.alertsUnread + batch.length,
  }));
  return batch.length;
}

const versionsOf = (s: AppState): string => LAYER_IDS.map((id) => s.layers[id].version).join('.');

/** Check once now, then again (at most every `ALERT_THROTTLE_MS`) whenever the rules or the loaded records change. Returns a stop function. */
export function startAlertEngine(store: AppStore, env: TimerEnv): () => void {
  let timer: unknown = null;
  let lastRules: AppState['rules'] | null = null;
  let lastVersions = '';

  const run = (): void => {
    timer = null;
    checkAlerts(store, env.now());
  };
  const onChange = (): void => {
    const s = store.get();
    const versions = versionsOf(s);
    if (s.rules === lastRules && versions === lastVersions) return;
    lastRules = s.rules;
    lastVersions = versions;
    if (timer !== null) return; // already waiting; it will read the latest state when it runs
    timer = env.setTimeout(run, ALERT_THROTTLE_MS);
  };

  const unsubscribe = store.subscribe(onChange);
  onChange();
  return () => {
    unsubscribe();
    if (timer !== null) env.clearTimeout(timer);
    timer = null;
  };
}
