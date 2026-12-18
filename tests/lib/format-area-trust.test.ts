import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { FRESHNESS_STATES, HEALTH_STATUSES, TRUST_BASES } from '../../src/core/types.ts';
import { bboxParam, boxContains, boxSpan, requestBox, tooWideMessage } from '../../src/lib/area.ts';
import * as F from '../../src/lib/format.ts';
import { PALETTE } from '../../src/lib/theme.ts';
import { EVIDENCE_LEVEL_COLOR, EVIDENCE_LEVEL_INFO, EVIDENCE_LEVEL_ORDER, FRESHNESS_INFO, HEALTH_INFO, MEDIA_BADGE_COLOR, TRUST_INFO, TRUST_ORDER } from '../../src/lib/trust.ts';
import { NOW_MS } from './fixtures.ts';

describe('format', () => {
  it('writes ages in plain words', () => {
    const at = (secAgo: number) => new Date(NOW_MS - secAgo * 1000).toISOString();
    assert.equal(F.formatAgo(at(2), NOW_MS), 'just now');
    assert.equal(F.formatAgo(at(30), NOW_MS), '30 s ago');
    assert.equal(F.formatAgo(at(300), NOW_MS), '5 min ago');
    assert.equal(F.formatAgo(at(7200), NOW_MS), '2.0 h ago');
    assert.equal(F.formatAgo(at(3 * 86_400), NOW_MS), '3.0 d ago');
  });
  it('says so when a timestamp is in the future, and when it is missing or broken', () => {
    assert.match(F.formatAgo(new Date(NOW_MS + 600_000).toISOString(), NOW_MS), /^in /);
    assert.equal(F.formatAgo(null, NOW_MS), F.NOT_REPORTED);
    assert.equal(F.formatAgo('not a date', NOW_MS), F.NOT_REPORTED);
  });
  it('writes UTC times and the clock', () => {
    assert.equal(F.formatUtc('2026-10-29T09:05:07Z'), '29 Oct 2026, 09:05:07 UTC');
    assert.equal(F.formatUtc(undefined), F.NOT_REPORTED);
    assert.equal(F.formatClock(Date.parse('2026-01-02T03:04:05Z')), '03:04:05');
  });
  it('writes coordinates with hemispheres', () => {
    assert.equal(F.formatCoord(-0.1278, 51.5074), '51.5074° N, 0.1278° W');
    assert.equal(F.formatCoord(151.2093, -33.8688, 2), '33.87° S, 151.21° E');
  });
  it('writes counts', () => {
    assert.equal(F.formatCount(12345), '12,345');
    assert.equal(F.formatCount(null), F.NOT_REPORTED);
    assert.equal(F.formatCompact(950), '950');
    assert.equal(F.formatCompact(1204), '1.2k');
    assert.equal(F.formatCompact(25_400), '25k');
    assert.equal(F.formatCompact(2_300_000), '2.3M');
  });
  it('converts units both ways and keeps zero', () => {
    assert.equal(F.formatAltitude(0, 'metric'), '0 m');
    assert.equal(F.formatAltitude(1000, 'imperial'), '3,281 ft');
    assert.equal(F.formatSpeedKnots(10, 'metric'), '18.5 km/h');
    assert.equal(F.formatSpeedKnots(10, 'imperial'), '10.0 kt');
    assert.equal(F.formatSpeedKmh(100, 'imperial'), '62 mph');
    assert.equal(F.formatTemp(0, 'imperial'), '32°F');
    assert.equal(F.formatTemp(-3.6, 'metric'), '-4°C');
    assert.equal(F.formatLength(100, 'imperial'), '328 ft');
    assert.equal(F.formatDistance(5.55, 'metric'), '5.5 km');
    assert.equal(F.formatDistance(120, 'metric'), '120 km');
    assert.equal(F.formatVerticalRate(3, 'metric'), '+3 m/s');
  });
  it('never turns a missing number into a value', () => {
    for (const fn of [F.formatAltitude, F.formatSpeedMs, F.formatSpeedKnots, F.formatSpeedKmh, F.formatVerticalRate, F.formatTemp, F.formatLength] as const) {
      assert.equal(fn(null, 'metric'), F.NOT_REPORTED);
      assert.equal(fn(undefined, 'imperial'), F.NOT_REPORTED);
      assert.equal(fn(Number.NaN, 'metric'), F.NOT_REPORTED);
    }
    assert.equal(F.formatDegrees(null), F.NOT_REPORTED);
    assert.equal(F.formatBool(null), F.NOT_REPORTED);
    assert.equal(F.humanize(null), F.NOT_REPORTED);
    assert.equal(F.orNotReported(''), F.NOT_REPORTED);
  });
  it('humanizes codes', () => {
    assert.equal(F.humanize('wildfire_open'), 'Wildfire open');
    assert.equal(F.humanize('large-airport'), 'Large airport');
  });
});

describe('area', () => {
  it('pads the view a little so small pans need no new request', () => {
    const box = requestBox([0, 0, 10, 10]);
    assert.deepEqual(box, [-2, -2, 12, 12]);
    assert.ok(boxContains(box, [1, 1, 9, 9]));
    assert.equal(boxContains(box, [-5, 0, 5, 10]), false);
  });
  it('keeps latitude inside the map', () => {
    const box = requestBox([-10, 60, 10, 90]);
    assert.ok(box[3] <= 85 && box[1] >= -85);
    assert.equal(requestBox([0, -90, 10, -80])[1], -85);
  });
  it('turns a world-wide view into the whole longitude range', () => {
    const box = requestBox([-180, -60, 180, 70]);
    assert.equal(box[0], -180);
    assert.equal(box[2], 180);
  });
  it('handles a view that crosses the antimeridian', () => {
    const box = requestBox([170, -10, -170, 10]);
    assert.ok(box[0] > box[2], 'still crosses');
    assert.equal(boxContains(box, [175, 0, -175, 5]), true, 'a smaller crossing view inside a crossing request is covered');
    assert.equal(boxContains(box, [160, 0, -175, 5]), false, 'a crossing view that reaches past the request is not');
    assert.equal(boxContains(box, [-5, 0, 5, 5]), false, 'a view on the other side of the world is not');
    assert.ok(boxSpan([170, -10, -170, 10]).width === 20);
  });
  it('treats a near-world view, which crosses the antimeridian, as covered by a whole-world request', () => {
    const world = requestBox([-152, -50, -178, 73]); // 334 degrees going east from -152
    assert.deepEqual([world[0], world[2]], [-180, 180]);
    assert.equal(boxContains(world, [-152, -50, -178, 73]), true, 'the view that made the request is covered by it');
    assert.equal(boxContains(world, [175, 0, -175, 5]), true);
    assert.equal(boxContains(world, [-10, -60, 10, 60]), true);
    assert.equal(boxContains(world, [-10, -60, 10, 86]), false, 'but not beyond its latitude range');
  });
  it('a plain view is contained by a crossing request only when it sits in one of the two parts', () => {
    const across: [number, number, number, number] = [150, -20, -150, 20]; // 150..180 and -180..-150
    assert.equal(boxContains(across, [160, 0, 170, 10]), true);
    assert.equal(boxContains(across, [-170, 0, -160, 10]), true);
    assert.equal(boxContains(across, [170, 0, 180, 10]), true);
    assert.equal(boxContains(across, [-10, 0, 10, 10]), false);
    assert.equal(boxContains(across, [140, 0, 160, 10]), false);
  });
  it('asks for the whole longitude range once the padded area would go all the way round the world', () => {
    // 334 degrees wide, across the antimeridian: padding it by 20% each side is more than 360 degrees. Padding the two
    // edges separately used to leave [141.2, ..., -111.2], a 108-degree slice of the Pacific, for a view of nearly everything.
    const box = requestBox([-152, -53, -178, 74]);
    assert.equal(box[0], -180);
    assert.equal(box[2], 180);
    const wide = requestBox([-130, 0, 130, 10]); // 260 wide, 364 padded
    assert.deepEqual([wide[0], wide[2]], [-180, 180]);
    const ok = requestBox([-100, 0, 100, 10]); // 200 wide, 280 padded: still an ordinary box
    assert.deepEqual([ok[0], ok[2]], [-140, 140]);
  });
  it('the area asked for is never smaller than the area on screen, wherever it is', () => {
    for (const view of [[-152, -50, -178, 70], [100, -20, -150, 20], [-10, 0, 10, 10], [170, -10, -170, 10], [-179, 0, 179, 10]] as const) {
      const box = requestBox([...view]);
      const need = boxSpan([...view]).width;
      assert.ok(boxSpan(box).width >= Math.min(360, need) - 0.02, `view ${view.join(',')} -> ${box.join(',')}`);
    }
  });
  it('writes the query value with sensible rounding', () => {
    assert.equal(bboxParam([-1.23456, 2.3456, 3.9999, 4]), '-1.23,2.35,4,4');
  });
  it('tells the person to zoom in instead of sending a request the server would refuse', () => {
    assert.equal(tooWideMessage('Ships', [0, 0, 20, 20], 40), null);
    assert.match(tooWideMessage('Ships', [0, 0, 60, 20], 40) ?? '', /^Zoom in to load ships\./);
    // The server measures the PADDED area, so the limit shown to the person is the server's limit divided by the growth.
    assert.equal(tooWideMessage('Ships', [0, 0, 28, 10], 40), null);
    assert.notEqual(tooWideMessage('Ships', [0, 0, 29, 10], 40), null);
    assert.ok(boxSpan(requestBox([0, 0, 28, 10])).width <= 40);
    assert.equal(tooWideMessage('Cameras', [-180, -80, 180, 80], null), null);
    // the padded request must still fit: 31 degrees padded by 20% each side exceeds 40
    assert.notEqual(tooWideMessage('Ships', [0, 0, 31, 10], 40), null);
  });
});

describe('trust, freshness and health tables', () => {
  it('describe every trust basis, in the documented order', () => {
    assert.deepEqual([...TRUST_ORDER], [...TRUST_BASES]);
    for (const b of TRUST_BASES) {
      const t = TRUST_INFO[b];
      assert.equal(t.basis, b);
      assert.ok(t.label && t.explanation.length > 20);
      assert.ok(Object.values(PALETTE).includes(t.color as never), `${b} uses a palette colour`);
    }
  });
  it('never calls satellite detections or news confirmed', () => {
    assert.match(TRUST_INFO.satellite_detected.explanation, /not confirmed ground truth/);
    assert.match(TRUST_INFO.news_reported.explanation, /wrong or disputed/);
    assert.match(TRUST_INFO.estimated.explanation, /not what was measured/);
  });
  it('describe every freshness state, fading as data ages', () => {
    for (const s of FRESHNESS_STATES) assert.ok(FRESHNESS_INFO[s].label);
    assert.ok(FRESHNESS_INFO.live.opacity > FRESHNESS_INFO.recent.opacity);
    assert.ok(FRESHNESS_INFO.recent.opacity > FRESHNESS_INFO.stale.opacity);
    assert.ok(FRESHNESS_INFO.stale.opacity > FRESHNESS_INFO.expired.opacity);
    assert.ok(FRESHNESS_INFO.unknown.opacity < FRESHNESS_INFO.live.opacity);
    for (const s of FRESHNESS_STATES) {
      const label = FRESHNESS_INFO[s].label;
      assert.ok(!/live/i.test(label), `the freshness label "${label}" must not use the word live: it sits beside a camera's SNAPSHOT badge`);
      assert.ok(!(label.toUpperCase() in MEDIA_BADGE_COLOR), `the freshness label "${label}" must not equal a camera badge`);
    }
  });
  it('describe every health status', () => {
    for (const s of HEALTH_STATUSES) assert.ok(HEALTH_INFO[s].label && HEALTH_INFO[s].explanation);
    assert.equal(HEALTH_INFO.not_configured.label, 'Needs setup');
    assert.match(HEALTH_INFO.not_configured.explanation, /none is invented/);
  });
  it('describe every evidence level, and keep "called live" for the probe script', () => {
    for (const l of ['live-probed', 'docs-read', 'sample-seen', 'search-only', 'unverified'] as const) assert.ok(EVIDENCE_LEVEL_INFO[l].label);
    assert.match(EVIDENCE_LEVEL_INFO['live-probed'].explanation, /npm run probe/);
    assert.match(EVIDENCE_LEVEL_INFO['docs-read'].explanation, /has not been called from the build environment/);
  });
  it('orders and colours the evidence levels', () => {
    assert.deepEqual([...EVIDENCE_LEVEL_ORDER].sort(), Object.keys(EVIDENCE_LEVEL_INFO).sort());
    assert.equal(EVIDENCE_LEVEL_ORDER[0], 'live-probed');
    assert.equal(EVIDENCE_LEVEL_ORDER[EVIDENCE_LEVEL_ORDER.length - 1], 'unverified');
    for (const l of EVIDENCE_LEVEL_ORDER) assert.match(EVIDENCE_LEVEL_COLOR[l], /^#[0-9a-f]{6}$/i, l);
  });
  it('colours every camera badge the server can produce', () => {
    for (const b of ['LIVE', 'STREAM', 'LIVE · YOUTUBE', 'SNAPSHOT', 'TIME-LAPSE', 'PLAYER LINK', 'OFFLINE', 'UNVERIFIED', 'NOT LIVE']) assert.ok(MEDIA_BADGE_COLOR[b], b);
    assert.notEqual(MEDIA_BADGE_COLOR.SNAPSHOT, MEDIA_BADGE_COLOR.LIVE);
  });
});
