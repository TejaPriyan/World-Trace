import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AlertRule } from '../../src/lib/alerts.ts';
import {
  ALERT_CATEGORIES,
  ALERT_LAYER,
  CATEGORY_FOR_ALERT,
  CATEGORY_NAME,
  DEFAULT_MAX_AGE_MIN,
  MAX_AGE_CHOICES,
  MAX_EVENTS_PER_RULE,
  MAX_SEEN_KEYS,
  areaChoicesFor,
  buildRule,
  describeArea,
  describeRule,
  emptyForm,
  evaluateRules,
  formatAgeMin,
  inArea,
  newRuleId,
  ruleNeeds,
  severityRank,
  switchCategory,
  validateRule,
} from '../../src/lib/alerts.ts';
import { placeById } from '../../src/core/places.ts';
import { LAYER_BY_ID, defaultEnabled } from '../../src/lib/ui-layers.ts';
import { CORRELATION_NOTE, correlate, nearby } from '../../src/lib/correlate.ts';
import { HOUR, WINDOWS, advance, buildHistogram, fractionOf, goLive, initialTimeline, isHistorical, recordTimeMs, scrubTo, startPlayback, visibleAsOf } from '../../src/lib/timeline.ts';
import { NOW, NOW_MS, point, rec } from './fixtures.ts';

const ago = (h: number): string => new Date(NOW_MS - h * HOUR).toISOString();
const D = { units: 'metric', nowMs: NOW_MS } as const;

const quakeRule = (over: Partial<AlertRule> = {}): AlertRule => ({
  id: 'r1',
  name: 'Big quakes',
  enabled: true,
  createdAt: NOW,
  category: 'earthquake',
  area: { kind: 'anywhere' },
  minMagnitude: 5,
  maxAgeMin: 120,
  ...over,
});
const quake = (id: string, mag: number | null, hoursAgo: number, lon = 10, lat = 20) =>
  rec({ id, category: 'earthquake', geometry: point(lon, lat), observedAt: ago(hoursAgo), meta: { mag, place: 'Synthetic place' } });

describe('alert rules', () => {
  it('raises an event for a quake that matches, with its trust label and the provider time', () => {
    const r = evaluateRules([quakeRule()], [quake('q1', 5.4, 0.5), quake('q2', 4.9, 0.5)], [], NOW_MS, D);
    assert.equal(r.events.length, 1);
    const e = r.events[0];
    assert.equal(e?.recordId, 'q1');
    assert.equal(e?.trust, 'directly_observed');
    assert.equal(e?.recordTime, ago(0.5));
    assert.equal(e?.raisedAt, NOW);
    assert.match(e?.detail ?? '', /M 5\.4/);
  });

  it('does not raise the same event twice', () => {
    const first = evaluateRules([quakeRule()], [quake('q1', 6, 0.2)], [], NOW_MS, D);
    const second = evaluateRules([quakeRule()], [quake('q1', 6, 0.2)], first.seen, NOW_MS, D);
    assert.equal(first.events.length, 1);
    assert.equal(second.events.length, 0);
    assert.deepEqual(second.seen, first.seen);
  });

  it('ignores records older than the rule allows, and records with no time at all', () => {
    const old = quake('old', 7, 5);
    const undated = rec({ id: 'nodate', category: 'earthquake', observedAt: null, publishedAt: null, meta: { mag: 7 } });
    assert.equal(evaluateRules([quakeRule({ maxAgeMin: 60 })], [old, undated], [], NOW_MS, D).events.length, 0);
  });

  it('ignores a timestamp from the future', () => {
    const odd = rec({ id: 'future', category: 'earthquake', observedAt: new Date(NOW_MS + 3 * HOUR).toISOString(), meta: { mag: 7 } });
    assert.equal(evaluateRules([quakeRule()], [odd], [], NOW_MS, D).events.length, 0);
  });

  it('respects the area: a record outside it, or without a position, never matches', () => {
    const circle = quakeRule({ area: { kind: 'circle', lon: 10, lat: 20, radiusKm: 100, label: 'Near here' } });
    const inside = quake('in', 6, 1, 10.2, 20.1);
    const outside = quake('out', 6, 1, 14, 20);
    const nowhere = rec({ id: 'nopos', category: 'earthquake', geometry: null, observedAt: ago(1), meta: { mag: 6 } });
    const ids = evaluateRules([circle], [inside, outside, nowhere], [], NOW_MS, D).events.map((e) => e.recordId);
    assert.deepEqual(ids, ['in']);
    assert.equal(inArea({ kind: 'box', bbox: [0, 0, 20, 30], label: 'b' }, [10, 20]), true);
    assert.equal(inArea({ kind: 'box', bbox: [0, 0, 20, 30], label: 'b' }, null), false);
    assert.equal(inArea({ kind: 'anywhere' }, null), true);
  });

  it('matches warnings by severity on one scale for NWS words and GDACS colours', () => {
    const nws = rec({ category: 'warning', observedAt: ago(1), meta: { severity: 'Severe' } });
    const gdacs = rec({ category: 'warning', sourceId: 'gdacs', observedAt: ago(1), meta: { alertLevel: 'Red' } });
    const minor = rec({ category: 'warning', observedAt: ago(1), meta: { severity: 'Minor' } });
    assert.equal(severityRank(nws), 3);
    assert.equal(severityRank(gdacs), 4);
    assert.equal(severityRank(rec({ category: 'warning', meta: {} })), 0);
    const rule: AlertRule = { ...quakeRule(), id: 'w', category: 'warning', minSeverity: 3 };
    assert.equal(evaluateRules([rule], [nws, gdacs, minor], [], NOW_MS, D).events.length, 2);
  });

  it('matches aircraft emergencies only inside an area', () => {
    const squawk = rec({ category: 'aircraft', geometry: point(1, 1), observedAt: ago(0.01), meta: { squawk: '7700', icao24: 'abc123' } });
    const calm = rec({ category: 'aircraft', geometry: point(1, 1), observedAt: ago(0.01), meta: { squawk: '1200', icao24: 'def456' } });
    const rule: AlertRule = { ...quakeRule(), id: 'a', category: 'aircraft', area: { kind: 'box', bbox: [0, 0, 5, 5], label: 'Box' }, maxAgeMin: 10 };
    assert.deepEqual(evaluateRules([rule], [squawk, calm], [], NOW_MS, D).events.map((e) => e.recordId), [squawk.id]);
  });

  it('matches headlines by keyword, case-insensitively, and says they are news-reported', () => {
    const n = rec({ category: 'news', geometry: null, trust: 'news_reported', title: 'Flooding closes the Synthetic Bridge', publishedAt: ago(0.2), observedAt: null, meta: {} });
    const rule: AlertRule = { ...quakeRule(), id: 'n', category: 'news', keyword: 'FLOODING', maxAgeMin: 60 };
    const e = evaluateRules([rule], [n], [], NOW_MS, D).events[0];
    assert.equal(e?.trust, 'news_reported');
    assert.equal(e?.position, null);
  });

  it('skips disabled and invalid rules instead of throwing', () => {
    const bad = quakeRule({ id: 'bad', maxAgeMin: 0 });
    const off = quakeRule({ id: 'off', enabled: false });
    assert.equal(evaluateRules([bad, off], [quake('q', 8, 0.1)], [], NOW_MS, D).events.length, 0);
  });

  it('caps the events one rule raises at once, and still remembers the rest', () => {
    const many = Array.from({ length: 25 }, (_, i) => quake(`m${i}`, 6, 0.1));
    const r = evaluateRules([quakeRule()], many, [], NOW_MS, D);
    assert.equal(r.events.length, MAX_EVENTS_PER_RULE);
    assert.equal(r.seen.length, 25);
    assert.equal(evaluateRules([quakeRule()], many, r.seen, NOW_MS, D).events.length, 0);
  });

  it('bounds the memory of seen events', () => {
    const many = Array.from({ length: MAX_SEEN_KEYS + 50 }, (_, i) => quake(`b${i}`, 6, 0.1));
    assert.equal(evaluateRules([quakeRule()], many, [], NOW_MS, D).seen.length, MAX_SEEN_KEYS);
  });

  it('refuses rules that would flood or could never match', () => {
    assert.match(validateRule({ ...quakeRule(), category: 'fire', area: { kind: 'anywhere' } }) ?? '', /Choose an area/);
    assert.match(validateRule({ ...quakeRule(), category: 'aircraft', area: { kind: 'anywhere' } }) ?? '', /Choose an area/);
    assert.match(validateRule({ ...quakeRule(), category: 'news', keyword: 'x', area: { kind: 'box', bbox: [0, 0, 1, 1], label: 'b' } }) ?? '', /no map position/);
    assert.match(validateRule({ ...quakeRule(), category: 'news', keyword: ' ' }) ?? '', /word or phrase/);
    assert.match(validateRule({ ...quakeRule(), name: ' ' }) ?? '', /name/);
    assert.match(validateRule({ ...quakeRule(), minMagnitude: 11 }) ?? '', /between 0 and 10/);
    assert.equal(validateRule(quakeRule()), null);
  });

  it('makes distinct rule ids', () => {
    assert.notEqual(newRuleId(1, () => 0.1), newRuleId(1, () => 0.9));
  });
});

describe('timeline', () => {
  const dated = (id: string, category: 'earthquake' | 'news' | 'fire', hoursAgo: number | null) =>
    rec({ id, category, geometry: category === 'news' ? null : point(0, 0), observedAt: category === 'news' ? null : hoursAgo === null ? null : ago(hoursAgo), publishedAt: category === 'news' && hoursAgo !== null ? ago(hoursAgo) : null, meta: {} });

  it('reads the record time as observed, else published, else nothing', () => {
    assert.equal(recordTimeMs(dated('a', 'earthquake', 1)), NOW_MS - HOUR);
    assert.equal(recordTimeMs(dated('b', 'news', 2)), NOW_MS - 2 * HOUR);
    assert.equal(recordTimeMs(dated('c', 'earthquake', null)), null);
  });

  it('counts records into buckets and says how many it could not place', () => {
    const recs = [dated('1', 'earthquake', 0.5), dated('2', 'earthquake', 1.5), dated('3', 'news', 1.6), dated('4', 'fire', 30), dated('5', 'earthquake', null), rec({ category: 'aircraft', meta: {} })];
    const h = buildHistogram(recs, { nowMs: NOW_MS, windowMs: 24 * HOUR, buckets: 24 });
    assert.equal(h.buckets.length, 24);
    assert.equal(h.buckets.reduce((s, b) => s + b.total, 0), 3, 'the aircraft is not an event; the 30 h old fire is outside the window');
    assert.equal(h.undated, 1);
    assert.equal(h.outside, 1);
    assert.equal(h.max, 2);
    assert.equal(h.buckets[23]?.counts.earthquake, 1);
  });

  it('leaves live layers alone and filters event layers as of a past moment', () => {
    const recs = [dated('new', 'earthquake', 1), dated('mid', 'earthquake', 10), dated('old', 'earthquake', 20), dated('nodate', 'earthquake', null)];
    const live = { ...initialTimeline(), windowMs: 6 * HOUR };
    assert.equal(visibleAsOf(recs, 'earthquakes', live).length, 4, 'live shows everything');
    const past = { ...live, asOfMs: NOW_MS - 8 * HOUR };
    assert.deepEqual(visibleAsOf(recs, 'earthquakes', past).map((r) => r.id), ['mid'], 'only records inside the 6 h before the chosen moment; undated records are hidden');
    assert.equal(visibleAsOf(recs, 'flights', past).length, 4, 'aircraft are never rewound');
    assert.equal(visibleAsOf(recs, 'cameras', past).length, 4);
    assert.equal(visibleAsOf(recs, 'weather', past).length, 4);
  });

  it('scrubs, plays forward and returns to live on reaching the present', () => {
    let tl = initialTimeline();
    assert.equal(isHistorical(tl), false);
    assert.equal(fractionOf(tl, NOW_MS), 1);
    tl = scrubTo(tl, 0.5, NOW_MS);
    assert.equal(tl.asOfMs, NOW_MS - 12 * HOUR);
    assert.equal(fractionOf(tl, NOW_MS), 0.5);
    assert.equal(isHistorical(tl), true);
    assert.equal(scrubTo(tl, 1, NOW_MS).asOfMs, null, 'dragging to the end means live');
    assert.equal(scrubTo(tl, -3, NOW_MS).asOfMs, NOW_MS - 24 * HOUR, 'clamped to the window');

    tl = startPlayback({ ...goLive(tl), speed: 3600 }, NOW_MS);
    assert.equal(tl.asOfMs, NOW_MS - 24 * HOUR);
    assert.equal(tl.playing, true);
    tl = advance(tl, 1000, NOW_MS);
    assert.equal(tl.asOfMs, NOW_MS - 24 * HOUR + 3_600_000, 'one real second moves an hour at speed 3600');
    const end = advance({ ...tl, asOfMs: NOW_MS - 1000 }, 1000, NOW_MS);
    assert.equal(end.asOfMs, null);
    assert.equal(end.playing, false);
    assert.equal(advance({ ...tl, playing: false }, 5000, NOW_MS).asOfMs, tl.asOfMs, 'a paused timeline does not move');
    assert.deepEqual(goLive(tl), { ...tl, asOfMs: null, playing: false });
  });

  it('offers the windows the interface shows', () => {
    assert.deepEqual(WINDOWS.map((w) => w.label), ['6 h', '24 h', '3 d', '7 d']);
  });
});

describe('correlation', () => {
  const q = (id: string, hoursAgo: number, lon: number, lat: number) => rec({ id, category: 'earthquake', geometry: point(lon, lat), observedAt: ago(hoursAgo), meta: { mag: 5 } });
  const f = (id: string, hoursAgo: number, lon: number, lat: number, frpMw = 10) => rec({ id, category: 'fire', geometry: point(lon, lat), observedAt: ago(hoursAgo), meta: { frpMw } });

  it('groups records of different kinds that are near in place and time, and says it implies nothing about cause', () => {
    const out = correlate([q('q1', 2, 10, 20), f('f1', 3, 10.1, 20.1), f('far', 3, 40, 20), q('lonely', 1, -50, -30)]);
    assert.equal(out.length, 1);
    const c = out[0];
    assert.deepEqual([...(c?.categories ?? [])].sort(), ['earthquake', 'fire']);
    assert.deepEqual(c?.members.map((m) => m.id).sort(), ['f1', 'q1']);
    assert.equal(c?.note, CORRELATION_NOTE);
    assert.match(c?.note ?? '', /does not mean one caused or explains another/);
  });

  it('does not join records that are too far apart in time', () => {
    assert.equal(correlate([q('q1', 1, 10, 20), f('f1', 40, 10.05, 20.05)], { windowHours: 24 }).length, 0);
  });

  it('does not report several records of one kind as a correlation', () => {
    assert.equal(correlate([q('a', 1, 10, 20), q('b', 1.2, 10.1, 20.1), q('c', 1.4, 10.2, 20.2)]).length, 0);
  });

  it('ignores records with no position or no time', () => {
    const nopos = rec({ category: 'fire', geometry: null, observedAt: ago(1), meta: {} });
    const notime = rec({ category: 'fire', geometry: point(10, 20), observedAt: null, publishedAt: null, meta: {} });
    assert.equal(correlate([q('q1', 1, 10, 20), nopos, notime]).length, 0);
  });

  it('thins a fire complex so it does not hide the rest, and counts everything it joined', () => {
    const fires = Array.from({ length: 40 }, (_, i) => f(`fx${i}`, 2, 10 + (i % 5) * 0.2, 20 + Math.floor(i / 5) * 0.2));
    const out = correlate([q('q1', 1, 10.3, 20.3), ...fires], { radiusKm: 60, maxMembers: 4 });
    assert.equal(out.length, 1);
    assert.ok((out[0]?.members.length ?? 0) <= 4);
    assert.ok(out[0]?.members.some((m) => m.category === 'earthquake'), 'every kind stays represented');
    assert.ok((out[0]?.total ?? 0) >= 2);
  });

  it('lists nearby records nearest first and says nothing about why they are near', () => {
    const target = q('t', 1, 10, 20);
    const hits = nearby(target, [target, q('near', 1, 10.1, 20), q('nearer', 1, 10.01, 20), q('far', 1, 30, 20)], { radiusKm: 100 });
    assert.deepEqual(hits.map((h) => h.rec.id), ['nearer', 'near']);
    assert.ok((hits[0]?.distanceKm ?? 99) < (hits[1]?.distanceKm ?? 0));
    assert.deepEqual(nearby(rec({ category: 'news', geometry: null }), [target]), []);
  });
});

describe('rule builder', () => {
  const view = { center: [80.2, 13.1] as [number, number], bbox: [78, 11, 82.5, 15] as [number, number, number, number] };
  const ctx = { nowMs: NOW_MS, view, id: 'rule-x' };
  const build = (over: Partial<ReturnType<typeof emptyForm>>, c: Parameters<typeof buildRule>[1] = ctx) => buildRule({ ...emptyForm(over.category ?? 'earthquake'), ...over }, c);

  it('writes ages the way the choices read', () => {
    assert.deepEqual([15, 60, 90, 360, 1440, 4320, 10_080].map(formatAgeMin), ['15 min', '1 h', '1.5 h', '6 h', '24 h', '3 d', '7 d']);
  });

  it('keeps its tables consistent with the alert engine and the layers', () => {
    for (const c of ALERT_CATEGORIES) {
      const layer = LAYER_BY_ID[ALERT_LAYER[c]];
      assert.ok(
        CATEGORY_FOR_ALERT[c].some((k) => layer.categories.includes(k)),
        `${c} rules read the ${layer.id} layer, which must hold that kind of record`,
      );
      assert.ok(CATEGORY_NAME[c].length > 0, c);
      assert.ok(MAX_AGE_CHOICES.some((a) => a.min === DEFAULT_MAX_AGE_MIN[c]), `the default age for ${c} must be one of the choices`);
      assert.ok(areaChoicesFor(c).length > 0, c);
    }
  });

  it('describes each kind of rule in its own terms', () => {
    const circle = { kind: 'circle', lon: 1, lat: 2, radiusKm: 300, label: 'Chennai' } as const;
    assert.equal(describeRule(quakeRule({ area: circle, maxAgeMin: 1440 })), 'Earthquakes · magnitude 5 or more · within 300 km of Chennai · provider time within the last 24 h');
    const anyMag = quakeRule();
    delete anyMag.minMagnitude;
    assert.match(describeRule(anyMag), /any magnitude · anywhere/);
    const warn: AlertRule = { id: 'w', name: 'W', enabled: true, createdAt: NOW, category: 'warning', area: { kind: 'anywhere' }, minSeverity: 3, maxAgeMin: 60 };
    assert.equal(describeRule(warn), 'Official warnings · severity "Severe or orange" or higher · anywhere · provider time within the last 1 h');
    const fire: AlertRule = { id: 'f', name: 'F', enabled: true, createdAt: NOW, category: 'fire', area: { kind: 'box', bbox: [1, 2, 3, 4], label: 'Karnataka' }, minFrpMw: 50, maxAgeMin: 360 };
    assert.equal(describeRule(fire), 'Satellite fire detections · 50 MW or more · inside Karnataka · provider time within the last 6 h');
    const plane: AlertRule = { id: 'a', name: 'A', enabled: true, createdAt: NOW, category: 'aircraft', area: circle, maxAgeMin: 30 };
    assert.match(describeRule(plane), /^Aircraft emergencies · emergency squawk or emergency flag · within 300 km of Chennai/);
    const news: AlertRule = { id: 'n', name: 'N', enabled: true, createdAt: NOW, category: 'news', area: { kind: 'anywhere' }, keyword: 'flood', maxAgeMin: 360 };
    assert.equal(describeRule(news), 'News headlines · containing "flood" · provider time within the last 6 h', 'a rule on headlines has no area to describe');
    assert.equal(describeArea({ kind: 'anywhere' }), 'anywhere');
  });

  it('says which layer a rule needs and whether that layer only loads the screen', () => {
    const on = defaultEnabled();
    assert.deepEqual(ruleNeeds(quakeRule(), { ...on, earthquakes: false }), { layer: 'earthquakes', layerLabel: 'Earthquakes', layerOn: false, viewOnly: false });
    const fire = build({ category: 'fire' }).rule;
    assert.ok(fire);
    assert.deepEqual(ruleNeeds(fire, { ...on, fires: true }), { layer: 'fires', layerLabel: 'Satellite fire detections', layerOn: true, viewOnly: true });
  });

  it('builds an earthquake rule, names it from what it looks for, and the alert engine accepts it', () => {
    const { rule, error } = build({});
    assert.equal(error, null);
    assert.equal(rule?.id, 'rule-x');
    assert.equal(rule?.name, 'Earthquakes, magnitude 5 or more');
    assert.equal(rule?.minMagnitude, 5);
    assert.equal(rule?.maxAgeMin, 1440);
    assert.equal(rule?.enabled, true);
    assert.equal(rule?.createdAt, NOW);
    assert.deepEqual(rule?.area, { kind: 'anywhere' });
    assert.ok(rule);
    const r = evaluateRules([rule], [quake('q1', 5.5, 1), quake('q2', 4.0, 1)], [], NOW_MS, D);
    assert.deepEqual(r.events.map((e) => e.recordId), ['q1']);
  });

  it('treats a blank threshold as no threshold, not as zero, and refuses text', () => {
    assert.equal(build({ minMagnitude: '' }).rule?.minMagnitude, undefined);
    assert.equal(build({ minMagnitude: ' 6.5 ' }).rule?.minMagnitude, 6.5);
    assert.match(build({ minMagnitude: 'big' }).error ?? '', /Magnitude must be a number/);
    assert.match(build({ minMagnitude: '12' }).error ?? '', /between 0 and 10/);
    assert.match(build({ maxAgeMin: '' }).error ?? '', /how recent/);
  });

  it('takes the map view and the map centre as they are now, and copies them', () => {
    const v = build({ area: 'view' }).rule;
    assert.equal(v?.area.kind, 'box');
    if (v?.area.kind === 'box') {
      assert.deepEqual(v.area.bbox, view.bbox);
      assert.notEqual(v.area.bbox, view.bbox, 'the rule must not share the live map array');
      assert.match(v.area.label, /map view when this rule was made/);
    }
    const c = build({ area: 'circle', radiusKm: '150' }).rule;
    assert.equal(c?.area.kind, 'circle');
    if (c?.area.kind === 'circle') {
      assert.deepEqual([c.area.lon, c.area.lat, c.area.radiusKm], [80.2, 13.1, 150]);
      assert.match(c.area.label, /13\.10° N, 80\.20° E/);
    }
    assert.match(build({ area: 'circle', radiusKm: '' }).error ?? '', /radius/);
    assert.match(build({ area: 'circle', radiusKm: 'far' }).error ?? '', /radius/);
    assert.match(build({ area: 'circle', radiusKm: '9000' }).error ?? '', /between 1 and 5,000/);
    const none = { nowMs: NOW_MS, view: null };
    assert.match(build({ area: 'view' }, none).error ?? '', /map has not loaded/);
    assert.match(build({ area: 'circle' }, none).error ?? '', /map has not loaded/);
  });

  it('uses a place, and says its box is only approximate', () => {
    const ap = placeById('region:IN-AP');
    assert.ok(ap, 'Andhra Pradesh is one of the built-in places');
    const { rule } = build({ area: 'place', placeId: 'region:IN-AP' });
    assert.equal(rule?.area.kind, 'box');
    if (rule?.area.kind === 'box') {
      assert.deepEqual(rule.area.bbox, ap.bbox);
      assert.match(rule.area.label, /Andhra Pradesh \(an approximate rectangle, not the border\)/);
    }
    assert.match(build({ area: 'place', placeId: 'region:XX-ZZ' }).error ?? '', /Choose a country or state/);
    assert.match(build({ area: 'place', placeId: '' }).error ?? '', /Choose a country or state/);
  });

  it('will not build a fire or aircraft rule without an area, and checks their thresholds', () => {
    assert.match(build({ category: 'fire', area: 'anywhere' }).error ?? '', /Choose an area/);
    assert.match(build({ category: 'aircraft', area: 'anywhere' }).error ?? '', /Choose an area/);
    assert.equal(build({ category: 'fire' }).rule?.minFrpMw, undefined);
    assert.equal(build({ category: 'fire', minFrpMw: '40' }).rule?.minFrpMw, 40);
    assert.match(build({ category: 'fire', minFrpMw: '-5' }).error ?? '', /megawatts/);
    assert.match(build({ category: 'fire', minFrpMw: 'hot' }).error ?? '', /megawatts/);
    assert.equal(build({ category: 'aircraft' }).rule?.name, 'Aircraft emergencies, emergency squawk or emergency flag');
  });

  it('needs a keyword for headlines and vulnerabilities, and gives them no area', () => {
    assert.match(build({ category: 'news' }).error ?? '', /word or phrase/);
    const { rule } = build({ category: 'cyber', keyword: '  Apache ' });
    assert.equal(rule?.keyword, 'Apache');
    assert.equal(rule?.name, 'Exploited vulnerabilities (CISA), containing "Apache"');
    assert.match(build({ category: 'news', keyword: 'flood', area: 'view' }).error ?? '', /cannot use an area/);
    assert.match(build({ category: 'news', keyword: 'x'.repeat(121) }).error ?? '', /under 120/);
  });

  it('checks the warning severity and the name', () => {
    assert.equal(build({ category: 'warning', minSeverity: '4' }).rule?.minSeverity, 4);
    assert.match(build({ category: 'warning', minSeverity: '9' }).error ?? '', /severity from 1 to 4/);
    assert.match(build({ category: 'warning', minSeverity: '' }).error ?? '', /severity from 1 to 4/);
    assert.equal(build({ name: '  Chennai quakes ' }).rule?.name, 'Chennai quakes');
    assert.match(build({ name: 'n'.repeat(121) }).error ?? '', /under 120/);
  });

  it('keeps what was typed when the kind changes, and fixes what no longer applies', () => {
    const f = { ...emptyForm('earthquake'), name: 'Mine', area: 'view' as const, minMagnitude: '6' };
    const fire = switchCategory(f, 'fire');
    assert.equal(fire.name, 'Mine');
    assert.equal(fire.area, 'view', 'a view is a valid area for fires, so it stays');
    assert.equal(fire.maxAgeMin, String(DEFAULT_MAX_AGE_MIN.fire));
    assert.equal(switchCategory(f, 'news').area, 'anywhere', 'headlines have no position');
    assert.equal(switchCategory({ ...f, area: 'anywhere' }, 'aircraft').area, 'view', 'aircraft need an area');
    assert.deepEqual(areaChoicesFor('earthquake'), ['anywhere', 'view', 'circle', 'place']);
    assert.deepEqual(areaChoicesFor('cyber'), ['anywhere']);
  });
});
