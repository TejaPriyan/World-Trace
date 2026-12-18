import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { MediaEvidence } from '../../src/connectors/cameras/classify.ts';
import { classifyMedia } from '../../src/connectors/cameras/classify.ts';
import { buildCameraRecord, mediaKindFromUrl } from '../../src/connectors/cameras/common.ts';
import { SkipCounter } from '../../src/core/record.ts';
import { NOW, TEST_DEF } from '../helpers.ts';

const CAM_DEF = { ...TEST_DEF, id: 'cam-test', name: 'Camera test', category: 'camera' as const, attribution: 'Cameras: Test operator' };
const build = (input: Parameters<typeof buildCameraRecord>[2]) => {
  const skips = new SkipCounter();
  const rec = buildCameraRecord(CAM_DEF, NOW, input, skips);
  return { rec, skips };
};
const base = { nativeId: 'c1', lon: 77.59, lat: 12.97, provider: 'Test operator' } as const;

describe('classifyMedia: the honesty rules for camera media', () => {
  test('each kind of evidence maps to the right media type', () => {
    const t = (e: MediaEvidence) => classifyMedia(e).mediaType;
    assert.equal(t({ hlsUrl: 'x' }), 'live_video');
    assert.equal(t({ dashUrl: 'x' }), 'live_video');
    assert.equal(t({ hlsUrl: 'x', imageUrl: 'y' }), 'live_video', 'a stream plus a still is still video');
    assert.equal(t({ imageUrl: 'y' }), 'snapshot');
    assert.equal(t({ timelapseUrl: 'z' }), 'timelapse');
    assert.equal(t({ imageUrl: 'y', timelapseUrl: 'z' }), 'snapshot');
    assert.equal(t({ youtubeVideoId: 'abcdefghijk', youtubeVerifiedLive: true }), 'youtube_live');
    assert.equal(t({ youtubeVideoId: 'abcdefghijk' }), 'unverified');
    assert.equal(t({ videoFileUrl: 'v' }), 'unverified');
    assert.equal(t({ embedUrl: 'e' }), 'external_viewer');
    assert.equal(t({ viewerUrl: 'p' }), 'external_viewer');
    assert.equal(t({}), 'unverified');
    assert.equal(t({ hlsUrl: 'x', offline: true }), 'unavailable', 'an explicit offline flag wins');
  });

  test('exhaustive invariants over every combination of evidence', () => {
    for (let mask = 0; mask < 1 << 10; mask++) {
      const e: MediaEvidence = {
        hlsUrl: mask & 1 ? 'x' : null,
        dashUrl: mask & 2 ? 'x' : null,
        videoFileUrl: mask & 4 ? 'x' : null,
        imageUrl: mask & 8 ? 'x' : null,
        timelapseUrl: mask & 16 ? 'x' : null,
        embedUrl: mask & 32 ? 'x' : null,
        viewerUrl: mask & 64 ? 'x' : null,
        youtubeVideoId: mask & 128 ? 'abcdefghijk' : null,
        youtubeVerifiedLive: Boolean(mask & 256),
        offline: Boolean(mask & 512),
      };
      const { mediaType, basis } = classifyMedia(e);
      const label = `mask ${mask} -> ${mediaType}`;
      assert.ok(basis.length > 10, label);
      if (e.offline) assert.equal(mediaType, 'unavailable', label);
      if (mediaType === 'live_video') {
        assert.ok(e.hlsUrl || e.dashUrl, `${label}: live_video needs a provider stream URL`);
        assert.ok(!e.offline && !e.youtubeVideoId, label);
      }
      if (mediaType === 'youtube_live') {
        assert.ok(e.youtubeVideoId && e.youtubeVerifiedLive && !e.offline, `${label}: youtube_live needs verification`);
      }
      if (mediaType === 'snapshot') {
        assert.ok(e.imageUrl && !e.hlsUrl && !e.dashUrl && !e.youtubeVideoId && !e.offline, label);
      }
      if (!e.hlsUrl && !e.dashUrl) assert.notEqual(mediaType, 'live_video', `${label}: no stream, so never live`);
    }
  });
});

describe('mediaKindFromUrl', () => {
  test('recognises HLS, DASH, video files and images by extension, ignoring the query string', () => {
    assert.equal(mediaKindFromUrl('https://a.example.org/x/playlist.m3u8?token=1'), 'hls');
    assert.equal(mediaKindFromUrl('https://a.example.org/x/manifest.MPD'), 'dash');
    assert.equal(mediaKindFromUrl('https://a.example.org/clip.mp4'), 'video_file');
    assert.equal(mediaKindFromUrl('https://a.example.org/c.jpg'), 'image');
    assert.equal(mediaKindFromUrl('https://a.example.org/stream'), 'other');
    assert.equal(mediaKindFromUrl('not a url'), 'other');
  });
});

describe('buildCameraRecord', () => {
  test('a provider HLS stream plus a still image is live video, with the still kept as a fallback', () => {
    const { rec } = build({
      ...base,
      title: 'I-5 at Main',
      road: 'I-5',
      direction: 'North',
      media: { hlsUrl: 'https://wzmedia.example.org/D7/cam.stream/playlist.m3u8', imageUrl: 'https://img.example.org/d7/cam.jpg' },
      snapshotRefreshSec: 60,
    });
    assert.equal(rec?.meta.mediaType, 'live_video');
    assert.equal(rec?.meta.streamKind, 'hls');
    assert.equal(rec?.meta.streamUrl, 'https://wzmedia.example.org/D7/cam.stream/playlist.m3u8');
    assert.equal(rec?.meta.snapshotUrl, 'https://img.example.org/d7/cam.jpg');
    assert.equal(rec?.trust, 'directly_observed');
    assert.equal(rec?.locationBasis, 'reported', 'a camera position is provider-reported, not claimed as exact');
    assert.deepEqual(rec?.geometry, { type: 'Point', coordinates: [77.59, 12.97] });
    assert.equal(rec?.summary, 'I-5 · North');
    assert.equal(rec?.id, 'cam-test:c1');
    assert.equal(rec?.observedAt, null, 'no image time was supplied, so none is invented');
    assert.equal(rec?.meta.attribution, 'Cameras: Test operator');
  });

  test('a still image alone is a snapshot and says it is not a video stream', () => {
    const { rec } = build({ ...base, media: { imageUrl: 'https://img.example.org/cam.jpg' }, lastImageAt: '2026-10-29T11:58:00.000Z' });
    assert.equal(rec?.meta.mediaType, 'snapshot');
    assert.equal(rec?.meta.streamUrl, null);
    assert.equal(rec?.meta.streamKind, null);
    assert.match(rec?.meta.mediaTypeBasis ?? '', /not a video stream/);
    assert.equal(rec?.observedAt, '2026-10-29T11:58:00.000Z');
  });

  test('an unsafe stream URL is dropped and can never leave the record claiming live video', () => {
    const { rec } = build({
      ...base,
      media: { hlsUrl: 'http://127.0.0.1/live.m3u8', imageUrl: 'https://img.example.org/cam.jpg', viewerUrl: 'javascript:alert(1)' },
    });
    assert.equal(rec?.meta.mediaType, 'snapshot');
    assert.equal(rec?.meta.streamUrl, null);
    assert.equal(rec?.meta.viewerUrl, null);
    assert.equal(rec?.sourceUrl, null);
    assert.ok(rec?.transformations?.some((t) => /HLS stream URL.*failed the URL safety check/.test(t)));
    assert.ok(rec?.transformations?.some((t) => /viewer page URL.*failed/.test(t)));
  });

  test('refresh interval and expiry exist only while the still image they describe exists', () => {
    const kept = build({ ...base, media: { imageUrl: 'https://img.example.org/cam.jpg' }, snapshotRefreshSec: 60, snapshotExpiresAt: '2026-10-29T12:10:00.000Z' }).rec;
    assert.equal(kept?.meta.snapshotRefreshSec, 60);
    assert.equal(kept?.meta.snapshotExpiresAt, '2026-10-29T12:10:00.000Z');
    const dropped = build({ ...base, media: { imageUrl: 'http://10.0.0.5/cam.jpg' }, snapshotRefreshSec: 60, snapshotExpiresAt: '2026-10-29T12:10:00.000Z' }).rec;
    assert.equal(dropped?.meta.snapshotUrl, null);
    assert.equal(dropped?.meta.snapshotRefreshSec, null);
    assert.equal(dropped?.meta.snapshotExpiresAt, null);
  });

  test('a camera without coordinates can be kept for the gallery when the connector allows it, and has no geometry', () => {
    const { rec, skips } = build({ ...base, lon: null, lat: null, allowNoLocation: true, media: { youtubeVideoId: 'abcdefghijk', youtubeVerifiedLive: true } });
    assert.equal(rec?.geometry, null);
    assert.equal(rec?.locationBasis, 'none');
    assert.equal(skips.total, 0);
  });

  test('cameras without valid coordinates are skipped and counted, never placed at 0,0', () => {
    for (const [lon, lat] of [[0, 0], [null, 12], [200, 12], ['x', 'y']] as const) {
      const { rec, skips } = build({ ...base, lon, lat, media: { imageUrl: 'https://img.example.org/cam.jpg' } });
      assert.equal(rec, null);
      assert.equal(skips.total, 1);
    }
  });

  test('offline cameras are unavailable and unverified; no media at all is unverified', () => {
    const off = build({ ...base, media: { imageUrl: 'https://img.example.org/cam.jpg', offline: true } }).rec;
    assert.equal(off?.meta.mediaType, 'unavailable');
    assert.equal(off?.trust, 'unverified');
    const none = build({ ...base, media: {} }).rec;
    assert.equal(none?.meta.mediaType, 'unverified');
    assert.equal(none?.title, 'Camera c1');
  });

  test('YouTube: only a verified live, embeddable broadcast is youtube_live, and only the official embed URL is used', () => {
    const verified = build({ ...base, media: { youtubeVideoId: 'abcdefghijk', youtubeVerifiedLive: true } }).rec;
    assert.equal(verified?.meta.mediaType, 'youtube_live');
    assert.equal(verified?.meta.embedUrl, 'https://www.youtube.com/embed/abcdefghijk');
    assert.equal(verified?.trust, 'directly_observed');
    const unverified = build({ ...base, media: { youtubeVideoId: 'abcdefghijk' } }).rec;
    assert.equal(unverified?.meta.mediaType, 'unverified');
    const badId = build({ ...base, media: { youtubeVideoId: '../../evil', youtubeVerifiedLive: true } }).rec;
    assert.equal(badId?.meta.youtubeVideoId, null);
    assert.notEqual(badId?.meta.mediaType, 'youtube_live');
  });

  test('provider embeds and viewer pages are external viewers, reported (not observed)', () => {
    const rec = build({ ...base, media: { embedUrl: 'https://player.example.org/embed/1', viewerUrl: 'https://example.org/cam/1' } }).rec;
    assert.equal(rec?.meta.mediaType, 'external_viewer');
    assert.equal(rec?.trust, 'provider_reported');
    assert.equal(rec?.sourceUrl, 'https://example.org/cam/1');
  });
});
