/** Unit conversions and small pure helpers for aircraft data. */

import { EARTH_RADIUS_KM, isValidLat, isValidLon, wrapLon } from './geo.ts';

export const FT_TO_M = 0.3048;
export const KT_TO_MS = 1852 / 3600;
export const FPM_TO_MS = FT_TO_M / 60;

const round = (n: number, digits: number): number => {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
};

export const feetToMetres = (ft: number): number => round(ft * FT_TO_M, 1);
export const knotsToMs = (kt: number): number => round(kt * KT_TO_MS, 2);
export const feetPerMinToMs = (fpm: number): number => round(fpm * FPM_TO_MS, 2);

export const msToKnots = (ms: number): number => ms / KT_TO_MS;
export const metresToFeet = (m: number): number => m / FT_TO_M;

export interface MotionFix {
  lon: number;
  lat: number;
  trackDeg: number | null;
  groundSpeedMs: number | null;
}

/** The longest dead-reckoning step the UI is allowed to show (seconds). Beyond this the marker simply stays put. */
export const MAX_PROJECTION_SEC = 90;

/**
 * Dead-reckon a position `elapsedSec` after the fix, assuming constant track and ground speed on a sphere.
 * This is an ESTIMATE for smooth animation only: it is never stored as an observation, and the UI must mark a
 * projected marker as projected. Returns null whenever the inputs do not justify a projection.
 */
export function projectPosition(fix: MotionFix, elapsedSec: number): { lon: number; lat: number } | null {
  if (!isValidLat(fix.lat) || !isValidLon(fix.lon)) return null;
  if (fix.trackDeg === null || fix.groundSpeedMs === null) return null;
  if (!Number.isFinite(fix.trackDeg) || !Number.isFinite(fix.groundSpeedMs) || fix.groundSpeedMs < 0 || fix.groundSpeedMs > 1000) return null;
  if (!Number.isFinite(elapsedSec) || elapsedSec <= 0 || elapsedSec > MAX_PROJECTION_SEC) return null;
  const distanceM = fix.groundSpeedMs * elapsedSec;
  const delta = distanceM / (EARTH_RADIUS_KM * 1000);
  const theta = (fix.trackDeg * Math.PI) / 180;
  const lat1 = (fix.lat * Math.PI) / 180;
  const lon1 = (fix.lon * Math.PI) / 180;
  const lat2 = Math.asin(Math.sin(lat1) * Math.cos(delta) + Math.cos(lat1) * Math.sin(delta) * Math.cos(theta));
  const lon2 = lon1 + Math.atan2(Math.sin(theta) * Math.sin(delta) * Math.cos(lat1), Math.cos(delta) - Math.sin(lat1) * Math.sin(lat2));
  return { lon: wrapLon((lon2 * 180) / Math.PI), lat: (lat2 * 180) / Math.PI };
}

/**
 * Transponder codes with a defined meaning. A squawk is a code the crew set; it is reported as such, never as
 * proof that an emergency is happening.
 */
export function squawkMeaning(squawk: string | null): string | null {
  switch (squawk) {
    case '7500':
      return 'Transponder code 7500 (unlawful interference)';
    case '7600':
      return 'Transponder code 7600 (radio failure)';
    case '7700':
      return 'Transponder code 7700 (general emergency)';
    default:
      return null;
  }
}

/** ADS-B emitter categories (DO-260B). A0/B0/C0 ("no information") and the reserved B5 have no label. */
const EMITTER_CATEGORY: Readonly<Record<string, string>> = {
  A1: 'Light (under 15,500 lb)',
  A2: 'Small (15,500 to 75,000 lb)',
  A3: 'Large (75,000 to 300,000 lb)',
  A4: 'High vortex large (e.g. B-757)',
  A5: 'Heavy (over 300,000 lb)',
  A6: 'High performance (over 5 g and 400 kt)',
  A7: 'Rotorcraft',
  B1: 'Glider or sailplane',
  B2: 'Lighter than air',
  B3: 'Parachutist or skydiver',
  B4: 'Ultralight, hang glider or paraglider',
  B6: 'Unmanned aerial vehicle',
  B7: 'Space or trans-atmospheric vehicle',
  C1: 'Surface vehicle (emergency)',
  C2: 'Surface vehicle (service)',
  C3: 'Point obstacle',
  C4: 'Cluster obstacle',
  C5: 'Line obstacle',
};

export function emitterCategoryLabel(code: string | null): string | null {
  return code ? (EMITTER_CATEGORY[code.toUpperCase()] ?? null) : null;
}

/**
 * OpenSky numbers the emitter categories 0..20 (0 and 1 mean "no information"); 2..8 are A1..A7, 9..15 are B1..B7
 * and 16..20 are C1..C5. Anything else is unknown, not guessed.
 */
export function openSkyCategoryToEmitter(n: number | null): string | null {
  if (n === null || !Number.isInteger(n)) return null;
  if (n >= 2 && n <= 8) return `A${n - 1}`;
  if (n >= 9 && n <= 15) return `B${n - 8}`;
  if (n >= 16 && n <= 20) return `C${n - 15}`;
  return null;
}
