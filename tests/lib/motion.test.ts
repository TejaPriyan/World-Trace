/**
 * Unit tests for smooth marker interpolation between confirmed provider observations (aircraft and ships).
 * Every fixture is synthetic; these tests verify that rendered coordinates stay strictly between two reported
 * positions and never extrapolate into an unconfirmed future.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { WtRecord } from '../../src/core/types.ts';
import { toCollections } from '../../src/lib/features.ts';
import { MAX_ORBITAL_GLIDE_KM, MAX_TRAIL_POINTS, MOTION_DURATION_MS, createMotionField, interpolateAngleDeg, shortestLonDelta } from '../../src/lib/motion.ts';
import { rec } from './fixtures.ts';

function planeAt(id: string, lon: number, lat: number, trackDeg: number | null = 90): WtRecord {
  return rec({
    id,
    category: 'aircraft',
    geometry: { type: 'Point', coordinates: [lon, lat, 10_000] },
    meta: { icao24: id, callsign: 'SYN101', trackDeg, onGround: false },
  });
}

function shipAt(id: string, lon: number, lat: number, headingDeg: number | null = 45): WtRecord {
  return rec({
    id,
    category: 'vessel',
    geometry: { type: 'Point', coordinates: [lon, lat] },
    meta: { mmsi: '249814000', name: 'SYNTHETIC VESSEL', headingDeg, cogDeg: headingDeg },
  });
}

describe('compass bearing and antimeridian helpers', () => {
  test('interpolateAngleDeg takes the shortest arc across 0 degrees', () => {
    assert.equal(Math.round(interpolateAngleDeg(350, 10, 0.5)) % 360, 0);
    assert.equal(Math.round(interpolateAngleDeg(10, 350, 0.5)) % 360, 0);
    assert.equal(interpolateAngleDeg(90, 180, 0.25), 112.5);
    assert.equal(interpolateAngleDeg(90, 180, 2), 180, 'clamped at t = 1');
  });

  test('shortestLonDelta crosses the antimeridian the short way', () => {
    assert.equal(shortestLonDelta(179, -179), 2);
    assert.equal(shortestLonDelta(-179, 179), -2);
    assert.equal(shortestLonDelta(24, 24.5), 0.5);
  });
});

describe('MotionField smooth interpolation without dead-reckoning', () => {
  test('the first read places markers at their exact reported coordinates with no animation', () => {
    const m = createMotionField();
    const t0 = 1_000_000;
    const c0 = toCollections([planeAt('adsb-lol:a1', 0, 51.5, 90)], 'flights');
    m.ingest('flights', c0.points, t0);
    assert.equal(m.hasUnsettled(), false);
    assert.deepEqual(m.positionOf('adsb-lol:a1', t0), [0, 51.5]);
  });

  test('a second confirmed position glides smoothly along [prev -> curr] and stops strictly at curr', () => {
    const m = createMotionField();
    const dur = MOTION_DURATION_MS.flights ?? 8500;
    const t0 = 1_000_000;
    m.ingest('flights', toCollections([planeAt('adsb-lol:a1', 0.0, 51.5, 350)], 'flights').points, t0);

    const t1 = t0 + 10_000;
    m.ingest('flights', toCollections([planeAt('adsb-lol:a1', 0.04, 51.52, 10)], 'flights').points, t1);
    assert.equal(m.hasUnsettled(), true);
    assert.deepEqual(m.unsettledLayers(), ['flights']);

    // Halfway through the glide: exact midpoint of the two reported observations, heading passes through North (0°).
    const mid = m.frameFor('flights', t1 + dur / 2);
    const midFeat = mid?.features[0];
    assert.ok(midFeat && midFeat.geometry.type === 'Point');
    assert.ok(Math.abs(midFeat.geometry.coordinates[0] - 0.02) < 1e-9);
    assert.ok(Math.abs(midFeat.geometry.coordinates[1] - 51.51) < 1e-9);
    assert.equal(Math.round(midFeat.properties.rotation) % 360, 0);
    assert.equal(m.hasUnsettled(), true);

    // Past the glide window (even 60 s later): clamped strictly at the latest reported position, NEVER extrapolated past it.
    const after = m.frameFor('flights', t1 + 60_000);
    const endFeat = after?.features[0];
    assert.ok(endFeat && endFeat.geometry.type === 'Point');
    assert.deepEqual(endFeat.geometry.coordinates, [0.04, 51.52]);
    assert.equal(endFeat.properties.rotation, 10);
    assert.equal(m.hasUnsettled(), false, 'animation loop stops once t = 1 has been rendered');
  });

  test('a new update arriving mid-glide retargets smoothly from the current rendered point without snapping back', () => {
    const m = createMotionField();
    const dur = MOTION_DURATION_MS.vessels ?? 4500;
    const t0 = 2_000_000;
    m.ingest('vessels', toCollections([shipAt('digitraffic-marine:249814000', 24.0, 60.0, 90)], 'vessels').points, t0);
    m.ingest('vessels', toCollections([shipAt('digitraffic-marine:249814000', 24.02, 60.0, 90)], 'vessels').points, t0 + 5000);

    // At 50% of the first glide, rendered longitude is 24.01. Now a third observation arrives at 24.03.
    const tMid = t0 + 5000 + dur / 2;
    m.ingest('vessels', toCollections([shipAt('digitraffic-marine:249814000', 24.03, 60.0, 90)], 'vessels').points, tMid);
    const startOfSecond = m.positionOf('digitraffic-marine:249814000', tMid);
    assert.ok(startOfSecond);
    assert.ok(Math.abs(startOfSecond[0] - 24.01) < 1e-9, 'starts from 24.01 instead of snapping to 24.0 or 24.02');
  });

  test('large jumps (>80 km) and reduced-motion mode snap immediately instead of streaking across the map', () => {
    const m = createMotionField();
    const t0 = 3_000_000;
    m.ingest('flights', toCollections([planeAt('adsb-lol:jump', 0, 51.5)], 'flights').points, t0);
    m.ingest('flights', toCollections([planeAt('adsb-lol:jump', 10, 51.5)], 'flights').points, t0 + 10_000);
    assert.equal(m.hasUnsettled(), false, '>80 km jump is not animated');
    assert.deepEqual(m.positionOf('adsb-lol:jump', t0 + 10_100), [10, 51.5]);

    m.ingest('flights', toCollections([planeAt('adsb-lol:jump', 10.02, 51.5)], 'flights').points, t0 + 20_000, true);
    assert.equal(m.hasUnsettled(), false, 'prefers-reduced-motion skips animation');
  });
});

describe('observed-fix breadcrumb trails', () => {
  test('ignores stationary jitter, caps history at MAX_TRAIL_POINTS, and never extends ahead of the gliding marker', () => {
    const m = createMotionField();
    const dur = MOTION_DURATION_MS.flights ?? 8500;
    const t0 = 4_000_000;

    // First fix: only 1 point, so no trail yet.
    m.ingest('flights', toCollections([planeAt('adsb-lol:trail1', 0.0, 51.5)], 'flights').points, t0);
    assert.equal(m.historyOf('adsb-lol:trail1').length, 1);
    assert.equal(m.trailFor('flights', t0)?.features.length, 0);

    // Sub-5m jitter does not append duplicate points.
    m.ingest('flights', toCollections([planeAt('adsb-lol:trail1', 0.00001, 51.5)], 'flights').points, t0 + 5000);
    assert.equal(m.historyOf('adsb-lol:trail1').length, 1);

    // Second confirmed fix (~2.8 km east): mid-glide trail ends strictly at current rendered pose, never at target.
    const t1 = t0 + 10_000;
    m.ingest('flights', toCollections([planeAt('adsb-lol:trail1', 0.04, 51.5)], 'flights').points, t1);
    assert.deepEqual(m.historyOf('adsb-lol:trail1'), [[0.0, 51.5], [0.04, 51.5]]);

    const midTrail = m.trailFor('flights', t1 + dur / 2);
    assert.equal(midTrail?.features.length, 1);
    const seg = midTrail?.features[0];
    assert.ok(seg && seg.geometry.type === 'LineString');
    assert.deepEqual(seg.geometry.coordinates[0], [0.0, 51.5]);
    assert.ok(Math.abs(seg.geometry.coordinates[1]![0] - 0.02) < 1e-9, 'trail tip tracks rendered pose, never ahead');

    // Feed 9 more real fixes (total 11 fixes); history is capped at MAX_TRAIL_POINTS (8) and segments taper up.
    for (let i = 2; i <= 10; i++) {
      m.ingest('flights', toCollections([planeAt('adsb-lol:trail1', 0.04 * i, 51.5)], 'flights').points, t1 + i * 10_000);
    }
    const hist = m.historyOf('adsb-lol:trail1');
    assert.equal(hist.length, MAX_TRAIL_POINTS);
    assert.deepEqual(hist[0], [0.04 * 3, 51.5]);
    assert.deepEqual(hist[hist.length - 1], [0.04 * 10, 51.5]);

    const settledTrail = m.trailFor('flights', t1 + 10 * 10_000 + 20_000);
    assert.equal(settledTrail?.features.length, MAX_TRAIL_POINTS - 1);
    const first = settledTrail!.features[0]!.properties;
    const last = settledTrail!.features[settledTrail!.features.length - 1]!.properties;
    assert.ok(last.width > first.width, 'newest segment is wider than oldest tail');
    assert.ok(last.opacity > first.opacity, 'newest segment is brighter than oldest tail');
  });

  test('resets trail on >80 km jump and keeps antimeridian trail segments short', () => {
    const m = createMotionField();
    const t0 = 5_000_000;
    m.ingest('vessels', toCollections([shipAt('ais:s1', 179.9, 65.0)], 'vessels').points, t0);
    m.ingest('vessels', toCollections([shipAt('ais:s1', -179.9, 65.0)], 'vessels').points, t0 + 10_000);

    const anti = m.trailFor('vessels', t0 + 20_000);
    assert.equal(anti?.features.length, 1);
    const coords = anti!.features[0]!.geometry.type === 'LineString' ? anti!.features[0]!.geometry.coordinates : [];
    assert.ok(Math.abs(coords[1]![0] - coords[0]![0]) < 1, 'unwrapped antimeridian segment does not span 359 degrees');

    // Huge jump resets trail instead of drawing a cross-continent line.
    m.ingest('vessels', toCollections([shipAt('ais:s1', 10.0, 20.0)], 'vessels').points, t0 + 30_000);
    assert.equal(m.historyOf('ais:s1').length, 1);
    assert.equal(m.trailFor('vessels', t0 + 30_000)?.features.length, 0);
  });

  test('glides satellites up to MAX_ORBITAL_GLIDE_KM without extrapolating past latest fix', () => {
    const m = createMotionField();
    const dur = MOTION_DURATION_MS.satellites ?? 13_500;
    assert.equal(m.isAnimated('satellites'), true);
    assert.ok(MAX_ORBITAL_GLIDE_KM >= 200);
    const sat = (lon: number, lat: number): WtRecord =>
      rec({ id: 'wheretheiss:25544', category: 'satellite', trust: 'provider_reported', geometry: { type: 'Point', coordinates: [lon, lat, 420_000] }, meta: { noradId: 25544, objectName: 'ISS (ZARYA)' } });

    const t0 = 6_000_000;
    m.ingest('satellites', toCollections([sat(10.0, 20.0)], 'satellites').points, t0);
    // ~111 km shift in 15s (typical orbital velocity ~7.66 km/s)
    m.ingest('satellites', toCollections([sat(11.0, 20.0)], 'satellites').points, t0 + 15_000);
    assert.equal(m.hasUnsettled(), true);
    const mid = m.positionOf('wheretheiss:25544', t0 + 15_000 + dur / 2);
    assert.ok(mid && Math.abs(mid[0] - 10.5) < 1e-9);
    const end = m.positionOf('wheretheiss:25544', t0 + 15_000 + 60_000);
    assert.deepEqual(end, [11.0, 20.0]);
    assert.equal(m.trailFor('satellites', t0 + 15_000 + dur)?.features.length, 1);
  });
});
