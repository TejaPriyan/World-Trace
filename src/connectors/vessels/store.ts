import type { BBox } from '../../core/types.ts';
import { bboxContains } from '../../core/geo.ts';

export interface VesselPosition {
  lat: number;
  lon: number;
  sogKnots: number | null;
  cogDeg: number | null;
  headingDeg: number | null;
  navStatus: number | null;
  rateOfTurn: number | null;
  /** When the position was observed, from the AIS message time when it carried one. */
  observedAtMs: number;
  observedAtBasis: 'message' | 'receipt';
  receivedAtMs: number;
  messageType: string;
}

export interface VesselStatic {
  name: string | null;
  callSign: string | null;
  imo: string | null;
  shipType: number | null;
  lengthM: number | null;
  beamM: number | null;
  draughtM: number | null;
  destination: string | null;
  etaText: string | null;
  updatedAtMs: number;
}

export interface VesselState {
  mmsi: string;
  position: VesselPosition | null;
  static: VesselStatic | null;
  lastSeenMs: number;
}

export interface VesselStoreOptions {
  /** Oldest the newest report of a vessel may be before it is dropped. Default 2 hours. */
  maxAgeMs?: number;
  /** Hard cap on tracked vessels; the least recently updated are evicted first. Default 60,000. */
  maxVessels?: number;
}

/**
 * In-memory "latest known state per vessel". Bounded in size and age, and monotonic: an older position never
 * replaces a newer one, so out-of-order messages cannot move a vessel backwards.
 */
export class VesselStore {
  private readonly map = new Map<string, VesselState>();
  readonly maxAgeMs: number;
  readonly maxVessels: number;
  evictions = 0;

  constructor(opts: VesselStoreOptions = {}) {
    this.maxAgeMs = opts.maxAgeMs ?? 2 * 3_600_000;
    this.maxVessels = opts.maxVessels ?? 60_000;
  }

  get size(): number {
    return this.map.size;
  }

  get(mmsi: string): VesselState | undefined {
    return this.map.get(mmsi);
  }

  private touch(mmsi: string, nowMs: number): VesselState {
    const existing = this.map.get(mmsi);
    const state: VesselState = existing ?? { mmsi, position: null, static: null, lastSeenMs: nowMs };
    state.lastSeenMs = nowMs;
    // Re-insert so Map iteration order is least-recently-updated first.
    this.map.delete(mmsi);
    this.map.set(mmsi, state);
    while (this.map.size > this.maxVessels) {
      const oldest = this.map.keys().next();
      if (oldest.done) break;
      this.map.delete(oldest.value);
      this.evictions++;
    }
    return state;
  }

  upsertPosition(mmsi: string, pos: VesselPosition): boolean {
    const existing = this.map.get(mmsi);
    if (existing?.position && existing.position.observedAtMs > pos.observedAtMs) return false;
    this.touch(mmsi, pos.receivedAtMs).position = pos;
    return true;
  }

  upsertStatic(mmsi: string, patch: Partial<Omit<VesselStatic, 'updatedAtMs'>>, nowMs: number): void {
    const s = this.touch(mmsi, nowMs);
    const base: VesselStatic = s.static ?? {
      name: null,
      callSign: null,
      imo: null,
      shipType: null,
      lengthM: null,
      beamM: null,
      draughtM: null,
      destination: null,
      etaText: null,
      updatedAtMs: nowMs,
    };
    // A static message that omits a field must not erase what an earlier one said.
    for (const [k, v] of Object.entries(patch)) {
      if (v !== null && v !== undefined) (base as unknown as Record<string, unknown>)[k] = v;
    }
    base.updatedAtMs = nowMs;
    s.static = base;
  }

  /** Remove vessels whose newest report is older than maxAgeMs. */
  prune(nowMs: number): number {
    let removed = 0;
    for (const [mmsi, s] of this.map) {
      if (nowMs - s.lastSeenMs > this.maxAgeMs) {
        this.map.delete(mmsi);
        removed++;
      }
    }
    return removed;
  }

  /** Vessels with a known position inside `bbox` (null = anywhere), newest first, at most `limit`. */
  query(bbox: BBox | null, nowMs: number, limit: number): { vessels: VesselState[]; totalInArea: number } {
    const hits: VesselState[] = [];
    for (const s of this.map.values()) {
      const p = s.position;
      if (!p || nowMs - p.observedAtMs > this.maxAgeMs) continue;
      if (bbox && !bboxContains(bbox, p.lon, p.lat)) continue;
      hits.push(s);
    }
    hits.sort((a, b) => (b.position?.observedAtMs ?? 0) - (a.position?.observedAtMs ?? 0));
    return { vessels: hits.slice(0, limit), totalInArea: hits.length };
  }
}
