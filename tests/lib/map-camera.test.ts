/**
 * The rewrite of camera requests that MapLibre cannot honour on the globe ("Easing around a point is not supported under
 * globe projection."). The requests used here are the shapes MapLibre's own code sends (click_zoom.ts for a double-click
 * zoom; handler_inertia.ts for the glide after a zoom or rotate gesture); see the comments in src/lib/map-camera.ts.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { GLOBE_FLAT_FROM_ZOOM, globeSafeEase } from '../../src/lib/map-camera.ts';

const POINT = { lng: 24.9, lat: 60.2 };
const DOUBLE_CLICK = { duration: 300, zoom: 4, around: POINT };
const GLIDE_AFTER_PINCH = { duration: 500, zoom: 4.6, around: POINT, noMoveStart: true, freezeElevation: true };
const GLIDE_AFTER_ROTATE = { duration: 400, bearing: 35, around: { lng: 10, lat: 20 }, noMoveStart: true };

describe('globeSafeEase', () => {
  it('turns a double-click zoom into a zoom towards the point clicked', () => {
    const out = globeSafeEase(DOUBLE_CLICK, true);
    assert.equal('around' in out, false, 'no "around" is left for MapLibre to warn about');
    assert.deepEqual(out, { duration: 300, zoom: 4, center: POINT });
  });

  it('drops the point from the glide after a gesture, and does not move the map to it', () => {
    for (const glide of [GLIDE_AFTER_PINCH, GLIDE_AFTER_ROTATE]) {
      const out = globeSafeEase(glide, true);
      assert.equal('around' in out, false);
      assert.equal('center' in out, false, 'ending a pinch must not recentre the map');
      assert.equal(out['noMoveStart'], true, 'the rest of the request is kept');
    }
    assert.equal(globeSafeEase(GLIDE_AFTER_PINCH, true)['zoom'], 4.6);
    assert.equal(globeSafeEase(GLIDE_AFTER_ROTATE, true)['bearing'], 35);
  });

  it('leaves everything alone when the map is not drawn as a globe', () => {
    assert.equal(globeSafeEase(DOUBLE_CLICK, false), DOUBLE_CLICK, 'the very same object');
    assert.equal(globeSafeEase(GLIDE_AFTER_PINCH, false), GLIDE_AFTER_PINCH);
  });

  it('leaves requests that name no point alone, so our own calls pass through unchanged', () => {
    const ourPoint = { center: [24.9, 60.2], zoom: 8, duration: 1100 };
    assert.equal(globeSafeEase(ourPoint, true), ourPoint, 'the very same object');
    const ourBounds = { center: [10, 50], zoom: 5, padding: { top: 70, bottom: 90, left: 90, right: 420 }, maxZoom: 10 };
    assert.equal(globeSafeEase(ourBounds, true), ourBounds);
    assert.equal(globeSafeEase({ around: null, zoom: 3 }, true)['zoom'], 3, 'a null point is no point');
  });

  it('does not change the request it was given', () => {
    const before = JSON.stringify(DOUBLE_CLICK);
    globeSafeEase(DOUBLE_CLICK, true);
    assert.equal(JSON.stringify(DOUBLE_CLICK), before);
  });

  it('keeps an explicit centre when a caller names both a centre and a point', () => {
    const out = globeSafeEase({ zoom: 5, center: [1, 2], around: POINT }, true);
    assert.deepEqual(out, { zoom: 5, center: [1, 2] });
  });

  it('says where the flat map takes over', () => {
    assert.equal(GLOBE_FLAT_FROM_ZOOM, 12);
  });
});
