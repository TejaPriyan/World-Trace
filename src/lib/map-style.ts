/**
 * The basemap. WORLDTRACE ships no map tiles and no map key. By default it asks OpenFreeMap (free, no account) for
 * its "Positron" style, a quiet light style, and recolours it in the browser to the instrument's dark palette. A style
 * of your own comes from NEXT_PUBLIC_MAP_STYLE_URL and is shown exactly as its author made it: it is never recoloured
 * unless it is one of the OpenFreeMap styles this module knows how to darken.
 *
 * The recolouring works on layer type and on the layer names of the OpenMapTiles schema that OpenFreeMap serves
 * (water, landcover, landuse, park, building, transportation, boundary, place...). The schema is documented; the
 * style has not been fetched from this build environment, so `npm run probe` lists the layers it finds.
 */
import { PALETTE } from './theme.ts';

export const OPENFREEMAP_STYLES = {
  positron: 'https://tiles.openfreemap.org/styles/positron',
  bright: 'https://tiles.openfreemap.org/styles/bright',
  liberty: 'https://tiles.openfreemap.org/styles/liberty',
} as const;
export const DEFAULT_STYLE_URL = OPENFREEMAP_STYLES.positron;

export const DEFAULT_ATTRIBUTION = [
  { label: 'OpenFreeMap', url: 'https://openfreemap.org' },
  { label: 'OpenMapTiles', url: 'https://openmaptiles.org' },
  { label: '© OpenStreetMap contributors', url: 'https://www.openstreetmap.org/copyright' },
] as const;

export interface ResolvedStyle {
  url: string;
  /** True when the style came from NEXT_PUBLIC_MAP_STYLE_URL and is not an OpenFreeMap style. */
  custom: boolean;
  /** Whether this style can be recoloured to the dark palette. */
  canDarken: boolean;
  /** What to tell the person about the basemap's source. */
  note: string;
}

function isOpenFreeMap(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && u.hostname === 'tiles.openfreemap.org' && /^\/styles\/(positron|bright|liberty)\/?$/.test(u.pathname);
  } catch {
    return false;
  }
}

export function resolveStyle(envUrl: string | undefined | null): ResolvedStyle {
  const raw = (envUrl ?? '').trim();
  if (!raw) return { url: DEFAULT_STYLE_URL, custom: false, canDarken: true, note: 'Basemap: OpenFreeMap (Positron style), recoloured in your browser.' };
  let valid = false;
  try {
    const u = new URL(raw);
    valid = u.protocol === 'https:' || (u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1'));
  } catch {
    valid = false;
  }
  if (!valid) return { url: DEFAULT_STYLE_URL, custom: false, canDarken: true, note: 'NEXT_PUBLIC_MAP_STYLE_URL is not a valid https URL, so the default OpenFreeMap style is used.' };
  if (isOpenFreeMap(raw)) return { url: raw, custom: false, canDarken: true, note: 'Basemap: OpenFreeMap, recoloured in your browser.' };
  return { url: raw, custom: true, canDarken: false, note: 'Basemap: your own style (NEXT_PUBLIC_MAP_STYLE_URL). Its attribution and terms are yours to check.' };
}

/* ------------------------------------------------------------------ */

export interface StyleLayerLike {
  id: string;
  type: string;
  source?: string;
  'source-layer'?: string;
  paint?: Record<string, unknown>;
  layout?: Record<string, unknown>;
  [k: string]: unknown;
}
export interface StyleLike {
  layers: StyleLayerLike[];
  [k: string]: unknown;
}

export const DARK = {
  land: PALETTE.ink,
  landuse: '#121920',
  water: '#0a1a25',
  waterLine: '#10303f',
  building: '#161e27',
  road: '#1f2933',
  roadMajor: '#2a3541',
  boundary: '#3a4756',
  line: '#1f2933',
  label: PALETTE.muted,
  labelMajor: '#b3bfca',
  halo: PALETTE.ink,
} as const;

const has = (l: StyleLayerLike, re: RegExp): boolean => re.test(l['source-layer'] ?? '') || re.test(l.id);

const ORDER_OPS = new Set(['<', '<=', '>', '>=']);

function getPropName(expr: unknown): string | null {
  return Array.isArray(expr) && expr.length === 2 && expr[0] === 'get' && typeof expr[1] === 'string' ? expr[1] : null;
}

function typeofNumberProp(expr: unknown): string | null {
  if (!Array.isArray(expr) || expr.length !== 3 || expr[0] !== '==') return null;
  const [, a, b] = expr;
  if (b === 'number' && Array.isArray(a) && a.length === 2 && a[0] === 'typeof') return getPropName(a[1]);
  if (a === 'number' && Array.isArray(b) && b.length === 2 && b[0] === 'typeof') return getPropName(b[1]);
  return null;
}

function guardExpression(expr: unknown, guardedProps: ReadonlySet<string>): unknown {
  if (!Array.isArray(expr) || expr.length === 0) return expr;
  const op = expr[0];
  if (op === 'literal') return expr;

  if (op === 'all') {
    const localGuarded = new Set(guardedProps);
    const out: unknown[] = ['all'];
    for (let i = 1; i < expr.length; i++) {
      const child = guardExpression(expr[i], localGuarded);
      out.push(child);
      const guarded = typeofNumberProp(child);
      if (guarded !== null) localGuarded.add(guarded);
    }
    return out;
  }

  if (typeof op === 'string' && ORDER_OPS.has(op) && expr.length >= 3) {
    const lhs = guardExpression(expr[1], guardedProps);
    const rhs = guardExpression(expr[2], guardedProps);
    const rest = expr.slice(3).map((item) => guardExpression(item, guardedProps));
    const lhsProp = typeof rhs === 'number' ? getPropName(lhs) : null;
    const rhsProp = typeof lhs === 'number' ? getPropName(rhs) : null;
    const toGuard: string[] = [];
    if (lhsProp !== null && !guardedProps.has(lhsProp)) toGuard.push(lhsProp);
    if (rhsProp !== null && !guardedProps.has(rhsProp) && !toGuard.includes(rhsProp)) toGuard.push(rhsProp);
    if (toGuard.length > 0) {
      const checks = toGuard.map((p) => ['==', ['typeof', ['get', p]], 'number']);
      const cond = checks.length === 1 ? checks[0] : ['all', ...checks];
      return ['case', cond, [op, lhs, rhs, ...rest], false];
    }
    return [op, lhs, rhs, ...rest];
  }

  return expr.map((item) => guardExpression(item, guardedProps));
}

function stripNullEntries(record: Record<string, unknown> | undefined): void {
  if (!record) return;
  for (const [k, v] of Object.entries(record)) {
    if (v === null || v === undefined) delete record[k];
  }
}

function sanitizeLayer(l: StyleLayerLike): void {
  const noGuarded = new Set<string>();
  if (l.filter !== undefined) l.filter = guardExpression(l.filter, noGuarded);
  stripNullEntries(l.paint);
  stripNullEntries(l.layout);
  if (l.paint) {
    for (const [k, v] of Object.entries(l.paint)) {
      if (Array.isArray(v)) l.paint[k] = guardExpression(v, noGuarded);
    }
  }
  if (l.layout) {
    for (const [k, v] of Object.entries(l.layout)) {
      if (Array.isArray(v)) l.layout[k] = guardExpression(v, noGuarded);
    }
  }
}

function darkFill(l: StyleLayerLike): string {
  if (has(l, /water/i)) return DARK.water;
  if (has(l, /building/i)) return DARK.building;
  if (has(l, /landcover|landuse|park|wood|grass|aeroway|pitch/i)) return DARK.landuse;
  return DARK.landuse;
}

function darkLine(l: StyleLayerLike): string {
  if (has(l, /water/i)) return DARK.waterLine;
  if (has(l, /boundary|admin/i)) return DARK.boundary;
  if (has(l, /motorway|trunk|primary/i)) return DARK.roadMajor;
  if (has(l, /transportation|road|street|rail|bridge|tunnel|path|aeroway/i)) return DARK.road;
  return DARK.line;
}

/**
 * Guard unguarded numeric comparisons against missing/null vector-tile feature properties (e.g. `ref_length` in
 * OpenFreeMap shield filters) and drop null paint/layout entries without mutating tile matching semantics.
 */
export function sanitizeStyle<T extends StyleLike>(style: T): T {
  const copy = structuredClone(style) as T;
  for (const l of copy.layers) sanitizeLayer(l);
  return copy;
}

/**
 * A recoloured copy of an OpenMapTiles-style light style. The input is not changed. Layer order, filters, layouts,
 * widths, zoom ranges and sources are kept; only colour properties are replaced, with constants from the palette, and
 * unguarded null-prone numeric expressions are hardened.
 */
export function darkenStyle<T extends StyleLike>(style: T): T {
  const copy = structuredClone(style) as T;
  for (const l of copy.layers) {
    sanitizeLayer(l);
    const paint: Record<string, unknown> = (l.paint ??= {});
    switch (l.type) {
      case 'background':
        paint['background-color'] = DARK.land;
        delete paint['background-pattern'];
        break;
      case 'fill':
        delete paint['fill-pattern']; // a pattern would hide the fill colour
        paint['fill-color'] = darkFill(l);
        if ('fill-outline-color' in paint) paint['fill-outline-color'] = 'rgba(0,0,0,0)';
        break;
      case 'fill-extrusion':
        paint['fill-extrusion-color'] = DARK.building;
        break;
      case 'line':
        delete paint['line-pattern'];
        paint['line-color'] = darkLine(l);
        break;
      case 'symbol': {
        const major = has(l, /country|state|continent|ocean|sea/i);
        paint['text-color'] = major ? DARK.labelMajor : DARK.label;
        paint['text-halo-color'] = DARK.halo;
        if ('icon-color' in paint || has(l, /poi|housenumber|shield|airport/i)) paint['icon-opacity'] = 0.5;
        break;
      }
      case 'raster':
        paint['raster-opacity'] = 0.35;
        paint['raster-brightness-max'] = 0.4;
        break;
      case 'hillshade':
        paint['hillshade-shadow-color'] = '#05080b';
        paint['hillshade-highlight-color'] = '#1b2630';
        paint['hillshade-accent-color'] = '#0a0f14';
        break;
      default:
        break;
    }
  }
  return copy;
}
