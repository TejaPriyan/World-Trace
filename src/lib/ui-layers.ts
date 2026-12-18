/**
 * The layers a person can switch on, and how the left rail groups them. One table, so the rail, the legend, the
 * status bar and the loader cannot drift apart. Each layer name is also the `/api/<name>` route and the name the live
 * stream uses; `tests/lib/ui-layers.test.ts` checks the limits here against the server's own layer specs.
 */
import type { DataCategory } from '../core/types.ts';
import { PALETTE } from './theme.ts';

export const LAYER_IDS = [
  'cameras',
  'flights',
  'vessels',
  'news',
  'events',
  'earthquakes',
  'fires',
  'weather',
  'airquality',
  'satellites',
  'launches',
  'infrastructure',
  'outbreaks',
  'cyber',
  'economy',
] as const;
export type LayerId = (typeof LAYER_IDS)[number];

export const RAIL_GROUP_IDS = [
  'cameras',
  'aircraft',
  'ships',
  'news',
  'disasters',
  'weather',
  'space',
  'infrastructure',
  'cyber',
  'economy',
  'saved',
] as const;
export type RailGroupId = (typeof RAIL_GROUP_IDS)[number];

/**
 * live       what is shown is the latest state. A browser cannot rewind it, so the timeline leaves it alone.
 * events     records that carry their own time (earthquakes, fires, headlines). The timeline can filter these.
 * reference  slow-changing reference data.
 */
export type TimeKind = 'live' | 'events' | 'reference';

export interface LegendEntry {
  color: string;
  label: string;
}

export interface UiLayer {
  id: LayerId;
  label: string;
  group: RailGroupId;
  /** One sentence for the rail tooltip: what this layer is, and what it is not. */
  blurb: string;
  categories: readonly DataCategory[];
  /** False for layers whose records have no position (they are listed in the panel instead). */
  showsOnMap: boolean;
  cluster: boolean;
  /** The server refuses these layers without a map area. */
  needsArea: boolean;
  /** The browser sends the map area with each request (a superset of `needsArea`). Other layers are read for the whole world. */
  usesArea: boolean;
  /** Fast-changing layers that are read over the live stream when it is available. The rest are polled. */
  streamable: boolean;
  /** Below this zoom the browser does not ask (the answer would be too large to be useful). */
  minZoom: number | null;
  /** The widest area (degrees) the server will answer for; null when there is no limit. */
  maxSpanDeg: number | null;
  /** Seconds between re-reads when the live stream is not in use. Mirrors the server's own push interval. */
  pollSec: number;
  defaultOn: boolean;
  timeKind: TimeKind;
  /** Lucide icon name; resolved in `src/components/icons.ts`. */
  icon: string;
  swatch: string;
  legend: readonly LegendEntry[];
}

export const UI_LAYERS: readonly UiLayer[] = [
  {
    id: 'cameras',
    label: 'Cameras',
    group: 'cameras',
    blurb: 'Public cameras from the operators that publish them. A still image is labelled as a snapshot, never as live video.',
    categories: ['camera'],
    showsOnMap: true,
    cluster: true,
    needsArea: false,
    usesArea: true,
    streamable: false,
    minZoom: null,
    maxSpanDeg: null,
    pollSec: 120,
    defaultOn: true,
    timeKind: 'live',
    icon: 'Video',
    swatch: PALETTE.observed,
    legend: [
      { color: PALETTE.observed, label: 'Live video or YouTube live' },
      { color: PALETTE.reported, label: 'Still image (snapshot)' },
      { color: PALETTE.news, label: 'Time-lapse or a link to the provider' },
      { color: PALETTE.unverified, label: 'Unverified or unavailable' },
    ],
  },
  {
    id: 'flights',
    label: 'Aircraft',
    group: 'aircraft',
    blurb: 'Aircraft heard by ADS-B receivers. Aircraft without a transponder, or hidden by the provider, do not appear.',
    categories: ['aircraft'],
    showsOnMap: true,
    cluster: false,
    needsArea: true,
    usesArea: true,
    streamable: true,
    minZoom: null,
    maxSpanDeg: 100,
    pollSec: 10,
    defaultOn: false,
    timeKind: 'live',
    icon: 'Plane',
    swatch: PALETTE.observed,
    legend: [
      { color: PALETTE.observed, label: 'Airborne' },
      { color: PALETTE.news, label: 'On the ground' },
      { color: PALETTE.danger, label: 'Emergency code or flag' },
    ],
  },
  {
    id: 'vessels',
    label: 'Ships',
    group: 'ships',
    blurb: 'Vessels reporting over AIS (AISstream where configured, plus Digitraffic marine AIS in the Baltic Sea). Coverage is uneven, and positions are self-reported.',
    categories: ['vessel'],
    showsOnMap: true,
    cluster: false,
    needsArea: true,
    usesArea: true,
    streamable: true,
    minZoom: null,
    maxSpanDeg: 40,
    pollSec: 5,
    defaultOn: false,
    timeKind: 'live',
    icon: 'Ship',
    swatch: PALETTE.observed,
    legend: [{ color: PALETTE.observed, label: 'AIS position report' }],
  },
  {
    id: 'news',
    label: 'News',
    group: 'news',
    blurb: 'Headlines from GDELT (with UN News RSS and Spaceflight News backups). They are reports, not confirmed facts, and they have no map position.',
    categories: ['news'],
    showsOnMap: false,
    cluster: false,
    needsArea: false,
    usesArea: false,
    streamable: false,
    minZoom: null,
    maxSpanDeg: null,
    pollSec: 300,
    defaultOn: false,
    timeKind: 'events',
    icon: 'Newspaper',
    swatch: PALETTE.news,
    legend: [],
  },
  {
    id: 'events',
    label: 'Hazard events and warnings',
    group: 'disasters',
    blurb: 'NASA EONET natural events, GDACS disaster alerts, NWS weather warnings and NOAA SWPC space weather alerts. Warnings without a map shape are listed, not placed.',
    categories: ['natural_event', 'warning'],
    showsOnMap: true,
    cluster: false,
    needsArea: false,
    usesArea: false,
    streamable: true,
    minZoom: null,
    maxSpanDeg: null,
    pollSec: 120,
    defaultOn: true,
    timeKind: 'events',
    icon: 'TriangleAlert',
    swatch: PALETTE.reported,
    legend: [
      { color: PALETTE.reported, label: 'Reported by NASA or a weather service' },
      { color: PALETTE.caution, label: 'Moderate warning' },
      { color: PALETTE.danger, label: 'Severe or extreme warning' },
    ],
  },
  {
    id: 'earthquakes',
    label: 'Earthquakes',
    group: 'disasters',
    blurb: 'Earthquakes from the USGS catalogue (with EMSC SeismicPortal backup). Size shows magnitude. Recent events may be revised.',
    categories: ['earthquake'],
    showsOnMap: true,
    cluster: false,
    needsArea: false,
    usesArea: false,
    streamable: true,
    minZoom: null,
    maxSpanDeg: null,
    pollSec: 60,
    defaultOn: true,
    timeKind: 'events',
    icon: 'Activity',
    swatch: PALETTE.danger,
    legend: [
      { color: PALETTE.danger, label: 'Magnitude 6 or more, or a red or orange PAGER level' },
      { color: PALETTE.detected, label: 'Magnitude 4.5 to 6' },
      { color: PALETTE.caution, label: 'Magnitude 2.5 to 4.5' },
      { color: PALETTE.news, label: 'Smaller or unrated' },
    ],
  },
  {
    id: 'fires',
    label: 'Satellite fire detections',
    group: 'disasters',
    blurb: 'Heat detected from orbit by NASA FIRMS. A detection is not a confirmed fire.',
    categories: ['fire'],
    showsOnMap: true,
    cluster: true,
    needsArea: true,
    usesArea: true,
    streamable: true,
    minZoom: null,
    maxSpanDeg: 120,
    pollSec: 300,
    defaultOn: false,
    timeKind: 'events',
    icon: 'Flame',
    swatch: PALETTE.detected,
    legend: [{ color: PALETTE.detected, label: 'Thermal anomaly seen by a satellite' }],
  },
  {
    id: 'outbreaks',
    label: 'Disease outbreak reports',
    group: 'disasters',
    blurb: 'WHO Disease Outbreak News. The reports name countries in their text and carry no coordinates.',
    categories: ['outbreak'],
    showsOnMap: false,
    cluster: false,
    needsArea: false,
    usesArea: false,
    streamable: false,
    minZoom: null,
    maxSpanDeg: null,
    pollSec: 900,
    defaultOn: false,
    timeKind: 'events',
    icon: 'Stethoscope',
    swatch: PALETTE.reported,
    legend: [],
  },
  {
    id: 'weather',
    label: 'Weather (model)',
    group: 'weather',
    blurb: 'Model-based current conditions for points in the view. These are not readings from weather stations.',
    categories: ['weather'],
    showsOnMap: true,
    cluster: false,
    needsArea: false,
    usesArea: true,
    streamable: true,
    minZoom: null,
    maxSpanDeg: 180,
    pollSec: 600,
    defaultOn: false,
    timeKind: 'live',
    icon: 'Cloud',
    swatch: PALETTE.estimated,
    legend: [{ color: PALETTE.estimated, label: 'Model value for the nearest grid cell' }],
  },
  {
    id: 'airquality',
    label: 'Air quality',
    group: 'weather',
    blurb: 'Particulate matter from Sensor.Community ground sensors, with Open-Meteo Copernicus CAMS model fallback where sensors are absent or unavailable.',
    categories: ['air_quality'],
    showsOnMap: true,
    cluster: false,
    needsArea: true,
    usesArea: true,
    streamable: false,
    minZoom: null,
    maxSpanDeg: 30,
    pollSec: 300,
    defaultOn: false,
    timeKind: 'live',
    icon: 'Wind',
    swatch: PALETTE.observed,
    legend: [
      { color: PALETTE.observed, label: 'Observed PM2.5 / PM10 sensor (Sensor.Community)' },
      { color: PALETTE.estimated, label: 'CAMS model grid fallback (Open-Meteo)' },
    ],
  },
  {
    id: 'satellites',
    label: 'Space stations',
    group: 'space',
    blurb: 'Live ISS telemetry from WhereTheISS.at plus CelesTrak space-station positions calculated by WORLDTRACE from published OMM orbital elements.',
    categories: ['satellite'],
    showsOnMap: true,
    cluster: false,
    needsArea: false,
    usesArea: false,
    streamable: false,
    minZoom: null,
    maxSpanDeg: null,
    pollSec: 30,
    defaultOn: false,
    timeKind: 'live',
    icon: 'Satellite',
    swatch: PALETTE.calculated,
    legend: [
      { color: PALETTE.reported, label: 'ISS position telemetry (WhereTheISS.at)' },
      { color: PALETTE.calculated, label: 'Calculated from CelesTrak OMM elements' },
    ],
  },
  {
    id: 'launches',
    label: 'Upcoming launches',
    group: 'space',
    blurb: 'Scheduled orbital launches from Launch Library 2 at their reported launch pads. NET times are subject to slips or scrubs.',
    categories: ['launch'],
    showsOnMap: true,
    cluster: false,
    needsArea: false,
    usesArea: false,
    streamable: false,
    minZoom: null,
    maxSpanDeg: null,
    pollSec: 900,
    defaultOn: false,
    timeKind: 'reference',
    icon: 'Rocket',
    swatch: PALETTE.reported,
    legend: [{ color: PALETTE.reported, label: 'Scheduled orbital launch pad' }],
  },
  {
    id: 'infrastructure',
    label: 'Airports',
    group: 'infrastructure',
    blurb: 'Airfields from OurAirports, a community-maintained list. It is reference data, not an operational notice.',
    categories: ['infrastructure'],
    showsOnMap: true,
    cluster: true,
    needsArea: false,
    usesArea: true,
    streamable: false,
    minZoom: 4,
    maxSpanDeg: null,
    pollSec: 3600,
    defaultOn: false,
    timeKind: 'reference',
    icon: 'Building2',
    swatch: PALETTE.reported,
    legend: [{ color: PALETTE.reported, label: 'Airfield (larger symbols are larger airports)' }],
  },
  {
    id: 'cyber',
    label: 'Exploited vulnerabilities',
    group: 'cyber',
    blurb: 'The CISA catalogue of vulnerabilities known to be exploited. It says nothing about where, or about your systems.',
    categories: ['cyber'],
    showsOnMap: false,
    cluster: false,
    needsArea: false,
    usesArea: false,
    streamable: false,
    minZoom: null,
    maxSpanDeg: null,
    pollSec: 900,
    defaultOn: false,
    timeKind: 'events',
    icon: 'ShieldAlert',
    swatch: PALETTE.reported,
    legend: [],
  },
  {
    id: 'economy',
    label: 'Economic indicators',
    group: 'economy',
    blurb: 'World Bank annual indicators. A value describes the year shown, not today.',
    categories: ['economy'],
    showsOnMap: false,
    cluster: false,
    needsArea: false,
    usesArea: false,
    streamable: false,
    minZoom: null,
    maxSpanDeg: null,
    pollSec: 3600,
    defaultOn: false,
    timeKind: 'reference',
    icon: 'TrendingUp',
    swatch: PALETTE.reported,
    legend: [],
  },
];

export const LAYER_BY_ID: Readonly<Record<LayerId, UiLayer>> = Object.fromEntries(UI_LAYERS.map((l) => [l.id, l])) as Record<LayerId, UiLayer>;

export function isLayerId(s: string): s is LayerId {
  return (LAYER_IDS as readonly string[]).includes(s);
}

export interface RailGroup {
  id: RailGroupId;
  label: string;
  icon: string;
  layers: readonly LayerId[];
  /** A group with no layer behind it says so, instead of showing a button that does nothing. */
  note?: string;
}

export const RAIL_GROUPS: readonly RailGroup[] = [
  { id: 'cameras', label: 'Cameras', icon: 'Video', layers: ['cameras'] },
  { id: 'aircraft', label: 'Aircraft', icon: 'Plane', layers: ['flights'] },
  { id: 'ships', label: 'Ships', icon: 'Ship', layers: ['vessels'] },
  { id: 'news', label: 'News', icon: 'Newspaper', layers: ['news'] },
  { id: 'disasters', label: 'Disasters', icon: 'Siren', layers: ['events', 'earthquakes', 'fires', 'outbreaks'] },
  { id: 'weather', label: 'Weather', icon: 'Cloud', layers: ['weather', 'airquality'] },
  { id: 'space', label: 'Space', icon: 'Satellite', layers: ['satellites', 'launches'] },
  { id: 'infrastructure', label: 'Infrastructure', icon: 'Building2', layers: ['infrastructure'] },
  { id: 'cyber', label: 'Cybersecurity', icon: 'ShieldAlert', layers: ['cyber'] },
  { id: 'economy', label: 'Economy', icon: 'TrendingUp', layers: ['economy'] },
  { id: 'saved', label: 'Saved and alerts', icon: 'Bookmark', layers: [] },
];

export function defaultEnabled(): Record<LayerId, boolean> {
  return Object.fromEntries(UI_LAYERS.map((l) => [l.id, l.defaultOn])) as Record<LayerId, boolean>;
}

/** The layer whose records have this category (the first, where two layers share one). */
export function layerForCategory(category: DataCategory): LayerId | null {
  return UI_LAYERS.find((l) => l.categories.includes(category))?.id ?? null;
}
