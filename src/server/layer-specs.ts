import type { LayerSpec } from './layers.ts';
import type { WtRecord } from '../core/types.ts';
import { CAMERA_MEDIA_TYPES } from '../core/meta.ts';
import { csvOneOf } from '../core/params.ts';

/** Honest ordering: real video first, then stills, then everything that only links out. */
const MEDIA_RANK: Readonly<Record<string, number>> = {
  live_video: 0,
  youtube_live: 1,
  snapshot: 2,
  timelapse: 3,
  external_viewer: 4,
  unverified: 5,
  unavailable: 6,
};

const instant = (r: WtRecord): number => {
  const t = Date.parse(r.observedAt ?? r.publishedAt ?? r.fetchedAt);
  return Number.isFinite(t) ? t : 0;
};
const newestFirst = (a: WtRecord, b: WtRecord): number => instant(b) - instant(a);

const launchNetMs = (r: WtRecord): number => {
  const net = typeof r.meta.net === 'string' ? Date.parse(r.meta.net) : NaN;
  return Number.isFinite(net) ? net : Number.POSITIVE_INFINITY;
};

/**
 * Interleave cameras across sources and operators inside each media-type tier so small slices (such as the camera
 * wall asking for 60 live_video feeds, or a global map cut at 2,000) represent both Caltrans and global DOT / municipal
 * operators instead of being dominated by whichever single provider sorts first alphabetically.
 */
function interleaveCamerasByProvider(records: WtRecord[]): WtRecord[] {
  const byRank = new Map<number, Map<string, WtRecord[]>>();
  for (const r of records) {
    const rank = MEDIA_RANK[String(r.meta.mediaType)] ?? 9;
    let groups = byRank.get(rank);
    if (!groups) {
      groups = new Map();
      byRank.set(rank, groups);
    }
    const provider = typeof r.meta.provider === 'string' && r.meta.provider.trim() !== '' ? r.meta.provider.trim() : r.sourceId;
    const key = `${r.sourceId}|${provider}`;
    let list = groups.get(key);
    if (!list) {
      list = [];
      groups.set(key, list);
    }
    list.push(r);
  }
  const out: WtRecord[] = [];
  for (const rank of [...byRank.keys()].sort((a, b) => a - b)) {
    const groups = byRank.get(rank);
    if (!groups) continue;
    const buckets = [...groups.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([, list]) => list.sort((a, b) => a.title.localeCompare(b.title)));
    const maxLen = buckets.reduce((m, b) => Math.max(m, b.length), 0);
    for (let i = 0; i < maxLen; i++) {
      for (const b of buckets) {
        const rec = b[i];
        if (rec) out.push(rec);
      }
    }
  }
  return out;
}

export const CAMERAS: LayerSpec = {
  name: 'cameras',
  categories: ['camera'],
  defaultLimit: 2000,
  maxLimit: 15_000,
  fetchLimit: 15_000,
  area: 'filter',
  extra: [
    {
      name: 'mediaType',
      description: `comma-separated media types: ${CAMERA_MEDIA_TYPES.join(', ')}`,
      example: 'live_video,youtube_live',
      validate: csvOneOf(CAMERA_MEDIA_TYPES, CAMERA_MEDIA_TYPES.length),
    },
  ],
  filter: (records, q) => {
    const want = q.params.mediaType?.split(',');
    const kept = want ? records.filter((r) => want.includes(String(r.meta.mediaType))) : records;
    return interleaveCamerasByProvider(kept);
  },
  // MEDIA_RANK is already enforced by interleaveCamerasByProvider; keep stable rank ordering in sort.
  sort: (a, b) => (MEDIA_RANK[String(a.meta.mediaType)] ?? 9) - (MEDIA_RANK[String(b.meta.mediaType)] ?? 9),
  cacheSec: 30,
  pushEverySec: 120,
};

export const FLIGHTS: LayerSpec = {
  name: 'flights',
  categories: ['aircraft'],
  defaultLimit: 2000,
  maxLimit: 5000,
  fetchLimit: 5000,
  requireBbox: true,
  maxBboxSpanDeg: 100,
  area: 'filter',
  fallbackOnEmpty: true,
  cacheSec: 5,
  pushEverySec: 10,
};

export const VESSELS: LayerSpec = {
  name: 'vessels',
  categories: ['vessel'],
  defaultLimit: 2000,
  maxLimit: 3000,
  fetchLimit: 3000,
  requireBbox: true,
  maxBboxSpanDeg: 40,
  area: 'filter',
  fallbackOnEmpty: true,
  cacheSec: 3,
  pushEverySec: 5,
};

export const NEWS: LayerSpec = {
  name: 'news',
  categories: ['news'],
  defaultLimit: 100,
  maxLimit: 250,
  fetchLimit: 250,
  area: 'ignore',
  sort: newestFirst,
  cacheSec: 120,
  pushEverySec: 300,
};

export const EVENTS: LayerSpec = {
  name: 'events',
  categories: ['natural_event', 'warning'],
  selectableCategories: ['natural_event', 'warning'],
  defaultLimit: 500,
  maxLimit: 2000,
  fetchLimit: 2000,
  area: 'filter',
  sort: newestFirst,
  cacheSec: 60,
  pushEverySec: 120,
};

export const EARTHQUAKES: LayerSpec = {
  name: 'earthquakes',
  categories: ['earthquake'],
  defaultLimit: 500,
  maxLimit: 5000,
  fetchLimit: 5000,
  area: 'filter',
  sort: newestFirst,
  cacheSec: 60,
  pushEverySec: 60,
};

export const FIRES: LayerSpec = {
  name: 'fires',
  categories: ['fire'],
  defaultLimit: 5000,
  maxLimit: 20_000,
  fetchLimit: 20_000,
  requireBbox: true,
  maxBboxSpanDeg: 120,
  area: 'filter',
  cacheSec: 120,
  pushEverySec: 300,
};

export const WEATHER: LayerSpec = {
  name: 'weather',
  categories: ['weather'],
  defaultLimit: 100,
  maxLimit: 500,
  fetchLimit: 500,
  maxBboxSpanDeg: 180,
  area: 'filter',
  cacheSec: 120,
  pushEverySec: 600,
};

export const INFRASTRUCTURE: LayerSpec = {
  name: 'infrastructure',
  categories: ['infrastructure'],
  defaultLimit: 2000,
  maxLimit: 5000,
  fetchLimit: 5000,
  area: 'filter',
  cacheSec: 3600,
  pushEverySec: 3600,
};

export const OUTBREAKS: LayerSpec = {
  name: 'outbreaks',
  categories: ['outbreak'],
  defaultLimit: 50,
  maxLimit: 100,
  fetchLimit: 100,
  area: 'ignore',
  cacheSec: 600,
  pushEverySec: 900,
};

export const CYBER: LayerSpec = {
  name: 'cyber',
  categories: ['cyber'],
  defaultLimit: 100,
  maxLimit: 400,
  fetchLimit: 400,
  area: 'ignore',
  cacheSec: 600,
  pushEverySec: 900,
};

export const ECONOMY: LayerSpec = {
  name: 'economy',
  categories: ['economy'],
  defaultLimit: 50,
  maxLimit: 100,
  fetchLimit: 100,
  area: 'ignore',
  cacheSec: 3600,
  pushEverySec: 3600,
};

export const SATELLITES: LayerSpec = {
  name: 'satellites',
  categories: ['satellite'],
  defaultLimit: 100,
  maxLimit: 500,
  fetchLimit: 500,
  area: 'filter',
  filter: (records) => {
    // Prefer live WhereTheISS.at telemetry for ISS (NORAD 25544) when both WhereTheISS and CelesTrak answered.
    const hasLiveIss = records.some((r) => r.sourceId === 'wheretheiss' && r.meta.noradId === 25544);
    return hasLiveIss ? records.filter((r) => !(r.sourceId === 'celestrak' && r.meta.noradId === 25544)) : records;
  },
  sort: (a, b) =>
    (a.sourceId === 'wheretheiss' ? 0 : 1) - (b.sourceId === 'wheretheiss' ? 0 : 1) || a.title.localeCompare(b.title),
  cacheSec: 15,
  pushEverySec: 30,
};

export const LAUNCHES: LayerSpec = {
  name: 'launches',
  categories: ['launch'],
  defaultLimit: 50,
  maxLimit: 100,
  fetchLimit: 100,
  area: 'filter',
  sort: (a, b) => launchNetMs(a) - launchNetMs(b) || a.title.localeCompare(b.title),
  cacheSec: 300,
  pushEverySec: 900,
};

export const AIRQUALITY: LayerSpec = {
  name: 'airquality',
  categories: ['air_quality'],
  defaultLimit: 500,
  maxLimit: 2000,
  fetchLimit: 2000,
  requireBbox: true,
  maxBboxSpanDeg: 30,
  area: 'filter',
  fallbackOnEmpty: true,
  cacheSec: 120,
  pushEverySec: 300,
};

/** Every layer by route name. The SSE stream reads layers from here, too. */
export const LAYERS: Readonly<Record<string, LayerSpec>> = {
  cameras: CAMERAS,
  flights: FLIGHTS,
  vessels: VESSELS,
  news: NEWS,
  events: EVENTS,
  earthquakes: EARTHQUAKES,
  fires: FIRES,
  weather: WEATHER,
  airquality: AIRQUALITY,
  satellites: SATELLITES,
  launches: LAUNCHES,
  infrastructure: INFRASTRUCTURE,
  outbreaks: OUTBREAKS,
  cyber: CYBER,
  economy: ECONOMY,
};
