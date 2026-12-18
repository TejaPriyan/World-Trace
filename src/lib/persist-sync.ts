/**
 * Keeps the person's saved choices in their browser's storage as they change. Nothing is written until something the
 * person chose has changed, a burst of changes becomes one write, and a page that is back at its defaults removes what
 * was stored instead of writing the defaults back.
 */
import type { AppState, AppStore } from './app-store.ts';
import { clearPrefs, isDefaultState, prefsFromState, savePrefs } from './persist.ts';
import type { StorageLike } from './persist.ts';
import type { TimerEnv } from './timers.ts';

export const SAVE_DEBOUNCE_MS = 600;

/** The parts of the state that are saved. Compared by reference, so a change anywhere else costs nothing. */
const picks = (s: AppState): readonly unknown[] => [s.settings, s.enabled, s.rules, s.alertEvents, s.alertSeen, s.saved, s.wall, s.timeline.windowMs];
const same = (a: readonly unknown[], b: readonly unknown[]): boolean => a.length === b.length && a.every((x, i) => Object.is(x, b[i]));

export interface Persistence {
  /** Write a pending change now (the page is being hidden or closed). Does nothing when nothing is pending. */
  flush(): void;
  /** Write anything pending, then stop watching. */
  stop(): void;
}

export function startPersistence(store: AppStore, storage: StorageLike | null, env: TimerEnv): Persistence {
  if (!storage) return { flush() {}, stop() {} };
  let last = picks(store.get());
  let timer: unknown = null;
  let active = true;

  const write = (): void => {
    const s = store.get();
    if (isDefaultState(s)) clearPrefs(storage);
    else savePrefs(storage, prefsFromState(s));
  };
  const flush = (): void => {
    if (timer === null) return;
    env.clearTimeout(timer);
    timer = null;
    write();
  };
  const unsubscribe = store.subscribe(() => {
    if (!active) return;
    const next = picks(store.get());
    if (same(next, last)) return;
    last = next;
    if (timer !== null) env.clearTimeout(timer);
    timer = env.setTimeout(() => {
      timer = null;
      write();
    }, SAVE_DEBOUNCE_MS);
  });

  return {
    flush,
    stop() {
      flush();
      active = false;
      unsubscribe();
    },
  };
}
