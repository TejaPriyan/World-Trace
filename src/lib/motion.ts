/**
 * Smooth visual interpolation between consecutive provider-reported positions for fast-updating live layers
 * (aircraft, ships, and space stations).
 *
 * Honesty guarantee:
 *   - Every rendered coordinate lies strictly on the segment [from -> to] between two real, confirmed observations
 *     already received from the server (`t` is clamped to `0..1`).
 *   - Nothing is ever extrapolated or dead-reckoned beyond the latest reported observation (`t = 1` rests motionless
 *     at `[toLon, toLat]` until a newer observation arrives).
 *   - Store records remain untouched: detail panels, timestamps, ages and exports always show exact provider values.
 */
import { clamp, haversineKm, wrapLon } from '../core/geo.ts';
import type { GeoCollection, GeoFeature, MarkerProps } from './features.ts';
import type { LayerId } from './ui-layers.ts';

/** Glide window in milliseconds for each animated layer (slightly shorter than its server refresh cadence). */
export const MOTION_DURATION_MS: Readonly<Partial<Record<LayerId, number>>> = {
  flights: 8500,
  vessels: 4500,
  satellites: 13_500,
};

/** Ignore sub-5 m jitter on parked aircraft or moored vessels, and never streak across >80 km / >250 km orbital jumps. */
export const MIN_GLIDE_KM = 0.005;
export const MAX_GLIDE_KM = 80;
export const MAX_ORBITAL_GLIDE_KM = 250;
/** Maximum number of recent confirmed provider positions kept per moving object for breadcrumb trails. */
export const MAX_TRAIL_POINTS = 8;

const maxGlideKmFor = (layer: LayerId): number => (layer === 'satellites' ? MAX_ORBITAL_GLIDE_KM : MAX_GLIDE_KM);

export interface TrailProps {
  id: string;
  color: string;
  opacity: number;
  width: number;
}

interface MotionTrack {
  fromLon: number;
  fromLat: number;
  toLon: number;
  toLat: number;
  fromRot: number;
  toRot: number;
  hasHeading: 0 | 1;
  startMs: number;
  durationMs: number;
  /** True once a frame has been emitted at `t >= 1` (`[toLon, toLat]`). */
  settled: boolean;
  color: string;
  baseOpacity: number;
  /** Chronological real provider-reported coordinates seen in this session (at most MAX_TRAIL_POINTS). */
  confirmed: [number, number][];
  /** Confirmed vertices traversed up to the start of the active glide segment. */
  settledPath: [number, number][];
}

export interface SampledPose {
  lon: number;
  lat: number;
  rotation: number;
  hasHeading: 0 | 1;
  done: boolean;
}

/** Shortest signed longitude step from `fromLon` to `toLon`, handling antimeridian crossings. */
export function shortestLonDelta(fromLon: number, toLon: number): number {
  let d = toLon - fromLon;
  if (d > 180) d -= 360;
  else if (d < -180) d += 360;
  return d;
}

/** Interpolate compass bearings (`0..360`) along the shortest arc (e.g. `350° -> 10°` passes through `0°`). */
export function interpolateAngleDeg(fromDeg: number, toDeg: number, t: number): number {
  const clamped = clamp(t, 0, 1);
  const delta = ((((toDeg - fromDeg) % 360) + 540) % 360) - 180;
  return (((fromDeg + delta * clamped) % 360) + 360) % 360;
}

function sampleTrack(track: MotionTrack, nowMs: number): SampledPose {
  if (track.durationMs <= 0 || nowMs >= track.startMs + track.durationMs) {
    return { lon: track.toLon, lat: track.toLat, rotation: track.toRot, hasHeading: track.hasHeading, done: true };
  }
  if (nowMs <= track.startMs) {
    return { lon: track.fromLon, lat: track.fromLat, rotation: track.fromRot, hasHeading: track.hasHeading, done: false };
  }
  const t = clamp((nowMs - track.startMs) / track.durationMs, 0, 1);
  return {
    lon: wrapLon(track.fromLon + shortestLonDelta(track.fromLon, track.toLon) * t),
    lat: track.fromLat + (track.toLat - track.fromLat) * t,
    rotation: track.hasHeading ? interpolateAngleDeg(track.fromRot, track.toRot, t) : 0,
    hasHeading: track.hasHeading,
    done: t >= 1,
  };
}

export interface MotionField {
  isAnimated(layer: LayerId): boolean;
  ingest(layer: LayerId, points: GeoCollection<MarkerProps>, nowMs: number, reduceMotion?: boolean): void;
  frameFor(layer: LayerId, nowMs: number): GeoCollection<MarkerProps> | null;
  trailFor(layer: LayerId, nowMs: number): GeoCollection<TrailProps> | null;
  historyOf(id: string): readonly [number, number][];
  positionOf(id: string, nowMs: number): [number, number] | null;
  unsettledLayers(): LayerId[];
  hasUnsettled(): boolean;
  clear(layer?: LayerId): void;
}

export function createMotionField(): MotionField {
  const byLayer = new Map<LayerId, { points: GeoCollection<MarkerProps>; tracks: Map<string, MotionTrack> }>();

  const isAnimated = (layer: LayerId): boolean => MOTION_DURATION_MS[layer] !== undefined;

  return {
    isAnimated,

    ingest(layer, points, nowMs, reduceMotion = false) {
      const durationMs = MOTION_DURATION_MS[layer];
      if (durationMs === undefined) return;
      if (points.features.length === 0) {
        byLayer.delete(layer);
        return;
      }
      const prevTracks = byLayer.get(layer)?.tracks;
      const nextTracks = new Map<string, MotionTrack>();

      for (const f of points.features) {
        if (f.geometry.type !== 'Point') continue;
        const id = f.properties.id;
        const toLon = f.geometry.coordinates[0];
        const toLat = f.geometry.coordinates[1];
        const toRot = f.properties.rotation;
        const hasHeading = f.properties.hasHeading;
        const color = f.properties.color;
        const baseOpacity = f.properties.opacity;
        const prev = prevTracks?.get(id);

        if (!prev) {
          const pt: [number, number] = [toLon, toLat];
          nextTracks.set(id, {
            fromLon: toLon,
            fromLat: toLat,
            toLon,
            toLat,
            fromRot: toRot,
            toRot,
            hasHeading,
            startMs: nowMs,
            durationMs: 0,
            settled: true,
            color,
            baseOpacity,
            confirmed: [pt],
            settledPath: [pt],
          });
          continue;
        }

        const targetShiftKm = haversineKm(prev.toLat, prev.toLon, toLat, toLon);
        if (targetShiftKm < MIN_GLIDE_KM) {
          if (reduceMotion) {
            nextTracks.set(id, {
              fromLon: prev.toLon,
              fromLat: prev.toLat,
              toLon: prev.toLon,
              toLat: prev.toLat,
              fromRot: toRot,
              toRot,
              hasHeading,
              startMs: nowMs,
              durationMs: 0,
              settled: true,
              color,
              baseOpacity,
              confirmed: prev.confirmed,
              settledPath: prev.confirmed,
            });
            continue;
          }
          // Same target position as before (e.g. sub-5 m jitter or an SSE delta updating a sibling): keep any in-flight glide running.
          const stillMoving = prev.durationMs > 0 && nowMs < prev.startMs + prev.durationMs;
          nextTracks.set(id, {
            ...prev,
            toRot,
            hasHeading,
            color,
            baseOpacity,
            settled: stillMoving ? false : true,
            settledPath: stillMoving ? prev.settledPath : prev.confirmed,
          });
          continue;
        }

        const cur = sampleTrack(prev, nowMs);
        const distKm = haversineKm(cur.lat, cur.lon, toLat, toLon);
        if (distKm > maxGlideKmFor(layer)) {
          const pt: [number, number] = [toLon, toLat];
          nextTracks.set(id, {
            fromLon: toLon,
            fromLat: toLat,
            toLon,
            toLat,
            fromRot: toRot,
            toRot,
            hasHeading,
            startMs: nowMs,
            durationMs: 0,
            settled: true,
            color,
            baseOpacity,
            confirmed: [pt],
            settledPath: [pt],
          });
          continue;
        }

        const nextConfirmed = [...prev.confirmed, [toLon, toLat] as [number, number]].slice(-MAX_TRAIL_POINTS);

        if (reduceMotion || distKm < MIN_GLIDE_KM) {
          nextTracks.set(id, {
            fromLon: toLon,
            fromLat: toLat,
            toLon,
            toLat,
            fromRot: toRot,
            toRot,
            hasHeading,
            startMs: nowMs,
            durationMs: 0,
            settled: true,
            color,
            baseOpacity,
            confirmed: nextConfirmed,
            settledPath: nextConfirmed,
          });
          continue;
        }

        const nextSettled = cur.done
          ? prev.confirmed.slice(-(MAX_TRAIL_POINTS - 1))
          : [...prev.settledPath, [cur.lon, cur.lat] as [number, number]].slice(-(MAX_TRAIL_POINTS - 1));

        nextTracks.set(id, {
          fromLon: cur.lon,
          fromLat: cur.lat,
          toLon,
          toLat,
          fromRot: prev.hasHeading && hasHeading ? cur.rotation : toRot,
          toRot,
          hasHeading,
          startMs: nowMs,
          durationMs,
          settled: false,
          color,
          baseOpacity,
          confirmed: nextConfirmed,
          settledPath: nextSettled,
        });
      }

      byLayer.set(layer, { points, tracks: nextTracks });
    },

    frameFor(layer, nowMs) {
      const entry = byLayer.get(layer);
      if (!entry) return null;
      const features: GeoFeature<MarkerProps>[] = entry.points.features.map((f) => {
        if (f.geometry.type !== 'Point') return f;
        const track = entry.tracks.get(f.properties.id);
        if (!track) return f;
        const pose = sampleTrack(track, nowMs);
        if (pose.done) track.settled = true;
        const coords: [number, number] | [number, number, number] =
          f.geometry.coordinates.length === 3 ? [pose.lon, pose.lat, f.geometry.coordinates[2]] : [pose.lon, pose.lat];
        return {
          ...f,
          geometry: { type: 'Point', coordinates: coords },
          properties: pose.rotation === f.properties.rotation ? f.properties : { ...f.properties, rotation: pose.rotation },
        };
      });
      return { type: 'FeatureCollection', features };
    },

    trailFor(layer, nowMs) {
      const entry = byLayer.get(layer);
      if (!entry) return null;
      const features: GeoFeature<TrailProps>[] = [];
      for (const f of entry.points.features) {
        if (f.geometry.type !== 'Point') continue;
        const track = entry.tracks.get(f.properties.id);
        if (!track || track.confirmed.length < 2) continue;
        const pose = sampleTrack(track, nowMs);
        const pts: [number, number][] = [...track.settledPath];
        const tip: [number, number] = pose.done ? [track.toLon, track.toLat] : [pose.lon, pose.lat];
        const last = pts[pts.length - 1];
        if (!last || Math.abs(last[0] - tip[0]) >= 1e-6 || Math.abs(last[1] - tip[1]) >= 1e-6) {
          pts.push(tip);
        }
        if (pts.length < 2) continue;
        const segCount = pts.length - 1;
        for (let i = 0; i < segCount; i++) {
          const a = pts[i]!;
          const b = pts[i + 1]!;
          if (Math.abs(a[0] - b[0]) < 1e-7 && Math.abs(a[1] - b[1]) < 1e-7) continue;
          const bLon = a[0] + shortestLonDelta(a[0], b[0]);
          const progress = (i + 1) / segCount;
          features.push({
            type: 'Feature',
            id: `${f.properties.id}#${i}`,
            geometry: { type: 'LineString', coordinates: [a, [bLon, b[1]]] },
            properties: {
              id: f.properties.id,
              color: track.color,
              opacity: Number((track.baseOpacity * (0.09 + 0.41 * progress)).toFixed(3)),
              width: Number((0.7 + 1.5 * progress).toFixed(2)),
            },
          });
        }
      }
      return { type: 'FeatureCollection', features };
    },

    historyOf(id) {
      for (const entry of byLayer.values()) {
        const track = entry.tracks.get(id);
        if (track) return track.confirmed;
      }
      return [];
    },

    positionOf(id, nowMs) {
      for (const entry of byLayer.values()) {
        const track = entry.tracks.get(id);
        if (track) {
          const pose = sampleTrack(track, nowMs);
          return [pose.lon, pose.lat];
        }
      }
      return null;
    },

    unsettledLayers() {
      const out: LayerId[] = [];
      for (const [layer, entry] of byLayer) {
        for (const t of entry.tracks.values()) {
          if (!t.settled) {
            out.push(layer);
            break;
          }
        }
      }
      return out;
    },

    hasUnsettled() {
      for (const entry of byLayer.values()) {
        for (const t of entry.tracks.values()) {
          if (!t.settled) return true;
        }
      }
      return false;
    },

    clear(layer) {
      if (layer !== undefined) byLayer.delete(layer);
      else byLayer.clear();
    },
  };
}
