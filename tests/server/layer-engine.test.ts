/**
 * The layer engine behind every data route: query validation, source choice, backup sources, map-area filtering,
 * limits and caching, honest notes. Sources are fakes, so these tests prove WORLDTRACE's own rules and say nothing
 * about what any real provider returns.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { WtRecord } from '../../src/core/types.ts';
import { ConnectorError } from '../../src/core/errors.ts';
import { makeRecord } from '../../src/core/record.ts';
import { CAMERAS, EARTHQUAKES, EVENTS, FLIGHTS, NEWS } from '../../src/server/layer-specs.ts';
import { layerHandler } from '../../src/server/layers.ts';
import { NOW } from '../helpers.ts';
import { call, defFor, fakeSource, idsOf, pointRecord, testApp } from './app-helpers.ts';

const BOX = '70,5,90,30'; // roughly India
const unavailable = (id: string): ConnectorError => new ConnectorError('unavailable', `${id}.test returned HTTP 503.`, { sourceId: id });

describe('layer engine: validation', () => {
  const quakeDef = defFor('quakes', { category: 'earthquake' });
  const setup = () => testApp([fakeSource(quakeDef, [pointRecord(quakeDef, 'a', 78, 17)])]);

  test('a bad limit or bbox is a 400 that says what is wrong, and no source is asked', async () => {
    const src = fakeSource(quakeDef, [pointRecord(quakeDef, 'a', 78, 17)]);
    const { app } = testApp([src]);
    const h = layerHandler(EARTHQUAKES);
    for (const q of ['limit=0', 'limit=abc', 'limit=999999', 'bbox=1,2,3', 'bbox=a,b,c,d']) {
      const r = await call(h, app, `/api/earthquakes?${q}`);
      assert.equal(r.status, 400, q);
      assert.equal(r.body.errors[0]?.code, 'invalid_parameter', q);
      assert.ok((r.body.errors[0]?.message ?? '').length > 10, q);
    }
    assert.equal(src.calls.length, 0);
  });

  test('the flights layer needs a map area and refuses a world-sized one', async () => {
    const { app } = setup();
    const h = layerHandler(FLIGHTS);
    assert.equal((await call(h, app, '/api/flights')).status, 400);
    const huge = await call(h, app, '/api/flights?bbox=-180,-80,180,80');
    assert.equal(huge.status, 400);
    assert.match(huge.body.errors[0]?.message ?? '', /too large/);
  });

  test('naming a source that does not belong to the layer lists the ones that do', async () => {
    const { app } = setup();
    const r = await call(layerHandler(EARTHQUAKES), app, '/api/earthquakes?sources=nope');
    assert.equal(r.status, 400);
    assert.match(r.body.errors[0]?.message ?? '', /nope/);
    assert.match(r.body.errors[0]?.hint ?? '', /quakes/);
  });

  test('an unknown category is refused on a layer that offers a choice', async () => {
    const { app } = setup();
    const r = await call(layerHandler(EVENTS), app, '/api/events?category=aircraft');
    assert.equal(r.status, 400);
    assert.match(r.body.errors[0]?.message ?? '', /natural_event, warning/);
  });
});

describe('layer engine: map area, limits and caching', () => {
  const quakeDef = defFor('quakes', { category: 'earthquake' });
  const records = (): WtRecord[] => [
    pointRecord(quakeDef, 'in-old', 78.5, 17.4, { observedAt: '2026-10-29T09:00:00.000Z' }),
    pointRecord(quakeDef, 'in-new', 80.1, 16.2, { observedAt: '2026-10-29T11:00:00.000Z' }),
    pointRecord(quakeDef, 'out', -120, 35),
    makeRecord(quakeDef, NOW, { nativeId: 'nowhere', title: 'No location', meta: {} }),
  ];

  test('a map area keeps what is inside it, newest first, and says how many records had no location', async () => {
    const { app } = testApp([fakeSource(quakeDef, records())]);
    const r = await call<WtRecord[]>(layerHandler(EARTHQUAKES), app, `/api/earthquakes?bbox=${BOX}`);
    assert.equal(r.status, 200);
    assert.deepEqual(idsOf(r), ['quakes:in-new', 'quakes:in-old']);
    assert.deepEqual(r.body.meta.bbox, [70, 5, 90, 30]);
    assert.ok(r.body.meta.notes?.some((n) => /1 record has no location/.test(n)), 'the left-out record is mentioned');
  });

  test('without a map area everything is returned, including a record with no location', async () => {
    const { app } = testApp([fakeSource(quakeDef, records())]);
    const r = await call<WtRecord[]>(layerHandler(EARTHQUAKES), app, '/api/earthquakes');
    assert.equal(r.body.data.length, 4);
    assert.equal(r.body.data.find((x) => x.id === 'quakes:nowhere')?.locationBasis, 'none');
  });

  test('a map area with nothing in it is an empty answer with a reason, not an error', async () => {
    const { app } = testApp([fakeSource(quakeDef, [pointRecord(quakeDef, 'out', -120, 35)])]);
    const r = await call<WtRecord[]>(layerHandler(EARTHQUAKES), app, `/api/earthquakes?bbox=${BOX}`);
    assert.equal(r.status, 200);
    assert.equal(r.body.data.length, 0);
    assert.equal(r.body.meta.emptyReason, 'no_coverage');
    assert.match(r.body.meta.emptyDetail ?? '', /1 record/);
  });

  test("the connector always gets the layer's fetch limit, so callers with different limits share one cache entry", async () => {
    const src = fakeSource(quakeDef, records());
    const { app } = testApp([src]);
    const h = layerHandler(EARTHQUAKES);
    const one = await call<WtRecord[]>(h, app, '/api/earthquakes?limit=1');
    assert.equal(one.body.meta.count, 1);
    assert.equal(one.body.meta.truncated, true);
    const two = await call<WtRecord[]>(h, app, '/api/earthquakes?limit=2');
    assert.equal(two.body.meta.count, 2);
    assert.equal(src.calls.length, 1, 'the second request came from the cache');
    assert.equal(src.calls[0]?.limit, EARTHQUAKES.fetchLimit);
    assert.equal(two.body.meta.sources[0]?.cache, 'hit');
  });

  test("the provider's original fields are left out of lists unless asked for", async () => {
    const withOriginal = pointRecord(quakeDef, 'a', 78, 17, { original: { raw: 'x' } });
    const { app } = testApp([fakeSource(quakeDef, [withOriginal])]);
    const h = layerHandler(EARTHQUAKES);
    const plain = await call<WtRecord[]>(h, app, '/api/earthquakes');
    assert.equal(plain.body.data[0]?.original, undefined);
    const full = await call<WtRecord[]>(h, app, '/api/earthquakes?original=1');
    assert.deepEqual(full.body.data[0]?.original, { raw: 'x' });
  });

  test('what a layer returns can be found again by id', async () => {
    const { app } = testApp([fakeSource(quakeDef, records())]);
    await call(layerHandler(EARTHQUAKES), app, '/api/earthquakes');
    assert.ok(app.index.get('quakes:in-new'));
    assert.equal(app.index.get('quakes:never-seen'), undefined);
  });
});

describe('layer engine: backup sources', () => {
  const primaryDef = defFor('adsb', { category: 'aircraft' });
  const backupDef = defFor('sky', { category: 'aircraft', fallbackFor: 'adsb' });
  const plane = (def: typeof primaryDef, id: string, lon = 78, lat = 17) => pointRecord(def, id, lon, lat);
  const h = layerHandler(FLIGHTS);
  const url = `/api/flights?bbox=${BOX}`;

  test('the backup is not asked while the primary answers', async () => {
    const primary = fakeSource(primaryDef, [plane(primaryDef, 'p1')]);
    const backup = fakeSource(backupDef, [plane(backupDef, 'b1')]);
    const { app } = testApp([primary, backup]);
    const r = await call<WtRecord[]>(h, app, url);
    assert.deepEqual(idsOf(r), ['adsb:p1']);
    assert.equal(backup.calls.length, 0);
    assert.equal(r.body.meta.sources.length, 1);
  });

  test('when the primary fails the backup is used, and the answer says so', async () => {
    const primary = fakeSource(primaryDef, []);
    primary.failure = unavailable('adsb');
    const backup = fakeSource(backupDef, [plane(backupDef, 'b1')]);
    const { app } = testApp([primary, backup]);
    const r = await call<WtRecord[]>(h, app, url);
    assert.deepEqual(idsOf(r), ['sky:b1']);
    assert.ok(r.body.meta.notes?.some((n) => /could not answer.*backup source Source sky was used/.test(n)), JSON.stringify(r.body.meta.notes));
    assert.equal(r.body.meta.sources.length, 2);
    assert.equal(r.body.errors[0]?.code, 'provider_unavailable', "the primary's failure is still reported");
    assert.equal(r.body.ok, true, 'but the answer is usable');
  });

  test('a primary that answers but finds nothing in this area also gets its backup asked (coverage is uneven)', async () => {
    const primary = fakeSource(primaryDef, []);
    const backup = fakeSource(backupDef, [plane(backupDef, 'b1')]);
    const { app } = testApp([primary, backup]);
    const r = await call<WtRecord[]>(h, app, url);
    assert.deepEqual(idsOf(r), ['sky:b1']);
    assert.ok(r.body.meta.notes?.some((n) => /found nothing for this area/.test(n)));
  });

  test('naming sources explicitly turns the fallback logic off', async () => {
    const primary = fakeSource(primaryDef, []);
    primary.failure = unavailable('adsb');
    const backup = fakeSource(backupDef, [plane(backupDef, 'b1')]);
    const { app } = testApp([primary, backup]);
    const onlyPrimary = await call<WtRecord[]>(h, app, `${url}&sources=adsb`);
    assert.equal(onlyPrimary.body.data.length, 0);
    assert.equal(backup.calls.length, 0, 'the backup was not asked behind the caller\'s back');
    const both = await call<WtRecord[]>(h, app, `${url}&sources=adsb,sky`);
    assert.deepEqual(idsOf(both), ['sky:b1']);
    const onlyBackup = await call<WtRecord[]>(h, app, `${url}&sources=sky`);
    assert.deepEqual(idsOf(onlyBackup), ['sky:b1']);
  });

  test('a layer that is not configured says so instead of looking empty', async () => {
    const keyed = fakeSource(defFor('adsb', { category: 'aircraft', requiredEnvVars: ['ADSB_API_KEY'] }), [plane(primaryDef, 'p1')]);
    const { app } = testApp([keyed]);
    const r = await call<WtRecord[]>(h, app, url);
    assert.equal(r.status, 200);
    assert.equal(r.body.data.length, 0);
    assert.equal(r.body.meta.emptyReason, 'missing_credentials');
    assert.equal(r.body.errors[0]?.code, 'not_configured');
    assert.match(r.body.errors[0]?.hint ?? '', /ADSB_API_KEY/);
    assert.equal(keyed.calls.length, 0);
  });
});

describe('layer engine: free-text search and layers without a map area', () => {
  const gdelt = defFor('gdelt', { category: 'news' });
  const rss = defFor('rss', { category: 'news' });
  const story = (def: typeof gdelt, id: string, title: string) => makeRecord(def, NOW, { nativeId: id, title, publishedAt: NOW, meta: {} });

  test('the query goes to connectors that apply it; other connectors\' stories are filtered here', async () => {
    const a = fakeSource(gdelt, [story(gdelt, '1', 'Dam breach reported'), story(gdelt, '2', 'Unrelated headline')], { searchable: true });
    const b = fakeSource(rss, [story(rss, '1', 'Flood warning in Assam'), story(rss, '2', 'Cricket result')]);
    const { app } = testApp([a, b]);
    const r = await call<WtRecord[]>(layerHandler(NEWS), app, '/api/news?q=flood');
    assert.equal(a.calls[0]?.q, 'flood');
    assert.equal(b.calls[0]?.q, null, 'a connector that ignores q never sees it, so its cache is not split per query');
    assert.deepEqual(new Set(idsOf(r)), new Set(['gdelt:1', 'gdelt:2', 'rss:1']));
  });

  test('news has no map area: a bbox is not sent to the sources and does not hide stories', async () => {
    const a = fakeSource(gdelt, [story(gdelt, '1', 'A story')]);
    const { app } = testApp([a]);
    const r = await call<WtRecord[]>(layerHandler(NEWS), app, '/api/news?bbox=0,0,1,1');
    assert.equal(a.calls[0]?.bbox, null);
    assert.equal(r.body.data.length, 1);
  });

  test('news is newest first', async () => {
    const older = makeRecord(gdelt, NOW, { nativeId: 'old', title: 'Old', publishedAt: '2026-10-28T00:00:00.000Z', meta: {} });
    const newer = makeRecord(gdelt, NOW, { nativeId: 'new', title: 'New', publishedAt: '2026-10-29T11:00:00.000Z', meta: {} });
    const { app } = testApp([fakeSource(gdelt, [older, newer])]);
    const r = await call<WtRecord[]>(layerHandler(NEWS), app, '/api/news');
    assert.deepEqual(idsOf(r), ['gdelt:new', 'gdelt:old']);
  });
});

describe('layer engine: cameras are ordered and filtered by what they really offer', () => {
  const cam = defFor('cams', { category: 'camera' });
  const camera = (id: string, mediaType: string) => pointRecord(cam, id, 78, 17, { title: `Camera ${id}`, meta: { mediaType } });
  const make = () =>
    testApp([fakeSource(cam, [camera('d', 'unverified'), camera('c', 'snapshot'), camera('b', 'youtube_live'), camera('a', 'live_video')])]);

  test('real video first, then stills, then anything that only links out or is unverified', async () => {
    const { app } = make();
    const r = await call<WtRecord[]>(layerHandler(CAMERAS), app, '/api/cameras');
    assert.deepEqual(idsOf(r), ['cams:a', 'cams:b', 'cams:c', 'cams:d']);
  });

  test('mediaType filters, and a made-up type is refused', async () => {
    const { app } = make();
    const h = layerHandler(CAMERAS);
    const video = await call<WtRecord[]>(h, app, '/api/cameras?mediaType=live_video,youtube_live');
    assert.deepEqual(idsOf(video), ['cams:a', 'cams:b']);
    const bad = await call(h, app, '/api/cameras?mediaType=holographic');
    assert.equal(bad.status, 400);
  });
});

describe('layer engine: secrets never reach a response', () => {
  test('a provider error that contains the API key is scrubbed before it is returned', async () => {
    const secret = 'sekret-value-12345';
    const def = defFor('news-api', { category: 'news', requiredEnvVars: ['NEWS_API_KEY'] });
    const src = fakeSource(def, []);
    src.failure = new ConnectorError('unavailable', `GET https://news.test/v1?apikey=${secret} failed`, { sourceId: 'news-api' });
    const { app } = testApp([src], { env: { NEWS_API_KEY: secret } });
    const r = await call(layerHandler(NEWS), app, '/api/news');
    assert.equal(src.calls.length, 1, 'the source really was asked');
    assert.ok(r.body.errors.length > 0);
    assert.ok(!r.text.includes(secret), 'the key must not appear anywhere in the response');
    assert.match(r.body.errors[0]?.message ?? '', /failed/, 'the rest of the message is kept');
  });

  test('the same holds for a message or note a source returns alongside good data', async () => {
    const secret = 'another-sekret-67890';
    const def = defFor('news-api', { category: 'news', requiredEnvVars: ['NEWS_API_KEY'] });
    const src = fakeSource(def, [makeRecord(def, NOW, { nativeId: '1', title: 'A story', meta: {} })]);
    src.output = { message: `Served with key ${secret}`, notes: [`Using ${secret} for this request.`] };
    const { app } = testApp([src], { env: { NEWS_API_KEY: secret } });
    const r = await call(layerHandler(NEWS), app, '/api/news');
    assert.equal(r.body.ok, true);
    assert.ok(!r.text.includes(secret));
  });
});
