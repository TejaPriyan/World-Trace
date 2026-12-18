import type { BBox, Geometry, Position } from './types.ts';

export const EARTH_RADIUS_KM = 6371.0088;
export const KM_PER_NM = 1.852;

export function isValidLat(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n) && n >= -90 && n <= 90;
}
export function isValidLon(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n) && n >= -180 && n <= 180;
}

export function wrapLon(lon: number): number {
  if (!Number.isFinite(lon)) return lon;
  if (lon >= -180 && lon <= 180) return lon;
  const x = ((((lon + 180) % 360) + 360) % 360) - 180;
  return x;
}

export function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

export type BboxParse = { ok: true; bbox: BBox } | { ok: false; error: string };

/** Parse `west,south,east,north`. west > east is allowed (box crosses the antimeridian). */
export function parseBbox(raw: string | null | undefined): BboxParse {
  if (raw === null || raw === undefined || raw.trim() === '') {
    return { ok: false, error: 'bbox is empty' };
  }
  const parts = raw.split(',').map((s) => s.trim());
  if (parts.length !== 4 || parts.some((p) => p === '')) {
    return { ok: false, error: 'bbox must be "west,south,east,north"' };
  }
  const nums = parts.map(Number);
  if (nums.some((n) => !Number.isFinite(n))) return { ok: false, error: 'bbox values must be numbers' };
  const [west, south, east, north] = nums as [number, number, number, number];
  if (!isValidLon(west) || !isValidLon(east)) {
    return { ok: false, error: 'bbox longitudes must be within -180..180' };
  }
  if (!isValidLat(south) || !isValidLat(north)) {
    return { ok: false, error: 'bbox latitudes must be within -90..90' };
  }
  if (south >= north) return { ok: false, error: 'bbox south must be less than north' };
  if (west === east) return { ok: false, error: 'bbox west and east must differ' };
  return { ok: true, bbox: [west, south, east, north] };
}

export const WORLD_BBOX: BBox = [-180, -90, 180, 90];

export function bboxCrossesAntimeridian(b: BBox): boolean {
  return b[0] > b[2];
}

export function bboxWidthDeg(b: BBox): number {
  return b[2] >= b[0] ? b[2] - b[0] : 360 - b[0] + b[2];
}
export function bboxHeightDeg(b: BBox): number {
  return b[3] - b[1];
}

/** Split an antimeridian-crossing box into one or two normal boxes. */
export function splitBbox(b: BBox): BBox[] {
  if (!bboxCrossesAntimeridian(b)) return [b];
  return [
    [b[0], b[1], 180, b[3]],
    [-180, b[1], b[2], b[3]],
  ];
}

export function bboxContains(b: BBox, lon: number, lat: number): boolean {
  if (lat < b[1] || lat > b[3]) return false;
  if (b[0] <= b[2]) return lon >= b[0] && lon <= b[2];
  return lon >= b[0] || lon <= b[2];
}

export function bboxesOverlap(a: BBox, b: BBox): boolean {
  for (const pa of splitBbox(a)) {
    for (const pb of splitBbox(b)) {
      if (pa[0] <= pb[2] && pa[2] >= pb[0] && pa[1] <= pb[3] && pa[3] >= pb[1]) return true;
    }
  }
  return false;
}

export function bboxCenter(b: BBox): { lat: number; lon: number } {
  const lat = (b[1] + b[3]) / 2;
  const lon = b[0] <= b[2] ? (b[0] + b[2]) / 2 : wrapLon((b[0] + b[2] + 360) / 2);
  return { lat, lon };
}

export function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLon = (lon2 - lon1) * rad;
  const a =
    Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** Smallest circle (centred on the bbox centre) covering the bbox. Useful for radius-based provider APIs. */
export function bboxToCircle(b: BBox): { lat: number; lon: number; radiusKm: number } {
  const c = bboxCenter(b);
  const east = b[0] <= b[2] ? b[2] : b[2] + 360;
  const corners: Array<[number, number]> = [
    [b[1], b[0]],
    [b[1], east],
    [b[3], b[0]],
    [b[3], east],
  ];
  let radiusKm = 0;
  for (const [lat, lon] of corners) {
    radiusKm = Math.max(radiusKm, haversineKm(c.lat, c.lon, lat, wrapLon(lon)));
  }
  return { lat: c.lat, lon: c.lon, radiusKm };
}

const NICE_STEPS = [0.25, 0.5, 1, 2, 5, 10, 20, 45, 90, 180];

/** Choose a grid step so that a viewport snaps to ~4 cells across. */
export function niceStepForSpan(spanDeg: number): number {
  const target = spanDeg / 4;
  for (const s of NICE_STEPS) if (s >= target) return s;
  return 180;
}

/** Expand a box outward to a grid, so small pans hit the same cache entry. */
export function quantizeBbox(b: BBox, stepDeg: number): BBox {
  const south = clamp(Math.floor(b[1] / stepDeg) * stepDeg, -90, 90);
  const north = clamp(Math.ceil(b[3] / stepDeg) * stepDeg, -90, 90);
  const west = clamp(Math.floor(b[0] / stepDeg) * stepDeg, -180, 180);
  const east = clamp(Math.ceil(b[2] / stepDeg) * stepDeg, -180, 180);
  if (b[0] > b[2] && west <= east) return [-180, south, 180, north];
  if (west === east) return [west, south, clamp(east + stepDeg, -180, 180) === west ? west - stepDeg : east + stepDeg, north];
  return [west, south, east, north];
}

export function quantizeForCache(b: BBox): BBox {
  const span = Math.max(bboxWidthDeg(b), bboxHeightDeg(b));
  return quantizeBbox(b, niceStepForSpan(span));
}

export function bboxKey(b: BBox): string {
  return b.map((n) => (Math.round(n * 1000) / 1000).toString()).join(',');
}

function walkPositions(g: Geometry, fn: (p: Position) => void): void {
  switch (g.type) {
    case 'Point':
      fn(g.coordinates);
      return;
    case 'MultiPoint':
    case 'LineString':
      g.coordinates.forEach(fn);
      return;
    case 'MultiLineString':
    case 'Polygon':
      g.coordinates.forEach((ring) => ring.forEach(fn));
      return;
    case 'MultiPolygon':
      g.coordinates.forEach((poly) => poly.forEach((ring) => ring.forEach(fn)));
      return;
  }
}

/** Naive (non antimeridian-aware) bounds of a geometry. */
export function geometryBounds(g: Geometry): BBox | null {
  let w = Infinity;
  let s = Infinity;
  let e = -Infinity;
  let n = -Infinity;
  walkPositions(g, (p) => {
    if (p[0] < w) w = p[0];
    if (p[0] > e) e = p[0];
    if (p[1] < s) s = p[1];
    if (p[1] > n) n = p[1];
  });
  if (!Number.isFinite(w) || !Number.isFinite(s) || !Number.isFinite(e) || !Number.isFinite(n)) return null;
  return [w, s, e, n];
}

export function geometryIntersectsBbox(g: Geometry, bbox: BBox): boolean {
  if (g.type === 'Point') return bboxContains(bbox, g.coordinates[0], g.coordinates[1]);
  const gb = geometryBounds(g);
  if (!gb) return false;
  return bboxesOverlap(gb, bbox);
}

export function geometryCenter(g: Geometry): { lat: number; lon: number } | null {
  if (g.type === 'Point') return { lon: g.coordinates[0], lat: g.coordinates[1] };
  const b = geometryBounds(g);
  if (!b) return null;
  return { lon: (b[0] + b[2]) / 2, lat: (b[1] + b[3]) / 2 };
}

/** Build a validated point geometry; returns null when coordinates are missing or out of range. */
export function pointOrNull(lon: unknown, lat: unknown, altitudeM?: unknown): Geometry | null {
  const lo = typeof lon === 'string' && lon.trim() !== '' ? Number(lon) : lon;
  const la = typeof lat === 'string' && lat.trim() !== '' ? Number(lat) : lat;
  if (!isValidLon(lo) || !isValidLat(la)) return null;
  if (lo === 0 && la === 0) return null; // "Null Island": almost always a provider placeholder, not a real position
  if (typeof altitudeM === 'number' && Number.isFinite(altitudeM)) {
    return { type: 'Point', coordinates: [lo, la, altitudeM] };
  }
  return { type: 'Point', coordinates: [lo, la] };
}
