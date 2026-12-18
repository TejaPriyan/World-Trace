'use client';
import { createContext, useCallback, useContext, useEffect, useState, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
import type { ClientDeps } from '@/lib/api-client';
import type { AppState, AppStore } from '@/lib/app-store';
import type { LayerId } from '@/lib/ui-layers';

export interface AppCtx {
  store: AppStore;
  deps: ClientDeps;
  /** Read a layer (or every layer that is on) now. A no-op until the page has started. */
  refresh: (id?: LayerId) => void;
}

const Ctx = createContext<AppCtx | null>(null);

export function AppProvider({ value, children }: { value: AppCtx; children: ReactNode }) {
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useApp(): AppCtx {
  const c = useContext(Ctx);
  if (!c) throw new Error('useApp must be used inside <AppProvider>.');
  return c;
}

/**
 * Read part of the state. The selector must return the same object until the thing it selects changes, so pick a
 * field (`(s) => s.layers.cameras`) rather than building a new array or object inside it.
 */
export function useAppState<T>(selector: (s: AppState) => T): T {
  const { store } = useApp();
  return useSyncExternalStore(
    store.subscribe,
    () => selector(store.get()),
    () => selector(store.get()),
  );
}

/** The current time in milliseconds, refreshed every `intervalMs`. */
export function useNow(intervalMs = 1000): number {
  const [now, setNow] = useState<number>(() => Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(t);
  }, [intervalMs]);
  return now;
}

/** Whether a CSS media query matches, kept up to date. False on the server; use it only in parts that mount in the browser. */
export function useMediaQuery(query: string): boolean {
  const subscribe = useCallback(
    (onChange: () => void) => {
      const m = window.matchMedia(query);
      m.addEventListener('change', onChange);
      return () => m.removeEventListener('change', onChange);
    },
    [query],
  );
  return useSyncExternalStore(
    subscribe,
    () => window.matchMedia(query).matches,
    () => false,
  );
}

const emptySubscribe = (): (() => void) => () => {};

/** False while the page is rendered on the server and during the browser's first render. Use it for anything that differs between the two (a clock, the screen size). */
export function useMounted(): boolean {
  return useSyncExternalStore(
    emptySubscribe,
    () => true,
    () => false,
  );
}
