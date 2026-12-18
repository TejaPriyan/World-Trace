/**
 * Pure-TypeScript Keplerian orbital propagator with J2 secular perturbations for CCSDS OMM / CelesTrak GP element sets.
 * Computes an approximate subsatellite geodetic position (longitude, latitude, altitude in km) and orbital speed (km/h)
 * at a given UTC instant. This is a mathematical calculation from published elements, NOT a live tracking measurement:
 * records produced from it MUST be marked `trust: 'calculated'` and `locationBasis: 'calculated'`.
 */
import { wrapLon } from '../../core/geo.ts';

/** Standard gravitational parameter of Earth (km^3 / s^2, WGS-84 / EGM-96). */
const MU_KM3_S2 = 398_600.4418;
/** WGS-84 Earth equatorial radius (km). */
const RE_KM = 6378.137;
/** WGS-84 flattening and squared eccentricity. */
const WGS84_F = 1 / 298.257223563;
const WGS84_E2 = 2 * WGS84_F - WGS84_F * WGS84_F;
/** Earth zonal harmonic J2 (oblateness). */
const J2 = 1.08262668e-3;
const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;
const TWO_PI = 2 * Math.PI;

export interface OmmElements {
  /** Epoch instant in ms since Unix epoch (UTC). */
  epochMs: number;
  /** Mean motion in revolutions per solar day. */
  meanMotionRevPerDay: number;
  /** Orbital eccentricity (0 <= e < 1). */
  eccentricity: number;
  /** Orbital inclination in degrees (0..180). */
  inclinationDeg: number;
  /** Right ascension of the ascending node in degrees. */
  raanDeg: number;
  /** Argument of pericenter (perigee) in degrees. */
  argPericenterDeg: number;
  /** Mean anomaly at epoch in degrees. */
  meanAnomalyDeg: number;
  /** Optional first time derivative of mean motion divided by 2 (rev/day^2), as published in OMM. */
  meanMotionDot?: number | null;
}

export interface SubsatellitePoint {
  lon: number;
  lat: number;
  altKm: number;
  velocityKmh: number;
  periodMin: number;
}

/** Normalize an angle into [0, 2*PI). */
function normRad(rad: number): number {
  const x = rad % TWO_PI;
  return x < 0 ? x + TWO_PI : x;
}

/** Greenwich Mean Sidereal Time in radians (IAU 1982 / Vallado) for a UTC timestamp in ms. */
export function gmstRad(timeMs: number): number {
  const jd = timeMs / 86_400_000 + 2_440_587.5;
  const d = jd - 2_451_545.0;
  const t = d / 36_525.0;
  const deg = 280.46061837 + 360.98564736629 * d + 0.000387933 * t * t - (t * t * t) / 38_710_000;
  return normRad(deg * DEG2RAD);
}

/** Solve Kepler's equation E - e * sin(E) = M for eccentric anomaly E using Newton-Raphson. */
function solveKepler(meanAnomalyRad: number, e: number): number {
  const M = normRad(meanAnomalyRad);
  let E = M + e * Math.sin(M);
  for (let iter = 0; iter < 10; iter++) {
    const f = E - e * Math.sin(E) - M;
    const fp = 1 - e * Math.cos(E);
    const delta = f / fp;
    E -= delta;
    if (Math.abs(delta) < 1e-12) break;
  }
  return E;
}

/**
 * Propagate an OMM orbital element set to `atMs` (UTC epoch milliseconds) and return the WGS-84 subsatellite
 * position and orbital speed, or null if the elements are non-physical or out of range.
 */
export function propagateOmm(el: OmmElements, atMs: number): SubsatellitePoint | null {
  if (
    !Number.isFinite(el.epochMs) ||
    !Number.isFinite(atMs) ||
    !Number.isFinite(el.meanMotionRevPerDay) ||
    el.meanMotionRevPerDay <= 0 ||
    !Number.isFinite(el.eccentricity) ||
    el.eccentricity < 0 ||
    el.eccentricity >= 0.99 ||
    !Number.isFinite(el.inclinationDeg) ||
    !Number.isFinite(el.raanDeg) ||
    !Number.isFinite(el.argPericenterDeg) ||
    !Number.isFinite(el.meanAnomalyDeg)
  ) {
    return null;
  }

  const dtSec = (atMs - el.epochMs) / 1000;
  const n0 = (el.meanMotionRevPerDay * TWO_PI) / 86_400; // rad/s
  const a = Math.cbrt(MU_KM3_S2 / (n0 * n0)); // semi-major axis in km
  if (!Number.isFinite(a) || a <= RE_KM * 0.95) return null;

  const e = el.eccentricity;
  const oneMinusE2 = 1 - e * e;
  const p = a * oneMinusE2;
  if (p <= 0) return null;

  const inc = el.inclinationDeg * DEG2RAD;
  const cosI = Math.cos(inc);
  const sinI = Math.sin(inc);

  // Secular J2 rates for ascending node, argument of perigee, and mean anomaly.
  const j2Factor = 1.5 * J2 * (RE_KM / p) * (RE_KM / p) * n0;
  const raanDot = -j2Factor * cosI;
  const argpDot = j2Factor * (2 - 2.5 * sinI * sinI);
  const meanAnomJ2Dot = j2Factor * Math.sqrt(oneMinusE2) * (1 - 1.5 * sinI * sinI);

  const ndotTerm =
    typeof el.meanMotionDot === 'number' && Number.isFinite(el.meanMotionDot)
      ? TWO_PI * el.meanMotionDot * (dtSec / 86_400) * (dtSec / 86_400)
      : 0;

  const raan = normRad(el.raanDeg * DEG2RAD + raanDot * dtSec);
  const argp = normRad(el.argPericenterDeg * DEG2RAD + argpDot * dtSec);
  const M = normRad(el.meanAnomalyDeg * DEG2RAD + (n0 + meanAnomJ2Dot) * dtSec + ndotTerm);

  const E = solveKepler(M, e);
  const cosE = Math.cos(E);
  const sinE = Math.sin(E);

  // Perifocal (PQW) coordinates (km)
  const xp = a * (cosE - e);
  const yp = a * Math.sqrt(oneMinusE2) * sinE;
  const r = a * (1 - e * cosE);
  if (r <= 0) return null;

  // Orbital velocity via vis-viva equation (km/s -> km/h)
  const v2 = MU_KM3_S2 * (2 / r - 1 / a);
  const velocityKmh = v2 > 0 ? Math.sqrt(v2) * 3600 : 0;

  // Rotate PQW -> ECI
  const cosO = Math.cos(raan);
  const sinO = Math.sin(raan);
  const cosW = Math.cos(argp);
  const sinW = Math.sin(argp);

  const px = cosO * cosW - sinO * sinW * cosI;
  const py = sinO * cosW + cosO * sinW * cosI;
  const pz = sinW * sinI;

  const qx = -cosO * sinW - sinO * cosW * cosI;
  const qy = -sinO * sinW + cosO * cosW * cosI;
  const qz = cosW * sinI;

  const xEci = px * xp + qx * yp;
  const yEci = py * xp + qy * yp;
  const zEci = pz * xp + qz * yp;

  // Rotate ECI -> ECEF using GMST
  const theta = gmstRad(atMs);
  const cosT = Math.cos(theta);
  const sinT = Math.sin(theta);

  const xEcef = xEci * cosT + yEci * sinT;
  const yEcef = -xEci * sinT + yEci * cosT;
  const zEcef = zEci;

  // ECEF -> WGS-84 geodetic (lon, lat, altKm)
  const lon = wrapLon(Math.atan2(yEcef, xEcef) * RAD2DEG);
  const rho = Math.hypot(xEcef, yEcef);
  let latRad = Math.atan2(zEcef, rho * (1 - WGS84_E2));
  let nVal = RE_KM;
  for (let i = 0; i < 6; i++) {
    const sinLat = Math.sin(latRad);
    nVal = RE_KM / Math.sqrt(1 - WGS84_E2 * sinLat * sinLat);
    latRad = Math.atan2(zEcef + WGS84_E2 * nVal * sinLat, rho);
  }
  const cosLat = Math.cos(latRad);
  const sinLat = Math.sin(latRad);
  const altKm = Math.abs(cosLat) > 1e-6 ? rho / cosLat - nVal : Math.abs(zEcef) / Math.abs(sinLat) - nVal * (1 - WGS84_E2);
  const lat = latRad * RAD2DEG;
  const periodMin = 1440 / el.meanMotionRevPerDay;

  if (!Number.isFinite(lon) || !Number.isFinite(lat) || !Number.isFinite(altKm) || lat < -90 || lat > 90) {
    return null;
  }

  return {
    lon: Math.round(lon * 10_000) / 10_000,
    lat: Math.round(lat * 10_000) / 10_000,
    altKm: Math.round(altKm * 10) / 10,
    velocityKmh: Math.round(velocityKmh),
    periodMin: Math.round(periodMin * 10) / 10,
  };
}
