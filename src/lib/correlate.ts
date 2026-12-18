/**
 * Event correlation: records from different layers that sit near each other in place and time. That is all it
 * says. It never claims that one event caused or explains another, and its note says so every time.
 */
import type { DataCategory, WtRecord } from '../core/types.ts';
import { haversineKm } from '../core/geo.ts';
import { recordPosition } from './features.ts';
import { recordTimeMs } from './timeline.ts';

export const CORRELATION_NOTE =
  'These records are near each other in place and time. That is all this shows: it does not mean one caused or explains another.';

export const CORRELATION_CATEGORIES: readonly DataCategory[] = ['earthquake', 'natural_event', 'warning', 'fire'];

export interface CorrelateOptions {
  radiusKm?: number;
  windowHours?: number;
  /** Members listed per cluster; `total` still counts all of them. */
  maxMembers?: number;
  categories?: readonly DataCategory[];
  /** Candidates considered at most (the most recent are kept). */
  maxCandidates?: number;
  maxClusters?: number;
}

export interface Correlation {
  id: string;
  centre: { lon: number; lat: number };
  categories: DataCategory[];
  members: WtRecord[];
  total: number;
  radiusKm: number;
  windowHours: number;
  /** Hours between the oldest and the newest member. */
  spanHours: number;
  note: string;
}

interface Candidate {
  rec: WtRecord;
  lon: number;
  lat: number;
  t: number;
}

/** Fire detections come by the thousand. Keep the strongest one per cell of about 5 km so one big fire does not drown the rest. */
function thinFires(list: Candidate[]): Candidate[] {
  const cells = new Map<string, Candidate>();
  const rest: Candidate[] = [];
  for (const c of list) {
    if (c.rec.category !== 'fire') {
      rest.push(c);
      continue;
    }
    const k = `${Math.round(c.lat / 0.05)}:${Math.round(c.lon / 0.05)}`;
    const held = cells.get(k);
    const frp = (r: WtRecord): number => ((r.meta as { frpMw?: unknown }).frpMw as number | undefined) ?? 0;
    if (!held || frp(c.rec) > frp(held.rec)) cells.set(k, c);
  }
  return [...rest, ...cells.values()];
}

export function correlate(records: readonly WtRecord[], opts: CorrelateOptions = {}): Correlation[] {
  const radiusKm = opts.radiusKm ?? 50;
  const windowHours = opts.windowHours ?? 24;
  const maxMembers = opts.maxMembers ?? 8;
  const cats = opts.categories ?? CORRELATION_CATEGORIES;
  const windowMs = windowHours * 3_600_000;
  const latDeg = radiusKm / 111;

  let cands: Candidate[] = [];
  for (const rec of records) {
    if (!cats.includes(rec.category)) continue;
    const pos = recordPosition(rec);
    const t = recordTimeMs(rec);
    if (!pos || t === null) continue;
    cands.push({ rec, lon: pos[0], lat: pos[1], t });
  }
  cands = thinFires(cands)
    .sort((a, b) => b.t - a.t)
    .slice(0, opts.maxCandidates ?? 2000);

  const parent = cands.map((_, i) => i);
  const find = (i: number): number => {
    let r = i;
    while ((parent[r] ?? r) !== r) r = parent[r] ?? r;
    let j = i;
    while ((parent[j] ?? j) !== r) {
      const next = parent[j] ?? j;
      parent[j] = r;
      j = next;
    }
    return r;
  };
  for (let i = 0; i < cands.length; i++) {
    const a = cands[i];
    if (!a) continue;
    for (let j = i + 1; j < cands.length; j++) {
      const b = cands[j];
      if (!b) continue;
      if (a.t - b.t > windowMs) break; // sorted newest first: every later candidate is older still
      if (Math.abs(a.lat - b.lat) > latDeg) continue;
      if (haversineKm(a.lat, a.lon, b.lat, b.lon) > radiusKm) continue;
      const ra = find(i);
      const rb = find(j);
      if (ra !== rb) parent[rb] = ra;
    }
  }

  const groups = new Map<number, Candidate[]>();
  cands.forEach((c, i) => {
    const r = find(i);
    const g = groups.get(r);
    if (g) g.push(c);
    else groups.set(r, [c]);
  });

  const out: Correlation[] = [];
  for (const g of groups.values()) {
    const categories = [...new Set(g.map((c) => c.rec.category))];
    if (categories.length < 2) continue; // several records of one kind is a cluster, not a correlation
    g.sort((a, b) => b.t - a.t);
    const counts = new Map<DataCategory, number>();
    for (const c of g) counts.set(c.rec.category, (counts.get(c.rec.category) ?? 0) + 1);
    categories.sort((a, b) => (counts.get(b) ?? 0) - (counts.get(a) ?? 0) || a.localeCompare(b));
    // Members: the newest of each category first, so every kind is represented, then the rest by recency.
    const picked: Candidate[] = [];
    for (const cat of categories) {
      const first = g.find((c) => c.rec.category === cat);
      if (first) picked.push(first);
    }
    for (const c of g) if (picked.length < maxMembers && !picked.includes(c)) picked.push(c);
    picked.sort((a, b) => b.t - a.t);
    const lat = g.reduce((s, c) => s + c.lat, 0) / g.length;
    const lon = g.reduce((s, c) => s + c.lon, 0) / g.length; // a plain mean: clusters are small, and the centre is only a place to fly to
    out.push({
      id: `corr:${g[0]?.rec.id ?? ''}`,
      centre: { lon, lat },
      categories,
      members: picked.slice(0, maxMembers).map((c) => c.rec),
      total: g.length,
      radiusKm,
      windowHours,
      spanHours: ((g[0]?.t ?? 0) - (g[g.length - 1]?.t ?? 0)) / 3_600_000,
      note: CORRELATION_NOTE,
    });
  }
  out.sort((a, b) => b.categories.length - a.categories.length || b.total - a.total || (recordTimeMs(b.members[0] as WtRecord) ?? 0) - (recordTimeMs(a.members[0] as WtRecord) ?? 0));
  return out.slice(0, opts.maxClusters ?? 20);
}

export interface NearbyHit {
  rec: WtRecord;
  distanceKm: number;
}

/** Records within `radiusKm` of a record, nearest first. Distance only: no claim about why they are near. */
export function nearby(target: WtRecord, records: readonly WtRecord[], opts: { radiusKm?: number; limit?: number } = {}): NearbyHit[] {
  const here = recordPosition(target);
  if (!here) return [];
  const radiusKm = opts.radiusKm ?? 50;
  const hits: NearbyHit[] = [];
  for (const rec of records) {
    if (rec.id === target.id) continue;
    const pos = recordPosition(rec);
    if (!pos) continue;
    const d = haversineKm(here[1], here[0], pos[1], pos[0]);
    if (d <= radiusKm) hits.push({ rec, distanceKm: d });
  }
  hits.sort((a, b) => a.distanceKm - b.distanceKm);
  return hits.slice(0, opts.limit ?? 30);
}
