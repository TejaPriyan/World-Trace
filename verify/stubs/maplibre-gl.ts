/* eslint-disable */
/**
 * SANDBOX STAND-IN for maplibre-gl. IT IS NOT MAPLIBRE.
 *
 * The sandbox this project was built in cannot install npm packages, so the real library was never run. This file
 * implements just the part of MapLibre's API that src/components/map/map-view.tsx calls, on a plain 2D canvas, so the
 * rest of the interface (what map-view.tsx does with sources, layers, clicks, hovers, clusters, view changes and
 * style failures) can be exercised in headless Chromium. It draws a graticule, not a basemap; it does not read vector
 * tiles, render glyphs, tilt, or draw a globe; it clusters on a screen grid, not like supercluster.
 *
 * What it does check: every ['get', name] a layer asks for must exist on at least one of that layer's features
 * (a mismatch between lib/features.ts and the layer rules in map-view.tsx would be reported as a console error).
 *
 * Nothing seen through this file proves anything about real MapLibre. See docs/ARCHITECTURE.md ("What was verified").
 */

type Listener = (e: any) => void;
type Json = any;

const g = globalThis as any;
const diag = (g.__mapStub ??= { maps: [] as StubMap[], warnings: [] as string[], moves: [] as Json[] });

const TILE = 512;
const RAD = Math.PI / 180;
const clampLat = (v: number): number => Math.max(-85.0511287798, Math.min(85.0511287798, v));
const worldX = (lng: number): number => (lng + 180) / 360;
const worldY = (lat: number): number => {
  const s = Math.sin(clampLat(lat) * RAD);
  return 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI);
};
const lngFromWorld = (x: number): number => x * 360 - 180;
const latFromWorld = (y: number): number => (180 / Math.PI) * Math.atan(Math.sinh(Math.PI - 2 * Math.PI * y));

/** Where MapLibre 5 stops drawing the globe and draws it flat (it blends between zoom 11 and 12). Read in its source, not run. */
const GLOBE_DRAWN_FLAT_FROM_ZOOM = 12;

function warn(msg: string): void {
  if (diag.warnings.includes(msg)) return;
  diag.warnings.push(msg);
  console.error(`[map-stub] ${msg}`);
}

/* ------------------------------------------------------------------ */
/* A small expression evaluator: only the forms map-view.tsx uses      */
/* ------------------------------------------------------------------ */

interface EvalCtx {
  props: Json;
  zoom: number;
  geomType: string;
  /** property name -> [features that had it, features that lacked it] */
  asked: Map<string, [number, number]>;
}

function evaluate(x: Json, c: EvalCtx): Json {
  if (!Array.isArray(x)) return x;
  const op = x[0];
  switch (op) {
    case 'literal':
      return x[1];
    case 'get': {
      const k = String(x[1]);
      const has = Object.prototype.hasOwnProperty.call(c.props, k) && c.props[k] !== undefined;
      const t = c.asked.get(k) ?? [0, 0];
      t[has ? 0 : 1]++;
      c.asked.set(k, t);
      return has ? c.props[k] : null;
    }
    case 'has':
      return Object.prototype.hasOwnProperty.call(c.props, String(x[1]));
    case '!':
      return !evaluate(x[1], c);
    case '==':
      return evaluate(x[1], c) === evaluate(x[2], c);
    case '>':
      return Number(evaluate(x[1], c)) > Number(evaluate(x[2], c));
    case '*':
      return x.slice(1).reduce((p: number, e: Json) => p * Number(evaluate(e, c)), 1);
    case 'zoom':
      return c.zoom;
    case 'geometry-type':
      return c.geomType;
    case 'in': {
      const needle = evaluate(x[1], c);
      const hay = evaluate(x[2], c);
      return Array.isArray(hay) && hay.includes(needle);
    }
    case 'case': {
      for (let i = 1; i + 1 < x.length; i += 2) if (evaluate(x[i], c)) return evaluate(x[i + 1], c);
      return evaluate(x[x.length - 1], c);
    }
    case 'step': {
      const input = Number(evaluate(x[1], c));
      let out = evaluate(x[2], c);
      for (let i = 3; i + 1 < x.length; i += 2) {
        if (input >= Number(x[i])) out = evaluate(x[i + 1], c);
        else break;
      }
      return out;
    }
    case 'interpolate': {
      const input = Number(evaluate(x[2], c));
      const stops: [number, number][] = [];
      for (let i = 3; i + 1 < x.length; i += 2) stops.push([Number(x[i]), Number(evaluate(x[i + 1], c))]);
      if (stops.length === 0) return null;
      if (input <= stops[0]![0]) return stops[0]![1];
      for (let i = 1; i < stops.length; i++) {
        if (input <= stops[i]![0]) {
          const [a, av] = stops[i - 1]!;
          const [b, bv] = stops[i]!;
          return av + ((input - a) / (b - a)) * (bv - av);
        }
      }
      return stops[stops.length - 1]![1];
    }
    default:
      warn(`unsupported expression operator "${String(op)}" (a limit of this stand-in, not necessarily a fault in the app)`);
      return null;
  }
}

/* ------------------------------------------------------------------ */
/* Sources                                                             */
/* ------------------------------------------------------------------ */

class StubSource {
  id: string;
  type = 'geojson';
  data: Json;
  cluster: boolean;
  clusterRadius: number;
  clusterMaxZoom: number;
  clusterProperties: Json;
  map: StubMap;
  constructor(id: string, spec: Json, map: StubMap) {
    this.id = id;
    this.map = map;
    this.data = spec.data ?? { type: 'FeatureCollection', features: [] };
    this.cluster = !!spec.cluster;
    this.clusterRadius = spec.clusterRadius ?? 50;
    this.clusterMaxZoom = spec.clusterMaxZoom ?? 14;
    this.clusterProperties = spec.clusterProperties ?? {};
  }
  setData(data: Json): this {
    this.data = data;
    this.map.invalidate();
    return this;
  }
  features(): Json[] {
    return Array.isArray(this.data?.features) ? this.data.features : [];
  }
  getClusterExpansionZoom(_clusterId: number): Promise<number> {
    return Promise.resolve(Math.min(this.clusterMaxZoom + 1, this.map.getZoom() + 2));
  }
}

/* ------------------------------------------------------------------ */
/* Controls and popups                                                 */
/* ------------------------------------------------------------------ */

function el(tag: string, className: string, text?: string): HTMLElement {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text !== undefined) e.textContent = text;
  return e;
}

class NavigationControl {
  container: HTMLElement | null = null;
  onAdd(map: StubMap): HTMLElement {
    const box = el('div', 'maplibregl-ctrl maplibregl-ctrl-group');
    const button = (cls: string, label: string, glyph: string, fn: () => void): HTMLElement => {
      const b = el('button', cls) as HTMLButtonElement;
      b.type = 'button';
      b.setAttribute('aria-label', label);
      b.title = label;
      b.append(el('span', 'maplibregl-ctrl-icon', glyph));
      b.addEventListener('click', fn);
      return b;
    };
    box.append(
      button('maplibregl-ctrl-zoom-in', 'Zoom in', '+', () => map.zoomIn()),
      button('maplibregl-ctrl-zoom-out', 'Zoom out', '−', () => map.zoomOut()),
      button('maplibregl-ctrl-compass', 'Reset bearing to north', '▲', () => map.resetNorth()),
    );
    this.container = box;
    return box;
  }
  onRemove(): void {
    this.container?.remove();
  }
}

class ScaleControl {
  container: HTMLElement | null = null;
  maxWidth: number;
  constructor(opts: Json = {}) {
    this.maxWidth = opts.maxWidth ?? 100;
  }
  onAdd(map: StubMap): HTMLElement {
    const box = el('div', 'maplibregl-ctrl maplibregl-ctrl-scale');
    const update = (): void => {
      const mpp = (40075016.686 * Math.cos(map.center.lat * RAD)) / (TILE * 2 ** map.zoom);
      const maxM = mpp * this.maxWidth;
      const pow = 10 ** Math.floor(Math.log10(maxM));
      const nice = [1, 2, 5, 10].map((m) => m * pow).filter((v) => v <= maxM).pop() ?? pow;
      box.style.width = `${Math.max(20, Math.round(nice / mpp))}px`;
      box.textContent = nice >= 1000 ? `${nice / 1000} km` : `${nice} m`;
    };
    map.on('move', update);
    map.on('resize', update);
    update();
    this.container = box;
    return box;
  }
  onRemove(): void {
    this.container?.remove();
  }
}

class StubAttribution {
  container: HTMLElement | null = null;
  onAdd(map: StubMap): HTMLElement {
    const box = el('div', 'maplibregl-ctrl maplibregl-ctrl-attrib maplibregl-compact');
    const button = el('button', 'maplibregl-ctrl-attrib-button') as HTMLButtonElement;
    button.type = 'button';
    button.setAttribute('aria-label', 'Toggle attribution');
    button.textContent = 'i';
    const inner = el('div', 'maplibregl-ctrl-attrib-inner');
    inner.textContent = 'Stand-in map: the real map shows the basemap style’s own attribution here.';
    button.addEventListener('click', () => box.classList.toggle('maplibregl-compact-show'));
    box.append(button, inner);
    void map;
    this.container = box;
    return box;
  }
  onRemove(): void {
    this.container?.remove();
  }
}

class StubPopup {
  opts: Json;
  node: HTMLElement;
  content: HTMLElement;
  lngLat: { lng: number; lat: number } | null = null;
  map: StubMap | null = null;
  constructor(opts: Json = {}) {
    this.opts = opts;
    this.node = el('div', 'maplibregl-popup maplibregl-popup-anchor-bottom');
    const tip = el('div', 'maplibregl-popup-tip');
    this.content = el('div', 'maplibregl-popup-content');
    if (opts.maxWidth) this.node.style.maxWidth = String(opts.maxWidth);
    this.node.append(tip, this.content);
  }
  setLngLat(ll: [number, number] | { lng: number; lat: number }): this {
    this.lngLat = Array.isArray(ll) ? { lng: ll[0], lat: ll[1] } : { lng: ll.lng, lat: ll.lat };
    this.reposition();
    return this;
  }
  setDOMContent(node: Node): this {
    this.content.replaceChildren(node);
    return this;
  }
  addTo(map: StubMap): this {
    this.map = map;
    map.popups.add(this);
    map.el.append(this.node);
    this.reposition();
    return this;
  }
  isOpen(): boolean {
    return !!this.map;
  }
  reposition(): void {
    if (!this.map || !this.lngLat) return;
    const p = this.map.project([this.lngLat.lng, this.lngLat.lat]);
    const off = typeof this.opts.offset === 'number' ? this.opts.offset : 0;
    this.node.style.left = `${p.x}px`;
    this.node.style.top = `${p.y - off}px`;
  }
  remove(): this {
    this.node.remove();
    this.map?.popups.delete(this);
    this.map = null;
    return this;
  }
}

/* ------------------------------------------------------------------ */
/* The map                                                             */
/* ------------------------------------------------------------------ */

interface Item {
  props: Json;
  geom: Json;
  x: number;
  y: number;
  /** Ring or line coordinates in pixels, for shapes. */
  rings?: [number, number][][];
}

const abbreviate = (n: number): string => (n >= 10000 ? `${Math.round(n / 1000)}k` : n >= 1000 ? `${Math.round(n / 100) / 10}k` : String(n));

class StubMap {
  opts: Json;
  el: HTMLElement;
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  corners: Record<string, HTMLElement> = {};
  center: { lng: number; lat: number };
  zoom: number;
  bearing = 0;
  pitch = 0;
  minZoom: number;
  maxZoom: number;
  W = 0;
  H = 0;
  dpr = 1;
  style: Json = null;
  styleGeneration = 0;
  loadedOnce = false;
  sources = new Map<string, StubSource>();
  layers: Json[] = [];
  images = new Map<string, { canvas: HTMLCanvasElement; pixelRatio: number; sdf: boolean }>();
  listeners = new Map<string, Listener[]>();
  projectionType = 'mercator';
  popups = new Set<StubPopup>();
  raf = 0;
  moveTimer = 0;
  removed = false;
  ro: ResizeObserver | null = null;
  clusterSeq = 1;
  drag: { x: number; y: number; moved: boolean } | null = null;
  suppressClick = false;

  constructor(opts: Json) {
    this.opts = opts;
    this.el = opts.container as HTMLElement;
    this.el.classList.add('maplibregl-map');
    this.center = { lng: opts.center?.[0] ?? 0, lat: opts.center?.[1] ?? 0 };
    this.zoom = opts.zoom ?? 0;
    this.minZoom = opts.minZoom ?? 0;
    this.maxZoom = opts.maxZoom ?? 22;

    this.canvas = document.createElement('canvas');
    this.canvas.className = 'maplibregl-canvas';
    this.canvas.setAttribute('data-stub', 'maplibre-stand-in');
    const ctx = this.canvas.getContext('2d');
    if (!ctx) throw new Error('2D canvas is not available');
    this.ctx = ctx;
    const controls = el('div', 'maplibregl-control-container');
    for (const pos of ['top-left', 'top-right', 'bottom-left', 'bottom-right']) {
      const c = el('div', `maplibregl-ctrl-${pos}`);
      this.corners[pos] = c;
      controls.append(c);
    }
    this.el.append(this.canvas, controls);

    this.bindInput();
    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(this.el);
    this.measure();

    if (opts.attributionControl !== false) this.addControl(new StubAttribution(), 'bottom-right');
    diag.maps.push(this);
    this.loadStyle(opts.style);
  }

  /* ---- events ---- */
  on(type: string, fn: Listener): this {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
    return this;
  }
  off(type: string, fn: Listener): this {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((f) => f !== fn));
    return this;
  }
  fire(type: string, ev: Json = {}): void {
    for (const fn of (this.listeners.get(type) ?? []).slice()) fn({ type, target: this, ...ev });
  }

  /* ---- style ---- */
  loadStyle(style: Json): void {
    const gen = ++this.styleGeneration;
    this.sources.clear();
    this.layers = [];
    this.images.clear();
    const done = (json: Json): void => {
      if (this.removed || gen !== this.styleGeneration) return;
      this.style = json;
      this.invalidate();
      this.fire('style.load');
      this.fire('data', { dataType: 'style' });
      if (!this.loadedOnce) {
        this.loadedOnce = true;
        this.fire('load');
      }
    };
    if (typeof style === 'string') {
      fetch(style)
        .then((r) => {
          if (!r.ok) throw new Error(`Failed to load the style (HTTP ${r.status})`);
          return r.json();
        })
        .then(done)
        .catch((e) => {
          if (this.removed || gen !== this.styleGeneration) return;
          this.fire('error', { error: e instanceof Error ? e : new Error(String(e)) });
        });
    } else {
      setTimeout(() => done(style), 0);
    }
  }
  setStyle(style: Json, _options?: Json): this {
    diag.moves.push({ kind: 'setStyle', style: typeof style === 'string' ? style : '(object)' });
    this.loadStyle(style);
    return this;
  }
  getStyle(): Json {
    if (!this.style) return undefined;
    return { ...this.style, layers: [...(this.style.layers ?? []), ...this.layers] };
  }
  addSource(id: string, spec: Json): this {
    this.sources.set(id, new StubSource(id, spec, this));
    return this;
  }
  getSource(id: string): StubSource | undefined {
    return this.sources.get(id);
  }
  addLayer(spec: Json): this {
    if (!this.sources.has(spec.source)) throw new Error(`Source "${spec.source}" not found for layer "${spec.id}"`);
    this.layers.push(spec);
    this.invalidate();
    return this;
  }
  getLayer(id: string): Json {
    return this.layers.find((l) => l.id === id);
  }
  hasImage(id: string): boolean {
    return this.images.has(id);
  }
  addImage(id: string, image: ImageData, options: Json = {}): void {
    const c = document.createElement('canvas');
    c.width = image.width;
    c.height = image.height;
    c.getContext('2d')!.putImageData(image, 0, 0);
    this.images.set(id, { canvas: c, pixelRatio: options.pixelRatio ?? 1, sdf: !!options.sdf });
  }
  setProjection(p: { type: string }): this {
    this.projectionType = p.type;
    diag.moves.push({ kind: 'setProjection', type: p.type });
    this.invalidate();
    return this;
  }
  getProjection(): { type: string } {
    return { type: this.projectionType };
  }

  /* ---- controls ---- */
  addControl(ctrl: Json, position = 'top-right'): this {
    const node = ctrl.onAdd(this) as HTMLElement;
    const corner = this.corners[position]!;
    if (position.startsWith('bottom')) corner.prepend(node);
    else corner.append(node);
    return this;
  }

  /* ---- camera ---- */
  measure(): boolean {
    const w = this.el.clientWidth;
    const h = this.el.clientHeight;
    const dpr = window.devicePixelRatio || 1;
    const changed = w !== this.W || h !== this.H || dpr !== this.dpr;
    this.W = w;
    this.H = h;
    this.dpr = dpr;
    this.canvas.width = Math.max(1, Math.round(w * dpr));
    this.canvas.height = Math.max(1, Math.round(h * dpr));
    this.canvas.style.width = `${w}px`;
    this.canvas.style.height = `${h}px`;
    return changed;
  }
  resize(): this {
    if (this.removed) return this;
    if (this.measure()) {
      this.fire('movestart');
      this.fire('move');
      this.fire('resize');
      this.invalidate();
      this.scheduleMoveEnd();
    }
    return this;
  }
  private scheduleMoveEnd(): void {
    if (this.moveTimer) window.clearTimeout(this.moveTimer);
    this.moveTimer = window.setTimeout(() => {
      this.moveTimer = 0;
      if (!this.removed) this.fire('moveend');
    }, 60);
  }
  private moved(): void {
    this.invalidate();
    this.fire('movestart');
    this.fire('move');
    this.scheduleMoveEnd();
  }
  getCenter(): { lng: number; lat: number } {
    return { lng: this.center.lng, lat: this.center.lat };
  }
  getZoom(): number {
    return this.zoom;
  }
  getBearing(): number {
    return this.bearing;
  }
  getPitch(): number {
    return this.pitch;
  }
  getCanvas(): HTMLCanvasElement {
    return this.canvas;
  }
  getContainer(): HTMLElement {
    return this.el;
  }
  getBounds(): Json {
    const ws = TILE * 2 ** this.zoom;
    const cx = worldX(this.center.lng);
    const cy = worldY(this.center.lat);
    const west = lngFromWorld(cx - this.W / 2 / ws);
    const east = lngFromWorld(cx + this.W / 2 / ws);
    const north = latFromWorld(Math.max(0, cy - this.H / 2 / ws));
    const south = latFromWorld(Math.min(1, cy + this.H / 2 / ws));
    return { getWest: () => west, getEast: () => east, getNorth: () => north, getSouth: () => south };
  }
  project(ll: [number, number]): { x: number; y: number } {
    const ws = TILE * 2 ** this.zoom;
    return { x: (worldX(ll[0]) - worldX(this.center.lng)) * ws + this.W / 2, y: (worldY(ll[1]) - worldY(this.center.lat)) * ws + this.H / 2 };
  }
  unproject(p: { x: number; y: number }): { lng: number; lat: number } {
    const ws = TILE * 2 ** this.zoom;
    return { lng: lngFromWorld(worldX(this.center.lng) + (p.x - this.W / 2) / ws), lat: latFromWorld(worldY(this.center.lat) + (p.y - this.H / 2) / ws) };
  }
  private clampZoom(z: number): number {
    return Math.max(this.minZoom, Math.min(this.maxZoom, z));
  }
  easeTo(o: Json): this {
    // What MapLibre 5 does with "around" (read in src/ui/camera.ts and src/geo/projection/globe_camera_helper.ts, not run): while the
    // globe is drawn it cannot ease about a point, logs the warning below once and eases without the point; flat, it keeps the
    // point where it is on the screen. The stand-in imitates exactly that, so a request that would trigger the warning in
    // MapLibre triggers it here.
    const drawnAsGlobe = this.projectionType === 'globe' && this.zoom < GLOBE_DRAWN_FLAT_FROM_ZOOM;
    const around = o.around ? (Array.isArray(o.around) ? { lng: o.around[0], lat: o.around[1] } : { lng: o.around.lng, lat: o.around.lat }) : null;
    if (around && drawnAsGlobe) warn('Easing around a point is not supported under globe projection.');
    diag.moves.push({ kind: 'easeTo', center: o.center ?? null, zoom: o.zoom ?? null, around: o.around ?? null });
    const pinned = around && !drawnAsGlobe && !o.center ? this.project([around.lng, around.lat]) : null;
    if (o.center) this.center = Array.isArray(o.center) ? { lng: o.center[0], lat: clampLat(o.center[1]) } : { lng: o.center.lng, lat: clampLat(o.center.lat) };
    if (typeof o.zoom === 'number') this.zoom = this.clampZoom(o.zoom);
    if (around && pinned) {
      // Put the point back under the same pixel: in world coordinates, the centre is the point minus its pixel offset from the middle.
      const ws = TILE * 2 ** this.zoom;
      this.center = { lng: lngFromWorld(worldX(around.lng) - (pinned.x - this.W / 2) / ws), lat: clampLat(latFromWorld(worldY(around.lat) - (pinned.y - this.H / 2) / ws)) };
    }
    this.moved();
    return this;
  }
  jumpTo(o: Json): this {
    return this.easeTo(o);
  }
  fitBounds(b: [[number, number], [number, number]], o: Json = {}): this {
    diag.moves.push({ kind: 'fitBounds', bounds: b });
    const pad = typeof o.padding === 'number' ? { top: o.padding, bottom: o.padding, left: o.padding, right: o.padding } : { top: 0, bottom: 0, left: 0, right: 0, ...(o.padding ?? {}) };
    const [[w, s], [e, n]] = b;
    const availW = Math.max(40, this.W - pad.left - pad.right);
    const availH = Math.max(40, this.H - pad.top - pad.bottom);
    const spanX = Math.max(1e-9, worldX(e) - worldX(w));
    const spanY = Math.max(1e-9, worldY(s) - worldY(n));
    let z = Math.min(Math.log2(availW / (TILE * spanX)), Math.log2(availH / (TILE * spanY)));
    z = Math.min(z, typeof o.maxZoom === 'number' ? o.maxZoom : this.maxZoom);
    this.zoom = this.clampZoom(z);
    const ws = TILE * 2 ** this.zoom;
    const midX = (worldX(w) + worldX(e)) / 2;
    const midY = (worldY(s) + worldY(n)) / 2;
    // The visible area is offset from the canvas centre by the padding; move the map centre to compensate.
    const dx = (pad.left - pad.right) / 2;
    const dy = (pad.top - pad.bottom) / 2;
    this.center = { lng: lngFromWorld(midX - dx / ws), lat: latFromWorld(midY - dy / ws) };
    this.moved();
    return this;
  }
  zoomIn(): this {
    return this.easeTo({ zoom: this.zoom + 1 });
  }
  zoomOut(): this {
    return this.easeTo({ zoom: this.zoom - 1 });
  }
  resetNorth(): this {
    this.bearing = 0;
    this.pitch = 0;
    this.moved();
    return this;
  }

  /* ---- input ---- */
  private bindInput(): void {
    const c = this.canvas;
    c.style.touchAction = 'none';
    const point = (e: MouseEvent): { x: number; y: number } => {
      const r = c.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };
    c.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const p = point(e);
        const before = this.unproject(p);
        this.zoom = this.clampZoom(this.zoom - e.deltaY * 0.0025);
        // Keep the point under the cursor where it was.
        const after = this.unproject(p);
        this.center = { lng: this.center.lng + (before.lng - after.lng), lat: clampLat(this.center.lat + (before.lat - after.lat)) };
        this.moved();
      },
      { passive: false },
    );
    c.addEventListener('pointerdown', (e) => {
      this.drag = { x: e.clientX, y: e.clientY, moved: false };
      this.suppressClick = false;
      try {
        c.setPointerCapture(e.pointerId);
      } catch {
        /* not essential */
      }
    });
    c.addEventListener('pointermove', (e) => {
      if (this.drag && e.buttons) {
        const dx = e.clientX - this.drag.x;
        const dy = e.clientY - this.drag.y;
        if (!this.drag.moved && Math.hypot(dx, dy) < 5) return;
        this.drag.moved = true;
        this.suppressClick = true;
        const ws = TILE * 2 ** this.zoom;
        this.center = { lng: this.center.lng - (dx / ws) * 360, lat: clampLat(latFromWorld(worldY(this.center.lat) - dy / ws)) };
        this.drag.x = e.clientX;
        this.drag.y = e.clientY;
        this.moved();
        return;
      }
      const p = point(e);
      this.fire('mousemove', { point: p, lngLat: this.unproject(p), originalEvent: e });
    });
    const end = (): void => {
      this.drag = null;
    };
    c.addEventListener('pointerup', end);
    c.addEventListener('pointercancel', end);
    // MapLibre's double-click zoom (src/ui/handler/click_zoom.ts, read, not run) eases the zoom by one level about the clicked point.
    c.addEventListener('dblclick', (e) => {
      this.easeTo({ duration: 300, zoom: this.zoom + (e.shiftKey ? -1 : 1), around: this.unproject(point(e)) });
    });
    c.addEventListener('click', (e) => {
      if (this.suppressClick) {
        this.suppressClick = false;
        return;
      }
      const p = point(e);
      this.fire('click', { point: p, lngLat: this.unproject(p), originalEvent: e });
    });
  }

  /* ---- drawing ---- */
  invalidate(): void {
    if (this.removed || this.raf) return;
    this.raf = window.requestAnimationFrame(() => {
      this.raf = 0;
      this.draw();
    });
  }

  private pointItems(src: StubSource): Item[] {
    const ws = TILE * 2 ** this.zoom;
    const cx = worldX(this.center.lng);
    const cy = worldY(this.center.lat);
    const pts: Item[] = [];
    for (const f of src.features()) {
      const t = f.geometry?.type;
      const coords: number[][] | null = t === 'Point' ? [f.geometry.coordinates] : t === 'MultiPoint' ? f.geometry.coordinates : null;
      if (!coords) continue;
      for (const c of coords) {
        for (const off of [-360, 0, 360]) {
          const x = (worldX(c[0]! + off) - cx) * ws + this.W / 2;
          const y = (worldY(c[1]!) - cy) * ws + this.H / 2;
          if (x < -60 || x > this.W + 60 || y < -60 || y > this.H + 60) continue;
          pts.push({ props: f.properties ?? {}, geom: { type: 'Point', coordinates: [c[0]! + off, c[1]!] }, x, y });
        }
      }
    }
    if (!src.cluster || this.zoom > src.clusterMaxZoom) return pts;
    const r = src.clusterRadius;
    const cells = new Map<string, Item[]>();
    for (const p of pts) {
      const k = `${Math.floor(p.x / r)}:${Math.floor(p.y / r)}`;
      const list = cells.get(k);
      if (list) list.push(p);
      else cells.set(k, [p]);
    }
    const out: Item[] = [];
    for (const members of cells.values()) {
      if (members.length === 1) {
        out.push(members[0]!);
        continue;
      }
      const x = members.reduce((s, m) => s + m.x, 0) / members.length;
      const y = members.reduce((s, m) => s + m.y, 0) / members.length;
      const ll = this.unproject({ x, y });
      const props: Json = { cluster: true, cluster_id: this.clusterSeq++, point_count: members.length, point_count_abbreviated: abbreviate(members.length) };
      for (const [name, spec] of Object.entries(src.clusterProperties as Record<string, Json>)) {
        // Only the ['+', ['get', key]] reducer is used by the app.
        const key = Array.isArray(spec) && Array.isArray(spec[1]) ? String(spec[1][1]) : '';
        props[name] = members.reduce((s, m) => s + (Number(m.props[key]) || 0), 0);
      }
      out.push({ props, geom: { type: 'Point', coordinates: [ll.lng, ll.lat] }, x, y });
    }
    return out;
  }

  private shapeItems(src: StubSource): Item[] {
    const ws = TILE * 2 ** this.zoom;
    const cx = worldX(this.center.lng);
    const cy = worldY(this.center.lat);
    const proj = (c: number[]): [number, number] => [(worldX(c[0]!) - cx) * ws + this.W / 2, (worldY(c[1]!) - cy) * ws + this.H / 2];
    const out: Item[] = [];
    for (const f of src.features()) {
      const g2 = f.geometry;
      if (!g2) continue;
      let rings: [number, number][][] | null = null;
      if (g2.type === 'Polygon') rings = g2.coordinates.map((r: number[][]) => r.map(proj));
      else if (g2.type === 'MultiPolygon') rings = g2.coordinates.flatMap((p: number[][][]) => p.map((r) => r.map(proj)));
      else if (g2.type === 'LineString') rings = [g2.coordinates.map(proj)];
      else if (g2.type === 'MultiLineString') rings = g2.coordinates.map((r: number[][]) => r.map(proj));
      if (!rings) continue;
      out.push({ props: f.properties ?? {}, geom: g2, x: 0, y: 0, rings });
    }
    return out;
  }

  /** The items a layer draws right now (cluster-expanded, filtered) plus the evaluation context factory. */
  layerItems(spec: Json): { items: Item[]; ctx: (it: Item) => EvalCtx; asked: Map<string, [number, number]> } {
    const src = this.sources.get(spec.source);
    const asked = new Map<string, [number, number]>();
    const make = (it: Item): EvalCtx => ({ props: it.props, zoom: this.zoom, geomType: it.geom?.type ?? '', asked });
    if (!src) return { items: [], ctx: make, asked };
    const raw = spec.type === 'fill' || spec.type === 'line' ? this.shapeItems(src) : this.pointItems(src);
    const items = spec.filter ? raw.filter((it) => !!evaluate(spec.filter, make(it))) : raw;
    return { items, ctx: make, asked };
  }

  private draw(): void {
    if (this.removed) return;
    const { ctx, W, H } = this;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    let bg = '#0b0f14';
    for (const l of this.style?.layers ?? []) {
      if (l.type === 'background' && typeof l.paint?.['background-color'] === 'string') bg = l.paint['background-color'];
    }
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, W, H);

    // A graticule every 30 degrees, so a screenshot shows where the view is.
    ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(130,150,170,0.14)';
    ctx.fillStyle = 'rgba(150,165,180,0.5)';
    ctx.font = '10px sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    for (let lon = -540; lon <= 540; lon += 30) {
      const p = this.project([lon, 0]);
      if (p.x < -2 || p.x > W + 2) continue;
      ctx.beginPath();
      ctx.moveTo(p.x, 0);
      ctx.lineTo(p.x, H);
      ctx.stroke();
      const w = ((((lon + 180) % 360) + 360) % 360) - 180;
      ctx.fillText(`${w}°`, p.x + 3, H - 70);
    }
    for (let lat = -60; lat <= 60; lat += 30) {
      const p = this.project([0, lat]);
      if (p.y < -2 || p.y > H + 2) continue;
      ctx.beginPath();
      ctx.moveTo(0, p.y);
      ctx.lineTo(W, p.y);
      ctx.stroke();
      ctx.fillText(`${lat}°`, 4, p.y + 2);
    }

    const labelRects: [number, number, number, number][] = [];
    for (const spec of this.layers) this.drawLayer(spec, labelRects);

    ctx.fillStyle = 'rgba(150,165,180,0.55)';
    ctx.font = '10px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.fillText(`SANDBOX STAND-IN MAP · not MapLibre · ${this.projectionType === 'globe' ? 'globe requested, drawn flat · ' : ''}z${this.zoom.toFixed(1)}`, W / 2, 96);
    for (const p of this.popups) p.reposition();
  }

  private drawLayer(spec: Json, labelRects: [number, number, number, number][]): void {
    const { items, ctx: mk, asked } = this.layerItems(spec);
    const c = this.ctx;
    const paint = spec.paint ?? {};
    const layout = spec.layout ?? {};
    for (const it of items) {
      const e = mk(it);
      if (spec.type === 'circle') {
        const r = Number(evaluate(paint['circle-radius'] ?? 5, e)) || 0;
        c.globalAlpha = clamp01(Number(evaluate(paint['circle-opacity'] ?? 1, e)));
        c.fillStyle = String(evaluate(paint['circle-color'] ?? '#888', e));
        c.beginPath();
        c.arc(it.x, it.y, Math.max(0, r), 0, Math.PI * 2);
        c.fill();
        const sw = Number(evaluate(paint['circle-stroke-width'] ?? 0, e)) || 0;
        if (sw > 0) {
          c.globalAlpha = clamp01(Number(evaluate(paint['circle-stroke-opacity'] ?? 1, e)));
          c.strokeStyle = String(evaluate(paint['circle-stroke-color'] ?? '#000', e));
          c.lineWidth = sw;
          c.stroke();
        }
        c.globalAlpha = 1;
      } else if (spec.type === 'symbol') {
        const name = evaluate(layout['icon-image'], e);
        const img = typeof name === 'string' ? this.images.get(name) : undefined;
        if (typeof name === 'string' && !img) warn(`layer "${spec.id}" uses the icon "${name}", which was never registered`);
        if (img) {
          const size = Number(evaluate(layout['icon-size'] ?? 1, e)) || 1;
          const px = (img.canvas.width * size) / img.pixelRatio;
          const rot = Number(evaluate(layout['icon-rotate'] ?? 0, e)) || 0;
          const tint = document.createElement('canvas');
          tint.width = img.canvas.width;
          tint.height = img.canvas.height;
          const t = tint.getContext('2d')!;
          t.drawImage(img.canvas, 0, 0);
          t.globalCompositeOperation = 'source-in';
          t.fillStyle = String(evaluate(paint['icon-color'] ?? '#fff', e));
          t.fillRect(0, 0, tint.width, tint.height);
          c.save();
          c.globalAlpha = clamp01(Number(evaluate(paint['icon-opacity'] ?? 1, e)));
          c.translate(it.x, it.y);
          c.rotate(rot * RAD);
          c.drawImage(tint, -px / 2, -px / 2, px, px);
          c.restore();
        }
        const field = layout['text-field'] === undefined ? '' : evaluate(layout['text-field'], e);
        const text = field === null || field === undefined ? '' : String(field);
        if (text) {
          const size = Number(evaluate(layout['text-size'] ?? 16, e)) || 16;
          const off = (layout['text-offset'] as number[] | undefined) ?? [0, 0];
          const anchorTop = layout['text-anchor'] === 'top';
          c.font = `${size}px sans-serif`;
          c.textAlign = 'center';
          c.textBaseline = anchorTop ? 'top' : 'middle';
          const tx = it.x + off[0]! * size;
          const ty = it.y + off[1]! * size;
          const w = c.measureText(text).width;
          const rect: [number, number, number, number] = [tx - w / 2, anchorTop ? ty : ty - size / 2, tx + w / 2, (anchorTop ? ty : ty - size / 2) + size];
          const overlaps = labelRects.some((r) => rect[0] < r[2] && rect[2] > r[0] && rect[1] < r[3] && rect[3] > r[1]);
          if (layout['text-allow-overlap'] || !overlaps) {
            labelRects.push(rect);
            const halo = Number(paint['text-halo-width'] ?? 0);
            if (halo > 0) {
              c.lineWidth = halo * 2;
              c.strokeStyle = String(paint['text-halo-color'] ?? '#000');
              c.strokeText(text, tx, ty);
            }
            c.fillStyle = String(evaluate(paint['text-color'] ?? '#fff', e));
            c.fillText(text, tx, ty);
          }
        }
      } else if (spec.type === 'fill' && it.rings) {
        c.globalAlpha = clamp01(Number(evaluate(paint['fill-opacity'] ?? 1, e)));
        c.fillStyle = String(evaluate(paint['fill-color'] ?? '#888', e));
        c.beginPath();
        for (const ring of it.rings) ring.forEach(([x, y], i) => (i === 0 ? c.moveTo(x, y) : c.lineTo(x, y)));
        c.fill('evenodd');
        c.globalAlpha = 1;
      } else if (spec.type === 'line' && it.rings) {
        c.globalAlpha = clamp01(Number(evaluate(paint['line-opacity'] ?? 1, e)));
        c.strokeStyle = String(evaluate(paint['line-color'] ?? '#888', e));
        c.lineWidth = Number(evaluate(paint['line-width'] ?? 1, e)) || 1;
        c.beginPath();
        for (const ring of it.rings) ring.forEach(([x, y], i) => (i === 0 ? c.moveTo(x, y) : c.lineTo(x, y)));
        c.stroke();
        c.globalAlpha = 1;
      }
    }
    // A property the layer asks for that none of its features carry is a mismatch between the data and the drawing rules.
    for (const [k, [present, absent]] of asked) {
      if (present === 0 && absent > 0) warn(`layer "${spec.id}" asks for the feature property "${k}", but none of its ${absent} features has it`);
    }
  }

  /* ---- hit testing ---- */
  queryRenderedFeatures(geometry: [[number, number], [number, number]], options: Json = {}): Json[] {
    const [[ax, ay], [bx, by]] = geometry;
    const x0 = Math.min(ax, bx);
    const x1 = Math.max(ax, bx);
    const y0 = Math.min(ay, by);
    const y1 = Math.max(ay, by);
    const want: string[] | undefined = options.layers;
    const specs = (want ? this.layers.filter((l) => want.includes(l.id)) : this.layers).slice().reverse();
    const out: Json[] = [];
    for (const spec of specs) {
      const { items } = this.layerItems(spec);
      for (const it of items.slice().reverse()) {
        let hit = false;
        if (it.rings) {
          const probe: [number, number][] = [[(x0 + x1) / 2, (y0 + y1) / 2], [x0, y0], [x1, y0], [x0, y1], [x1, y1]];
          hit = spec.type === 'fill' ? probe.some((p) => inRings(p, it.rings!)) : distToRings([(x0 + x1) / 2, (y0 + y1) / 2], it.rings) <= 6;
        } else if (spec.type === 'circle' || spec.type === 'symbol') {
          hit = it.x >= x0 && it.x <= x1 && it.y >= y0 && it.y <= y1;
        }
        if (hit) out.push({ type: 'Feature', properties: it.props, geometry: it.geom, source: spec.source, layer: { id: spec.id }, state: {} });
      }
    }
    return out;
  }

  remove(): void {
    this.removed = true;
    this.ro?.disconnect();
    if (this.raf) window.cancelAnimationFrame(this.raf);
    if (this.moveTimer) window.clearTimeout(this.moveTimer);
    for (const p of [...this.popups]) p.remove();
    this.canvas.remove();
    for (const c of Object.values(this.corners)) c.parentElement?.remove();
    this.el.classList.remove('maplibregl-map');
    this.listeners.clear();
    const i = diag.maps.indexOf(this);
    if (i >= 0) diag.maps.splice(i, 1);
  }
}

const clamp01 = (n: number): number => (Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 1);

function inRings(p: [number, number], rings: [number, number][][]): boolean {
  let inside = false;
  for (const ring of rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i]!;
      const [xj, yj] = ring[j]!;
      if (yi > p[1] !== yj > p[1] && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) inside = !inside;
    }
  }
  return inside;
}

function distToRings(p: [number, number], rings: [number, number][][]): number {
  let best = Infinity;
  for (const ring of rings) {
    for (let i = 1; i < ring.length; i++) {
      const [x1, y1] = ring[i - 1]!;
      const [x2, y2] = ring[i]!;
      const dx = x2 - x1;
      const dy = y2 - y1;
      const t = dx === 0 && dy === 0 ? 0 : Math.max(0, Math.min(1, ((p[0] - x1) * dx + (p[1] - y1) * dy) / (dx * dx + dy * dy)));
      best = Math.min(best, Math.hypot(p[0] - (x1 + t * dx), p[1] - (y1 + t * dy)));
    }
  }
  return best;
}

/* ------------------------------------------------------------------ */
/* Helpers for the browser test (not part of MapLibre)                 */
/* ------------------------------------------------------------------ */

g.__mapStub.view = () => {
  const m: StubMap | undefined = diag.maps[0];
  if (!m) return null;
  const b = m.getBounds();
  return { center: m.getCenter(), zoom: m.getZoom(), projection: m.projectionType, bounds: [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()], size: [m.W, m.H] };
};
/** What a layer is drawing, as page coordinates a test can click on. */
g.__mapStub.rendered = (layerId: string) => {
  const m: StubMap | undefined = diag.maps[0];
  const spec = m?.getLayer(layerId);
  if (!m || !spec) return [];
  const r = m.canvas.getBoundingClientRect();
  return m.layerItems(spec).items.map((it) => ({ x: r.left + it.x, y: r.top + it.y, props: it.props }));
};
/** Page coordinates to a map position and back, so a test can double-click somewhere and know where that was. */
g.__mapStub.pageToLngLat = (x: number, y: number) => {
  const m = diag.maps[0] as StubMap;
  const r = m.canvas.getBoundingClientRect();
  return m.unproject({ x: x - r.left, y: y - r.top });
};
g.__mapStub.lngLatToPage = (lng: number, lat: number) => {
  const m = diag.maps[0] as StubMap;
  const r = m.canvas.getBoundingClientRect();
  const p = m.project([lng, lat]);
  return { x: r.left + p.x, y: r.top + p.y };
};
/** The glide MapLibre starts after a zoom or rotate gesture ends (src/ui/handler_inertia.ts, read, not run): a point to ease about, and noMoveStart. */
g.__mapStub.glide = (kind: 'zoom' | 'rotate') => {
  const m = diag.maps[0] as StubMap;
  m.easeTo(kind === 'zoom' ? { duration: 500, zoom: m.getZoom() + 0.6, around: m.getCenter(), noMoveStart: true, freezeElevation: true } : { duration: 400, bearing: 35, around: m.getCenter(), noMoveStart: true });
};
/** The map's own easeTo, not whatever the app has put in front of it: the negative control that shows the stand-in really does warn. */
g.__mapStub.rawEaseTo = (o: Json) => {
  const m = diag.maps[0] as StubMap;
  return (StubMap.prototype.easeTo as (this: StubMap, o: Json) => StubMap).call(m, o);
};
g.__mapStub.layerIds = () => (diag.maps[0] ? (diag.maps[0] as StubMap).layers.map((l) => l.id) : []);
g.__mapStub.sourceCount = (id: string) => (diag.maps[0] as StubMap | undefined)?.getSource(id)?.features().length ?? null;
g.__mapStub.popupText = () => [...document.querySelectorAll('.maplibregl-popup-content')].map((n) => n.textContent ?? '');

const maplibregl = { Map: StubMap, Popup: StubPopup, NavigationControl, ScaleControl, version: 'sandbox-stand-in' };
export default maplibregl;
export { StubMap as Map, StubPopup as Popup, NavigationControl, ScaleControl };
