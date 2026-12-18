import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { emptyCollection, isEmergency, markerColor, markerHeading, markerLabel, markerProps, markerRadius, recordPosition, toCollections } from '../../src/lib/features.ts';
import { PALETTE } from '../../src/lib/theme.ts';
import { camera, point, rec } from './fixtures.ts';

describe('marker colour comes from what the record says', () => {
  it('colours cameras by what they offer', () => {
    assert.equal(markerColor(camera({ mediaType: 'live_video' })), PALETTE.observed);
    assert.equal(markerColor(camera({ mediaType: 'youtube_live' })), PALETTE.observed);
    assert.equal(markerColor(camera({ mediaType: 'snapshot' })), PALETTE.reported);
    assert.equal(markerColor(camera({ mediaType: 'timelapse' })), PALETTE.news);
    assert.equal(markerColor(camera({ mediaType: 'external_viewer' })), PALETTE.news);
    assert.equal(markerColor(camera({ mediaType: 'unverified' })), PALETTE.unverified);
    assert.equal(markerColor(camera({ mediaType: 'unavailable' })), PALETTE.unverified);
  });

  it('never gives a snapshot the live colour', () => {
    assert.notEqual(markerColor(camera({ mediaType: 'snapshot' })), markerColor(camera({ mediaType: 'live_video' })));
    assert.equal(markerProps(camera({ mediaType: 'snapshot' }), 'cameras').isLive, 0);
    assert.equal(markerProps(camera({ mediaType: 'live_video' }), 'cameras').isLive, 1);
  });

  it('populates camera mediaType and avoids null/undefined values on MarkerProps', () => {
    const snap = markerProps(camera({ mediaType: 'snapshot' }), 'cameras');
    assert.equal(snap.mediaType, 'snapshot');
    assert.equal(snap.isLive, 0);
    const yt = markerProps(camera({ mediaType: 'youtube_live' }), 'cameras');
    assert.equal(yt.mediaType, 'youtube_live');
    assert.equal(yt.isLive, 1);

    for (const sample of [
      rec({ category: 'aircraft', meta: { callsign: null, registration: null, icao24: null, trackDeg: null } }),
      rec({ category: 'vessel', meta: { name: null, headingDeg: null, cogDeg: null } }),
      rec({ category: 'earthquake', meta: { mag: null } }),
      camera({ mediaType: 'unavailable' }),
    ]) {
      const props = markerProps(sample, 'events');
      for (const [k, v] of Object.entries(props)) {
        assert.notEqual(v, null, `${k} must not be null`);
        assert.notEqual(v, undefined, `${k} must not be undefined`);
      }
    }
  });

  it('marks aircraft in an emergency, and aircraft on the ground, differently', () => {
    assert.equal(markerColor(rec({ category: 'aircraft', meta: { squawk: '7700', onGround: false } })), PALETTE.danger);
    assert.equal(markerColor(rec({ category: 'aircraft', meta: { emergency: 'general' } })), PALETTE.danger);
    assert.equal(markerColor(rec({ category: 'aircraft', meta: { emergency: 'none', squawk: '1200' } })), PALETTE.observed);
    assert.equal(markerColor(rec({ category: 'aircraft', meta: { onGround: true } })), PALETTE.news);
    assert.equal(isEmergency({ squawk: '7500' }), true);
    assert.equal(isEmergency({ emergency: 'None' }), false);
    assert.equal(isEmergency({}), false);
  });

  it('colours earthquakes by magnitude or PAGER level', () => {
    const q = (mag: number | null, alert: string | null = null) => rec({ category: 'earthquake', meta: { mag, alert } });
    assert.equal(markerColor(q(6.4)), PALETTE.danger);
    assert.equal(markerColor(q(3, 'orange')), PALETTE.danger);
    assert.equal(markerColor(q(5)), PALETTE.detected);
    assert.equal(markerColor(q(3)), PALETTE.caution);
    assert.equal(markerColor(q(1.2)), PALETTE.news);
    assert.equal(markerColor(q(null)), PALETTE.news);
  });

  it('colours warnings by severity and satellite detections as detections', () => {
    assert.equal(markerColor(rec({ category: 'warning', meta: { severity: 'Extreme' } })), PALETTE.danger);
    assert.equal(markerColor(rec({ category: 'warning', meta: { alertLevel: 'Orange' } })), PALETTE.danger);
    assert.equal(markerColor(rec({ category: 'warning', meta: { severity: 'Moderate' } })), PALETTE.caution);
    assert.equal(markerColor(rec({ category: 'warning', meta: { severity: 'Minor' } })), PALETTE.reported);
    assert.equal(markerColor(rec({ category: 'fire' })), PALETTE.detected);
    assert.equal(markerColor(rec({ category: 'weather' })), PALETTE.estimated);
  });

  it('fades markers as their freshness drops', () => {
    const live = markerProps(rec({ category: 'aircraft', freshness: 'live' }), 'flights').opacity;
    const stale = markerProps(rec({ category: 'aircraft', freshness: 'stale' }), 'flights').opacity;
    const expired = markerProps(rec({ category: 'aircraft', freshness: 'expired' }), 'flights').opacity;
    assert.ok(live > stale && stale > expired, `${live} > ${stale} > ${expired}`);
  });
});

describe('size, heading and label', () => {
  it('sizes earthquakes by magnitude, within bounds', () => {
    const r = (mag: number | null) => markerRadius(rec({ category: 'earthquake', meta: { mag } }));
    assert.ok(r(7) > r(5) && r(5) > r(3));
    assert.ok(r(10) <= 20 && r(-1) >= 3);
    assert.equal(r(null), 4);
  });

  it('uses a heading only when there is one', () => {
    assert.equal(markerHeading(rec({ category: 'aircraft', meta: { trackDeg: 87 } })), 87);
    assert.equal(markerHeading(rec({ category: 'aircraft', meta: { trackDeg: null } })), null);
    assert.equal(markerProps(rec({ category: 'aircraft', meta: { trackDeg: null } }), 'flights').hasHeading, 0);
    assert.equal(markerProps(rec({ category: 'aircraft', meta: { trackDeg: 0 } }), 'flights').hasHeading, 1, 'a track of 0 is a real heading');
  });

  it('treats the AIS "not available" heading as no heading and falls back to course', () => {
    assert.equal(markerHeading(rec({ category: 'vessel', meta: { headingDeg: 511, cogDeg: 40 } })), 40);
    assert.equal(markerHeading(rec({ category: 'vessel', meta: { headingDeg: 90, cogDeg: 40 } })), 90);
    assert.equal(markerHeading(rec({ category: 'vessel', meta: { headingDeg: null, cogDeg: null } })), null);
  });

  it('labels what a person would recognise, and nothing invented', () => {
    assert.equal(markerLabel(rec({ category: 'aircraft', meta: { callsign: 'SYN123', icao24: 'abc123' } })), 'SYN123');
    assert.equal(markerLabel(rec({ category: 'aircraft', meta: { callsign: null, registration: null, icao24: 'abc123' } })), 'abc123');
    assert.equal(markerLabel(rec({ category: 'vessel', meta: { name: null } })), '');
    assert.equal(markerLabel(rec({ category: 'earthquake', meta: { mag: 5.04 } })), 'M5.0');
    assert.equal(markerLabel(rec({ category: 'earthquake', meta: { mag: null } })), '');
  });

  it('colours and labels satellites, launches and air quality honestly', () => {
    const satCalc = rec({ category: 'satellite', trust: 'calculated', meta: { noradId: 48274, objectName: 'CSS (TIANHE)' } });
    const satRep = rec({ category: 'satellite', trust: 'provider_reported', meta: { noradId: 25544, objectName: 'ISS (ZARYA)' } });
    assert.equal(markerColor(satCalc), PALETTE.calculated);
    assert.equal(markerColor(satRep), PALETTE.reported);
    assert.equal(markerLabel(satCalc), 'CSS (TIANHE)');

    assert.equal(markerColor(rec({ category: 'launch', meta: { statusAbbrev: 'Hold' } })), PALETTE.danger);
    assert.equal(markerColor(rec({ category: 'launch', meta: { statusAbbrev: 'Go' } })), PALETTE.observed);
    assert.equal(markerLabel(rec({ category: 'launch', meta: { missionName: 'Sentinel-6', rocketName: 'Falcon 9' } })), 'Sentinel-6');

    const aqSensorHigh = rec({ category: 'air_quality', trust: 'directly_observed', meta: { measurementKind: 'sensor', pm25: 62.4 } });
    const aqModel = rec({ category: 'air_quality', trust: 'estimated', meta: { measurementKind: 'model', pm25: 62.4, europeanAqi: 84 } });
    assert.equal(markerColor(aqSensorHigh), PALETTE.danger);
    assert.equal(markerColor(aqModel), PALETTE.estimated, 'model estimates keep estimated colour even when PM2.5 is high');
    assert.equal(markerLabel(aqSensorHigh), 'PM2.5 62');
    assert.equal(markerLabel(rec({ category: 'air_quality', trust: 'estimated', meta: { measurementKind: 'model', pm25: null, europeanAqi: 42 } })), 'AQI 42');
  });
});

describe('collections', () => {
  it('draws no feature for a record without a position', () => {
    const c = toCollections([rec({ category: 'news', geometry: null }), rec({ category: 'aircraft' })], 'flights');
    assert.equal(c.points.features.length, 1);
    assert.equal(c.shapes.features.length, 0);
  });

  it('places a polygon at its centre and also keeps its outline', () => {
    const poly = rec({
      category: 'warning',
      geometry: { type: 'Polygon', coordinates: [[[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]]] },
    });
    const c = toCollections([poly], 'events');
    assert.equal(c.points.features.length, 1);
    assert.equal(c.points.features[0]?.geometry.type, 'Point');
    assert.equal(c.shapes.features.length, 1);
    assert.equal(c.shapes.features[0]?.geometry.type, 'Polygon');
    const pos = recordPosition(poly);
    assert.ok(pos && pos[0] > 0 && pos[0] < 10 && pos[1] > 0 && pos[1] < 10, 'the centre lies inside');
  });

  it('keeps the record id on every feature so a click can find the record', () => {
    const r = rec({ category: 'aircraft', id: 'synthetic:one', geometry: point(5, 6) });
    const f = toCollections([r], 'flights').points.features[0];
    assert.equal(f?.id, 'synthetic:one');
    assert.equal(f?.properties.id, 'synthetic:one');
    assert.equal(f?.properties.layer, 'flights');
    assert.deepEqual(f?.geometry, { type: 'Point', coordinates: [5, 6] });
  });

  it('never moves a point record', () => {
    const f = toCollections([rec({ category: 'camera', geometry: point(103.85, 1.29) })], 'cameras').points.features[0];
    assert.deepEqual(f?.geometry, { type: 'Point', coordinates: [103.85, 1.29] });
  });

  it('drops the altitude coordinate from the drawn point but not from the record', () => {
    const r = rec({ category: 'aircraft', geometry: { type: 'Point', coordinates: [1, 2, 9000] } });
    assert.deepEqual(toCollections([r], 'flights').points.features[0]?.geometry, { type: 'Point', coordinates: [1, 2] });
    assert.deepEqual(r.geometry, { type: 'Point', coordinates: [1, 2, 9000] });
  });

  it('starts from an empty collection', () => {
    assert.deepEqual(emptyCollection(), { type: 'FeatureCollection', features: [] });
  });
});
