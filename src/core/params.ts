import type { ApiError, BBox } from './types.ts';
import type { ParamDef } from './connector.ts';
import { bboxHeightDeg, bboxWidthDeg, parseBbox } from './geo.ts';

export interface ListQuery {
  limit: number;
  bbox: BBox | null;
  q: string | null;
  category: string | null;
  sources: string[] | null;
  /** Validated connector-specific parameters. */
  params: Record<string, string>;
}

export type ParseResult<T> = { ok: true; value: T } | { ok: false; errors: ApiError[] };

export interface ListQueryOptions {
  defaultLimit: number;
  maxLimit: number;
  categories?: readonly string[];
  requireBbox?: boolean;
  /** Largest allowed bbox width/height in degrees (protects providers from world-sized requests). */
  maxBboxSpanDeg?: number;
  extra?: readonly ParamDef[];
}

const SOURCE_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
const ID_PARAM = /^[A-Za-z0-9._~:%-]{1,300}$/;

export function cleanText(raw: string, max = 200): string {
  return raw.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

export function oneOf(values: readonly string[]): (raw: string) => string | null {
  const set = new Set(values);
  return (raw) => (set.has(raw) ? raw : null);
}

export function numberInRange(min: number, max: number): (raw: string) => string | null {
  return (raw) => {
    if (raw.trim() === '') return null;
    const n = Number(raw);
    return Number.isFinite(n) && n >= min && n <= max ? String(n) : null;
  };
}

/** Comma-separated list whose items must all be in `values` (case-insensitive match, canonical spelling returned). */
export function csvOneOf(values: readonly string[], maxItems = 10): (raw: string) => string | null {
  const canon = new Map(values.map((v) => [v.toLowerCase(), v]));
  return (raw) => {
    const parts = raw.split(',').map((s) => s.trim()).filter(Boolean);
    if (parts.length === 0 || parts.length > maxItems) return null;
    const out: string[] = [];
    for (const p of parts) {
      const c = canon.get(p.toLowerCase());
      if (!c) return null;
      if (!out.includes(c)) out.push(c);
    }
    return out.join(',');
  };
}

export function safeIdParam(raw: string): string | null {
  return ID_PARAM.test(raw) ? raw : null;
}

export function parseListQuery(sp: URLSearchParams, opts: ListQueryOptions): ParseResult<ListQuery> {
  const errors: ApiError[] = [];
  const bad = (message: string, hint?: string): void => {
    const e: ApiError = { code: 'invalid_parameter', message };
    if (hint) e.hint = hint;
    errors.push(e);
  };

  let limit = opts.defaultLimit;
  const rawLimit = sp.get('limit');
  if (rawLimit !== null && rawLimit !== '') {
    const n = Number(rawLimit);
    if (!/^\d{1,6}$/.test(rawLimit) || n < 1 || n > opts.maxLimit) {
      bad(`limit must be an integer between 1 and ${opts.maxLimit}.`, `limit=${opts.defaultLimit}`);
    } else {
      limit = n;
    }
  }

  let bbox: BBox | null = null;
  const rawBbox = sp.get('bbox');
  if (rawBbox !== null && rawBbox !== '') {
    const p = parseBbox(rawBbox);
    if (!p.ok) {
      bad(`${p.error}.`, 'bbox=west,south,east,north (degrees)');
    } else {
      bbox = p.bbox;
      if (opts.maxBboxSpanDeg !== undefined && Math.max(bboxWidthDeg(bbox), bboxHeightDeg(bbox)) > opts.maxBboxSpanDeg) {
        bad(`bbox is too large for this layer (maximum ${opts.maxBboxSpanDeg}° across). Zoom in to see this layer.`);
      }
    }
  } else if (opts.requireBbox) {
    bad('bbox is required for this layer.', 'bbox=west,south,east,north (degrees)');
  }

  let q: string | null = null;
  const rawQ = sp.get('q');
  if (rawQ !== null) {
    const c = cleanText(rawQ);
    q = c === '' ? null : c;
  }

  let category: string | null = null;
  const rawCat = sp.get('category');
  if (rawCat !== null && rawCat !== '') {
    if (opts.categories && !opts.categories.includes(rawCat)) {
      bad(`category must be one of: ${opts.categories.join(', ')}.`);
    } else {
      category = rawCat;
    }
  }

  let sources: string[] | null = null;
  const rawSources = sp.get('sources');
  if (rawSources !== null && rawSources !== '') {
    const list = rawSources.split(',').map((s) => s.trim()).filter(Boolean);
    if (list.length === 0 || list.length > 20 || list.some((s) => !SOURCE_ID.test(s))) {
      bad('sources must be a comma-separated list of source ids.', 'sources=usgs-earthquakes');
    } else {
      sources = list;
    }
  }

  const params: Record<string, string> = {};
  for (const p of opts.extra ?? []) {
    const raw = sp.get(p.name);
    if (raw === null || raw === '') continue;
    const v = p.validate(raw);
    if (v === null) bad(`${p.name} is invalid: ${p.description}`, `${p.name}=${p.example}`);
    else params[p.name] = v;
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { limit, bbox, q, category, sources, params } };
}
