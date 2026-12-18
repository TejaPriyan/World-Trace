/**
 * Every API handler by name. The Next.js route files are one-line wrappers around these, and the tests call them
 * directly with a plain Request, so nothing here depends on the framework.
 */
import type { Handler } from '../http-util.ts';
import { safely } from '../http-util.ts';
import { layerHandler } from '../layers.ts';
import {
  AIRQUALITY,
  CAMERAS,
  CYBER,
  EARTHQUAKES,
  ECONOMY,
  EVENTS,
  FIRES,
  FLIGHTS,
  INFRASTRUCTURE,
  LAUNCHES,
  NEWS,
  OUTBREAKS,
  SATELLITES,
  VESSELS,
  WEATHER,
} from '../layer-specs.ts';
import { healthHandler } from './health.ts';
import { cameraHandler, cameraStreamHandler, recordHandler } from './records.ts';
import { searchHandler } from './search.ts';
import { sourcesHandler } from './sources.ts';
import { createStreamHandler } from './stream.ts';

export const handlers = {
  health: safely(healthHandler),
  sources: safely(sourcesHandler),
  search: safely(searchHandler),
  stream: safely(createStreamHandler()),
  record: safely(recordHandler),
  cameras: safely(layerHandler(CAMERAS)),
  camera: safely(cameraHandler),
  cameraStream: safely(cameraStreamHandler),
  flights: safely(layerHandler(FLIGHTS)),
  vessels: safely(layerHandler(VESSELS)),
  news: safely(layerHandler(NEWS)),
  events: safely(layerHandler(EVENTS)),
  earthquakes: safely(layerHandler(EARTHQUAKES)),
  fires: safely(layerHandler(FIRES)),
  weather: safely(layerHandler(WEATHER)),
  airquality: safely(layerHandler(AIRQUALITY)),
  satellites: safely(layerHandler(SATELLITES)),
  launches: safely(layerHandler(LAUNCHES)),
  infrastructure: safely(layerHandler(INFRASTRUCTURE)),
  outbreaks: safely(layerHandler(OUTBREAKS)),
  cyber: safely(layerHandler(CYBER)),
  economy: safely(layerHandler(ECONOMY)),
} as const satisfies Record<string, Handler>;

export type HandlerName = keyof typeof handlers;
