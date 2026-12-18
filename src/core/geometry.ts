import type { Geometry, Position } from './types.ts';
import { isValidLat, isValidLon } from './geo.ts';
import { isRecord } from './guards.ts';

const MAX_POSITIONS = 25_000;

/**
 * Validate an untrusted GeoJSON geometry. Returns null for anything malformed, out of range, "Null Island"
 * points, or implausibly large geometries. `dropZ` removes third coordinates (e.g. USGS depth is not altitude).
 */
export function parseGeometry(g: unknown, opts: { dropZ?: boolean } = {}): Geometry | null {
  if (!isRecord(g)) return null;
  let budget = MAX_POSITIONS;

  const take = (p: unknown): Position | null => {
    if (budget-- <= 0) return null;
    if (!Array.isArray(p) || p.length < 2) return null;
    const lon: unknown = p[0];
    const lat: unknown = p[1];
    if (typeof lon !== 'number' || typeof lat !== 'number' || !isValidLon(lon) || !isValidLat(lat)) return null;
    const alt: unknown = p[2];
    if (!opts.dropZ && typeof alt === 'number' && Number.isFinite(alt)) return [lon, lat, alt];
    return [lon, lat];
  };
  const line = (v: unknown, min: number): Position[] | null => {
    if (!Array.isArray(v) || v.length < min) return null;
    const out: Position[] = [];
    for (const p of v) {
      const r = take(p);
      if (!r) return null;
      out.push(r);
    }
    return out;
  };
  const rings = (v: unknown): Position[][] | null => {
    if (!Array.isArray(v) || v.length === 0) return null;
    const out: Position[][] = [];
    for (const ring of v) {
      const r = line(ring, 4);
      if (!r) return null;
      out.push(r);
    }
    return out;
  };
  const many = <T>(v: unknown, f: (x: unknown) => T | null): T[] | null => {
    if (!Array.isArray(v) || v.length === 0) return null;
    const out: T[] = [];
    for (const item of v) {
      const r = f(item);
      if (!r) return null;
      out.push(r);
    }
    return out;
  };

  switch (g.type) {
    case 'Point': {
      const p = take(g.coordinates);
      if (!p || (p[0] === 0 && p[1] === 0)) return null;
      return { type: 'Point', coordinates: p };
    }
    case 'MultiPoint': {
      const l = line(g.coordinates, 1);
      return l ? { type: 'MultiPoint', coordinates: l } : null;
    }
    case 'LineString': {
      const l = line(g.coordinates, 2);
      return l ? { type: 'LineString', coordinates: l } : null;
    }
    case 'MultiLineString': {
      const l = many(g.coordinates, (x) => line(x, 2));
      return l ? { type: 'MultiLineString', coordinates: l } : null;
    }
    case 'Polygon': {
      const r = rings(g.coordinates);
      return r ? { type: 'Polygon', coordinates: r } : null;
    }
    case 'MultiPolygon': {
      const r = many(g.coordinates, rings);
      return r ? { type: 'MultiPolygon', coordinates: r } : null;
    }
    default:
      return null;
  }
}
