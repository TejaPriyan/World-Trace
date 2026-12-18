'use client';
import 'maplibre-gl/dist/maplibre-gl.css';
import maplibregl from 'maplibre-gl';
import type { GeoJSONSource, Map as MlMap, MapMouseEvent, StyleSpecification } from 'maplibre-gl';
import { useEffect, useRef, useState } from 'react';
import { clamp, wrapLon } from '@/core/geo';
import type { BBox } from '@/core/types';
import { MAX_LAT } from '@/lib/area';
import { findRecord, selectRecord } from '@/lib/app-store';
import { oneLiner } from '@/lib/describe';
import { emptyCollection, recordPosition, toCollections } from '@/lib/features';
import { formatCoord } from '@/lib/format';
import { GLOBE_FLAT_FROM_ZOOM, globeSafeEase } from '@/lib/map-camera';
import type { EaseOptions } from '@/lib/map-camera';
import { darkenStyle, sanitizeStyle } from '@/lib/map-style';
import { createMotionField } from '@/lib/motion';
import { PALETTE } from '@/lib/theme';
import { visibleAsOf } from '@/lib/timeline';
import type { LayerId, UiLayer } from '@/lib/ui-layers';
import { UI_LAYERS } from '@/lib/ui-layers';
import { useApp, useAppState } from '../app-context';
import { BASEMAP } from '../basemap';
import { Crosshair, Globe, Layers, MapIcon, X } from '../icons';
import { registerIcons } from './map-icons';

/**
 * A plain dark background with no tiles, used when the basemap's style cannot be loaded. The data layers are drawn on
 * it as usual; marker labels are left out because this style has no glyph source (see labelFont).
 */
const FALLBACK_STYLE: StyleSpecification = {
  version: 8,
  sources: {},
  layers: [{ id: 'wt-fallback-background', type: 'background', paint: { 'background-color': PALETTE.ink } }],
};
/** An error can arrive just before the style does, so the fallback waits this long before taking over. */
const FALLBACK_AFTER_MS = 1500;
/** Do not let an unreachable OpenFreeMap style URL block MapLibre startup (and `store.view`) indefinitely. */
const STYLE_FETCH_TIMEOUT_MS = 4500;

const srcId = (l: LayerId): string => `wt-${l}`;
const shapeSrcId = (l: LayerId): string => `wt-${l}-shapes`;
const trailSrcId = (l: LayerId): string => `wt-${l}-trails`;
const SELECTION_SRC = 'wt-selection';

type Expr = unknown[];
const zoomRadius = (scale: number): Expr => ['interpolate', ['linear'], ['zoom'], 1, ['*', ['get', 'radius'], 0.6 * scale], 8, ['*', ['get', 'radius'], scale], 12, ['*', ['get', 'radius'], 1.5 * scale]];
const notCluster: Expr = ['!', ['has', 'point_count']];
const hasCluster: Expr = ['has', 'point_count'];

interface LayerSpec {
  id: string;
  type: string;
  source: string;
  filter?: Expr;
  layout?: Record<string, unknown>;
  paint?: Record<string, unknown>;
}

/** Whether the map is being drawn as a globe right now: the globe projection is on, and the zoom is below where MapLibre draws it flat. */
function drawnAsGlobe(map: MlMap): boolean {
  try {
    return map.getProjection()?.type === 'globe' && map.getZoom() < GLOBE_FLAT_FROM_ZOOM;
  } catch {
    return false; // no style yet, or a MapLibre without globe support
  }
}

/**
 * MapLibre cannot ease "around" a point on the globe, and logs "Easing around a point is not supported under globe
 * projection." when its own double-click zoom or the glide after a pinch or rotate ask for it. Our calls (`easeTo` with a
 * centre and zoom, `fitBounds`) never name such a point, so they are not the cause. This changes only those two requests,
 * and only while the globe is drawn; src/lib/map-camera.ts has the details and the tests.
 */
function guardGlobeEasing(map: MlMap): void {
  const easeTo = map.easeTo.bind(map) as unknown as (options: EaseOptions, eventData?: unknown) => unknown;
  (map as unknown as { easeTo: typeof easeTo }).easeTo = (options, eventData) => easeTo(globeSafeEase(options, drawnAsGlobe(map)), eventData);
}

/** The font the basemap itself uses for labels, so labels on our markers always find glyphs. Null when the style has none. */
function labelFont(map: MlMap): string[] | null {
  const style = map.getStyle();
  if (!style || !style.glyphs) return null;
  for (const l of style.layers) {
    const f = (l.layout as Record<string, unknown> | undefined)?.['text-font'];
    if (Array.isArray(f) && f.length > 0 && f.every((x) => typeof x === 'string')) return f as string[];
    if (Array.isArray(f) && f[0] === 'literal' && Array.isArray(f[1])) return f[1] as string[];
  }
  return null;
}

function textLayout(font: string[], field: Expr | string, offset: [number, number], size = 10.5): Record<string, unknown> {
  return { 'text-field': field, 'text-font': font, 'text-size': size, 'text-offset': offset, 'text-anchor': 'top', 'text-optional': true, 'text-allow-overlap': false };
}
const textPaint = { 'text-color': PALETTE.muted, 'text-halo-color': PALETTE.ink, 'text-halo-width': 1.4 };

function clusterLayers(ui: UiLayer, font: string[] | null, accent: string): LayerSpec[] {
  const id = ui.id;
  const out: LayerSpec[] = [
    {
      id: `${id}-clusters`,
      type: 'circle',
      source: srcId(id),
      filter: hasCluster,
      paint: {
        'circle-color': PALETTE.raised,
        'circle-radius': ['step', ['get', 'point_count'], 13, 50, 17, 200, 21, 1000, 26],
        'circle-stroke-width': 2,
        'circle-stroke-color': id === 'cameras' ? ['case', ['>', ['get', 'live'], 0], PALETTE.observed, PALETTE.line] : accent,
      },
    },
  ];
  if (font) {
    out.push({
      id: `${id}-cluster-count`,
      type: 'symbol',
      source: srcId(id),
      filter: hasCluster,
      layout: { 'text-field': ['get', 'point_count_abbreviated'], 'text-font': font, 'text-size': 11, 'text-allow-overlap': true },
      paint: { 'text-color': PALETTE.fg },
    });
  }
  return out;
}

/** The drawing rules for one layer's points. Shapes and the selection ring are added separately. */
function pointLayers(ui: UiLayer, font: string[] | null): LayerSpec[] {
  const id = ui.id;
  const source = srcId(id);
  const dataColor = ['get', 'color'];
  const dataOpacity = ['get', 'opacity'];
  switch (id) {
    case 'cameras':
      return [
        ...clusterLayers(ui, font, PALETTE.line),
        {
          id: `${id}-points`,
          type: 'symbol',
          source,
          filter: notCluster,
          layout: {
            'icon-image': ['case', ['==', ['get', 'isLive'], 1], 'wt-camera-live', ['==', ['get', 'mediaType'], 'snapshot'], 'wt-camera-snap', 'wt-camera'],
            'icon-size': ['interpolate', ['linear'], ['zoom'], 2, 0.25, 8, 0.38, 14, 0.58],
            'icon-allow-overlap': true,
            'icon-ignore-placement': true,
          },
          paint: { 'icon-color': dataColor, 'icon-opacity': dataOpacity, 'icon-halo-color': PALETTE.ink, 'icon-halo-width': 1.2 },
        },
      ];
    case 'flights':
    case 'vessels':
      return [
        {
          id: `${id}-points`,
          type: 'symbol',
          source,
          layout: {
            'icon-image': ['case', ['==', ['get', 'hasHeading'], 1], id === 'flights' ? 'wt-plane' : 'wt-ship', 'wt-dot'],
            'icon-rotate': ['get', 'rotation'],
            'icon-rotation-alignment': 'map',
            'icon-pitch-alignment': 'viewport',
            'icon-size': ['interpolate', ['linear'], ['zoom'], 2, 0.26, 8, 0.44, 12, 0.64],
            'icon-allow-overlap': true,
            'icon-ignore-placement': true,
            ...(font ? textLayout(font, ['step', ['zoom'], '', 8, ['get', 'label']], [0, 1.1]) : {}),
          },
          paint: { 'icon-color': dataColor, 'icon-opacity': dataOpacity, 'icon-halo-color': PALETTE.ink, 'icon-halo-width': 1.2, ...(font ? textPaint : {}) },
        },
      ];
    case 'earthquakes':
      return [
        {
          id: `${id}-points`,
          type: 'circle',
          source,
          paint: { 'circle-radius': zoomRadius(1), 'circle-color': dataColor, 'circle-opacity': 0.16, 'circle-stroke-color': dataColor, 'circle-stroke-width': 1.6, 'circle-stroke-opacity': dataOpacity },
        },
        ...(font
          ? [{ id: `${id}-labels`, type: 'symbol', source, layout: textLayout(font, ['step', ['zoom'], '', 4, ['get', 'label']], [0, 0.8]), paint: textPaint } satisfies LayerSpec]
          : []),
      ];
    case 'fires':
      return [
        ...clusterLayers(ui, font, PALETTE.detected),
        { id: `${id}-points`, type: 'circle', source, filter: notCluster, paint: { 'circle-radius': zoomRadius(0.9), 'circle-color': dataColor, 'circle-opacity': dataOpacity, 'circle-stroke-color': PALETTE.ink, 'circle-stroke-width': 0.8 } },
      ];
    case 'infrastructure':
      return [
        ...clusterLayers(ui, font, PALETTE.reported),
        {
          id: `${id}-points`,
          type: 'symbol',
          source,
          filter: notCluster,
          layout: {
            'icon-image': 'wt-airfield',
            'icon-size': ['interpolate', ['linear'], ['zoom'], 4, 0.19, 10, 0.35],
            'icon-allow-overlap': true,
            ...(font ? textLayout(font, ['step', ['zoom'], '', 7, ['get', 'label']], [0, 0.9]) : {}),
          },
          paint: { 'icon-color': dataColor, 'icon-opacity': dataOpacity, 'icon-halo-color': PALETTE.ink, 'icon-halo-width': 1.1, ...(font ? textPaint : {}) },
        },
      ];
    case 'weather':
      return [
        { id: `${id}-points`, type: 'circle', source, paint: { 'circle-radius': 4, 'circle-color': dataColor, 'circle-opacity': dataOpacity, 'circle-stroke-color': PALETTE.ink, 'circle-stroke-width': 1 } },
        ...(font ? [{ id: `${id}-labels`, type: 'symbol', source, layout: textLayout(font, ['get', 'label'], [0, 0.7], 11), paint: { ...textPaint, 'text-color': PALETTE.fg } } satisfies LayerSpec] : []),
      ];
    case 'airquality':
      return [
        {
          id: `${id}-points`,
          type: 'circle',
          source,
          paint: {
            'circle-radius': zoomRadius(1),
            'circle-color': dataColor,
            'circle-opacity': ['case', ['==', ['get', 'trust'], 'estimated'], 0.3, 0.78],
            'circle-stroke-color': dataColor,
            'circle-stroke-width': ['case', ['==', ['get', 'trust'], 'estimated'], 1.8, 1.2],
            'circle-stroke-opacity': dataOpacity,
          },
        },
        ...(font
          ? [{ id: `${id}-labels`, type: 'symbol', source, layout: textLayout(font, ['step', ['zoom'], '', 7, ['get', 'label']], [0, 0.8], 10), paint: textPaint } satisfies LayerSpec]
          : []),
      ];
    case 'satellites':
      return [
        {
          id: `${id}-points`,
          type: 'symbol',
          source,
          layout: {
            'icon-image': 'wt-satellite',
            'icon-size': ['interpolate', ['linear'], ['zoom'], 1, 0.32, 6, 0.48, 12, 0.68],
            'icon-allow-overlap': true,
            'icon-ignore-placement': true,
            ...(font ? textLayout(font, ['get', 'label'], [0, 1.15], 10.5) : {}),
          },
          paint: { 'icon-color': dataColor, 'icon-opacity': dataOpacity, 'icon-halo-color': PALETTE.ink, 'icon-halo-width': 1.3, ...(font ? { ...textPaint, 'text-color': PALETTE.fg } : {}) },
        },
      ];
    case 'launches':
      return [
        {
          id: `${id}-points`,
          type: 'symbol',
          source,
          layout: {
            'icon-image': 'wt-launch',
            'icon-size': ['interpolate', ['linear'], ['zoom'], 1, 0.28, 6, 0.44, 12, 0.62],
            'icon-allow-overlap': true,
            'icon-ignore-placement': true,
            ...(font ? textLayout(font, ['step', ['zoom'], '', 4, ['get', 'label']], [0, 1.1]) : {}),
          },
          paint: { 'icon-color': dataColor, 'icon-opacity': dataOpacity, 'icon-halo-color': PALETTE.ink, 'icon-halo-width': 1.2, ...(font ? textPaint : {}) },
        },
      ];
    default:
      // events (natural events and warnings)
      return [{ id: `${id}-points`, type: 'circle', source, paint: { 'circle-radius': zoomRadius(1), 'circle-color': dataColor, 'circle-opacity': 0.25, 'circle-stroke-color': dataColor, 'circle-stroke-width': 1.6, 'circle-stroke-opacity': dataOpacity } }];
  }
}

function shapeLayers(ui: UiLayer): LayerSpec[] {
  const source = shapeSrcId(ui.id);
  return [
    { id: `${ui.id}-shape-fill`, type: 'fill', source, filter: ['in', ['geometry-type'], ['literal', ['Polygon', 'MultiPolygon']]], paint: { 'fill-color': ['get', 'color'], 'fill-opacity': 0.1 } },
    { id: `${ui.id}-shape-line`, type: 'line', source, paint: { 'line-color': ['get', 'color'], 'line-width': 1.3, 'line-opacity': 0.75 } },
  ];
}

function trailLayer(ui: UiLayer): LayerSpec {
  return {
    id: `${ui.id}-trails`,
    type: 'line',
    source: trailSrcId(ui.id),
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: {
      'line-color': ['get', 'color'],
      'line-opacity': ['get', 'opacity'],
      'line-width': ['interpolate', ['linear'], ['zoom'], 2, ['*', ['get', 'width'], 0.65], 8, ['get', 'width'], 13, ['*', ['get', 'width'], 1.35]],
    },
  };
}

/** Everything the map needs besides the basemap. Safe to run again after a style change. */
function installLayers(map: MlMap): string[] {
  registerIcons(map);
  const font = labelFont(map);
  const clickable: string[] = [];
  for (const ui of UI_LAYERS) {
    if (!ui.showsOnMap) continue;
    const hasTrails = ui.id === 'flights' || ui.id === 'vessels' || ui.id === 'satellites';
    if (!map.getSource(srcId(ui.id))) {
      map.addSource(srcId(ui.id), {
        type: 'geojson',
        data: emptyCollection() as unknown as GeoJSON.FeatureCollection,
        ...(ui.cluster ? { cluster: true, clusterRadius: 44, clusterMaxZoom: 10, clusterProperties: { live: ['+', ['get', 'isLive']] } } : {}),
      });
      map.addSource(shapeSrcId(ui.id), { type: 'geojson', data: emptyCollection() as unknown as GeoJSON.FeatureCollection });
      if (hasTrails) {
        map.addSource(trailSrcId(ui.id), { type: 'geojson', data: emptyCollection() as unknown as GeoJSON.FeatureCollection });
      }
    }
    const specs: LayerSpec[] = [...shapeLayers(ui), ...(hasTrails ? [trailLayer(ui)] : []), ...pointLayers(ui, font)];
    for (const spec of specs) {
      if (!map.getLayer(spec.id)) map.addLayer(spec as unknown as Parameters<MlMap['addLayer']>[0]);
    }
    clickable.push(`${ui.id}-points`, `${ui.id}-shape-fill`, `${ui.id}-shape-line`);
    if (ui.cluster) clickable.push(`${ui.id}-clusters`);
  }
  if (!map.getSource(SELECTION_SRC)) {
    map.addSource(SELECTION_SRC, { type: 'geojson', data: emptyCollection() as unknown as GeoJSON.FeatureCollection });
    map.addLayer({ id: 'wt-selection-ring', type: 'circle', source: SELECTION_SRC, paint: { 'circle-radius': 15, 'circle-color': 'rgba(0,0,0,0)', 'circle-stroke-color': PALETTE.observed, 'circle-stroke-width': 2 } });
  }
  return clickable;
}

async function buildStyle(dark: boolean, signal: AbortSignal): Promise<{ style: string | StyleSpecification; note: string | null }> {
  if (!BASEMAP.canDarken) return { style: BASEMAP.url, note: null };
  const ctl = new AbortController();
  const onCallerAbort = (): void => ctl.abort();
  if (signal.aborted) ctl.abort();
  else signal.addEventListener('abort', onCallerAbort, { once: true });
  const timer = window.setTimeout(() => ctl.abort(), STYLE_FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(BASEMAP.url, { signal: ctl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = (await res.json()) as StyleSpecification;
    const raw = json as unknown as Parameters<typeof darkenStyle>[0];
    const next = dark ? darkenStyle(raw) : sanitizeStyle(raw);
    return { style: next as unknown as StyleSpecification, note: null };
  } catch (e) {
    if (signal.aborted) return { style: BASEMAP.url, note: null };
    if (!dark) return { style: BASEMAP.url, note: null };
    const reason = ctl.signal.aborted ? `timed out after ${Math.round(STYLE_FETCH_TIMEOUT_MS / 1000)} s` : e instanceof Error ? e.message : 'unknown error';
    return { style: BASEMAP.url, note: `The basemap could not be recoloured (${reason}). It is shown as published.` };
  } finally {
    window.clearTimeout(timer);
    signal.removeEventListener('abort', onCallerAbort);
  }
}

type View = { center: [number, number]; zoom: number; bbox: BBox; bearing: number; pitch: number };

/** The visible area, or null when the map has none yet (not laid out, or hidden): a box with no height is not a valid query. */
function currentView(map: MlMap): View | null {
  const b = map.getBounds();
  const c = map.getCenter();
  const south = clamp(b.getSouth(), -MAX_LAT, MAX_LAT);
  const north = clamp(b.getNorth(), -MAX_LAT, MAX_LAT);
  if (!(north > south)) return null;
  const west = b.getWest();
  const east = b.getEast();
  const bbox: BBox = east - west >= 359 ? [-180, south, 180, north] : [wrapLon(west), south, wrapLon(east), north];
  return { center: [wrapLon(c.lng), c.lat], zoom: map.getZoom(), bbox, bearing: map.getBearing(), pitch: map.getPitch() };
}

interface CursorPos {
  lon: number;
  lat: number;
}

interface HudView {
  lon: number;
  lat: number;
  zoom: number;
}

export default function MapView() {
  const { store } = useApp();
  const container = useRef<HTMLDivElement>(null);
  const mapRef = useRef<MlMap | null>(null);
  const readyRef = useRef(false);
  const lastKeys = useRef<Record<string, string>>({});
  const clickable = useRef<string[]>([]);
  /** True once the plain background has replaced a basemap style that would not load. */
  const fellBack = useRef(false);
  const [basemapNote, setBasemapNote] = useState<string | null>(null);
  const [basemapError, setBasemapError] = useState<string | null>(null);
  const [mapReadyCount, setMapReadyCount] = useState(0);
  const [cursor, setCursor] = useState<CursorPos | null>(null);
  const [hudView, setHudView] = useState<HudView>({ lon: 15, lat: 25, zoom: 1.6 });
  const [legendOpen, setLegendOpen] = useState(false);
  const flyTo = useAppState((s) => s.flyTo);
  const projection = useAppState((s) => s.settings.projection);
  const dark = useAppState((s) => s.settings.darkBasemap);
  const panelOpen = useAppState((s) => s.panelOpen);
  const openGroup = useAppState((s) => s.openGroup);
  const enabled = useAppState((s) => s.enabled);

  useEffect(() => {
    if (!legendOpen) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setLegendOpen(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [legendOpen]);

  /* ---- create the map once ---- */
  useEffect(() => {
    const el = container.current;
    if (!el) return;
    const abort = new AbortController();
    let disposed = false;
    let raf = 0;
    let hoverRaf = 0;
    let hudRaf = 0;
    let fallbackTimer = 0;
    let motionTimer = 0;
    const motion = createMotionField();
    const prefersReducedMotion = (): boolean => typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const popup = new maplibregl.Popup({ closeButton: false, closeOnClick: false, offset: 12, maxWidth: '260px' });

    const syncSelection = (map: MlMap, nowMs: number): void => {
      const sel = store.get().selected;
      const selSrc = map.getSource(SELECTION_SRC) as GeoJSONSource | undefined;
      const at = sel ? (motion.positionOf(sel.id, nowMs) ?? recordPosition(sel)) : null;
      const selKey = sel && at ? `${sel.id}|${at[0].toFixed(6)}|${at[1].toFixed(6)}` : '';
      if (selSrc && lastKeys.current[SELECTION_SRC] !== selKey) {
        lastKeys.current[SELECTION_SRC] = selKey;
        const ring = at
          ? { type: 'FeatureCollection', features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: at }, properties: {} }] }
          : emptyCollection();
        selSrc.setData(ring as unknown as GeoJSON.FeatureCollection);
      }
    };

    const syncTrails = (map: MlMap, id: LayerId, nowMs: number, osReduce: boolean): void => {
      const trails = map.getSource(trailSrcId(id)) as GeoJSONSource | undefined;
      if (!trails) return;
      const tData = osReduce ? emptyCollection() : (motion.trailFor(id, nowMs) ?? emptyCollection());
      trails.setData(tData as unknown as GeoJSON.FeatureCollection);
    };

    const tickMotion = (): void => {
      motionTimer = 0;
      if (disposed) return;
      const map = mapRef.current;
      if (!map || !readyRef.current) return;
      const osReduce = prefersReducedMotion();
      const fastForward = document.hidden || osReduce;
      const nowMs = fastForward ? Date.now() + 60_000 : Date.now();
      for (const id of motion.unsettledLayers()) {
        const points = map.getSource(srcId(id)) as GeoJSONSource | undefined;
        const frame = motion.frameFor(id, nowMs);
        if (points && frame) points.setData(frame as unknown as GeoJSON.FeatureCollection);
        syncTrails(map, id, nowMs, osReduce);
      }
      syncSelection(map, nowMs);
      if (!fastForward && motion.hasUnsettled()) {
        motionTimer = window.setTimeout(tickMotion, 50);
      }
    };

    const ensureMotionLoop = (): void => {
      if (motionTimer || disposed || !motion.hasUnsettled()) return;
      motionTimer = window.setTimeout(tickMotion, 50);
    };

    const flush = (): void => {
      const map = mapRef.current;
      if (!map || !readyRef.current) return;
      const s = store.get();
      const nowMs = Date.now();
      const osReduce = prefersReducedMotion();
      const reduce = document.hidden || osReduce;
      for (const ui of UI_LAYERS) {
        if (!ui.showsOnMap) continue;
        const l = s.layers[ui.id];
        const key = `${l.version}|${s.timeline.asOfMs ?? 'live'}|${s.timeline.windowMs}|${s.settings.units}|${osReduce ? 'rm' : 'anim'}`;
        if (lastKeys.current[ui.id] === key) continue;
        const points = map.getSource(srcId(ui.id)) as GeoJSONSource | undefined;
        const shapes = map.getSource(shapeSrcId(ui.id)) as GeoJSONSource | undefined;
        if (!points || !shapes) continue;
        lastKeys.current[ui.id] = key;
        const c = toCollections(visibleAsOf(l.records, ui.id, s.timeline), ui.id, s.settings.units);
        if (motion.isAnimated(ui.id)) {
          motion.ingest(ui.id, c.points, nowMs, reduce);
          const frame = motion.frameFor(ui.id, nowMs) ?? c.points;
          points.setData(frame as unknown as GeoJSON.FeatureCollection);
          syncTrails(map, ui.id, nowMs, osReduce);
        } else {
          points.setData(c.points as unknown as GeoJSON.FeatureCollection);
        }
        shapes.setData(c.shapes as unknown as GeoJSON.FeatureCollection);
      }
      syncSelection(map, nowMs);
      ensureMotionLoop();
    };
    const schedule = (): void => {
      if (raf) return;
      raf = window.requestAnimationFrame(() => {
        raf = 0;
        flush();
      });
    };

    const start = async (): Promise<void> => {
      const { style, note } = await buildStyle(store.get().settings.darkBasemap, abort.signal);
      if (disposed) return;
      setBasemapNote(note);
      let map: MlMap;
      try {
        map = new maplibregl.Map({
          container: el,
          style,
          center: [15, 25],
          zoom: 1.6,
          minZoom: 1,
          maxZoom: 18,
          attributionControl: { compact: true },
          cooperativeGestures: false,
        });
      } catch (e) {
        // Most often a browser or device without WebGL. Everything that is not drawn on the map still works.
        setBasemapError(`The map could not start${e instanceof Error && e.message ? ` (${e.message})` : ''}. This browser may not support WebGL. Layers that need the map area wait for it; lists, panels and search still work.`);
        return;
      }
      mapRef.current = map;
      guardGlobeEasing(map);
      setMapReadyCount((n) => n + 1);
      map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'bottom-right');
      map.addControl(new maplibregl.ScaleControl({ maxWidth: 110 }), 'bottom-left');

      const onStyle = (): void => {
        clickable.current = installLayers(map);
        lastKeys.current = {};
        motion.clear();
        readyRef.current = true;
        try {
          map.setProjection({ type: store.get().settings.projection });
        } catch {
          /* an older MapLibre without globe support keeps the flat map */
        }
        schedule();
      };
      map.on('style.load', onStyle);
      const syncHudView = (): void => {
        if (disposed) return;
        const c = map.getCenter();
        const lon = wrapLon(c.lng);
        const lat = clamp(c.lat, -90, 90);
        const zoom = map.getZoom();
        if (!Number.isFinite(lon) || !Number.isFinite(lat) || !Number.isFinite(zoom)) return;
        setHudView((prev) =>
          Math.abs(prev.lon - lon) < 0.001 && Math.abs(prev.lat - lat) < 0.001 && Math.abs(prev.zoom - zoom) < 0.05
            ? prev
            : { lon, lat, zoom },
        );
      };
      const scheduleHudView = (): void => {
        if (hudRaf || disposed) return;
        hudRaf = window.requestAnimationFrame(() => {
          hudRaf = 0;
          syncHudView();
        });
      };
      const publishView = (): void => {
        syncHudView();
        const v = currentView(map);
        if (v) store.set({ view: v });
      };
      map.on('load', publishView);
      map.on('move', scheduleHudView);
      map.on('moveend', publishView);
      map.on('error', (e: { error?: Error }) => {
        const msg = e.error?.message ?? 'unknown error';
        if (/aborted/i.test(msg)) return;
        if (readyRef.current) {
          // The style is in place (a single tile failed, say), so the data layers are unaffected.
          setBasemapError((prev) => prev ?? `The basemap reported a problem: ${msg}. Data layers still work.`);
          return;
        }
        // No style yet, so no data layer can be added. Wait a moment, then show the data on a plain background.
        if (fallbackTimer || fellBack.current) return;
        fallbackTimer = window.setTimeout(() => {
          fallbackTimer = 0;
          if (disposed || readyRef.current || fellBack.current) return;
          fellBack.current = true;
          setBasemapError(`The basemap could not be loaded (${msg}). A plain background is shown instead; the data layers still work.`);
          map.setStyle(FALLBACK_STYLE, { diff: false });
        }, FALLBACK_AFTER_MS);
      });

      map.on('click', (e: MapMouseEvent) => {
        const layers = clickable.current.filter((id) => map.getLayer(id));
        const pad = 9;
        const hits = map.queryRenderedFeatures([[e.point.x - pad, e.point.y - pad], [e.point.x + pad, e.point.y + pad]], { layers });
        const f = hits[0];
        if (!f) {
          selectRecord(store, null);
          return;
        }
        const props = f.properties as Record<string, unknown>;
        if (props.cluster) {
          const src = map.getSource(f.source) as GeoJSONSource | undefined;
          const center = (f.geometry as GeoJSON.Point).coordinates as [number, number];
          void src?.getClusterExpansionZoom(Number(props.cluster_id)).then((zoom) => map.easeTo({ center, zoom: zoom + 0.5 })).catch(() => undefined);
          return;
        }
        if (typeof props.id === 'string') {
          selectRecord(store, props.id);
          store.set({ panelOpen: true, openGroup: null });
        }
      });

      map.on('mousemove', (e: MapMouseEvent) => {
        if (hoverRaf) return;
        hoverRaf = window.requestAnimationFrame(() => {
          hoverRaf = 0;
          if (disposed) return;
          if (Number.isFinite(e.lngLat?.lng) && Number.isFinite(e.lngLat?.lat)) {
            const lon = wrapLon(e.lngLat.lng);
            const lat = clamp(e.lngLat.lat, -90, 90);
            setCursor((prev) =>
              prev && Math.abs(prev.lon - lon) < 0.0004 && Math.abs(prev.lat - lat) < 0.0004 ? prev : { lon, lat },
            );
          } else {
            setCursor(null);
          }
          const layers = clickable.current.filter((id) => map.getLayer(id));
          const hits = layers.length ? map.queryRenderedFeatures([[e.point.x - 6, e.point.y - 6], [e.point.x + 6, e.point.y + 6]], { layers }) : [];
          const f = hits[0];
          map.getCanvas().style.cursor = f ? 'pointer' : '';
          const props = (f?.properties ?? {}) as Record<string, unknown>;
          if (!f || props.cluster || typeof props.id !== 'string') {
            popup.remove();
            return;
          }
          const rec = findRecord(store.get(), props.id);
          if (!rec) {
            popup.remove();
            return;
          }
          // Built from text nodes: provider-supplied titles are data, never markup.
          const box = document.createElement('div');
          const title = document.createElement('strong');
          title.textContent = rec.title;
          const detail = document.createElement('div');
          detail.style.color = PALETTE.muted;
          detail.textContent = oneLiner(rec, { units: store.get().settings.units, nowMs: Date.now() });
          box.append(title, detail);
          popup.setLngLat((f.geometry as GeoJSON.Point).type === 'Point' ? ((f.geometry as GeoJSON.Point).coordinates as [number, number]) : e.lngLat).setDOMContent(box).addTo(map);
        });
      });
      map.getCanvas().addEventListener('mouseleave', () => {
        popup.remove();
        if (!disposed) setCursor(null);
      });
    };
    void start();

    const unsub = store.subscribe(schedule);
    return () => {
      disposed = true;
      abort.abort();
      unsub();
      if (raf) window.cancelAnimationFrame(raf);
      if (hoverRaf) window.cancelAnimationFrame(hoverRaf);
      if (hudRaf) window.cancelAnimationFrame(hudRaf);
      if (fallbackTimer) window.clearTimeout(fallbackTimer);
      if (motionTimer) window.clearTimeout(motionTimer);
      motion.clear();
      popup.remove();
      readyRef.current = false;
      mapRef.current?.remove();
      mapRef.current = null;
    };
  }, [store]);

  /* ---- the person turned the dark basemap on or off ---- */
  const firstDark = useRef(true);
  useEffect(() => {
    if (firstDark.current) {
      firstDark.current = false;
      return;
    }
    const map = mapRef.current;
    if (!map) return;
    const abort = new AbortController();
    readyRef.current = false;
    fellBack.current = false;
    void buildStyle(dark, abort.signal).then(({ style, note }) => {
      if (abort.signal.aborted || mapRef.current !== map) return;
      setBasemapError(null);
      setBasemapNote(note);
      map.setStyle(style, { diff: false });
    });
    return () => abort.abort();
  }, [dark]);

  /* ---- globe or flat ---- */
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !readyRef.current) return;
    try {
      map.setProjection({ type: projection });
    } catch {
      /* flat map only */
    }
  }, [projection]);

  /* ---- a request from elsewhere to move the map ---- */
  const lastFlySeq = useRef<number | null>(null);
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !flyTo || lastFlySeq.current === flyTo.seq) return;
    lastFlySeq.current = flyTo.seq;
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const duration = reduce ? 0 : 1100;
    const wide = window.innerWidth >= 1024;
    const padding = { top: 70, bottom: 90, left: wide ? 90 : 30, right: wide && store.get().panelOpen ? 420 : 30 };
    if (flyTo.bbox) {
      const [w, s, e, n] = flyTo.bbox;
      map.fitBounds([[w, s], [w > e ? e + 360 : e, n]], { padding, duration, maxZoom: 10 });
    } else if (flyTo.center) {
      map.easeTo({ center: flyTo.center, zoom: flyTo.zoom ?? 8, duration });
    }
  }, [flyTo, mapReadyCount, store]);

  const activeMapLayers = UI_LAYERS.filter((u) => u.showsOnMap && enabled[u.id]);

  return (
    <div className="group absolute inset-0" data-panel={panelOpen ? 'open' : 'closed'} data-flyout={openGroup ? 'open' : 'closed'}>
      {/*
        The map's own element is sized with h-full/w-full, not absolute/inset-0: maplibre-gl.css sets
        `.maplibregl-map { position: relative }` outside Tailwind's cascade layers, which would beat `absolute` and
        leave the element with no height.
      */}
      <div ref={container} className="h-full w-full" role="application" aria-label="World map" />

      {/* Top map HUD & notice stack: kept clear of the left rail, layer flyout, right panel, and bottom controls. */}
      <div className="pointer-events-none absolute inset-x-2.5 top-2.5 z-10 flex flex-col gap-2 lg:left-[88px] group-data-[panel=closed]:lg:right-[100px] group-data-[panel=open]:lg:right-[424px] group-data-[flyout=open]:lg:left-[416px] group-data-[flyout=open]:group-data-[panel=open]:lg:right-[100px] group-data-[flyout=open]:group-data-[panel=open]:xl:right-[424px]">
        <div className="flex flex-col items-start gap-1.5">
          <div
            className="pointer-events-auto inline-flex max-w-full flex-wrap items-center gap-1 rounded-md border border-line bg-panel/90 p-1 text-[11px] text-fg shadow-sm backdrop-blur-md"
            role="region"
            aria-label="Map HUD"
          >
            <button
              type="button"
              onClick={() =>
                store.set((s) => ({
                  settings: { ...s.settings, projection: s.settings.projection === 'globe' ? 'mercator' : 'globe' },
                }))
              }
              aria-pressed={projection === 'globe'}
              aria-label={projection === 'globe' ? 'Projection: Globe. Switch to flat map' : 'Projection: Flat map. Switch to globe'}
              title="Switch between globe and flat map"
              className="inline-flex min-h-7 items-center gap-1.5 rounded px-2 font-medium text-fg transition-colors hover:bg-raised"
            >
              {projection === 'globe' ? (
                <Globe size={13} className="text-observed" aria-hidden="true" />
              ) : (
                <MapIcon size={13} className="text-reported" aria-hidden="true" />
              )}
              <span>{projection === 'globe' ? 'Globe' : 'Flat'}</span>
            </button>

            <span className="h-4 w-px bg-line" aria-hidden="true" />

            <div
              className="tnum flex items-center gap-1.5 px-1.5 font-mono text-[10.5px] sm:text-[11px]"
              aria-label={cursor ? `Cursor coordinates ${formatCoord(cursor.lon, cursor.lat, 3)}` : `Map center ${formatCoord(hudView.lon, hudView.lat, 2)}`}
            >
              <Crosshair size={12} className={cursor ? 'shrink-0 text-observed' : 'shrink-0 text-muted'} aria-hidden="true" />
              <span className={cursor ? 'text-fg' : 'text-muted'}>
                {cursor ? formatCoord(cursor.lon, cursor.lat, 3) : formatCoord(hudView.lon, hudView.lat, 2)}
              </span>
              <span className="rounded bg-raised px-1.5 py-0.5 text-[10px] text-news">z{hudView.zoom.toFixed(1)}</span>
            </div>

            <span className="h-4 w-px bg-line" aria-hidden="true" />

            <button
              type="button"
              onClick={() => setLegendOpen((v) => !v)}
              aria-expanded={legendOpen}
              aria-controls={legendOpen ? 'wt-map-legend' : undefined}
              aria-label={`Map legend (${activeMapLayers.length} active layers)`}
              className="inline-flex min-h-7 items-center gap-1.5 rounded px-2 text-muted transition-colors hover:bg-raised hover:text-fg"
            >
              <Layers size={13} aria-hidden="true" />
              <span>Legend</span>
              {activeMapLayers.length > 0 ? (
                <span className="inline-flex items-center gap-0.5" aria-hidden="true">
                  {activeMapLayers.slice(0, 4).map((u) => (
                    <span key={u.id} className="h-1.5 w-1.5 rounded-full" style={{ background: u.swatch }} />
                  ))}
                </span>
              ) : null}
            </button>
          </div>

          {legendOpen ? (
            <section
              id="wt-map-legend"
              aria-label="Map legend"
              className="panel pointer-events-auto w-full max-w-[300px] p-2.5 text-[11.5px] text-fg"
            >
              <div className="mb-2 flex items-center justify-between gap-2 border-b border-line pb-1.5">
                <h2 className="kicker">Map legend</h2>
                <button
                  type="button"
                  aria-label="Close map legend"
                  onClick={() => setLegendOpen(false)}
                  className="grid min-h-7 min-w-7 place-items-center rounded text-muted hover:bg-raised hover:text-fg"
                >
                  <X size={14} aria-hidden="true" />
                </button>
              </div>
              {activeMapLayers.length === 0 ? (
                <p className="text-muted">No map layers are switched on. Switch on a layer in the rail to see its key here.</p>
              ) : (
                <div className="max-h-[42dvh] space-y-2.5 overflow-y-auto pr-0.5">
                  {activeMapLayers.map((u) => (
                    <div key={u.id} className="space-y-1">
                      <div className="text-[11px] font-semibold text-fg">{u.label}</div>
                      <ul className="space-y-0.5">
                        {u.legend.map((entry) => (
                          <li key={entry.label} className="flex items-center gap-2 text-muted">
                            <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: entry.color }} aria-hidden="true" />
                            <span>{entry.label}</span>
                          </li>
                        ))}
                      </ul>
                      {u.id === 'cameras' ? (
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-0.5 text-[10.5px] text-muted">
                          <span className="inline-flex items-center gap-1">
                            <svg width="13" height="13" viewBox="0 0 64 64" fill="currentColor" className="text-observed" aria-hidden="true">
                              <rect x="7" y="17" width="33" height="30" rx="6" />
                              <polygon points="39,26 57,18 57,46 39,38" />
                            </svg>
                            Stream / live shape
                          </span>
                          <span className="inline-flex items-center gap-1">
                            <svg width="13" height="13" viewBox="0 0 64 64" fill="currentColor" className="text-reported" aria-hidden="true">
                              <rect x="7" y="20" width="50" height="30" rx="6" />
                              <polygon points="21,20 25,13 39,13 43,20" />
                            </svg>
                            Still snapshot shape
                          </span>
                        </div>
                      ) : null}
                      {u.id === 'flights' || u.id === 'vessels' || u.id === 'satellites' ? (
                        <p className="text-[10.5px] text-muted">Tapered trail shows up to 8 recent reported fixes (never extrapolated).</p>
                      ) : null}
                    </div>
                  ))}
                  <p className="border-t border-line pt-1.5 text-[10.5px] text-muted">Marker opacity reflects freshness (Current to Expired).</p>
                </div>
              )}
            </section>
          ) : null}
        </div>

        {basemapNote || basemapError ? (
          <div className="flex justify-center">
            <div className="max-w-full rounded-md border border-caution/40 bg-panel/90 px-3 py-1.5 text-[12px] text-caution">{basemapError ?? basemapNote}</div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
