import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import type { CameraPlayback } from '../../src/core/playback.ts';
import { describePlayback } from '../../src/core/playback.ts';
import { DARK, DEFAULT_STYLE_URL, darkenStyle, resolveStyle, sanitizeStyle } from '../../src/lib/map-style.ts';
import type { StyleLike } from '../../src/lib/map-style.ts';
import { EMBED_HOSTS, MIN_SNAPSHOT_MS, canStampUrl, embedSrc, planViewer, snapshotPlan, withReloadStamp } from '../../src/lib/media.ts';
import { NOW_MS, camera } from './fixtures.ts';

describe('basemap choice', () => {
  it('defaults to OpenFreeMap Positron and can darken it', () => {
    for (const v of [undefined, null, '', '   ']) {
      const r = resolveStyle(v);
      assert.equal(r.url, DEFAULT_STYLE_URL);
      assert.equal(r.custom, false);
      assert.equal(r.canDarken, true);
    }
  });
  it('darkens the OpenFreeMap styles it knows, and only those', () => {
    for (const name of ['positron', 'bright', 'liberty']) {
      const r = resolveStyle(`https://tiles.openfreemap.org/styles/${name}`);
      assert.equal(r.canDarken, true, name);
      assert.equal(r.custom, false, name);
    }
    assert.equal(resolveStyle('https://tiles.openfreemap.org/styles/unknown').canDarken, false);
    assert.equal(resolveStyle('https://tiles.openfreemap.org.evil.example/styles/positron').canDarken, false);
  });
  it('shows a style of your own exactly as its author made it', () => {
    const r = resolveStyle('https://maps.example.invalid/style.json');
    assert.equal(r.custom, true);
    assert.equal(r.canDarken, false);
    assert.match(r.note, /your own style/);
  });
  it('falls back to the default for a value that is not a usable URL, and says so', () => {
    for (const bad of ['not a url', 'javascript:alert(1)', 'http://maps.example.invalid/style.json', 'file:///etc/passwd']) {
      const r = resolveStyle(bad);
      assert.equal(r.url, DEFAULT_STYLE_URL, bad);
      assert.match(r.note, /not a valid https URL/, bad);
    }
    assert.equal(resolveStyle('http://localhost:8080/style.json').custom, true, 'local development styles are allowed');
  });
});

describe('darkening a light style', () => {
  // SYNTHETIC: shaped like an OpenMapTiles light style; not fetched from any server.
  const light: StyleLike = {
    version: 8,
    name: 'synthetic-light',
    sources: { openmaptiles: { type: 'vector', url: 'https://example.invalid/tiles.json' } },
    layers: [
      { id: 'background', type: 'background', paint: { 'background-color': '#ffffff' } },
      { id: 'water', type: 'fill', source: 'openmaptiles', 'source-layer': 'water', paint: { 'fill-color': 'rgb(194,200,202)', 'fill-pattern': 'waves' } },
      { id: 'park', type: 'fill', source: 'openmaptiles', 'source-layer': 'park', paint: { 'fill-color': ['interpolate', ['linear'], ['zoom'], 5, '#fff', 10, '#eee'], 'fill-outline-color': '#ddd' } },
      { id: 'building', type: 'fill', source: 'openmaptiles', 'source-layer': 'building', paint: { 'fill-color': '#fafafa' } },
      { id: 'waterway', type: 'line', source: 'openmaptiles', 'source-layer': 'waterway', paint: { 'line-color': '#aaa', 'line-width': 2 } },
      { id: 'highway_motorway', type: 'line', source: 'openmaptiles', 'source-layer': 'transportation', paint: { 'line-color': '#fff', 'line-width': ['interpolate', ['linear'], ['zoom'], 5, 1, 12, 4] } },
      { id: 'highway_minor', type: 'line', source: 'openmaptiles', 'source-layer': 'transportation', paint: { 'line-color': '#eee' } },
      { id: 'boundary_country', type: 'line', source: 'openmaptiles', 'source-layer': 'boundary', paint: { 'line-color': '#bbb' } },
      { id: 'label_country', type: 'symbol', source: 'openmaptiles', 'source-layer': 'place', layout: { 'text-field': '{name}' }, paint: { 'text-color': '#000', 'text-halo-color': '#fff' } },
      { id: 'label_city', type: 'symbol', source: 'openmaptiles', 'source-layer': 'place', paint: { 'text-color': '#333' } },
      { id: 'poi', type: 'symbol', source: 'openmaptiles', 'source-layer': 'poi', paint: { 'icon-color': '#444' } },
      { id: 'hills', type: 'hillshade', source: 'openmaptiles', paint: { 'hillshade-shadow-color': '#fff' } },
      { id: 'sat', type: 'raster', source: 'openmaptiles', paint: {} },
      { id: 'dots', type: 'circle', source: 'openmaptiles', paint: { 'circle-color': '#f00' } },
    ],
  };
  const dark = darkenStyle(light);
  const layer = (id: string) => dark.layers.find((l) => l.id === id);

  it('does not change the style it was given', () => {
    assert.equal(light.layers[0]?.paint?.['background-color'], '#ffffff');
    assert.equal(light.layers[1]?.paint?.['fill-pattern'], 'waves');
    assert.notEqual(dark, light);
  });
  it('recolours the background, water, land use and buildings from the palette', () => {
    assert.equal(layer('background')?.paint?.['background-color'], DARK.land);
    assert.equal(layer('water')?.paint?.['fill-color'], DARK.water);
    assert.equal(layer('water')?.paint?.['fill-pattern'], undefined, 'a pattern would hide the colour');
    assert.equal(layer('park')?.paint?.['fill-color'], DARK.landuse, 'an expression becomes a plain colour');
    assert.equal(layer('park')?.paint?.['fill-outline-color'], 'rgba(0,0,0,0)');
    assert.equal(layer('building')?.paint?.['fill-color'], DARK.building);
  });
  it('recolours lines by what they are, keeping their widths', () => {
    assert.equal(layer('waterway')?.paint?.['line-color'], DARK.waterLine);
    assert.equal(layer('highway_motorway')?.paint?.['line-color'], DARK.roadMajor);
    assert.deepEqual(layer('highway_motorway')?.paint?.['line-width'], ['interpolate', ['linear'], ['zoom'], 5, 1, 12, 4]);
    assert.equal(layer('highway_minor')?.paint?.['line-color'], DARK.road);
    assert.equal(layer('boundary_country')?.paint?.['line-color'], DARK.boundary);
  });
  it('makes labels readable on the dark ground and brighter for countries', () => {
    assert.equal(layer('label_country')?.paint?.['text-color'], DARK.labelMajor);
    assert.equal(layer('label_city')?.paint?.['text-color'], DARK.label);
    assert.equal(layer('label_city')?.paint?.['text-halo-color'], DARK.halo);
    assert.equal(layer('poi')?.paint?.['icon-opacity'], 0.5);
    assert.equal(layer('label_country')?.layout?.['text-field'], '{name}', 'layout is untouched');
  });
  it('dims rasters and hillshade, and leaves other layer types alone', () => {
    assert.equal(layer('sat')?.paint?.['raster-opacity'], 0.35);
    assert.equal(layer('hills')?.paint?.['hillshade-shadow-color'], '#05080b');
    assert.equal(layer('dots')?.paint?.['circle-color'], '#f00');
  });
  it('keeps layer order, ids, sources and everything outside the layers', () => {
    assert.deepEqual(dark.layers.map((l) => l.id), light.layers.map((l) => l.id));
    assert.deepEqual(dark.sources, light.sources);
    assert.equal(dark.name, 'synthetic-light');
  });
  it('leaves no light fill or line colour behind', () => {
    for (const l of dark.layers) {
      for (const [k, v] of Object.entries(l.paint ?? {})) {
        if (/^(background|fill|line)-color$/.test(k)) assert.match(String(v), /^#[0-9a-f]{6}$/i, `${l.id}.${k} = ${String(v)}`);
        if (/^(background|fill|line)-color$/.test(k)) assert.ok(Number.parseInt(String(v).slice(1, 3), 16) < 0x60, `${l.id}.${k} is dark`);
      }
    }
  });
  it('copes with layers that have no paint at all', () => {
    const bare: StyleLike = { layers: [{ id: 'x', type: 'fill' }, { id: 'y', type: 'symbol' }] };
    const d = darkenStyle(bare);
    assert.ok(d.layers[0]?.paint?.['fill-color']);
  });

  it('guards unguarded numeric filter comparisons against null properties without changing already-guarded filters or colours', () => {
    const styleWithNullProne: StyleLike = {
      layers: [
        {
          id: 'highway-shield-non-us',
          type: 'symbol',
          source: 'openmaptiles',
          'source-layer': 'transportation_name',
          filter: ['all', ['<=', ['get', 'ref_length'], 6], ['match', ['geometry-type'], ['LineString', 'MultiLineString'], true, false]],
          paint: { 'text-opacity': null },
          layout: { 'text-size': 10, 'icon-offset': null },
        },
        {
          id: 'boundary_3',
          type: 'line',
          source: 'openmaptiles',
          'source-layer': 'boundary',
          filter: ['all', ['==', ['typeof', ['get', 'admin_level']], 'number'], ['>=', ['get', 'admin_level'], 3], ['<=', ['get', 'admin_level'], 6]],
        },
      ],
    };

    const sanitized = sanitizeStyle(styleWithNullProne);
    assert.deepEqual(sanitized.layers[0]?.filter, [
      'all',
      ['case', ['==', ['typeof', ['get', 'ref_length']], 'number'], ['<=', ['get', 'ref_length'], 6], false],
      ['match', ['geometry-type'], ['LineString', 'MultiLineString'], true, false],
    ]);
    assert.equal('text-opacity' in (sanitized.layers[0]?.paint ?? {}), false);
    assert.equal('icon-offset' in (sanitized.layers[0]?.layout ?? {}), false);
    assert.deepEqual(sanitized.layers[1]?.filter, styleWithNullProne.layers[1]?.filter, 'already-guarded typeof filter is left intact');

    const darkened = darkenStyle(styleWithNullProne);
    assert.deepEqual(darkened.layers[0]?.filter, sanitized.layers[0]?.filter);
    assert.equal(darkened.layers[0]?.paint?.['icon-opacity'], 0.5);
  });
});

describe('embeds', () => {
  it('allows only https embeds from the listed hosts, and nothing with credentials', () => {
    assert.ok(embedSrc('https://webcams.windy.com/webcams/public/embed/player/123'));
    assert.equal(embedSrc('http://webcams.windy.com/x'), null);
    assert.equal(embedSrc('https://evil.example/embed/abcdefghijk'), null);
    assert.equal(embedSrc('https://webcams.windy.com.evil.example/x'), null);
    assert.equal(embedSrc('https://user:pw@webcams.windy.com/x'), null);
    assert.equal(embedSrc('javascript:alert(1)'), null);
    assert.equal(embedSrc('not a url'), null);
    assert.equal(embedSrc(null), null);
  });
  it('sends YouTube embeds through YouTube\'s privacy-enhanced domain, muted', () => {
    const e = embedSrc('https://www.youtube.com/embed/dQw4w9WgXcQ');
    assert.equal(e?.host, 'www.youtube-nocookie.com');
    const u = new URL(e?.src ?? '');
    assert.equal(u.pathname, '/embed/dQw4w9WgXcQ');
    assert.equal(u.searchParams.get('mute'), '1');
  });
  it('refuses a YouTube address that is not a plain embed', () => {
    assert.equal(embedSrc('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), null);
    assert.equal(embedSrc('https://www.youtube.com/embed/../redirect'), null);
  });
  it('lists the same hosts in next.config.ts, which sets the frame policy', () => {
    let cfg = '';
    try {
      cfg = readFileSync(new URL('../../next.config.ts', import.meta.url), 'utf8');
    } catch {
      assert.fail('next.config.ts must exist');
    }
    for (const h of EMBED_HOSTS) assert.ok(cfg.includes(h), `next.config.ts names ${h}`);
  });
});

describe('snapshot refresh', () => {
  const PLAIN = 'https://images.example.invalid/cam/12.jpg';
  it('uses the provider\'s interval, never faster than the floor', () => {
    const p = snapshotPlan({ refreshSec: 30, expiresAt: null, expired: false, url: PLAIN }, NOW_MS);
    assert.equal(p.everyMs, 30_000);
    assert.equal(p.basis, 'provider');
    assert.match(p.label, /the interval the provider states/);
    assert.equal(snapshotPlan({ refreshSec: 1, expiresAt: null, expired: false, url: PLAIN }, NOW_MS).everyMs, MIN_SNAPSHOT_MS);
  });
  it('says plainly when the interval is WORLDTRACE\'s own default', () => {
    const p = snapshotPlan({ refreshSec: null, expiresAt: null, expired: false, url: PLAIN }, NOW_MS);
    assert.equal(p.basis, 'default');
    assert.equal(p.everyMs, 60_000);
    assert.match(p.label, /does not state a refresh interval/);
  });
  it('plans to read the record again before an expiring link expires', () => {
    const soon = snapshotPlan({ refreshSec: 60, expiresAt: new Date(NOW_MS + 120_000).toISOString(), expired: false, url: PLAIN }, NOW_MS);
    assert.equal(soon.reloadRecord, true);
    assert.equal(soon.reloadRecordInMs, 90_000);
    assert.equal(snapshotPlan({ refreshSec: 60, expiresAt: new Date(NOW_MS - 1000).toISOString(), expired: true, url: PLAIN }, NOW_MS).reloadRecordInMs, 0);
    assert.equal(snapshotPlan({ refreshSec: 60, expiresAt: null, expired: false, url: PLAIN }, NOW_MS).reloadRecord, false);
  });

  it('stamps only addresses it is safe to change, because a browser reuses an image it holds for an identical address', () => {
    assert.equal(canStampUrl(PLAIN), true);
    assert.equal(canStampUrl('http://images.example.invalid/a.jpg'), true);
    for (const bad of [
      'https://images.example.invalid/a.jpg?X-Amz-Signature=abc', // signed: changing the query would break it
      'https://images.example.invalid/a.jpg?camera=3',
      'https://images.example.invalid/a.jpg#frag',
      'https://user:pw@images.example.invalid/a.jpg',
      'ftp://images.example.invalid/a.jpg',
      'data:image/png;base64,AAAA',
      'not a url',
      '',
    ]) {
      assert.equal(canStampUrl(bad), false, bad);
      assert.equal(withReloadStamp(bad, 123), bad, `${bad} is returned untouched`);
    }
    assert.equal(withReloadStamp(PLAIN, 1_700_000_000_123), `${PLAIN}?_wt=1700000000123`);
    assert.notEqual(withReloadStamp(PLAIN, 1), withReloadStamp(PLAIN, 2), 'a new stamp is a new address');
  });
  it('plans a stamped reload for a plain address and a fresh-link request for a signed or expiring one, and says which', () => {
    const plain = snapshotPlan({ refreshSec: 20, expiresAt: null, expired: false, url: PLAIN }, NOW_MS);
    assert.equal(plain.stampable, true);
    assert.match(plain.label, /^Reloads every 20 s, the interval the provider states\.$/);
    const signed = snapshotPlan({ refreshSec: 20, expiresAt: null, expired: false, url: `${PLAIN}?Signature=abc&Expires=1` }, NOW_MS);
    assert.equal(signed.stampable, false);
    assert.match(signed.label, /Asks WORLDTRACE for a fresh image link every 20 s/);
    assert.match(signed.label, /changes only when the provider issues a new one/);
    const expiring = snapshotPlan({ refreshSec: 20, expiresAt: new Date(NOW_MS + 600_000).toISOString(), expired: false, url: PLAIN }, NOW_MS);
    assert.equal(expiring.stampable, false, 'a link with an expiry is a token, so it is never altered');
    const noUrl = snapshotPlan({ refreshSec: null, expiresAt: null, expired: false, url: null }, NOW_MS);
    assert.equal(noUrl.stampable, false);
    assert.match(noUrl.label, /does not state a refresh interval, so this page asks WORLDTRACE/);
  });
});

describe('which viewer a camera gets', () => {
  const plan = (over: Parameters<typeof camera>[0], verification: CameraPlayback['verification'] = null) => planViewer({ ...describePlayback(camera(over), NOW_MS, verification) }, NOW_MS);

  it('plays an HLS stream in the page', () => {
    const v = plan({ mediaType: 'live_video', streamKind: 'hls', streamUrl: 'https://example.invalid/a.m3u8', snapshotUrl: null });
    assert.equal(v.kind, 'hls');
  });
  it('shows a still as a snapshot with a refresh plan, never as a stream', () => {
    const v = plan({ mediaType: 'snapshot', snapshotUrl: 'https://example.invalid/a.jpg', snapshotRefreshSec: 20 });
    assert.equal(v.kind, 'snapshot');
    assert.equal(v.kind === 'snapshot' && v.refresh.everyMs, 20_000);
  });
  it('frames an official YouTube embed', () => {
    const v = plan({ mediaType: 'youtube_live', youtubeVideoId: 'dQw4w9WgXcQ', embedUrl: 'https://www.youtube.com/embed/dQw4w9WgXcQ', snapshotUrl: null });
    assert.equal(v.kind, 'embed');
  });
  it('opens the provider\'s page instead of framing a host that is not on the list', () => {
    const v = plan({ mediaType: 'external_viewer', embedUrl: 'https://player.other.invalid/x', viewerUrl: 'https://player.other.invalid/page', snapshotUrl: null });
    assert.notEqual(v.kind, 'embed');
    assert.ok(v.kind === 'link' || v.kind === 'none');
  });
  it('does not try to play a stream a browser will block', () => {
    const http = plan({ mediaType: 'live_video', streamKind: 'hls', streamUrl: 'http://example.invalid/a.m3u8', snapshotUrl: null, viewerUrl: 'https://example.invalid/page' });
    assert.equal(http.kind, 'link');
    assert.match(http.kind === 'link' ? http.why : '', /plain http/);
    const cors = plan(
      { mediaType: 'live_video', streamKind: 'hls', streamUrl: 'https://example.invalid/a.m3u8', snapshotUrl: null, viewerUrl: 'https://example.invalid/page' },
      { checkedAt: new Date(NOW_MS).toISOString(), method: 'hls-playlist', verdict: 'live_confirmed', reason: 'ok', newestSegmentAgeSec: 4, playlistKind: 'media', corsAllowOrigin: null, browserPlayable: 'blocked_by_cors' },
    );
    assert.equal(cors.kind, 'link');
    assert.match(cors.kind === 'link' ? cors.why : '', /does not allow other sites/);
  });
  it('says there is nothing to show when the provider gave nothing', () => {
    const v = plan({ mediaType: 'unavailable', snapshotUrl: null });
    assert.equal(v.kind, 'none');
  });
  it('never marks anything as proxied', () => {
    assert.equal(describePlayback(camera({ mediaType: 'snapshot' }), NOW_MS).proxied, false);
  });
});
