import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { analyzeHlsPlaylist, firstHlsVariantUrl } from '../../src/core/hls.ts';
import { NOW_MS } from '../helpers.ts';

const at = (secAgo: number): string => new Date(NOW_MS - secAgo * 1000).toISOString();

const live = (pdtLines: string[]): string =>
  ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:6', '#EXT-X-MEDIA-SEQUENCE:1200', ...pdtLines].join('\n');

describe('HLS playlist analysis (synthetic playlists shaped per RFC 8216)', () => {
  test('an open-ended playlist whose newest segment ended seconds ago is live_confirmed', () => {
    // three 6 s segments; the last one started 10 s ago and ended 4 s ago
    const text = live([
      `#EXT-X-PROGRAM-DATE-TIME:${at(22)}`, '#EXTINF:6.0,', 'seg1200.ts', '#EXTINF:6.0,', 'seg1201.ts', '#EXTINF:6.0,', 'seg1202.ts',
    ]);
    const r = analyzeHlsPlaylist(text, NOW_MS);
    assert.equal(r.verdict, 'live_confirmed');
    assert.equal(r.kind, 'media');
    assert.equal(r.segmentCount, 3);
    assert.equal(r.mediaSequence, 1200);
    assert.equal(r.targetDurationSec, 6);
    assert.equal(r.newestSegmentAgeSec, 4);
    assert.equal(r.newestSegmentEndsAt, at(4));
  });

  test('an open-ended playlist whose newest segment ended long ago is stalled, not live', () => {
    const text = live([`#EXT-X-PROGRAM-DATE-TIME:${at(3600)}`, '#EXTINF:6.0,', 'a.ts', '#EXTINF:6.0,', 'b.ts']);
    const r = analyzeHlsPlaylist(text, NOW_MS);
    assert.equal(r.verdict, 'stalled');
    assert.match(r.reason, /stalled/);
    assert.ok((r.newestSegmentAgeSec ?? 0) > 3000);
  });

  test('without segment times an open-ended playlist is only "likely" live, and says why', () => {
    const r = analyzeHlsPlaylist(live(['#EXTINF:6.0,', 'a.ts', '#EXTINF:6.0,', 'b.ts']), NOW_MS);
    assert.equal(r.verdict, 'live_likely');
    assert.equal(r.newestSegmentAgeSec, null);
    assert.match(r.reason, /cannot be confirmed/);
  });

  test('ENDLIST or VOD means a recording', () => {
    const ended = analyzeHlsPlaylist(live(['#EXTINF:6.0,', 'a.ts', '#EXT-X-ENDLIST']), NOW_MS);
    assert.equal(ended.verdict, 'not_live');
    assert.equal(ended.ended, true);
    const vod = analyzeHlsPlaylist('#EXTM3U\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:4,\na.ts\n', NOW_MS);
    assert.equal(vod.verdict, 'not_live');
    assert.equal(vod.playlistType, 'VOD');
  });

  test('a master playlist is reported as such and proves nothing about liveness, while firstHlsVariantUrl resolves its first variant', () => {
    const master = ['#EXTM3U', '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360', 'low/index.m3u8', '#EXT-X-STREAM-INF:BANDWIDTH=2400000', 'high/index.m3u8'].join('\n');
    const r = analyzeHlsPlaylist(master, NOW_MS);
    assert.equal(r.verdict, 'master_playlist');
    assert.equal(r.variantCount, 2);
    assert.equal(r.kind, 'master');
    assert.equal(firstHlsVariantUrl(master, 'https://wzmedia.example/D7/CCTV-196.stream/playlist.m3u8'), 'https://wzmedia.example/D7/CCTV-196.stream/low/index.m3u8');
    assert.equal(firstHlsVariantUrl('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\njavascript:alert(1)', 'https://wzmedia.example/a.m3u8'), null);
  });

  test('anything else is invalid; BOM and CRLF line endings are tolerated', () => {
    assert.equal(analyzeHlsPlaylist('<html>Sign in</html>', NOW_MS).verdict, 'invalid');
    assert.equal(analyzeHlsPlaylist('', NOW_MS).verdict, 'invalid');
    assert.equal(analyzeHlsPlaylist('#EXTM3U\n#EXT-X-TARGETDURATION:6\n', NOW_MS).verdict, 'invalid', 'no segments');
    const crlf = `﻿${live([`#EXT-X-PROGRAM-DATE-TIME:${at(9)}`, '#EXTINF:6.0,', 'a.ts']).replace(/\n/g, '\r\n')}`;
    assert.equal(analyzeHlsPlaylist(crlf, NOW_MS).verdict, 'live_confirmed');
  });

  test('segment times chain from the first program-date-time when later segments have none', () => {
    const text = live([`#EXT-X-PROGRAM-DATE-TIME:${at(20)}`, '#EXTINF:5.0,', 'a.ts', '#EXTINF:5.0,', 'b.ts', '#EXTINF:5.0,', 'c.ts']);
    const r = analyzeHlsPlaylist(text, NOW_MS);
    assert.equal(r.newestSegmentAgeSec, 5, '20 s ago + 3 × 5 s = 5 s ago');
    assert.equal(r.verdict, 'live_confirmed');
  });
});
