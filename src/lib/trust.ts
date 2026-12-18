/**
 * What the labels on screen mean. One table per idea, so a badge, a legend and a tooltip can never disagree.
 */
import type { FreshnessState, HealthStatus, TrustBasis } from '../core/types.ts';
import type { VerificationInfo } from '../core/registry.ts';
import { PALETTE } from './theme.ts';

export interface TrustInfo {
  basis: TrustBasis;
  label: string;
  explanation: string;
  color: string;
}

export const TRUST_ORDER: readonly TrustBasis[] = [
  'directly_observed',
  'provider_reported',
  'satellite_detected',
  'news_reported',
  'estimated',
  'calculated',
  'unverified',
];

export const TRUST_INFO: Readonly<Record<TrustBasis, TrustInfo>> = {
  directly_observed: {
    basis: 'directly_observed',
    label: 'Observed',
    explanation: 'A sensor or feed observed this directly: a camera frame, an aircraft or ship broadcast, a seismic network solution.',
    color: PALETTE.observed,
  },
  provider_reported: {
    basis: 'provider_reported',
    label: 'Provider-reported',
    explanation: 'The operator or authority that runs the source published this. WORLDTRACE has not checked it independently.',
    color: PALETTE.reported,
  },
  satellite_detected: {
    basis: 'satellite_detected',
    label: 'Satellite-detected',
    explanation: 'An instrument on a satellite detected this. A detection is not confirmed ground truth.',
    color: PALETTE.detected,
  },
  news_reported: {
    basis: 'news_reported',
    label: 'News-reported',
    explanation: 'Published by a news outlet. Any place named may be inferred, and the report may be wrong or disputed.',
    color: PALETTE.news,
  },
  estimated: {
    basis: 'estimated',
    label: 'Estimated',
    explanation: 'A model output, forecast or interpolation. It describes what is expected, not what was measured.',
    color: PALETTE.estimated,
  },
  calculated: {
    basis: 'calculated',
    label: 'Calculated',
    explanation: 'Computed by WORLDTRACE from published data, for example an orbit propagated from published elements.',
    color: PALETTE.calculated,
  },
  unverified: {
    basis: 'unverified',
    label: 'Unverified',
    explanation: 'Found, but nothing has confirmed what it is or whether it is current.',
    color: PALETTE.unverified,
  },
};

export interface FreshnessInfo {
  label: string;
  explanation: string;
  color: string;
  /** Marker opacity on the map. */
  opacity: number;
}

export const FRESHNESS_INFO: Readonly<Record<FreshnessState, FreshnessInfo>> = {
  // Not called "Live": that word is reserved for a video stream that has been checked, and a still camera image whose
  // record is fresh must not carry it. This label only says how fresh the record is.
  live: { label: 'Current', explanation: "Within the window this source normally publishes in. This says how fresh the record is; it does not mean live video.", color: PALETTE.observed, opacity: 1 },
  recent: { label: 'Recent', explanation: 'A little older than live, still within what the source normally publishes.', color: PALETTE.reported, opacity: 0.85 },
  stale: { label: 'Stale', explanation: 'Older than this source normally publishes. Treat it as the last known state.', color: PALETTE.caution, opacity: 0.55 },
  expired: { label: 'Expired', explanation: 'Much older than this source normally publishes. It may no longer be true.', color: PALETTE.danger, opacity: 0.3 },
  unknown: { label: 'Age unknown', explanation: 'The source does not say when this was observed, so its age cannot be judged.', color: PALETTE.unverified, opacity: 0.6 },
};

export interface HealthInfo {
  label: string;
  explanation: string;
  color: string;
}

export const HEALTH_INFO: Readonly<Record<HealthStatus, HealthInfo>> = {
  working: { label: 'Working', explanation: 'The last request succeeded and the data is current.', color: PALETTE.observed },
  stale: { label: 'Stale', explanation: "The last request succeeded, but the provider's data is older than it normally is.", color: PALETTE.caution },
  misconfigured: { label: 'Misconfigured', explanation: 'A key is set but the provider rejected it, or the setup is invalid.', color: PALETTE.danger },
  rate_limited: { label: 'Rate limited', explanation: 'The provider is refusing requests for now. WORLDTRACE is backing off.', color: PALETTE.caution },
  unavailable: { label: 'Unavailable', explanation: 'The provider could not be reached, timed out or returned something unusable.', color: PALETTE.danger },
  not_configured: { label: 'Needs setup', explanation: 'A required key or setting is missing. No data is shown, and none is invented.', color: PALETTE.unverified },
  disabled: { label: 'Disabled', explanation: 'Switched off by configuration.', color: PALETTE.unverified },
  idle: { label: 'Not requested yet', explanation: 'Configured, but nobody has asked it for anything since the server started.', color: PALETTE.muted },
};

export const EVIDENCE_LEVEL_INFO: Readonly<Record<VerificationInfo['level'], { label: string; explanation: string }>> = {
  'live-probed': { label: 'Called live', explanation: 'Called from a networked machine by `npm run probe`, which recorded the result.' },
  'docs-read': { label: 'Docs read', explanation: "The provider's documentation was read. This source has not been called from the build environment." },
  'sample-seen': { label: 'Sample seen', explanation: 'A real sample response was seen. This source has not been called from the build environment.' },
  'search-only': { label: 'Search only', explanation: 'Seen only in search results or third-party text.' },
  unverified: { label: 'Not yet confirmed', explanation: "Written from prior knowledge of the provider's API. Run `npm run probe` to check it." },
};

/** Strongest evidence first. */
export const EVIDENCE_LEVEL_ORDER: readonly VerificationInfo['level'][] = ['live-probed', 'docs-read', 'sample-seen', 'search-only', 'unverified'];

export const EVIDENCE_LEVEL_COLOR: Readonly<Record<VerificationInfo['level'], string>> = {
  'live-probed': PALETTE.observed,
  'docs-read': PALETTE.reported,
  'sample-seen': PALETTE.reported,
  'search-only': PALETTE.caution,
  unverified: PALETTE.unverified,
};

export const MEDIA_BADGE_COLOR: Readonly<Record<string, string>> = {
  LIVE: PALETTE.observed,
  'LIVE · YOUTUBE': PALETTE.observed,
  STREAM: PALETTE.reported,
  SNAPSHOT: PALETTE.reported,
  'TIME-LAPSE': PALETTE.news,
  'PLAYER LINK': PALETTE.news,
  OFFLINE: PALETTE.danger,
  UNVERIFIED: PALETTE.unverified,
  'NOT LIVE': PALETTE.caution,
};
