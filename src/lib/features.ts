/**
 * Records into the GeoJSON the map draws. Colour, size and opacity here are all derived from what the record says
 * (its media type, magnitude, severity, freshness); nothing is decorative and nothing is invented. A record without a
 * position produces no feature: it is never placed at 0,0 or at a country centroid.
 */
import type {
  AirQualityMeta,
  AircraftMeta,
  CameraMeta,
  EarthquakeMeta,
  FireMeta,
  LaunchMeta,
  SatelliteMeta,
  VesselMeta,
  WarningMeta,
  WeatherMeta,
} from '../core/meta.ts';
import type { DataCategory, Geometry, WtRecord } from '../core/types.ts';
import { geometryCenter } from '../core/geo.ts';
import { formatTemp } from './format.ts';
import type { Units } from './format.ts';
import { PALETTE } from './theme.ts';
import { FRESHNESS_INFO, TRUST_INFO } from './trust.ts';
import type { LayerId } from './ui-layers.ts';

/** The smallest GeoJSON the map needs. (Kept local so no @types/geojson is required.) */
export interface GeoFeature<P> {
  type: 'Feature';
  id?: string;
  geometry: Geometry;
  properties: P;
}
export interface GeoCollection<P> {
  type: 'FeatureCollection';
  features: GeoFeature<P>[];
}

export interface MarkerProps {
  id: string;
  layer: LayerId;
  category: DataCategory;
  color: string;
  opacity: number;
  /** Circle radius in px for circle layers. */
  radius: number;
  /** Degrees clockwise from north, for symbol layers. 0 when the record gives no heading. */
  rotation: number;
  hasHeading: 0 | 1;
  /** Cameras only: 1 when the media type is live video or a YouTube live broadcast. Summed by clusters. */
  isLive: 0 | 1;
  mediaType: string;
  /** Short text shown beside the marker when zoomed in. */
  label: string;
  trust: string;
  freshness: string;
}

type Meta<T> = Partial<T>;
const num = (n: unknown): number | null => (typeof n === 'number' && Number.isFinite(n) ? n : null);
const metaOf = <T>(rec: WtRecord): Meta<T> => rec.meta as Meta<T>;

export const EMERGENCY_SQUAWKS: readonly string[] = ['7500', '7600', '7700'];

/** True for an emergency squawk, or for an emergency flag the provider set (anything but "none"). */
export function isEmergency(m: Meta<AircraftMeta>): boolean {
  if (m.squawk && EMERGENCY_SQUAWKS.includes(m.squawk)) return true;
  return typeof m.emergency === 'string' && m.emergency !== '' && m.emergency.toLowerCase() !== 'none';
}

export function markerColor(rec: WtRecord): string {
  switch (rec.category) {
    case 'camera': {
      const t = metaOf<CameraMeta>(rec).mediaType;
      if (t === 'live_video' || t === 'youtube_live') return PALETTE.observed;
      if (t === 'snapshot') return PALETTE.reported;
      if (t === 'timelapse' || t === 'external_viewer') return PALETTE.news;
      return PALETTE.unverified;
    }
    case 'aircraft': {
      const m = metaOf<AircraftMeta>(rec);
      if (isEmergency(m)) return PALETTE.danger;
      return m.onGround === true ? PALETTE.news : PALETTE.observed;
    }
    case 'earthquake': {
      const m = metaOf<EarthquakeMeta>(rec);
      const mag = num(m.mag);
      if ((mag !== null && mag >= 6) || m.alert === 'red' || m.alert === 'orange') return PALETTE.danger;
      if (mag !== null && mag >= 4.5) return PALETTE.detected;
      if (mag !== null && mag >= 2.5) return PALETTE.caution;
      return PALETTE.news;
    }
    case 'warning': {
      const m = metaOf<WarningMeta & { alertLevel: string | null }>(rec);
      const sev = (m.severity ?? '').toLowerCase();
      const level = (m.alertLevel ?? '').toLowerCase();
      if (sev === 'severe' || sev === 'extreme' || level === 'red' || level === 'orange') return PALETTE.danger;
      if (sev === 'moderate') return PALETTE.caution;
      return PALETTE.reported;
    }
    case 'fire':
      return PALETTE.detected;
    case 'weather':
      return PALETTE.estimated;
    case 'satellite':
      return rec.trust === 'calculated' ? PALETTE.calculated : PALETTE.reported;
    case 'launch': {
      const m = metaOf<LaunchMeta>(rec);
      const abbrev = (m.statusAbbrev ?? '').toUpperCase();
      if (abbrev === 'HOLD' || abbrev === 'SCRUB' || abbrev === 'FAILURE') return PALETTE.danger;
      if (abbrev === 'TBC' || abbrev === 'TBD') return PALETTE.caution;
      if (abbrev === 'GO' || abbrev === 'IN FLIGHT' || abbrev === 'SUCCESS') return PALETTE.observed;
      return PALETTE.reported;
    }
    case 'air_quality': {
      const m = metaOf<AirQualityMeta>(rec);
      if (rec.trust === 'estimated' || m.measurementKind === 'model') return PALETTE.estimated;
      const pm25 = num(m.pm25);
      if (pm25 !== null) {
        if (pm25 >= 55) return PALETTE.danger;
        if (pm25 >= 25) return PALETTE.detected;
        if (pm25 >= 12) return PALETTE.caution;
      }
      return PALETTE.observed;
    }
    default:
      return TRUST_INFO[rec.trust].color;
  }
}

export function markerRadius(rec: WtRecord): number {
  switch (rec.category) {
    case 'earthquake': {
      const mag = num(metaOf<EarthquakeMeta>(rec).mag);
      return mag === null ? 4 : Math.min(20, Math.max(3, 2.5 + mag * 1.9));
    }
    case 'fire': {
      const frp = num(metaOf<FireMeta>(rec).frpMw);
      return frp === null ? 3 : Math.min(7, 3 + Math.log10(1 + frp));
    }
    case 'air_quality': {
      const pm25 = num(metaOf<AirQualityMeta>(rec).pm25);
      return pm25 === null ? 4.5 : Math.min(9, Math.max(4, 3.8 + Math.log10(1 + pm25) * 2.1));
    }
    case 'infrastructure': {
      const type = (rec.meta as { type?: unknown }).type;
      return type === 'large_airport' ? 6 : type === 'medium_airport' ? 4.5 : 3.5;
    }
    case 'camera':
      return 4.5;
    default:
      return 5;
  }
}

/** Heading in degrees, or null when the record does not give one. */
export function markerHeading(rec: WtRecord): number | null {
  if (rec.category === 'aircraft') return num(metaOf<AircraftMeta>(rec).trackDeg);
  if (rec.category === 'vessel') {
    const m = metaOf<VesselMeta>(rec);
    const h = num(m.headingDeg);
    if (h !== null && h >= 0 && h < 360) return h; // AIS uses 511 for "not available"
    return num(m.cogDeg);
  }
  return null;
}

export function markerLabel(rec: WtRecord, units: Units = 'metric'): string {
  switch (rec.category) {
    case 'weather': {
      const t = num(metaOf<WeatherMeta>(rec).temperatureC);
      return t === null ? '' : formatTemp(t, units);
    }
    case 'aircraft': {
      const m = metaOf<AircraftMeta>(rec);
      return m.callsign || m.registration || (m.icao24 ?? '');
    }
    case 'vessel':
      return metaOf<VesselMeta>(rec).name ?? '';
    case 'earthquake': {
      const mag = num(metaOf<EarthquakeMeta>(rec).mag);
      return mag === null ? '' : `M${mag.toFixed(1)}`;
    }
    case 'infrastructure':
      return String((rec.meta as { iataCode?: unknown; ident?: unknown }).iataCode ?? (rec.meta as { ident?: unknown }).ident ?? '');
    case 'satellite': {
      const m = metaOf<SatelliteMeta>(rec);
      const name = m.objectName || rec.title;
      return name || (num(m.noradId) !== null ? `NORAD ${m.noradId}` : '');
    }
    case 'launch': {
      const m = metaOf<LaunchMeta>(rec);
      return m.missionName || m.rocketName || rec.title;
    }
    case 'air_quality': {
      const m = metaOf<AirQualityMeta>(rec);
      const pm25 = num(m.pm25);
      if (pm25 !== null) return `PM2.5 ${Math.round(pm25)}`;
      const eaqi = num(m.europeanAqi);
      if (eaqi !== null) return `AQI ${Math.round(eaqi)}`;
      const usaqi = num(m.usAqi);
      if (usaqi !== null) return `AQI ${Math.round(usaqi)}`;
      return '';
    }
    case 'camera':
      return rec.title;
    default:
      return '';
  }
}

export function markerProps(rec: WtRecord, layer: LayerId, units: Units = 'metric'): MarkerProps {
  const heading = markerHeading(rec);
  const mediaType = rec.category === 'camera' ? String(metaOf<CameraMeta>(rec).mediaType ?? '') : '';
  return {
    id: rec.id,
    layer,
    category: rec.category,
    color: markerColor(rec),
    opacity: FRESHNESS_INFO[rec.freshness].opacity,
    radius: markerRadius(rec),
    rotation: heading ?? 0,
    hasHeading: heading === null ? 0 : 1,
    isLive: mediaType === 'live_video' || mediaType === 'youtube_live' ? 1 : 0,
    mediaType,
    label: markerLabel(rec, units),
    trust: rec.trust,
    freshness: rec.freshness,
  };
}

function pointFor(geometry: Geometry): Geometry | null {
  if (geometry.type === 'Point') return { type: 'Point', coordinates: [geometry.coordinates[0], geometry.coordinates[1]] };
  const c = geometryCenter(geometry);
  return c ? { type: 'Point', coordinates: [c.lon, c.lat] } : null;
}

export interface MapCollections {
  /** One point per record: the position of a point record, or the centre of a shape. */
  points: GeoCollection<MarkerProps>;
  /** The outline of records whose geometry is a line or an area. */
  shapes: GeoCollection<MarkerProps>;
}

export function toCollections(records: readonly WtRecord[], layer: LayerId, units: Units = 'metric'): MapCollections {
  const points: GeoFeature<MarkerProps>[] = [];
  const shapes: GeoFeature<MarkerProps>[] = [];
  for (const rec of records) {
    if (!rec.geometry) continue;
    const point = pointFor(rec.geometry);
    if (!point) continue;
    const properties = markerProps(rec, layer, units);
    points.push({ type: 'Feature', id: rec.id, geometry: point, properties });
    if (rec.geometry.type !== 'Point' && rec.geometry.type !== 'MultiPoint') {
      shapes.push({ type: 'Feature', id: rec.id, geometry: rec.geometry, properties });
    }
  }
  return { points: { type: 'FeatureCollection', features: points }, shapes: { type: 'FeatureCollection', features: shapes } };
}

export function emptyCollection<P>(): GeoCollection<P> {
  return { type: 'FeatureCollection', features: [] };
}

/** The point a record sits at, as [lon, lat], or null. */
export function recordPosition(rec: WtRecord): [number, number] | null {
  if (!rec.geometry) return null;
  const p = pointFor(rec.geometry);
  return p && p.type === 'Point' ? [p.coordinates[0], p.coordinates[1]] : null;
}
