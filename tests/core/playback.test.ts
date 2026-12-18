/**
 * What a camera may honestly be called on screen. The rule under test is the project's top one for cameras:
 * a still image is never "live", and "LIVE" has to be earned by evidence. Fixtures are synthetic.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { CameraInput } from '../../src/connectors/cameras/common.ts';
import type { MediaEvidence } from '../../src/connectors/cameras/classify.ts';
import type { PlaybackVerification } from '../../src/core/playback.ts';
import { buildCameraRecord } from '../../src/connectors/cameras/common.ts';
import { browserPlayableFromCors, describePlayback, formatDuration, isCameraRecord } from '../../src/core/playback.ts';
import { SkipCounter, makeRecord } from '../../src/core/record.ts';
import { NOW, NOW_MS, TEST_DEF } from '../helpers.ts';

const CAM_DEF = { ...TEST_DEF, id: 'cam', name: 'Camera source', category: 'camera' as const };

function camera(media: MediaEvidence, extra: Partial<CameraInput> = {}) {
  const rec = buildCameraRecord(CAM_DEF, NOW, { nativeId: 'c1', title: 'Test camera', lon: 78.5, lat: 17.4, media, provider: 'test', ...extra }, new SkipCounter());
  assert.ok(rec, 'the camera record should be built');
  return rec;
}

const verification = (over: Partial<PlaybackVerification>): PlaybackVerification => ({
  checkedAt: NOW,
  method: 'hls-playlist',
  verdict: 'live_confirmed',
  reason: 'Open-ended playlist; its newest segment ended 6 s ago.',
  newestSegmentAgeSec: 6,
  playlistKind: 'media',
  corsAllowOrigin: '*',
  browserPlayable: 'likely',
  ...over,
});

const HLS = { hlsUrl: 'https://video.test/cam/live.m3u8' };

describe('a still image is a snapshot and is never called live', () => {
  const still = { imageUrl: 'https://img.test/cam.jpg' };

  test('badge, mode and wording', () => {
    const p = describePlayback(camera(still), NOW_MS);
    assert.equal(p.mediaType, 'snapshot');
    assert.equal(p.badge, 'SNAPSHOT');
    assert.equal(p.mode, 'snapshot');
    assert.equal(p.liveStatus, 'not_applicable');
    assert.equal(p.url, 'https://img.test/cam.jpg');
    assert.match(p.label, /still image, not a video stream/);
    assert.doesNotMatch(p.label, /\blive\b/i);
  });

  test('a verification result cannot turn a snapshot into live video', () => {
    const p = describePlayback(camera(still), NOW_MS, verification({ verdict: 'live_confirmed' }));
    assert.equal(p.badge, 'SNAPSHOT');
    assert.equal(p.liveStatus, 'not_applicable');
  });

  test('the refresh interval and the age of the image are stated only when the provider gave them', () => {
    const told = describePlayback(camera(still, { snapshotRefreshSec: 30, lastImageAt: new Date(NOW_MS - 5 * 60_000).toISOString() }), NOW_MS);
    assert.equal(told.refreshSec, 30);
    assert.equal(told.imageAgeSec, 300);
    assert.match(told.label, /refreshes it about every 30 s/);
    assert.match(told.label, /5 min old/);
    const silent = describePlayback(camera(still), NOW_MS);
    assert.equal(silent.refreshSec, null);
    assert.equal(silent.imageAgeSec, null);
    assert.match(silent.label, /does not say how often/);
    assert.match(silent.label, /does not say when the image was taken/);
  });

  test('an expired link is flagged so the page reloads the camera instead of showing a broken image', () => {
    const p = describePlayback(camera(still, { snapshotExpiresAt: new Date(NOW_MS - 1000).toISOString() }), NOW_MS);
    assert.equal(p.expired, true);
    assert.match(p.label, /expired/);
    const fine = describePlayback(camera(still, { snapshotExpiresAt: new Date(NOW_MS + 600_000).toISOString() }), NOW_MS);
    assert.equal(fine.expired, false);
  });
});

describe('"LIVE" is earned by a playlist check, not by what the provider calls its stream', () => {
  test('a provider stream that nobody has checked is only STREAM', () => {
    const p = describePlayback(camera(HLS), NOW_MS);
    assert.equal(p.mediaType, 'live_video');
    assert.equal(p.badge, 'STREAM');
    assert.equal(p.liveStatus, 'unconfirmed');
    assert.equal(p.mode, 'hls');
    assert.equal(p.url, 'https://video.test/cam/live.m3u8');
    assert.match(p.label, /only known once the player loads it/);
  });

  test('a playlist whose newest segment is recent is LIVE, and the label says how recent', () => {
    const p = describePlayback(camera(HLS), NOW_MS, verification({}));
    assert.equal(p.badge, 'LIVE');
    assert.equal(p.liveStatus, 'confirmed');
    assert.match(p.label, /6 s old/);
  });

  test('a stalled stream and a recording are NOT LIVE', () => {
    for (const verdict of ['stalled', 'not_live', 'invalid'] as const) {
      const p = describePlayback(camera(HLS), NOW_MS, verification({ verdict, reason: `reason for ${verdict}` }));
      assert.equal(p.badge, 'NOT LIVE', verdict);
      assert.equal(p.liveStatus, 'not_live', verdict);
      assert.match(p.label, new RegExp(`reason for ${verdict}`));
    }
  });

  test('an open-ended playlist without segment times, and a master playlist, stay at STREAM', () => {
    for (const verdict of ['live_likely', 'master_playlist'] as const) {
      const p = describePlayback(camera(HLS), NOW_MS, verification({ verdict, reason: 'cannot be confirmed' }));
      assert.equal(p.badge, 'STREAM', verdict);
      assert.equal(p.liveStatus, 'unconfirmed', verdict);
    }
  });

  test('a check that could not be completed says nothing about the stream, so it never becomes NOT LIVE', () => {
    const p = describePlayback(camera(HLS), NOW_MS, verification({ verdict: 'check_failed', reason: 'The provider answered HTTP 403 to the server-side check.', browserPlayable: 'unknown' }));
    assert.equal(p.badge, 'STREAM');
    assert.equal(p.liveStatus, 'unconfirmed');
    assert.match(p.label, /HTTP 403/);
  });

  test('DASH is carried as DASH, and an http stream is flagged for the https page that would block it', () => {
    const dash = describePlayback(camera({ dashUrl: 'https://video.test/cam/live.mpd' }), NOW_MS);
    assert.equal(dash.mode, 'dash');
    const plain = describePlayback(camera({ hlsUrl: 'http://video.test/cam/live.m3u8' }), NOW_MS);
    assert.equal(plain.needsHttps, plain.url?.startsWith('http:'));
  });
});

describe('every other kind of camera is labelled for what it is', () => {
  test('a YouTube broadcast that the API reported live is "reported", with the caveat that it may have ended', () => {
    const p = describePlayback(camera({ youtubeVideoId: 'dQw4w9WgXcQ', youtubeVerifiedLive: true }), NOW_MS);
    assert.equal(p.mediaType, 'youtube_live');
    assert.equal(p.badge, 'LIVE · YOUTUBE');
    assert.equal(p.liveStatus, 'reported');
    assert.equal(p.mode, 'youtube');
    assert.equal(p.embedUrl, 'https://www.youtube.com/embed/dQw4w9WgXcQ');
    assert.match(p.label, /may have ended/);
  });

  test('a YouTube video that was not verified live is UNVERIFIED', () => {
    const p = describePlayback(camera({ youtubeVideoId: 'dQw4w9WgXcQ' }), NOW_MS);
    assert.equal(p.mediaType, 'unverified');
    assert.equal(p.badge, 'UNVERIFIED');
  });

  test('a time-lapse is not live', () => {
    const p = describePlayback(camera({ timelapseUrl: 'https://img.test/day.mp4' }), NOW_MS);
    assert.equal(p.badge, 'TIME-LAPSE');
    assert.equal(p.liveStatus, 'not_applicable');
    assert.match(p.label, /not live/);
  });

  test("a provider's own player is a link or an embed, with a warning that nothing was verified", () => {
    const link = describePlayback(camera({ viewerUrl: 'https://operator.test/cam/1' }), NOW_MS);
    assert.equal(link.badge, 'PLAYER LINK');
    assert.equal(link.mode, 'link');
    assert.match(link.label, /has not been verified/);
    const embed = describePlayback(camera({ embedUrl: 'https://operator.test/embed/1' }), NOW_MS);
    assert.equal(embed.mode, 'embed');
  });

  test('a camera the provider marks offline wins over any stream it lists', () => {
    const p = describePlayback(camera({ ...HLS, offline: true }), NOW_MS);
    assert.equal(p.badge, 'OFFLINE');
    assert.equal(p.mode, 'none');
    assert.equal(p.url, null);
  });

  test('a camera with no usable media is UNVERIFIED, not guessed at', () => {
    const p = describePlayback(camera({}), NOW_MS);
    assert.equal(p.badge, 'UNVERIFIED');
    assert.equal(p.mode, 'none');
    assert.match(p.label, /not shown as live video/);
  });

  test('WORLDTRACE never proxies camera media, and says so in every description', () => {
    for (const media of [HLS, { imageUrl: 'https://img.test/a.jpg' }, { viewerUrl: 'https://operator.test/c' }, {}]) {
      const p = describePlayback(camera(media), NOW_MS);
      assert.equal(p.proxied, false);
      assert.ok(p.notes.some((n) => /does not proxy or mirror/.test(n)));
    }
  });
});

describe('browser playability from CORS headers', () => {
  test('a wildcard is enough, even when the page origin is not known', () => {
    assert.equal(browserPlayableFromCors('*', null), 'likely');
    assert.equal(browserPlayableFromCors('*', 'https://wt.example'), 'likely');
  });
  test('without a page origin nothing else can be decided', () => {
    assert.equal(browserPlayableFromCors('https://wt.example', null), 'unknown');
    assert.equal(browserPlayableFromCors(null, null), 'unknown');
  });
  test('an exact origin match is playable, anything else is blocked', () => {
    assert.equal(browserPlayableFromCors('https://wt.example', 'https://wt.example'), 'likely');
    assert.equal(browserPlayableFromCors('https://other.example, https://wt.example', 'https://wt.example'), 'likely');
    assert.equal(browserPlayableFromCors('https://other.example', 'https://wt.example'), 'blocked_by_cors');
    assert.equal(browserPlayableFromCors(null, 'https://wt.example'), 'blocked_by_cors');
  });
});

describe('small helpers', () => {
  test('formatDuration picks a unit a person can read', () => {
    assert.equal(formatDuration(5), '5 s');
    assert.equal(formatDuration(120), '2 min');
    assert.equal(formatDuration(7200), '2.0 h');
    assert.equal(formatDuration(200_000), '2.3 d');
    assert.equal(formatDuration(-5), '0 s');
  });

  test('isCameraRecord accepts what the camera connectors build and nothing else', () => {
    assert.equal(isCameraRecord(camera(HLS)), true);
    assert.equal(isCameraRecord(makeRecord(TEST_DEF, NOW, { nativeId: 'q', title: 'A quake', meta: { mediaType: 'live_video', playbackNotes: [] } })), false, 'a quake is not a camera, whatever its meta says');
    assert.equal(isCameraRecord(makeRecord(CAM_DEF, NOW, { nativeId: 'x', title: 'Broken', meta: {} })), false, 'a camera record without camera meta is refused');
  });
});
