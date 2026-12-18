/**
 * Map areas: what to ask the server for when the person looks at part of the world.
 * The server refuses areas that are too large for a layer; the browser says so instead of sending them.
 */
import type { BBox } from '../core/types.ts';
import { bboxHeightDeg, bboxWidthDeg, clamp, splitBbox, wrapLon } from '../core/geo.ts';

export const MAX_LAT = 85;

/** How much larger than the screen the requested area is, on each side (a fraction of the width and height). */
export const REQUEST_PAD = 0.2;
/** The requested area's width as a multiple of the screen's: the screen plus the padding on both sides. */
export const REQUEST_GROWTH = 1 + 2 * REQUEST_PAD;

/** The area to request for what is on screen: a little larger, so small pans do not need a new request. */
export function requestBox(view: BBox, pad = REQUEST_PAD): BBox {
  const [w, s, e, n] = view;
  const width = bboxWidthDeg(view);
  const height = n - s;
  const south = clamp(s - height * pad, -MAX_LAT, MAX_LAT);
  const north = clamp(n + height * pad, -MAX_LAT, MAX_LAT);
  // Once the padded area would go all the way round the world it is the whole longitude range. Padding it anyway would
  // wrap past the antimeridian and leave a box that looks like it crosses but covers only a slice of the Pacific.
  if (width * (1 + 2 * pad) >= 359) return [-180, round(south), 180, round(north)];
  // Padding near ±180 can turn an ordinary box into one that crosses the antimeridian, or the reverse; the server accepts both.
  return [round(wrapLon(w - width * pad)), round(south), round(wrapLon(e + width * pad)), round(north)];
}

const round = (n: number): number => Math.round(n * 100) / 100;

/**
 * True when `inner` lies inside `outer`. Either box may cross the antimeridian (west greater than east): each is
 * split into its plain parts, and every part of `inner` must sit inside one part of `outer`. A view of nearly the whole
 * world crosses the antimeridian (for example -152 to -178 is 334 degrees going east), and it must still count as
 * covered by a whole-world request, or every unrelated change would download the layer again.
 */
export function boxContains(outer: BBox, inner: BBox): boolean {
  if (inner[1] < outer[1] || inner[3] > outer[3]) return false;
  const outerParts = splitBbox(outer);
  return splitBbox(inner).every((i) => outerParts.some((o) => i[0] >= o[0] && i[2] <= o[2]));
}

export function boxSpan(b: BBox): { width: number; height: number } {
  return { width: bboxWidthDeg(b), height: bboxHeightDeg(b) };
}

export function bboxParam(b: BBox): string {
  return b.map((n) => String(round(n))).join(',');
}

/**
 * Whether the view is too wide for a layer, and what to tell the person. `maxSpanDeg` is the server's limit for the
 * layer (the same number as in `src/server/layer-specs.ts`).
 */
export function tooWideMessage(label: string, view: BBox, maxSpanDeg: number | null): string | null {
  if (maxSpanDeg === null) return null;
  const { width, height } = boxSpan(view);
  const fits = maxSpanDeg / REQUEST_GROWTH; // the padded request is what the server measures
  if (Math.max(width, height) <= fits) return null;
  return `Zoom in to load ${label.toLowerCase()}. This layer shows areas up to about ${Math.floor(fits)}° across.`;
}
