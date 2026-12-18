/**
 * Source/category specific `meta` shapes. These are `type` aliases (not interfaces) on purpose: an object
 * type alias is assignable to Record<string, unknown>, so WtRecord<EarthquakeMeta> fits into WtRecord[].
 */

export type EarthquakeMeta = {
  mag: number | null;
  magType: string | null;
  place: string | null;
  /** Kilometres below the surface (USGS third coordinate). NOT altitude. */
  depthKm: number | null;
  /** "automatic" (not yet reviewed) or "reviewed". */
  status: string | null;
  /** PAGER alert level when provided: green | yellow | orange | red. */
  alert: string | null;
  tsunami: boolean | null;
  significance: number | null;
  feltReports: number | null;
  cdi: number | null;
  mmi: number | null;
  network: string | null;
  stationCount: number | null;
  eventType: string | null;
  detailUrl: string | null;
  updatedAt: string | null;
};

export type NaturalEventMeta = {
  eventCategories: { id: string; title: string }[];
  status: 'open' | 'closed';
  closedAt: string | null;
  magnitudeValue: number | null;
  magnitudeUnit: string | null;
  sources: { id: string; url: string }[];
  observationCount: number;
  eonetUrl: string | null;
};

export type WarningMeta = {
  issuer: string;
  event: string | null;
  severity: string | null;
  urgency: string | null;
  certainty: string | null;
  status: string | null;
  messageType: string | null;
  areaDesc: string | null;
  effective: string | null;
  onset: string | null;
  expires: string | null;
  ends: string | null;
  senderName: string | null;
  instruction: string | null;
  response: string | null;
  /** True when the provider supplied a polygon; zone-based alerts have none and are not placed on the map. */
  hasGeometry: boolean;
};

export type NewsMeta = {
  domain: string | null;
  language: string | null;
  /** Country of the PUBLISHER as reported by GDELT. This is not where the event happened. */
  publisherCountry: string | null;
  imageUrl: string | null;
  /** How many other near-identical headlines were folded into this record. */
  duplicates: number;
  alsoReportedBy: string[];
  query: string;
};

export type WeatherMeta = {
  temperatureC: number | null;
  apparentTemperatureC: number | null;
  humidityPct: number | null;
  precipitationMm: number | null;
  cloudCoverPct: number | null;
  pressureHpa: number | null;
  windSpeedKmh: number | null;
  windDirectionDeg: number | null;
  windGustKmh: number | null;
  weatherCode: number | null;
  conditions: string | null;
  intervalSec: number | null;
  elevationM: number | null;
};

export type DisasterAlertMeta = {
  eventType: string;
  eventTypeName: string;
  /** Green | Orange | Red as assigned by GDACS' automatic impact model. */
  alertLevel: string | null;
  alertScore: number | null;
  country: string | null;
  iso3: string | null;
  fromDate: string | null;
  toDate: string | null;
  dateModified: string | null;
  isCurrent: boolean | null;
  severityValue: number | null;
  severityText: string | null;
  severityUnit: string | null;
  eventId: string | null;
  episodeId: string | null;
  reportUrl: string | null;
  detailsUrl: string | null;
};

/**
 * What a camera record actually offers. `mediaType` is assigned from evidence only (see
 * src/connectors/cameras/classify.ts): a still image is NEVER "live_video", and "youtube_live" requires the
 * YouTube Data API to have reported a live, embeddable broadcast.
 */
export const CAMERA_MEDIA_TYPES = [
  'live_video',
  'youtube_live',
  'snapshot',
  'timelapse',
  'external_viewer',
  'unavailable',
  'unverified',
] as const;
export type CameraMediaType = (typeof CAMERA_MEDIA_TYPES)[number];

export type CameraMeta = {
  mediaType: CameraMediaType;
  /** The evidence behind `mediaType`, in plain words. */
  mediaTypeBasis: string;
  provider: string;
  operator: string | null;
  /** HLS or DASH manifest URL, only when the provider supplied one. */
  streamUrl: string | null;
  streamKind: 'hls' | 'dash' | null;
  /** A single still image (may be tokenised / short-lived). */
  snapshotUrl: string | null;
  /** The provider's stated refresh interval for the still; null when the provider does not say. */
  snapshotRefreshSec: number | null;
  /** When the still's URL stops working, if known (e.g. Windy image tokens). */
  snapshotExpiresAt: string | null;
  /** A short recorded clip (not live). */
  clipUrl: string | null;
  /** Official iframe embed (YouTube, provider player). */
  embedUrl: string | null;
  /** The provider's own page for this camera. */
  viewerUrl: string | null;
  youtubeVideoId: string | null;
  thumbnailUrl: string | null;
  road: string | null;
  direction: string | null;
  locationName: string | null;
  country: string | null;
  region: string | null;
  inService: boolean | null;
  /** Provider-supplied time of the newest image, when given (otherwise null: we do not guess). */
  lastImageAt: string | null;
  playbackNotes: string[];
  attribution: string | null;
};

/**
 * One aircraft as reported by ADS-B / Mode S receivers. Units are SI everywhere (metres, metres per second,
 * degrees); providers that report feet / knots / feet per minute are converted and the record says so.
 * A missing value is `null`: nothing is inferred (an aircraft "on the ground" has an unknown, not zero, altitude).
 */
export type AircraftMeta = {
  /** 24-bit transponder address as six lowercase hex digits. This is not a registration or a flight number. */
  icao24: string;
  /** True for addresses that are not ICAO-assigned (adsb.lol marks them with "~", typically TIS-B). */
  nonIcaoAddress: boolean;
  callsign: string | null;
  registration: string | null;
  aircraftType: string | null;
  /** ADS-B emitter category in "A3" style. OpenSky's numeric category is converted to the same code (see aviation.ts). */
  category: string | null;
  /** OpenSky only: the country the transponder address is registered in. It is NOT where the flight started. */
  registrationCountry: string | null;
  onGround: boolean | null;
  baroAltitudeM: number | null;
  geoAltitudeM: number | null;
  groundSpeedMs: number | null;
  trackDeg: number | null;
  verticalRateMs: number | null;
  squawk: string | null;
  emergency: string | null;
  military: boolean | null;
  positionSource: 'ADS-B' | 'MLAT' | 'TIS-B' | 'ADS-R' | 'Mode S' | 'FLARM' | 'ASTERIX' | 'other' | null;
  /** Seconds between the position fix and the provider's response time, when both are known. */
  positionAgeSec: number | null;
  /** OpenSky: time of the last message of any kind from this aircraft. */
  lastContactAt: string | null;
  provider: string;
};

/** One vessel as reported over AIS. Labels come from the ITU-R M.1371 code tables; "not available" codes become null. */
export type VesselMeta = {
  mmsi: string;
  name: string | null;
  callSign: string | null;
  imo: string | null;
  /** AIS ship-and-cargo type code (20-99). */
  shipType: number | null;
  shipTypeLabel: string | null;
  navStatus: number | null;
  navStatusLabel: string | null;
  sogKnots: number | null;
  cogDeg: number | null;
  headingDeg: number | null;
  rateOfTurn: number | null;
  lengthM: number | null;
  beamM: number | null;
  draughtM: number | null;
  /** Free text typed in by the crew; it is a declared destination, not a verified route. */
  destination: string | null;
  etaText: string | null;
  /** AIS message type of the newest position, e.g. "PositionReport". */
  messageType: string;
  /** Seconds between the AIS message time and the moment this record was built. */
  positionAgeSec: number | null;
};

/**
 * One satellite thermal-anomaly detection (NASA FIRMS). It is a detection by an instrument, not a confirmed fire:
 * industrial heat, gas flares and sun glint can also trigger it, and clouds can hide a real fire.
 */
export type FireMeta = {
  /** The FIRMS product that was queried, e.g. VIIRS_SNPP_NRT. */
  product: string;
  satellite: string | null;
  instrument: string | null;
  /** Exactly as FIRMS wrote it (VIIRS: a letter or word; MODIS: a percentage). */
  confidenceRaw: string | null;
  /** Fire radiative power in megawatts. */
  frpMw: number | null;
  /** Brightness temperature (K) of the main thermal channel: bright_ti4 (VIIRS) or brightness (MODIS). */
  brightnessK: number | null;
  /** Second thermal channel (K): bright_ti5 (VIIRS) or bright_t31 (MODIS). */
  brightness2K: number | null;
  /** Pixel size across and along the satellite track, in km. */
  scanKm: number | null;
  trackKm: number | null;
  dayNight: 'day' | 'night' | null;
  acqDate: string | null;
  /** Acquisition time as HHMM, UTC. */
  acqTimeUtc: string | null;
  version: string | null;
};

/** An airfield from OurAirports (airports, heliports, seaplane bases). Community-maintained reference data. */
export type AirportMeta = {
  kind: 'airport';
  ident: string;
  /** The OurAirports type, e.g. large_airport. */
  type: string;
  typeLabel: string;
  icaoCode: string | null;
  iataCode: string | null;
  gpsCode: string | null;
  localCode: string | null;
  scheduledService: boolean | null;
  municipality: string | null;
  isoCountry: string | null;
  isoRegion: string | null;
  continent: string | null;
  elevationM: number | null;
  homeLink: string | null;
  wikipediaLink: string | null;
};

/** An entry of the CISA Known Exploited Vulnerabilities catalogue. It says a flaw has been exploited, not where or by whom. */
export type KevMeta = {
  cveId: string;
  vendorProject: string | null;
  product: string | null;
  vulnerabilityName: string | null;
  /** YYYY-MM-DD, the day CISA added the entry. */
  dateAdded: string | null;
  /** YYYY-MM-DD, the remediation due date for US federal agencies. */
  dueDate: string | null;
  requiredAction: string | null;
  /** "Known" or "Unknown", as CISA wrote it. */
  knownRansomwareCampaignUse: string | null;
  notes: string | null;
  cwes: string[];
};

/** A WHO Disease Outbreak News report. It carries no coordinates; the country is only named in the text. */
export type OutbreakMeta = {
  donId: string | null;
  urlName: string | null;
  lastModified: string | null;
};

/** One country indicator value from the World Bank API. `period` is the year the value describes. */
export type EconomyMeta = {
  countryId: string;
  countryName: string | null;
  iso3: string | null;
  indicatorId: string;
  indicatorName: string | null;
  period: string;
  value: number;
  unit: string | null;
  /** The World Bank's own "last updated" date for the source dataset. */
  datasetUpdated: string | null;
};

/** One orbiting spacecraft: either provider telemetry or a subsatellite point calculated from OMM elements. */
export type SatelliteMeta = {
  noradId: number;
  objectName: string;
  objectId: string | null;
  /** Altitude above the Earth surface in kilometres. */
  altitudeKm: number | null;
  /** Speed in km/h when reported by the provider or computed from orbital elements. */
  velocityKmh: number | null;
  /** Orbital inclination in degrees. */
  inclinationDeg: number | null;
  /** Mean motion in revolutions per day. */
  meanMotionRevPerDay: number | null;
  /** Orbital period in minutes. */
  periodMin: number | null;
  /** Orbital eccentricity (dimensionless). */
  eccentricity: number | null;
  /** Daylight / eclipsed visibility when supplied by the provider. */
  visibility: string | null;
  /** Ground visibility footprint diameter in kilometres, when supplied. */
  footprintKm: number | null;
  /** Orbital element epoch (ISO-8601 UTC), when calculated from published OMM/GP elements. */
  elementEpoch: string | null;
  /** How the position was obtained: provider telemetry or WORLDTRACE Keplerian OMM propagation. */
  positionMethod: 'provider_telemetry' | 'keplerian_omm';
  provider: string;
};

/** One scheduled or active orbital launch from a launch catalogue (e.g. Launch Library 2). */
export type LaunchMeta = {
  launchId: string;
  slug: string | null;
  statusName: string | null;
  statusAbbrev: string | null;
  statusDescription: string | null;
  /** No Earlier Than (NET) launch timestamp in ISO-8601 UTC. */
  net: string | null;
  netPrecision: string | null;
  windowStart: string | null;
  windowEnd: string | null;
  providerName: string | null;
  providerType: string | null;
  rocketName: string | null;
  missionName: string | null;
  missionType: string | null;
  orbitName: string | null;
  padName: string | null;
  locationName: string | null;
  countryCode: string | null;
  probability: number | null;
  weatherConcerns: string | null;
  webcastLive: boolean | null;
  imageUrl: string | null;
};

/** Air quality measurement from a ground sensor or an atmospheric model grid. */
export type AirQualityMeta = {
  /** Direct ground sensor reading vs atmospheric model estimate. */
  measurementKind: 'sensor' | 'model';
  /** Fine particulate matter PM2.5 in µg/m³. */
  pm25: number | null;
  /** Coarse particulate matter PM10 in µg/m³. */
  pm10: number | null;
  europeanAqi: number | null;
  usAqi: number | null;
  /** Nitrogen dioxide in µg/m³. */
  no2: number | null;
  /** Ozone in µg/m³. */
  o3: number | null;
  /** Sulphur dioxide in µg/m³. */
  so2: number | null;
  /** Carbon monoxide in µg/m³. */
  co: number | null;
  /** Mineral dust in µg/m³. */
  dust: number | null;
  uvIndex: number | null;
  sensorId: string | null;
  sensorType: string | null;
  indoor: boolean | null;
  country: string | null;
  elevationM: number | null;
  provider: string;
};
