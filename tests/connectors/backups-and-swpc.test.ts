/**
 * Synthetic unit tests for keyless backup and space-weather connectors:
 * EMSC SeismicPortal, UN News RSS, Spaceflight News API v4, NOAA SWPC alerts, and XML helpers.
 * Fixtures are synthetic; live provider checks are performed by `npm run probe`.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { decodeXmlEntities, xmlBlocks, xmlTagAttr, xmlTagText } from '../../src/connectors/_xml.ts';
import { EMSC_DEF, createEmscConnector, normalizeEmsc } from '../../src/connectors/hazards/emsc.ts';
import { NOAA_SWPC_DEF, createNoaaSwpcConnector, normalizeNoaaSwpc } from '../../src/connectors/hazards/noaa-swpc.ts';
import { SPACEFLIGHT_NEWS_DEF, createSpaceflightNewsConnector, normalizeSpaceflightNews } from '../../src/connectors/news/spaceflight-news.ts';
import { UN_NEWS_DEF, createUnNewsConnector, normalizeUnNews } from '../../src/connectors/news/un-news.ts';
import { ConnectorError } from '../../src/core/errors.ts';
import { runSource } from '../../src/core/run-source.ts';
import { EARTHQUAKES, NEWS } from '../../src/server/layer-specs.ts';
import { layerHandler } from '../../src/server/layers.ts';
import { NOW, json, mockFetch, query, testRuntime, text } from '../helpers.ts';
import { call, defFor, fakeSource, testApp } from '../server/app-helpers.ts';

const isKind = (kind: string) => (e: unknown): boolean => e instanceof ConnectorError && e.kind === kind;

describe('XML helpers', () => {
  test('decodes entities safely without double-unescaping &amp;lt;', () => {
    assert.equal(decodeXmlEntities('Tom &amp; Jerry &lt;3&gt; &quot;hi&quot; &#39;ok&#39; &#x2014; &amp;lt;'), 'Tom & Jerry <3> "hi" \'ok\' — &lt;');
  });

  test('extracts blocks, CDATA text and attributes', () => {
    const xml = '<root><item><title><![CDATA[Hello & World]]></title><enclosure url="https://example.invalid/a.jpg?x=1&amp;y=2" /></item></root>';
    const items = xmlBlocks(xml, 'item');
    assert.equal(items.length, 1);
    assert.equal(xmlTagText(items[0] ?? '', 'title'), 'Hello & World');
    assert.equal(xmlTagAttr(items[0] ?? '', 'enclosure', 'url'), 'https://example.invalid/a.jpg?x=1&y=2');
  });
});

describe('EMSC SeismicPortal (earthquake backup)', () => {
  const fixture = {
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        id: '20261218_0000098',
        geometry: { type: 'Point', coordinates: [-16.1979, 28.1427, -10] },
        properties: {
          unid: '20261218_0000098',
          source_id: '2106087',
          source_catalog: 'EMSC-RTS',
          time: '2026-10-29T11:30:00Z',
          lastupdate: '2026-10-29T11:45:00Z',
          flynn_region: 'CANARY ISLANDS, SPAIN REGION',
          lat: 28.1427,
          lon: -16.1979,
          depth: 10,
          evtype: 'ke',
          auth: 'IGN',
          mag: 4.8,
          magtype: 'ml',
        },
      },
      {
        type: 'Feature',
        id: '20261218_0000099',
        geometry: { type: 'Point', coordinates: [140.2, 35.4, -22.5] },
        properties: { unid: '20261218_0000099', time: '2026-10-29T11:10:00Z', flynn_region: 'JAPAN', mag: 2.1 },
      },
      { type: 'Feature', id: 'bad', geometry: { type: 'Point', coordinates: [0, 0] }, properties: { unid: 'bad', mag: 3 } },
    ],
  };

  test('normalises EMSC GeoJSON with positive depthKm and CC-BY-4.0 metadata', () => {
    const { records, providerTimestamp, skips } = normalizeEmsc(fixture, NOW);
    assert.equal(records.length, 2);
    assert.equal(skips.reasons['invalid coordinates'], 1);
    assert.equal(providerTimestamp, '2026-10-29T11:45:00.000Z');
    const first = records[0];
    assert.equal(first?.id, 'emsc-earthquakes:20261218_0000098');
    assert.deepEqual(first?.geometry, { type: 'Point', coordinates: [-16.1979, 28.1427] });
    assert.equal(first?.meta.depthKm, 10);
    assert.equal(first?.meta.mag, 4.8);
    assert.equal(first?.meta.network, 'IGN');
    assert.equal(records[1]?.meta.depthKm, 22.5, 'negative elevation fallback becomes positive depthKm');
    assert.equal(EMSC_DEF.fallbackFor, 'usgs-earthquakes');
    assert.equal(EMSC_DEF.licence, 'CC-BY-4.0');
    assert.notEqual(EMSC_DEF.verification.level, 'live-probed');
  });

  test('queries SeismicPortal FDSNWS endpoint and filters minmag', async () => {
    const mock = mockFetch(() => json(fixture));
    const { rt } = testRuntime({ fetch: mock.fetch });
    const res = await runSource(rt, createEmscConnector(), query({ params: { minmag: '4.0' } }));
    assert.match(mock.calls[0]?.url ?? '', /^https:\/\/www\.seismicportal\.eu\/fdsnws\/event\/1\/query\?format=json&limit=150&minmag=4/);
    assert.equal(res.records.length, 1);
    assert.equal(res.records[0]?.meta['mag'], 4.8);
  });

  test('automatically activates on earthquakes layer when USGS fails', async () => {
    const usgs = fakeSource(defFor('usgs-earthquakes', { category: 'earthquake' }), []);
    usgs.failure = new ConnectorError('timeout', 'USGS timed out.', { sourceId: 'usgs-earthquakes' });
    const emsc = fakeSource(EMSC_DEF, normalizeEmsc(fixture, NOW).records);
    const { app } = testApp([usgs, emsc]);
    const r = await call(layerHandler(EARTHQUAKES), app, '/api/earthquakes');
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.equal(emsc.calls.length, 1);
    assert.ok(r.body.meta.notes?.some((n) => /backup source .*EMSC/.test(n)));
  });
});

describe('UN News RSS & Spaceflight News API v4 (GDELT backups)', () => {
  const RSS = `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0">
  <channel>
    <title>UN News</title>
    <lastBuildDate>Thu, 29 Oct 2026 11:50:00 +0000</lastBuildDate>
    <item>
      <title><![CDATA[Aid convoy reaches coastal region & opens clinics]]></title>
      <link>https://news.un.org/en/story/2026/10/1</link>
      <description><![CDATA[<p>Humanitarian supplies arrived after heavy rains.</p>]]></description>
      <pubDate>Thu, 29 Oct 2026 11:30:00 +0000</pubDate>
      <guid>un-1</guid>
      <enclosure url="https://news.un.org/img/1.jpg" type="image/jpeg" />
    </item>
    <item>
      <title>Missing link item</title>
    </item>
  </channel>
</rss>`;

  const SFN = {
    count: 1,
    results: [
      {
        id: 41486,
        title: 'Orbital station crew prepares spacewalk',
        url: 'https://science.nasa.gov/blog/test-article/',
        image_url: 'https://assets.science.nasa.gov/test.jpg',
        news_site: 'NASA',
        summary: 'Crew members completed suit checks ahead of tomorrow morning.',
        published_at: '2026-10-29T10:15:00Z',
        updated_at: '2026-10-29T10:20:00Z',
      },
    ],
  };

  test('UN News RSS parses headlines with zero invented coordinates', () => {
    const { records, providerTimestamp, skips } = normalizeUnNews(RSS, NOW);
    assert.equal(records.length, 1);
    assert.equal(skips.reasons['missing title or link'], 1);
    assert.equal(providerTimestamp, '2026-10-29T11:50:00.000Z');
    assert.equal(records[0]?.title, 'Aid convoy reaches coastal region & opens clinics');
    assert.equal(records[0]?.geometry, null);
    assert.equal(records[0]?.locationBasis, 'none');
    assert.equal(records[0]?.trust, 'news_reported');
    assert.equal(records[0]?.meta.imageUrl, 'https://news.un.org/img/1.jpg');
    assert.equal(UN_NEWS_DEF.fallbackFor, 'gdelt-doc');
    assert.throws(() => normalizeUnNews('<html>not rss</html>', NOW), isKind('bad_response'));
  });

  test('Spaceflight News API v4 parses results cleanly without coordinates', async () => {
    const mock = mockFetch(() => json(SFN));
    const { rt } = testRuntime({ fetch: mock.fetch });
    const r = await runSource(rt, createSpaceflightNewsConnector(), query({ q: 'spacewalk' }));
    assert.match(mock.calls[0]?.url ?? '', /search=spacewalk/);
    assert.equal(r.records.length, 1);
    assert.equal(r.records[0]?.geometry, null);
    assert.equal(r.records[0]?.locationBasis, 'none');
    assert.equal(r.records[0]?.meta['domain'], 'NASA');
    assert.equal(SPACEFLIGHT_NEWS_DEF.fallbackFor, 'gdelt-doc');
    assert.throws(() => normalizeSpaceflightNews({}, NOW), isKind('bad_response'));
  });

  test('news layer falls back to UN News first and only asks Spaceflight News if UN News also fails', async () => {
    const gdelt = fakeSource(defFor('gdelt-doc', { category: 'news' }), []);
    gdelt.failure = new ConnectorError('rate_limited', 'GDELT 429.', { sourceId: 'gdelt-doc' });
    const un = fakeSource(UN_NEWS_DEF, normalizeUnNews(RSS, NOW).records);
    const sfn = fakeSource(SPACEFLIGHT_NEWS_DEF, normalizeSpaceflightNews(SFN, NOW).records);

    const a = testApp([gdelt, un, sfn]);
    const res1 = await call(layerHandler(NEWS), a.app, '/api/news');
    assert.equal(res1.status, 200);
    assert.equal(un.calls.length, 1);
    assert.equal(sfn.calls.length, 0, 'UN News covered the failure so Spaceflight News is not called');

    const unDown = fakeSource(UN_NEWS_DEF, []);
    unDown.failure = new ConnectorError('unavailable', 'UN News down.', { sourceId: 'un-news' });
    const sfn2 = fakeSource(SPACEFLIGHT_NEWS_DEF, normalizeSpaceflightNews(SFN, NOW).records);
    const b = testApp([gdelt, unDown, sfn2]);
    const res2 = await call(layerHandler(NEWS), b.app, '/api/news');
    assert.equal(res2.status, 200);
    assert.equal(sfn2.calls.length, 1, 'secondary backup fills in when both GDELT and UN News fail');
  });

  test('UN News fetch sends RSS Accept header and filters by q', async () => {
    const mock = mockFetch(() => text(RSS, { headers: { 'content-type': 'application/rss+xml' } }));
    const { rt } = testRuntime({ fetch: mock.fetch });
    const hit = await runSource(rt, createUnNewsConnector(), query({ q: 'convoy' }));
    assert.equal(hit.records.length, 1);
    const miss = await runSource(rt, createUnNewsConnector(), query({ q: 'volcano' }));
    assert.equal(miss.records.length, 0);
  });
});

describe('NOAA SWPC Space Weather Alerts', () => {
  const SWPC = [
    {
      product_id: 'A20F',
      issue_datetime: '2026-10-29 11:37:23.853',
      message:
        'Space Weather Message Code: WATA20\r\nSerial Number: 1143\r\nIssue Time: 2026 Oct 29 1137 UTC\r\n\r\nWATCH: Geomagnetic Storm Category G3 Predicted\r\nComment: Strong CME arrival expected.\r\nPotential Impacts: Area of impact primarily poleward of 50 degrees Geomagnetic Latitude.',
    },
    {
      product_id: 'A20F',
      issue_datetime: '2026-10-29 11:36:08.173',
      message: 'Space Weather Message Code: WATA20\r\nSerial Number: 1143\r\nWATCH: Geomagnetic Storm Category G3 Predicted',
    },
  ];

  test('deduplicates revisions by Message Code + Serial Number and never invents coordinates', async () => {
    const { records, skips } = normalizeNoaaSwpc(SWPC, NOW);
    assert.equal(records.length, 1);
    assert.equal(skips.reasons['superseded revision'], 1);
    const rec = records[0];
    assert.equal(rec?.id, 'noaa-swpc:WATA20-1143');
    assert.equal(rec?.geometry, null);
    assert.equal(rec?.locationBasis, 'none');
    assert.equal(rec?.meta.hasGeometry, false);
    assert.equal(rec?.meta.severity, 'Severe');
    assert.equal(rec?.observedAt, '2026-10-29T11:37:23.853Z');
    assert.equal(NOAA_SWPC_DEF.category, 'warning');

    const mock = mockFetch(() => json(SWPC));
    const { rt } = testRuntime({ fetch: mock.fetch });
    const out = await runSource(rt, createNoaaSwpcConnector(), query());
    assert.equal(out.records.length, 1);
    assert.throws(() => normalizeNoaaSwpc({ bad: true }, NOW), isKind('bad_response'));
  });
});
