/**
 * Records for the browser-side tests. Every one is SYNTHETIC: invented values on made-up ids, built to exercise one
 * rule each. None of them came from a provider.
 */
import type { CameraMeta } from '../../src/core/meta.ts';
import type { DataCategory, Geometry, TrustBasis, WtRecord } from '../../src/core/types.ts';
import { NOW } from '../helpers.ts';

export { NOW };
export const NOW_MS = Date.parse(NOW);

export interface RecInit {
  id?: string;
  category: DataCategory;
  sourceId?: string;
  title?: string;
  geometry?: Geometry | null;
  observedAt?: string | null;
  publishedAt?: string | null;
  trust?: TrustBasis;
  freshness?: WtRecord['freshness'];
  meta?: Record<string, unknown>;
  sourceUrl?: string | null;
  locationBasis?: WtRecord['locationBasis'];
}

export function rec(init: RecInit): WtRecord {
  const sourceId = init.sourceId ?? `synthetic-${init.category}`;
  return {
    id: init.id ?? `${sourceId}:${Math.abs(hash(JSON.stringify(init))).toString(36)}`,
    category: init.category,
    sourceId,
    sourceName: `Synthetic ${init.category} source`,
    title: init.title ?? `Synthetic ${init.category}`,
    summary: null,
    geometry: init.geometry === undefined ? { type: 'Point', coordinates: [10, 20] } : init.geometry,
    locationBasis: init.locationBasis ?? 'exact',
    observedAt: init.observedAt === undefined ? NOW : init.observedAt,
    publishedAt: init.publishedAt ?? null,
    fetchedAt: NOW,
    sourceUrl: init.sourceUrl ?? null,
    trust: init.trust ?? 'directly_observed',
    confidence: null,
    licence: 'TEST',
    freshness: init.freshness ?? 'live',
    freshnessBasis: 'observed',
    meta: init.meta ?? {},
  };
}

function hash(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (Math.imul(31, h) + s.charCodeAt(i)) | 0;
  return h;
}

export const point = (lon: number, lat: number): Geometry => ({ type: 'Point', coordinates: [lon, lat] });

export function cameraMeta(over: Partial<CameraMeta> = {}): CameraMeta {
  return {
    mediaType: 'snapshot',
    mediaTypeBasis: 'a single image URL',
    provider: 'Synthetic provider',
    operator: null,
    streamUrl: null,
    streamKind: null,
    snapshotUrl: 'https://example.invalid/still.jpg',
    snapshotRefreshSec: null,
    snapshotExpiresAt: null,
    clipUrl: null,
    embedUrl: null,
    viewerUrl: null,
    youtubeVideoId: null,
    thumbnailUrl: null,
    road: null,
    direction: null,
    locationName: 'Synthetic junction',
    country: 'Testland',
    region: null,
    inService: null,
    lastImageAt: null,
    playbackNotes: [],
    attribution: null,
    ...over,
  };
}

export const camera = (over: Partial<CameraMeta> = {}, init: Partial<RecInit> = {}): WtRecord<CameraMeta> =>
  rec({ category: 'camera', meta: cameraMeta(over), ...init }) as WtRecord<CameraMeta>;
