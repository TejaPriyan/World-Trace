import type { DataCategory } from '../core/types.ts';
import { DATA_CATEGORIES } from '../core/types.ts';

/**
 * Categories the database does not receive unless asked: the positions of aircraft and ships change every few seconds,
 * are worthless a minute later, and are the bulk of the write volume.
 */
export const UNSTORED_BY_DEFAULT: readonly DataCategory[] = ['aircraft', 'vessel'];

const KNOWN: ReadonlySet<string> = new Set(DATA_CATEGORIES);

export interface StoreCategories {
  /** The categories to write; null means every category. */
  categories: ReadonlySet<DataCategory> | null;
  /** Names in the setting that are not categories (reported, never silently ignored). */
  unknown: string[];
}

/**
 * Read DATABASE_STORE_CATEGORIES.
 *   unset or blank   every category except aircraft and vessel
 *   "all"            every category
 *   "a,b,c"          exactly those categories
 */
export function parseStoreCategories(raw: string | undefined): StoreCategories {
  const text = raw?.trim() ?? '';
  if (text === '') return { categories: new Set(DATA_CATEGORIES.filter((c) => !UNSTORED_BY_DEFAULT.includes(c))), unknown: [] };
  if (text.toLowerCase() === 'all') return { categories: null, unknown: [] };
  const names = text.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const unknown = names.filter((n) => !KNOWN.has(n));
  return { categories: new Set(names.filter((n): n is DataCategory => KNOWN.has(n))), unknown };
}
