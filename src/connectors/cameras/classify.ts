import type { CameraMediaType } from '../../core/meta.ts';

/**
 * What a provider actually gave us for one camera. Connectors fill in only what the provider supplied;
 * `classifyMedia` then decides the media type from that evidence and nothing else.
 */
export interface MediaEvidence {
  /** An HLS (.m3u8) playlist URL that the provider supplies as the camera's video stream. */
  hlsUrl?: string | null;
  /** A DASH (.mpd) manifest URL that the provider supplies as the camera's video stream. */
  dashUrl?: string | null;
  /** A direct video file (mp4/webm). Whether it is live or a recorded clip is NOT known. */
  videoFileUrl?: string | null;
  /** A single still image. */
  imageUrl?: string | null;
  /** A provider-made time-lapse (not live). */
  timelapseUrl?: string | null;
  /** An official embeddable player page (iframe). What it plays has not been verified. */
  embedUrl?: string | null;
  /** The provider's own page for the camera. */
  viewerUrl?: string | null;
  youtubeVideoId?: string | null;
  /** True only when the YouTube Data API reported `liveBroadcastContent: "live"` and the video is embeddable. */
  youtubeVerifiedLive?: boolean;
  /** The provider explicitly marks the camera offline / disabled / blocked / out of service. */
  offline?: boolean;
}

export interface MediaClassification {
  mediaType: CameraMediaType;
  basis: string;
}

/**
 * The honesty rules for camera media, in one place:
 *  - "live_video" needs a provider-supplied HLS/DASH stream. A still image can never be live video.
 *  - "youtube_live" needs the YouTube Data API to have said the broadcast is live and embeddable.
 *  - A provider's explicit offline flag wins over everything.
 *  - Anything we cannot classify from evidence is "unverified", never guessed.
 * Note this classifies what the provider OFFERS. Whether a stream is playing right now is only known once a
 * player loads it (or the server-side playlist check runs); the UI reports that separately.
 */
export function classifyMedia(e: MediaEvidence): MediaClassification {
  if (e.offline === true) {
    return { mediaType: 'unavailable', basis: 'The provider marks this camera as offline, disabled or out of service.' };
  }
  if (e.youtubeVideoId) {
    return e.youtubeVerifiedLive === true
      ? { mediaType: 'youtube_live', basis: 'The YouTube Data API reported this video as a live broadcast that allows embedding, when it was last checked.' }
      : { mediaType: 'unverified', basis: 'A YouTube video was found, but it has not been verified as a live, embeddable broadcast.' };
  }
  if (e.hlsUrl) {
    return {
      mediaType: 'live_video',
      basis: 'The provider supplies an HLS (.m3u8) stream URL for this camera. Whether it is playing right now is only known once a player loads it.',
    };
  }
  if (e.dashUrl) {
    return {
      mediaType: 'live_video',
      basis: 'The provider supplies a DASH (.mpd) stream URL for this camera. Whether it is playing right now is only known once a player loads it.',
    };
  }
  if (e.imageUrl) {
    return { mediaType: 'snapshot', basis: 'A single still image supplied by the provider. It is a snapshot, not a video stream.' };
  }
  if (e.timelapseUrl) {
    return { mediaType: 'timelapse', basis: 'A time-lapse made by the provider from past images. It is not live.' };
  }
  if (e.videoFileUrl) {
    return { mediaType: 'unverified', basis: 'A direct video file URL was supplied, but nothing says whether it is live or a recorded clip.' };
  }
  if (e.embedUrl) {
    return { mediaType: 'external_viewer', basis: 'The provider offers an embeddable player page; what it plays has not been verified.' };
  }
  if (e.viewerUrl) {
    return { mediaType: 'external_viewer', basis: 'The provider offers its own viewer page only.' };
  }
  return { mediaType: 'unverified', basis: 'The provider supplied no usable media URL.' };
}
