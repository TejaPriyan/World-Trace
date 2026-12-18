/**
 * SANDBOX TYPE SHIMS. The sandbox could not install @types/react, next, lucide-react, maplibre-gl, hls.js or dashjs, so
 * the interface code (TSX) could not be checked against their real type definitions. These shims describe, loosely,
 * the small part of each that this project uses, so `tsc -p verify/tsconfig.verify.json` can still catch mistakes in
 * the project's OWN types: wrong prop names, missing fields, null handling, bad imports.
 *
 * They are deliberately permissive wherever they are unsure. A clean run therefore does NOT prove the code satisfies
 * the real @types/react or Next.js types. `npm run typecheck` and `npm run build` on a machine with the real packages
 * is the check that counts, and has not been run.
 */

declare module 'react/jsx-runtime' {
  import type { ReactElement, ReactNode, Key } from 'react';
  export function jsx(type: unknown, props: unknown, key?: Key): ReactElement;
  export function jsxs(type: unknown, props: unknown, key?: Key): ReactElement;
  export const Fragment: unique symbol;
  export namespace JSX {
    type Element = ReactElement;
    // Like @types/react 19: a component may return any ReactNode, not only an element or null.
    type ElementType = string | ((props: any) => ReactNode) | (new (props: any) => import('react').Component<any, any>);
    interface ElementClass {
      render(): ReactNode;
    }
    interface ElementAttributesProperty {
      props: {};
    }
    interface ElementChildrenAttribute {
      children: {};
    }
    interface IntrinsicAttributes {
      key?: Key | null | undefined;
    }
    interface DOMAttrs<T> {
      className?: string;
      id?: string;
      style?: import('react').CSSProperties;
      children?: ReactNode;
      ref?: import('react').Ref<T>;
      onClick?: (e: import('react').MouseEvent<T>) => void;
      onChange?: (e: import('react').ChangeEvent<T>) => void;
      onInput?: (e: import('react').FormEvent<T>) => void;
      onSubmit?: (e: import('react').FormEvent<T>) => void;
      onKeyDown?: (e: import('react').KeyboardEvent<T>) => void;
      onKeyUp?: (e: import('react').KeyboardEvent<T>) => void;
      onFocus?: (e: import('react').FocusEvent<T>) => void;
      onBlur?: (e: import('react').FocusEvent<T>) => void;
      onPointerDown?: (e: import('react').PointerEvent<T>) => void;
      onPointerMove?: (e: import('react').PointerEvent<T>) => void;
      onPointerUp?: (e: import('react').PointerEvent<T>) => void;
      onMouseEnter?: (e: import('react').MouseEvent<T>) => void;
      onMouseLeave?: (e: import('react').MouseEvent<T>) => void;
      onLoad?: (e: import('react').SyntheticEvent<T>) => void;
      onError?: (e: import('react').SyntheticEvent<T>) => void;
      onToggle?: (e: import('react').SyntheticEvent<T>) => void;
      onCancel?: (e: import('react').SyntheticEvent<T>) => void;
      onClose?: (e: import('react').SyntheticEvent<T>) => void;
      [attribute: string]: any;
    }
    type IntrinsicElements = { [K in keyof HTMLElementTagNameMap]: DOMAttrs<HTMLElementTagNameMap[K]> } & { [K in keyof SVGElementTagNameMap]: DOMAttrs<SVGElementTagNameMap[K]> };
  }
}

declare module 'react' {
  export type Key = string | number | bigint;
  export type ReactNode = ReactElement | string | number | bigint | boolean | null | undefined | Iterable<ReactNode>;
  export interface ReactElement<P = any> {
    type: unknown;
    props: P;
    key: string | null;
  }
  export interface FunctionComponent<P = {}> {
    (props: P): ReactNode;
    displayName?: string;
  }
  export interface ComponentClass<P = {}> {
    new (props: P): Component<P, any>;
  }
  export type ComponentType<P = {}> = ComponentClass<P> | FunctionComponent<P>;
  export interface ErrorInfo {
    componentStack?: string | null;
    digest?: string | null;
  }
  export class Component<P = {}, S = {}> {
    constructor(props: P);
    props: Readonly<P>;
    state: Readonly<S>;
    setState(state: Partial<S> | ((prev: Readonly<S>, props: Readonly<P>) => Partial<S> | null) | null, callback?: () => void): void;
    render(): ReactNode;
    componentDidCatch?(error: Error, info: ErrorInfo): void;
    componentDidMount?(): void;
    componentWillUnmount?(): void;
  }

  export type Dispatch<A> = (value: A) => void;
  export type SetStateAction<S> = S | ((prev: S) => S);
  export function useState<S>(initial: S | (() => S)): [S, Dispatch<SetStateAction<S>>];
  export function useState<S = undefined>(): [S | undefined, Dispatch<SetStateAction<S | undefined>>];
  export function useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void;
  export function useLayoutEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void;
  export function useMemo<T>(factory: () => T, deps: readonly unknown[]): T;
  export function useCallback<T extends (...args: any[]) => any>(callback: T, deps: readonly unknown[]): T;
  export interface RefObject<T> {
    current: T;
  }
  export function useRef<T>(initial: T): RefObject<T>;
  export function useRef<T>(initial: T | null): RefObject<T | null>;
  export function useRef<T = undefined>(): RefObject<T | undefined>;
  export type RefCallback<T> = (instance: T | null) => void;
  export type Ref<T> = RefCallback<T> | RefObject<T | null> | null;
  export function useSyncExternalStore<T>(subscribe: (onChange: () => void) => () => void, getSnapshot: () => T, getServerSnapshot?: () => T): T;
  export function useId(): string;
  export interface Context<T> {
    Provider: FunctionComponent<{ value: T; children?: ReactNode }>;
    displayName?: string;
  }
  export function createContext<T>(defaultValue: T): Context<T>;
  export function useContext<T>(context: Context<T>): T;
  export function lazy<T extends ComponentType<any>>(load: () => Promise<{ default: T }>): T;
  export const Suspense: FunctionComponent<{ fallback?: ReactNode; children?: ReactNode }>;
  export function createElement(type: unknown, props?: unknown, ...children: unknown[]): ReactElement;

  // Like csstype: a numeric value is fine where the DOM type says string (opacity, zIndex, flexGrow...).
  export type CSSProperties = { [K in keyof CSSStyleDeclaration]?: CSSStyleDeclaration[K] extends string ? string | number : CSSStyleDeclaration[K] } & {
    [custom: `--${string}`]: string | number | undefined;
  };

  export interface SyntheticEvent<T = Element, E = Event> {
    currentTarget: T;
    target: EventTarget;
    nativeEvent: E;
    bubbles: boolean;
    preventDefault(): void;
    stopPropagation(): void;
    isDefaultPrevented(): boolean;
  }
  export interface ChangeEvent<T = Element> extends SyntheticEvent<T> {
    target: EventTarget & T;
  }
  export type FormEvent<T = Element> = SyntheticEvent<T>;
  export type FocusEvent<T = Element> = SyntheticEvent<T, globalThis.FocusEvent>;
  export interface KeyboardEvent<T = Element> extends SyntheticEvent<T, globalThis.KeyboardEvent> {
    key: string;
    code: string;
    shiftKey: boolean;
    ctrlKey: boolean;
    metaKey: boolean;
    altKey: boolean;
    repeat: boolean;
  }
  export interface MouseEvent<T = Element> extends SyntheticEvent<T, globalThis.MouseEvent> {
    clientX: number;
    clientY: number;
    button: number;
    shiftKey: boolean;
    ctrlKey: boolean;
    metaKey: boolean;
    altKey: boolean;
  }
  export interface PointerEvent<T = Element> extends MouseEvent<T> {
    pointerId: number;
    pointerType: string;
  }

  export interface HTMLAttributes<T> {
    className?: string;
    id?: string;
    style?: CSSProperties;
    children?: ReactNode;
    title?: string;
    role?: string;
    tabIndex?: number;
    hidden?: boolean;
    onClick?: (e: MouseEvent<T>) => void;
    onKeyDown?: (e: KeyboardEvent<T>) => void;
    [attribute: `aria-${string}`]: string | number | boolean | undefined;
    [attribute: `data-${string}`]: string | number | boolean | undefined;
  }
  export interface ButtonHTMLAttributes<T> extends HTMLAttributes<T> {
    type?: 'button' | 'submit' | 'reset';
    disabled?: boolean;
    name?: string;
    value?: string | number;
    ref?: Ref<T>;
  }
  export interface SVGProps<T> extends HTMLAttributes<T> {
    ref?: Ref<T>;
    width?: number | string;
    height?: number | string;
    viewBox?: string;
    fill?: string;
    stroke?: string;
    strokeWidth?: number | string;
    strokeLinecap?: 'butt' | 'round' | 'square';
    strokeLinejoin?: 'miter' | 'round' | 'bevel';
    xmlns?: string;
  }
}

declare module 'react-dom/client' {
  import type { ReactNode } from 'react';
  export function createRoot(container: Element | DocumentFragment): { render(children: ReactNode): void; unmount(): void };
}
declare module 'react-dom/server' {
  import type { ReactNode } from 'react';
  export function renderToString(children: ReactNode): string;
}

declare module 'next' {
  export interface Metadata {
    title?: string;
    description?: string;
    applicationName?: string;
    robots?: { index?: boolean; follow?: boolean };
  }
  export interface Viewport {
    themeColor?: string;
    colorScheme?: string;
    width?: string | number;
    initialScale?: number;
    viewportFit?: 'auto' | 'cover' | 'contain';
  }
  export interface NextConfig {
    reactStrictMode?: boolean;
    poweredByHeader?: boolean;
    output?: 'standalone' | 'export';
    serverExternalPackages?: string[];
    headers?: () => Promise<{ source: string; headers: { key: string; value: string }[] }[]>;
  }
}
declare module 'next/font/google' {
  interface FontResult {
    variable: string;
    className: string;
  }
  interface FontOptions {
    subsets: string[];
    weight?: string[];
    variable?: string;
    display?: string;
  }
  export function IBM_Plex_Sans(options: FontOptions): FontResult;
  export function IBM_Plex_Mono(options: FontOptions): FontResult;
}
declare module 'next/dynamic' {
  import type { ComponentType } from 'react';
  export default function dynamic<P = {}>(loader: () => Promise<{ default: ComponentType<P> } | ComponentType<P>>, options?: { ssr?: boolean; loading?: ComponentType }): ComponentType<P>;
}

declare module 'lucide-react' {
  import type { ReactNode, SVGProps } from 'react';
  export interface LucideProps extends SVGProps<SVGSVGElement> {
    size?: number | string;
    absoluteStrokeWidth?: boolean;
    color?: string;
  }
  export type LucideIcon = (props: LucideProps) => ReactNode;
  export const Activity: LucideIcon;
  export const ArrowUpRight: LucideIcon;
  export const Bell: LucideIcon;
  export const Bookmark: LucideIcon;
  export const Building2: LucideIcon;
  export const Check: LucideIcon;
  export const ChevronDown: LucideIcon;
  export const ChevronLeft: LucideIcon;
  export const ChevronRight: LucideIcon;
  export const ChevronUp: LucideIcon;
  export const CircleAlert: LucideIcon;
  export const CircleCheck: LucideIcon;
  export const Clock: LucideIcon;
  export const Cloud: LucideIcon;
  export const Compass: LucideIcon;
  export const Copy: LucideIcon;
  export const Crosshair: LucideIcon;
  export const ExternalLink: LucideIcon;
  export const Eye: LucideIcon;
  export const Flame: LucideIcon;
  export const Gauge: LucideIcon;
  export const Globe: LucideIcon;
  export const History: LucideIcon;
  export const Info: LucideIcon;
  export const Keyboard: LucideIcon;
  export const Layers: LucideIcon;
  export const LayoutGrid: LucideIcon;
  const MapIcon: LucideIcon;
  export { MapIcon as Map };
  export const MapPin: LucideIcon;
  export const Maximize2: LucideIcon;
  export const Minimize2: LucideIcon;
  export const Newspaper: LucideIcon;
  export const Orbit: LucideIcon;
  export const Pause: LucideIcon;
  export const Pin: LucideIcon;
  export const PinOff: LucideIcon;
  export const Plane: LucideIcon;
  export const Play: LucideIcon;
  export const Plus: LucideIcon;
  export const Radar: LucideIcon;
  export const Radio: LucideIcon;
  export const RefreshCw: LucideIcon;
  export const Rocket: LucideIcon;
  export const Satellite: LucideIcon;
  export const Search: LucideIcon;
  export const Server: LucideIcon;
  export const Settings: LucideIcon;
  export const ShieldAlert: LucideIcon;
  export const Ship: LucideIcon;
  export const Siren: LucideIcon;
  export const SlidersHorizontal: LucideIcon;
  export const Sparkles: LucideIcon;
  export const Stethoscope: LucideIcon;
  export const Trash2: LucideIcon;
  export const TrendingUp: LucideIcon;
  export const TriangleAlert: LucideIcon;
  export const Video: LucideIcon;
  export const Wifi: LucideIcon;
  export const WifiOff: LucideIcon;
  export const Wind: LucideIcon;
  export const X: LucideIcon;
}

declare module 'maplibre-gl' {
  export interface StyleSpecification {
    version: 8;
    sources: Record<string, unknown>;
    layers: { id: string; type: string; layout?: Record<string, unknown>; paint?: Record<string, unknown>; [key: string]: unknown }[];
    glyphs?: string;
    [key: string]: unknown;
  }
  export interface LngLat {
    lng: number;
    lat: number;
  }
  export interface LngLatBounds {
    getWest(): number;
    getEast(): number;
    getSouth(): number;
    getNorth(): number;
  }
  export interface MapMouseEvent {
    point: { x: number; y: number };
    lngLat: LngLat;
    originalEvent: MouseEvent;
  }
  export interface MapGeoJSONFeature {
    properties: Record<string, unknown>;
    geometry: GeoJSON.Geometry;
    source: string;
    layer: { id: string };
  }
  export interface GeoJSONSource {
    setData(data: GeoJSON.GeoJSON | string): GeoJSONSource;
    getClusterExpansionZoom(clusterId: number): Promise<number>;
  }
  type PointLike = [number, number];
  export class Map {
    constructor(options: { container: HTMLElement | string; style: string | StyleSpecification; center?: [number, number]; zoom?: number; minZoom?: number; maxZoom?: number; attributionControl?: false | { compact?: boolean }; cooperativeGestures?: boolean });
    addControl(control: unknown, position?: 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right'): this;
    on(type: string, listener: (e: any) => void): this;
    getStyle(): StyleSpecification | undefined;
    getSource(id: string): unknown;
    addSource(id: string, source: unknown): this;
    getLayer(id: string): unknown;
    addLayer(layer: { id: string; type: string; source?: string; [key: string]: unknown }): this;
    setProjection(projection: { type: string }): this;
    getProjection(): { type?: string } | undefined;
    setStyle(style: string | StyleSpecification, options?: { diff?: boolean }): this;
    getBounds(): LngLatBounds;
    getCenter(): LngLat;
    getZoom(): number;
    getBearing(): number;
    getPitch(): number;
    getCanvas(): HTMLCanvasElement;
    queryRenderedFeatures(geometry: [PointLike, PointLike], options?: { layers?: string[] }): MapGeoJSONFeature[];
    easeTo(options: { center?: [number, number]; zoom?: number; duration?: number }): this;
    fitBounds(bounds: [[number, number], [number, number]], options?: { padding?: number | { top: number; bottom: number; left: number; right: number }; duration?: number; maxZoom?: number }): this;
    hasImage(id: string): boolean;
    addImage(id: string, image: ImageData, options?: { pixelRatio?: number; sdf?: boolean }): void;
    remove(): void;
  }
  export class Popup {
    constructor(options?: { closeButton?: boolean; closeOnClick?: boolean; offset?: number; maxWidth?: string });
    setLngLat(lngLat: [number, number] | LngLat): this;
    setDOMContent(node: Node): this;
    addTo(map: Map): this;
    remove(): this;
  }
  export class NavigationControl {
    constructor(options?: { visualizePitch?: boolean });
  }
  export class ScaleControl {
    constructor(options?: { maxWidth?: number });
  }
  const maplibregl: { Map: typeof Map; Popup: typeof Popup; NavigationControl: typeof NavigationControl; ScaleControl: typeof ScaleControl };
  export default maplibregl;
}

declare module 'hls.js' {
  export default class Hls {
    static isSupported(): boolean;
    static Events: { ERROR: string; MANIFEST_PARSED: string };
    static ErrorTypes: { NETWORK_ERROR: string; MEDIA_ERROR: string; OTHER_ERROR: string };
    constructor(config?: { lowLatencyMode?: boolean; backBufferLength?: number });
    on(event: string, listener: (event: unknown, data: any) => void): void;
    loadSource(url: string): void;
    attachMedia(video: HTMLVideoElement): void;
    startLoad(): void;
    recoverMediaError(): void;
    destroy(): void;
  }
}
declare module 'dashjs' {
  const dashjs: unknown;
  export default dashjs;
}

/** Side-effect style imports (globals.css, maplibre-gl.css). */
declare module '*.css';
