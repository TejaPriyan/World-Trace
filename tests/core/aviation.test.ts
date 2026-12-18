import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  FPM_TO_MS,
  FT_TO_M,
  KT_TO_MS,
  MAX_PROJECTION_SEC,
  emitterCategoryLabel,
  feetPerMinToMs,
  feetToMetres,
  knotsToMs,
  metresToFeet,
  msToKnots,
  openSkyCategoryToEmitter,
  projectPosition,
  squawkMeaning,
} from '../../src/core/aviation.ts';
import { haversineKm } from '../../src/core/geo.ts';

describe('unit conversions', () => {
  test('feet, knots and feet per minute convert to SI with the exact factors', () => {
    assert.equal(FT_TO_M, 0.3048);
    assert.ok(Math.abs(KT_TO_MS - 0.514444) < 1e-6);
    assert.equal(FPM_TO_MS, FT_TO_M / 60);
    assert.equal(feetToMetres(35000), 10668);
    assert.equal(feetToMetres(0), 0);
    assert.equal(knotsToMs(450), 231.5);
    assert.equal(feetPerMinToMs(1000), 5.08);
    assert.equal(feetPerMinToMs(-64), -0.33);
  });

  test('the inverse conversions round-trip within rounding error', () => {
    assert.ok(Math.abs(metresToFeet(feetToMetres(35000)) - 35000) < 0.01);
    assert.ok(Math.abs(msToKnots(knotsToMs(120)) - 120) < 0.02);
  });
});

describe('projectPosition (dead reckoning for display only)', () => {
  const fix = { lon: 0, lat: 0, trackDeg: 90, groundSpeedMs: 100 };

  test('moves a fix along its track by speed x time', () => {
    const east = projectPosition(fix, 10); // 1 km due east on the equator
    assert.ok(east);
    assert.ok(Math.abs(east.lon - 0.0089932) < 1e-6, `lon ${east.lon}`);
    assert.ok(Math.abs(east.lat) < 1e-9, `lat ${east.lat}`);

    const north = projectPosition({ lon: 10, lat: 50, trackDeg: 0, groundSpeedMs: 200 }, 30); // 6 km north
    assert.ok(north);
    assert.ok(Math.abs(north.lat - 50 - 0.0539592) < 1e-5, `lat ${north.lat}`);
    assert.ok(Math.abs(north.lon - 10) < 1e-9);
  });

  test('the projected point is exactly speed x time away from the fix', () => {
    const start = { lon: 10, lat: 50, trackDeg: 45, groundSpeedMs: 230 };
    const p = projectPosition(start, 80);
    assert.ok(p);
    assert.ok(Math.abs(haversineKm(50, 10, p.lat, p.lon) - 18.4) < 0.01);
  });

  test('wraps across the antimeridian', () => {
    const p = projectPosition({ lon: 179.999, lat: 0, trackDeg: 90, groundSpeedMs: 250 }, 60);
    assert.ok(p);
    assert.ok(p.lon < -179 && p.lon > -180, `lon ${p.lon}`);
  });

  test('refuses whenever the inputs do not justify a projection', () => {
    assert.equal(projectPosition({ ...fix, trackDeg: null }, 10), null);
    assert.equal(projectPosition({ ...fix, groundSpeedMs: null }, 10), null);
    assert.equal(projectPosition({ ...fix, groundSpeedMs: -1 }, 10), null);
    assert.equal(projectPosition({ ...fix, groundSpeedMs: 1001 }, 10), null);
    assert.equal(projectPosition({ ...fix, trackDeg: Number.NaN }, 10), null);
    assert.equal(projectPosition({ ...fix, lat: 95 }, 10), null);
    assert.equal(projectPosition({ ...fix, lon: 181 }, 10), null);
    assert.equal(projectPosition(fix, 0), null);
    assert.equal(projectPosition(fix, -5), null);
    assert.equal(projectPosition(fix, Number.POSITIVE_INFINITY), null);
    assert.equal(projectPosition(fix, MAX_PROJECTION_SEC + 1), null, 'a stale fix is never extrapolated far');
    assert.ok(projectPosition(fix, MAX_PROJECTION_SEC) !== null);
  });
});

describe('squawk codes', () => {
  test('the three special codes are described as transponder codes, never as proof of an emergency', () => {
    assert.equal(squawkMeaning('7700'), 'Transponder code 7700 (general emergency)');
    assert.equal(squawkMeaning('7600'), 'Transponder code 7600 (radio failure)');
    assert.equal(squawkMeaning('7500'), 'Transponder code 7500 (unlawful interference)');
    for (const code of ['7500', '7600', '7700']) assert.ok(squawkMeaning(code)?.startsWith('Transponder code'));
    assert.equal(squawkMeaning('1200'), null);
    assert.equal(squawkMeaning(null), null);
  });
});

describe('emitter categories', () => {
  test("OpenSky's numbering maps onto the A/B/C emitter codes", () => {
    const expected: Record<number, string | null> = { 0: null, 1: null, 2: 'A1', 4: 'A3', 6: 'A5', 8: 'A7', 9: 'B1', 14: 'B6', 15: 'B7', 16: 'C1', 20: 'C5', 21: null, [-1]: null };
    for (const [n, code] of Object.entries(expected)) assert.equal(openSkyCategoryToEmitter(Number(n)), code, `category ${n}`);
    assert.equal(openSkyCategoryToEmitter(null), null);
    assert.equal(openSkyCategoryToEmitter(2.5), null);
  });

  test('every mapped code has a label, except the reserved one', () => {
    for (let n = 2; n <= 20; n++) {
      const code = openSkyCategoryToEmitter(n);
      assert.ok(code, `category ${n} maps to a code`);
      if (n === 13) assert.equal(emitterCategoryLabel(code), null, 'B5 is reserved');
      else assert.ok(emitterCategoryLabel(code), `${code} has a label`);
    }
    assert.equal(emitterCategoryLabel('A5'), 'Heavy (over 300,000 lb)');
    assert.equal(emitterCategoryLabel('a3'), 'Large (75,000 to 300,000 lb)');
    assert.equal(emitterCategoryLabel('A0'), null, '"no information" has no label');
    assert.equal(emitterCategoryLabel('Z9'), null);
    assert.equal(emitterCategoryLabel(null), null);
  });
});
