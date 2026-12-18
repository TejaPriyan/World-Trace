/**
 * The WORLDTRACE palette, for the places that cannot use CSS variables (the map's paint properties, SVG strings).
 * The same values are defined as CSS variables in `src/app/globals.css`; a test keeps the two in step.
 *
 * Colour carries meaning here and is never decoration:
 *   cyan     something observed directly / a source that is working
 *   blue     reported by the operator or authority that runs the source
 *   amber    detected from orbit, stale, or worth a second look
 *   red      a hazard, an alert, a failure
 *   greys    anything that is not known
 */
export const PALETTE = {
  ink: '#0e1217',
  panel: '#151b22',
  raised: '#1c242d',
  line: '#2a3541',
  fg: '#e6edf3',
  muted: '#8b98a5',
  observed: '#3dd6f5',
  reported: '#5b9bff',
  detected: '#ff9f2e',
  news: '#9fb3c8',
  estimated: '#a9a4e8',
  calculated: '#7fd8c3',
  unverified: '#8d99a6',
  caution: '#ffc247',
  danger: '#ff5c5c',
} as const;

export type PaletteKey = keyof typeof PALETTE;
