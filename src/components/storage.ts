import type { StorageLike } from '@/lib/persist';

/**
 * The browser's own storage, or null when it is not there. Reading `window.localStorage` itself can throw (blocked
 * site data, some private windows), so the access is guarded. Everything stored is the person's own preferences.
 */
export function browserStorage(): StorageLike | null {
  try {
    if (typeof window === 'undefined') return null;
    const s = window.localStorage;
    return s ?? null;
  } catch {
    return null;
  }
}
