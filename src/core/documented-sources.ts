/**
 * Sources that WORLDTRACE knows about but does NOT read. Listing them here, with the reason, is part of the
 * honesty rules: "none found" and "not built" are answers, and they must not look like missing work or hidden data.
 *
 * `urlBasis` says where the link came from. Nothing in this list has been requested from this build environment.
 */
import type { DataCategory } from './types.ts';

export type DocumentedStatus =
  /** The brief allows a person to look there, but WORLDTRACE must not read it automatically. */
  | 'manual_only'
  /** Searched for and not found. */
  | 'none_found'
  /** The source exists but holds no media or live data (for example, camera locations only). */
  | 'locations_only'
  /** The source exists; its endpoints, terms or fields were not checked, so nothing is integrated. */
  | 'to_verify'
  /** A planned layer with no connector in this build. */
  | 'not_implemented';

export interface DocumentedSource {
  id: string;
  name: string;
  category: DataCategory | 'multiple';
  status: DocumentedStatus;
  url: string | null;
  urlBasis: 'search-result' | 'from-memory' | 'none';
  region: string;
  reason: string;
}

export const DOCUMENTED_SOURCES: readonly DocumentedSource[] = [
  {
    id: 'opencctv-directory',
    name: 'OpenCCTV directory',
    category: 'camera',
    status: 'manual_only',
    url: null,
    urlBasis: 'none',
    region: 'Worldwide',
    reason:
      'Named in the project brief as a directory for manual discovery only. WORLDTRACE does not scrape it, does not connect to the devices it lists, and does not probe any address. A camera found there can be added only by a person who has confirmed that its operator permits public viewing.',
  },
  {
    id: 'andhra-pradesh-cctv',
    name: 'Andhra Pradesh state CCTV / Real Time Governance systems',
    category: 'camera',
    status: 'none_found',
    url: null,
    urlBasis: 'none',
    region: 'India: Andhra Pradesh',
    reason:
      'No public live-camera API or feed was found. The material found suggests these systems are internal to the state. Public webcams in India can be found through Windy Webcams (a filter by country) or by YouTube discovery, which WORLDTRACE supports, and neither is an official Andhra Pradesh source.',
  },
  {
    id: 'india-official-cameras',
    name: 'Official live-camera feeds from Indian authorities',
    category: 'camera',
    status: 'none_found',
    url: null,
    urlBasis: 'none',
    region: 'India',
    reason: 'No official public live-camera API from a national or state body was found during research. This is a statement about what was found, not proof that none exists.',
  },
  {
    id: 'tn-data-gov-in-cameras',
    name: 'Tamil Nadu open data portal: camera locations',
    category: 'camera',
    status: 'locations_only',
    url: 'https://tn.data.gov.in/',
    urlBasis: 'search-result',
    region: 'India: Tamil Nadu',
    reason: 'The portal lists where cameras are, with no image or video access. It cannot show a camera.',
  },
  {
    id: 'ndma-sachet',
    name: 'NDMA SACHET (Common Alerting Protocol alerts)',
    category: 'warning',
    status: 'to_verify',
    url: 'https://sachet.ndma.gov.in/',
    urlBasis: 'from-memory',
    region: 'India',
    reason: 'The National Disaster Management Authority publishes alerts as CAP feeds. The feed addresses, fields and terms were not read, so nothing is integrated.',
  },
  {
    id: 'cpcb-aqi',
    name: 'CPCB air quality through the data.gov.in open data API',
    category: 'air_quality',
    status: 'to_verify',
    url: 'https://data.gov.in/',
    urlBasis: 'from-memory',
    region: 'India',
    reason: 'The Central Pollution Control Board data is served through the Open Government Data platform, which needs an API key. The resource, fields and update rate were not verified.',
  },
  {
    id: 'imd-weather',
    name: 'India Meteorological Department',
    category: 'weather',
    status: 'to_verify',
    url: 'https://mausam.imd.gov.in/',
    urlBasis: 'from-memory',
    region: 'India',
    reason: 'India weather is meant to come from official sources only. No machine-readable IMD endpoint was verified, so Indian weather shows the Open-Meteo model grid, labelled as a model and not as an official observation.',
  },
  {
    id: 'openaq',
    name: 'OpenAQ',
    category: 'air_quality',
    status: 'not_implemented',
    url: 'https://docs.openaq.org/',
    urlBasis: 'from-memory',
    region: 'Worldwide',
    reason: 'OpenAQ v3 requires an X-API-Key header and per-provider licence attribution. The air-quality layer currently uses keyless Sensor.Community ground sensors with Open-Meteo CAMS model fallback; OpenAQ is not integrated in this build.',
  },
  {
    id: 'osm-overpass',
    name: 'OpenStreetMap Overpass and Natural Earth',
    category: 'infrastructure',
    status: 'not_implemented',
    url: 'https://wiki.openstreetmap.org/wiki/Overpass_API',
    urlBasis: 'from-memory',
    region: 'Worldwide',
    reason: 'Planned ports, power plants and other infrastructure layers. Only airports (OurAirports) are built. Overpass has strict usage limits that need a caching design first.',
  },
  {
    id: 'global-fishing-watch',
    name: 'Global Fishing Watch, MarineTraffic and AISHub',
    category: 'vessel',
    status: 'not_implemented',
    url: 'https://globalfishingwatch.org/our-apis/',
    urlBasis: 'from-memory',
    region: 'Worldwide',
    reason: 'Optional extra vessel sources. Each has its own licence and key terms that must be checked before use. AISstream and Digitraffic marine AIS (Baltic Sea) are built.',
  },
  {
    id: 'ucdp',
    name: 'Uppsala Conflict Data Program (UCDP)',
    category: 'conflict',
    status: 'not_implemented',
    url: 'https://ucdp.uu.se/apidocs/',
    urlBasis: 'from-memory',
    region: 'Worldwide',
    reason: 'Planned conflict layer. It is historical research data, not a live feed, and would be labelled that way. There is no connector in this build.',
  },
  {
    id: 'prediction-markets',
    name: 'Prediction markets',
    category: 'market',
    status: 'not_implemented',
    url: null,
    urlBasis: 'none',
    region: 'Worldwide',
    reason: 'Planned layer. A market price is what traders pay, not a fact about the world, and would never be shown as one. There is no connector in this build.',
  },
];
