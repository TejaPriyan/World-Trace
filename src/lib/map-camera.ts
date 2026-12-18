/**
 * Camera requests the globe cannot honour, and what to ask for instead. Pure: no map, no DOM.
 *
 * MapLibre GL JS cannot ease "around" a point while it draws the globe. When it is asked to, it logs
 * "Easing around a point is not supported under globe projection." (once) and falls back to a cruder motion. Nothing in
 * WORLDTRACE asks for it: the two calls that move the map by themselves (`easeTo` with a centre and zoom, `fitBounds`)
 * name a destination, never a point to hold still. The requests come from MapLibre's own gesture code (read in
 * maplibre-gl 5.24, src/ui/handler/click_zoom.ts and src/ui/handler_inertia.ts):
 *
 *   - a double-click zoom asks for `{ zoom, around: <the point clicked> }`;
 *   - the glide after a zoom or rotate gesture asks for `{ zoom or bearing, around: <the gesture's point or the centre>, noMoveStart: true }`.
 *
 * `globeSafeEase` rewrites those two into requests the globe can do. It touches nothing else, and nothing at all unless
 * the map is drawn as a globe.
 */

/** From about this zoom MapLibre draws a "globe" map flat (it blends between 11 and 12), and easing around a point works again. */
export const GLOBE_FLAT_FROM_ZOOM = 12;

export type EaseOptions = Readonly<Record<string, unknown>>;

/**
 * @param options    what was asked of `map.easeTo`
 * @param drawnAsGlobe  whether the map is being drawn as a globe right now (the globe projection is on and the zoom is below GLOBE_FLAT_FROM_ZOOM)
 * @returns the same object when nothing needs to change, otherwise a copy
 */
export function globeSafeEase(options: EaseOptions, drawnAsGlobe: boolean): EaseOptions {
  if (!drawnAsGlobe) return options;
  const around = options['around'];
  if (around === undefined || around === null) return options;

  const { around: _dropped, ...rest } = options;
  void _dropped;
  // A zoom with a point and nothing else to go on is the double-click: zoom towards that point. (The glide that follows a
  // gesture has no destination of its own, and is marked noMoveStart; it keeps whatever the gesture already did and
  // eases about the centre. Sending it to the point would recentre the map when a pinch ended.)
  const isZoomAtPoint = typeof options['zoom'] === 'number' && options['center'] === undefined && options['noMoveStart'] !== true;
  return isZoomAtPoint ? { ...rest, center: around } : rest;
}
