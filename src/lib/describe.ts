/**
 * What to say about one record. Every field a provider did not supply reads "not reported". Every kind of record
 * carries the caveats that stop it from being over-read: a satellite detection is not a confirmed fire, a news
 * headline is a report, a model value is not a station reading, and so on.
 */
import type {
  AircraftMeta,
  AirQualityMeta,
  AirportMeta,
  CameraMeta,
  DisasterAlertMeta,
  EarthquakeMeta,
  EconomyMeta,
  FireMeta,
  KevMeta,
  LaunchMeta,
  NaturalEventMeta,
  NewsMeta,
  OutbreakMeta,
  SatelliteMeta,
  VesselMeta,
  WarningMeta,
  WeatherMeta,
} from '../core/meta.ts';
import type { DataCategory, WtRecord } from '../core/types.ts';
import { httpUrlOrNull } from '../core/guards.ts';
import { describePlayback, isCameraRecord } from '../core/playback.ts';
import * as F from './format.ts';
import type { Units } from './format.ts';
import { PALETTE } from './theme.ts';
import { FRESHNESS_INFO, MEDIA_BADGE_COLOR, TRUST_INFO } from './trust.ts';

export interface Badge {
  text: string;
  color: string;
  /** What the badge means, for a tooltip. */
  hint: string;
}
export interface Field {
  label: string;
  value: string;
  note?: string;
}
export interface FieldGroup {
  title: string;
  fields: Field[];
}
export interface RecordLink {
  label: string;
  url: string;
}
export interface TimeLine {
  label: string;
  iso: string | null;
  absolute: string;
  relative: string;
}
export interface RecordView {
  kind: string;
  headline: string;
  subtitle: string | null;
  badges: Badge[];
  groups: FieldGroup[];
  caveats: string[];
  links: RecordLink[];
  times: TimeLine[];
  transformations: string[];
}
export interface DescribeOptions {
  units: Units;
  nowMs: number;
}

export const CATEGORY_LABEL: Readonly<Record<DataCategory, string>> = {
  camera: 'Camera',
  aircraft: 'Aircraft',
  vessel: 'Vessel',
  news: 'News report',
  earthquake: 'Earthquake',
  natural_event: 'Natural event',
  fire: 'Satellite fire detection',
  weather: 'Weather (model value)',
  warning: 'Official warning',
  satellite: 'Satellite',
  launch: 'Launch',
  infrastructure: 'Airfield',
  cyber: 'Exploited vulnerability',
  economy: 'Economic indicator',
  market: 'Market',
  conflict: 'Conflict event',
  outbreak: 'Disease outbreak report',
  air_quality: 'Air quality',
};

export const MEDIA_TYPE_LABEL: Readonly<Record<string, string>> = {
  live_video: 'Live video stream',
  youtube_live: 'YouTube live broadcast',
  snapshot: 'Still image (snapshot)',
  timelapse: 'Time-lapse',
  external_viewer: "A link to the provider's own viewer",
  unavailable: 'Unavailable',
  unverified: 'Unverified',
};

type Meta<T> = Partial<T>;
const metaOf = <T>(rec: WtRecord): Meta<T> => rec.meta as Meta<T>;
const isNum = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);

/** What the builders return; `describeRecord` adds the parts every record shares. */
interface Part {
  kind?: string;
  subtitle?: string | null;
  badges?: Badge[];
  groups: FieldGroup[];
  caveats?: string[];
  links?: RecordLink[];
}

/** A row only when there is something to say. */
function row(label: string, value: string | null | undefined, note?: string): Field | null {
  if (value === null || value === undefined || value === '') return null;
  return note ? { label, value, note } : { label, value };
}
/** A row that always appears: "not reported" is information. */
function key(label: string, value: string | null | undefined, note?: string): Field {
  const text = value === null || value === undefined || value === '' ? F.NOT_REPORTED : value;
  return note ? { label, value: text, note } : { label, value: text };
}
function group(title: string, fields: (Field | null)[]): FieldGroup {
  return { title, fields: fields.filter((f): f is Field => f !== null) };
}
function link(label: string, url: unknown): RecordLink | null {
  const u = httpUrlOrNull(url);
  return u ? { label, url: u } : null;
}
function links(...all: (RecordLink | null)[]): RecordLink[] {
  const seen = new Set<string>();
  const out: RecordLink[] = [];
  for (const l of all) {
    if (l && !seen.has(l.url)) {
      seen.add(l.url);
      out.push(l);
    }
  }
  return out;
}

const COMPASS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'] as const;
export function degToCompass(deg: number): string {
  const i = Math.round((((deg % 360) + 360) % 360) / 22.5) % 16;
  return COMPASS[i] ?? 'N';
}
const bearingText = (deg: number | null | undefined): string => (isNum(deg) ? `${Math.round(deg)}° (${degToCompass(deg)})` : F.NOT_REPORTED);

/* ------------------------------------------------------------------ */

function cameraPart(rec: WtRecord, o: DescribeOptions): Part {
  const m = metaOf<CameraMeta>(rec);
  const badges: Badge[] = [];
  const caveats: string[] = [];
  if (isCameraRecord(rec)) {
    const pb = describePlayback(rec, o.nowMs);
    badges.push({ text: pb.badge, color: MEDIA_BADGE_COLOR[pb.badge] ?? PALETTE.unverified, hint: pb.label });
    caveats.push(pb.label);
    caveats.push(...pb.notes);
  }
  if (m.mediaType === 'snapshot') caveats.push('This is a still image. It is not live video, even when it refreshes.');
  if (Array.isArray(m.playbackNotes)) for (const n of m.playbackNotes) if (!caveats.includes(n)) caveats.push(n);
  const refresh = isNum(m.snapshotRefreshSec) ? `every ${m.snapshotRefreshSec} s, as the provider states` : m.snapshotUrl ? 'not stated by the provider' : null;
  return {
    subtitle: [m.locationName, m.road, m.country].filter(Boolean).join(' · ') || null,
    badges,
    groups: [
      group('Media', [
        key('Type', MEDIA_TYPE_LABEL[String(m.mediaType)] ?? F.humanize(String(m.mediaType ?? ''))),
        row('Why this type', m.mediaTypeBasis ?? null),
        row('Still image refresh', refresh),
        key('Newest image time', m.lastImageAt ? F.formatUtc(m.lastImageAt) : null, m.lastImageAt ? undefined : 'The provider does not say when the newest image was taken.'),
        row('In service', m.inService === null || m.inService === undefined ? null : F.formatBool(m.inService)),
      ]),
      group('Where', [
        key('Location', m.locationName ?? null),
        row('Road', m.road ?? null),
        row('Direction', m.direction ?? null),
        row('Country', m.country ?? null),
        row('Region', m.region ?? null),
      ]),
      group('Provider', [key('Provider', m.provider ?? null), row('Operator', m.operator ?? null), row('Attribution', m.attribution ?? null)]),
    ],
    caveats,
    links: links(link("Provider's page for this camera", m.viewerUrl)),
  };
}

function aircraftPart(rec: WtRecord, o: DescribeOptions): Part {
  const m = metaOf<AircraftMeta>(rec);
  const onGround = m.onGround === true;
  const altitude = (v: number | null | undefined): string => (onGround && !isNum(v) ? 'on the ground' : F.formatAltitude(v, o.units));
  return {
    subtitle: [m.aircraftType, m.registration].filter(Boolean).join(' · ') || null,
    groups: [
      group('Identity', [
        key('Callsign', m.callsign ?? null, 'The flight identifier the crew entered. It is not a registration.'),
        key('Registration', m.registration ?? null),
        key('Type', m.aircraftType ?? null),
        key('Transponder address (ICAO24)', m.icao24 ?? null, m.nonIcaoAddress ? 'Not an ICAO-assigned address.' : undefined),
        row('Emitter category', m.category ?? null),
        row('Address registered in', m.registrationCountry ?? null, 'The country the transponder address is registered in. It is not where the flight began.'),
      ]),
      group('Motion', [
        key('Barometric altitude', altitude(m.baroAltitudeM)),
        key('Geometric altitude', altitude(m.geoAltitudeM)),
        key('Ground speed', F.formatSpeedMs(m.groundSpeedMs, o.units)),
        key('Track', bearingText(m.trackDeg)),
        key('Vertical rate', F.formatVerticalRate(m.verticalRateMs, o.units)),
        key('On the ground', m.onGround === null || m.onGround === undefined ? null : F.formatBool(m.onGround)),
      ]),
      group('Signal', [
        row('Squawk', m.squawk ?? null),
        row('Emergency flag', m.emergency && m.emergency.toLowerCase() !== 'none' ? m.emergency : null),
        row('Position source', m.positionSource ?? null),
        row('Position age when the provider answered', isNum(m.positionAgeSec) ? `${Math.round(m.positionAgeSec)} s` : null),
        row('Last contact', m.lastContactAt ? F.formatUtc(m.lastContactAt) : null),
        row('Military flag', m.military === true ? 'set by the provider' : null),
        key('Data from', m.provider ?? null),
      ]),
    ],
    caveats: ['Only aircraft a receiver heard are shown. Some aircraft are hidden by the provider or carry no transponder.', 'Missing values are not reported by the aircraft. They are not zero.'],
  };
}

function vesselPart(rec: WtRecord, o: DescribeOptions): Part {
  const m = metaOf<VesselMeta>(rec);
  return {
    subtitle: m.shipTypeLabel ?? null,
    groups: [
      group('Identity', [
        key('Name', m.name ?? null),
        key('MMSI', m.mmsi ?? null),
        key('IMO number', m.imo ?? null),
        row('Call sign', m.callSign ?? null),
        key('Ship type', m.shipTypeLabel ?? null),
      ]),
      group('Movement', [
        key('Speed over ground', F.formatSpeedKnots(m.sogKnots, o.units)),
        key('Course over ground', bearingText(m.cogDeg)),
        key('Heading', m.headingDeg !== undefined && m.headingDeg !== null && m.headingDeg < 360 ? bearingText(m.headingDeg) : F.NOT_REPORTED),
        key('Navigation status', m.navStatusLabel ?? null),
        row('Position age when the report was handled', isNum(m.positionAgeSec) ? `${Math.round(m.positionAgeSec)} s` : null),
      ]),
      group('Size', [key('Length', F.formatLength(m.lengthM, o.units)), key('Beam', F.formatLength(m.beamM, o.units)), key('Draught', F.formatLength(m.draughtM, o.units))]),
      group('Voyage (as declared)', [key('Destination', m.destination ?? null, 'Typed in by the crew. It is a declared destination, not a verified route.'), key('ETA', m.etaText ?? null)]),
    ],
    caveats: ['AIS is reported by the vessel itself. Coverage depends on receivers, so a ship that is not shown may still be there.'],
  };
}

function earthquakePart(rec: WtRecord, o: DescribeOptions): Part {
  const m = metaOf<EarthquakeMeta>(rec);
  const tsunami = m.tsunami === true ? 'flag set in the catalogue' : m.tsunami === false ? 'not set' : null;
  return {
    subtitle: m.place ?? null,
    groups: [
      group('Event', [
        key('Magnitude', isNum(m.mag) ? `${m.mag.toFixed(1)}${m.magType ? ` ${m.magType}` : ''}` : null),
        key('Depth', isNum(m.depthKm) ? `${F.formatDistance(m.depthKm, o.units)} below the surface` : null),
        key('Review status', m.status ? F.humanize(m.status) : null, m.status === 'automatic' ? 'Not yet reviewed by a seismologist. Values may change.' : undefined),
        row('PAGER alert level', m.alert ? F.humanize(m.alert) : null, 'USGS estimate of impact, where it provides one.'),
        row('Tsunami flag', tsunami, 'This flag marks events in places where a tsunami is possible. It is not a tsunami warning.'),
        row('Significance score', isNum(m.significance) ? String(m.significance) : null),
        row('"Did you feel it" reports', isNum(m.feltReports) ? F.formatCount(m.feltReports) : null),
        row('Network', m.network ?? null),
      ]),
    ],
    caveats: ['Magnitude and location are the catalogue’s current solution. Recent events are often revised.'],
    links: links(link(rec.sourceId === 'emsc-earthquakes' ? 'EMSC event data' : 'USGS event page', m.detailUrl)),
  };
}

function gdacsPart(rec: WtRecord): Part {
  const m = metaOf<DisasterAlertMeta>(rec);
  return {
    kind: 'Disaster alert',
    subtitle: [m.eventTypeName, m.country].filter(Boolean).join(' · ') || null,
    groups: [
      group('Alert', [
        key('Event type', m.eventTypeName ?? null),
        key('Alert level', m.alertLevel ? F.humanize(m.alertLevel) : null, 'Assigned by the GDACS impact model, not by a person.'),
        row('Alert score', isNum(m.alertScore) ? String(m.alertScore) : null),
        row('Severity', m.severityText ?? null),
        key('Country', m.country ?? null),
        row('From', m.fromDate ? F.formatUtc(m.fromDate) : null),
        row('To', m.toDate ? F.formatUtc(m.toDate) : null),
        row('Still current', m.isCurrent === null || m.isCurrent === undefined ? null : F.formatBool(m.isCurrent)),
      ]),
    ],
    caveats: ['GDACS alert levels come from an automatic model and are revised as data arrives.'],
    links: links(link('GDACS report', m.reportUrl), link('GDACS details', m.detailsUrl)),
  };
}

function warningPart(rec: WtRecord): Part {
  if (rec.sourceId === 'gdacs') return gdacsPart(rec);
  const m = metaOf<WarningMeta>(rec);
  return {
    kind: m.issuer ? `Warning from ${m.issuer}` : 'Official warning',
    subtitle: m.areaDesc ?? null,
    groups: [
      group('Warning', [
        key('Event', m.event ?? null),
        key('Severity', m.severity ?? null),
        key('Urgency', m.urgency ?? null),
        key('Certainty', m.certainty ?? null),
        row('Status', m.status ?? null),
        row('Response', m.response ?? null),
      ]),
      group('Timing', [
        row('Effective', m.effective ? F.formatUtc(m.effective) : null),
        row('Onset', m.onset ? F.formatUtc(m.onset) : null),
        row('Expires', m.expires ? F.formatUtc(m.expires) : null),
        row('Ends', m.ends ? F.formatUtc(m.ends) : null),
      ]),
      group('As issued', [key('Area', m.areaDesc ?? null), row('Instruction', m.instruction ?? null)]),
    ],
    caveats: m.hasGeometry === false ? ['This warning covers named zones and carries no map shape, so it is listed but not drawn.'] : [],
  };
}

function eventPart(rec: WtRecord): Part {
  const m = metaOf<NaturalEventMeta>(rec);
  const cats = Array.isArray(m.eventCategories) ? m.eventCategories.map((c) => c.title).filter(Boolean) : [];
  const sources = Array.isArray(m.sources) ? m.sources : [];
  return {
    subtitle: cats.join(', ') || null,
    groups: [
      group('Event', [
        key('Category', cats.join(', ') || null),
        key('Status', m.status ? F.humanize(m.status) : null),
        row('Closed', m.closedAt ? F.formatUtc(m.closedAt) : null),
        row('Magnitude', isNum(m.magnitudeValue) ? `${m.magnitudeValue}${m.magnitudeUnit ? ` ${m.magnitudeUnit}` : ''}` : null),
        row('Positions recorded', isNum(m.observationCount) ? String(m.observationCount) : null),
      ]),
    ],
    caveats: ['EONET lists a position for the event. The event may cover a much larger area, and its list can lag the real event.'],
    links: links(link('NASA EONET entry', m.eonetUrl), ...sources.slice(0, 4).map((s) => link(`Source: ${s.id}`, s.url))),
  };
}

function firePart(rec: WtRecord): Part {
  const m = metaOf<FireMeta>(rec);
  return {
    subtitle: [m.satellite, m.instrument].filter(Boolean).join(' · ') || null,
    groups: [
      group('Detection', [
        key('Satellite', m.satellite ?? null),
        key('Instrument', m.instrument ?? null),
        key('Product', m.product ?? null),
        key('Acquired', m.acqDate ? `${m.acqDate}${m.acqTimeUtc ? ` ${m.acqTimeUtc.slice(0, 2)}:${m.acqTimeUtc.slice(2)}` : ''} UTC` : null),
        key('Day or night pass', m.dayNight ? F.humanize(m.dayNight) : null),
      ]),
      group('Intensity', [
        key('Fire radiative power', isNum(m.frpMw) ? `${m.frpMw} MW` : null),
        key('Brightness temperature', isNum(m.brightnessK) ? `${m.brightnessK} K` : null),
        key('Detector confidence', m.confidenceRaw ?? null, 'Exactly as NASA FIRMS wrote it.'),
        row('Pixel size', isNum(m.scanKm) && isNum(m.trackKm) ? `${m.scanKm} × ${m.trackKm} km` : null),
      ]),
    ],
    caveats: [
      'A thermal anomaly seen from orbit. It is not a confirmed fire: industrial heat and gas flares can trigger it, and cloud can hide a real fire.',
      'The position is the centre of a pixel hundreds of metres to about a kilometre across.',
    ],
  };
}

function weatherPart(rec: WtRecord, o: DescribeOptions): Part {
  const m = metaOf<WeatherMeta>(rec);
  const wind = isNum(m.windSpeedKmh) ? `${F.formatSpeedKmh(m.windSpeedKmh, o.units)}${isNum(m.windDirectionDeg) ? ` from ${bearingText(m.windDirectionDeg)}` : ''}` : null;
  return {
    subtitle: m.conditions ?? null,
    groups: [
      group('Now', [
        key('Conditions', m.conditions ?? null),
        key('Temperature', F.formatTemp(m.temperatureC, o.units)),
        row('Feels like', isNum(m.apparentTemperatureC) ? F.formatTemp(m.apparentTemperatureC, o.units) : null),
        row('Humidity', isNum(m.humidityPct) ? `${Math.round(m.humidityPct)}%` : null),
        key('Wind', wind),
        row('Gusts', isNum(m.windGustKmh) ? F.formatSpeedKmh(m.windGustKmh, o.units) : null),
        row('Pressure', isNum(m.pressureHpa) ? `${Math.round(m.pressureHpa)} hPa` : null),
        row('Precipitation', isNum(m.precipitationMm) ? `${m.precipitationMm} mm` : null),
        row('Cloud cover', isNum(m.cloudCoverPct) ? `${Math.round(m.cloudCoverPct)}%` : null),
        row('Elevation of the grid cell', isNum(m.elevationM) ? F.formatLength(m.elevationM, o.units) : null),
      ]),
    ],
    caveats: ['A model value for the grid cell nearest this point. It is not a reading from a weather station.'],
  };
}

function airportPart(rec: WtRecord, o: DescribeOptions): Part {
  const m = metaOf<AirportMeta>(rec);
  return {
    kind: m.typeLabel ?? 'Airfield',
    subtitle: [m.municipality, m.isoCountry].filter(Boolean).join(', ') || null,
    groups: [
      group('Airfield', [
        key('Type', m.typeLabel ?? null),
        key('Identifier', m.ident ?? null),
        row('ICAO code', m.icaoCode ?? null),
        row('IATA code', m.iataCode ?? null),
        row('Local code', m.localCode ?? null),
        row('Scheduled service', m.scheduledService === null || m.scheduledService === undefined ? null : F.formatBool(m.scheduledService)),
        key('Elevation', F.formatLength(m.elevationM, o.units)),
        key('Municipality', m.municipality ?? null),
        key('Country', m.isoCountry ?? null),
        row('Region', m.isoRegion ?? null),
      ]),
    ],
    caveats: ['Community-maintained reference data from OurAirports. It is not an operational notice, and it can be out of date.'],
    links: links(link('Airport website', m.homeLink), link('Wikipedia', m.wikipediaLink)),
  };
}

function kevPart(rec: WtRecord): Part {
  const m = metaOf<KevMeta>(rec);
  return {
    subtitle: [m.vendorProject, m.product].filter(Boolean).join(' ') || null,
    groups: [
      group('Vulnerability', [
        key('CVE', m.cveId ?? null),
        key('Vendor and product', [m.vendorProject, m.product].filter(Boolean).join(' ') || null),
        key('Name', m.vulnerabilityName ?? null),
        key('Added to the catalogue', m.dateAdded ?? null),
        key('Federal remediation due', m.dueDate ?? null, 'A due date for US federal agencies. It is not a deadline for anyone else.'),
        key('Used in ransomware campaigns', m.knownRansomwareCampaignUse ?? null, 'As CISA recorded it.'),
        row('Required action', m.requiredAction ?? null),
        row('Weakness types', Array.isArray(m.cwes) && m.cwes.length > 0 ? m.cwes.join(', ') : null),
      ]),
    ],
    caveats: ['Listing means the flaw has been exploited somewhere. It does not say where, by whom, or whether any system you run is affected.'],
  };
}

function outbreakPart(rec: WtRecord): Part {
  const m = metaOf<OutbreakMeta>(rec);
  return {
    groups: [group('Report', [key('Report id', m.donId ?? null), row('Last modified', m.lastModified ? F.formatUtc(m.lastModified) : null)])],
    caveats: ['WHO outbreak reports carry no coordinates. A country appears only in the report text, so nothing is placed on the map.'],
  };
}

function economyPart(rec: WtRecord): Part {
  const m = metaOf<EconomyMeta>(rec);
  return {
    subtitle: m.countryName ?? null,
    groups: [
      group('Indicator', [
        key('Country', m.countryName ?? null),
        key('Indicator', m.indicatorName ?? null),
        key('Period', m.period ?? null),
        key('Value', isNum(m.value) ? `${new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 }).format(m.value)}${m.unit ? ` ${m.unit}` : ''}` : null),
        row('Dataset updated', m.datasetUpdated ?? null),
      ]),
    ],
    caveats: ['The value describes the period shown, not today.'],
  };
}

function newsPart(rec: WtRecord): Part {
  const m = metaOf<NewsMeta>(rec);
  const also = Array.isArray(m.alsoReportedBy) ? m.alsoReportedBy : [];
  return {
    subtitle: m.domain ?? null,
    groups: [
      group('Report', [
        key('Publisher', m.domain ?? null),
        key('Language', m.language ?? null),
        key('Publisher country', m.publisherCountry ?? null, 'Where the publisher is. It is not where the event happened.'),
        row('Similar headlines folded in', isNum(m.duplicates) && m.duplicates > 0 ? String(m.duplicates) : null),
        row('Also reported by', also.length > 0 ? also.slice(0, 6).join(', ') : null),
      ]),
    ],
    caveats: ['A news headline. WORLDTRACE has not checked whether the report is accurate, and it has no map position.'],
  };
}

function satellitePart(rec: WtRecord, o: DescribeOptions): Part {
  const m = metaOf<SatelliteMeta>(rec);
  const calculated = m.positionMethod === 'keplerian_omm' || rec.trust === 'calculated';
  return {
    subtitle: [isNum(m.noradId) ? `NORAD ${m.noradId}` : null, m.objectId, m.provider].filter(Boolean).join(' · ') || null,
    groups: [
      group('Spacecraft', [
        key('Name', m.objectName ?? null),
        key('NORAD catalogue id', isNum(m.noradId) ? String(m.noradId) : null),
        row('International designator', m.objectId ?? null),
        key('Position method', calculated ? 'Calculated by WORLDTRACE (Keplerian + J2 from OMM)' : 'Provider telemetry'),
        row('Element epoch', m.elementEpoch ? F.formatUtc(m.elementEpoch) : null),
        key('Provider', m.provider ?? null),
      ]),
      group('Orbit & telemetry', [
        key('Altitude', isNum(m.altitudeKm) ? F.formatDistance(m.altitudeKm, o.units) : null),
        key('Velocity', isNum(m.velocityKmh) ? F.formatSpeedKmh(m.velocityKmh, o.units) : null),
        row('Inclination', isNum(m.inclinationDeg) ? `${m.inclinationDeg.toFixed(2)}°` : null),
        row('Orbital period', isNum(m.periodMin) ? `${m.periodMin.toFixed(1)} min` : null),
        row('Mean motion', isNum(m.meanMotionRevPerDay) ? `${m.meanMotionRevPerDay.toFixed(4)} rev/day` : null),
        row('Eccentricity', isNum(m.eccentricity) ? m.eccentricity.toFixed(6) : null),
        row('Visibility', m.visibility ? F.humanize(m.visibility) : null),
        row('Ground footprint', isNum(m.footprintKm) ? F.formatDistance(m.footprintKm, o.units) : null),
      ]),
    ],
    caveats: calculated
      ? ['This subsatellite position was calculated by WORLDTRACE from published CelesTrak OMM orbital elements using Keplerian + J2 propagation. It is an approximation, not a direct tracking measurement.']
      : ['Position is reported by WhereTheISS.at from NORAD orbital elements, not a direct radar observation.'],
  };
}

function launchPart(rec: WtRecord): Part {
  const m = metaOf<LaunchMeta>(rec);
  return {
    subtitle: [m.statusName, m.providerName, m.locationName].filter(Boolean).join(' · ') || null,
    groups: [
      group('Schedule', [
        key('Status', m.statusName ?? null, m.statusDescription ?? undefined),
        key('NET (No Earlier Than)', m.net ? F.formatUtc(m.net) : null, m.netPrecision ? `Precision: ${m.netPrecision}` : undefined),
        row('Window start', m.windowStart ? F.formatUtc(m.windowStart) : null),
        row('Window end', m.windowEnd ? F.formatUtc(m.windowEnd) : null),
        row('Launch probability', isNum(m.probability) && m.probability >= 0 ? `${Math.round(m.probability)}%` : null),
        row('Weather concerns', m.weatherConcerns ?? null),
        row('Webcast live', m.webcastLive === null || m.webcastLive === undefined ? null : F.formatBool(m.webcastLive)),
      ]),
      group('Vehicle & mission', [
        key('Provider', m.providerName ?? null),
        key('Rocket', m.rocketName ?? null),
        key('Mission', m.missionName ?? null),
        row('Mission type', m.missionType ?? null),
        row('Target orbit', m.orbitName ?? null),
      ]),
      group('Launch site', [
        key('Pad', m.padName ?? null),
        key('Location', m.locationName ?? null),
        row('Country', m.countryCode ?? null),
      ]),
    ],
    caveats: ['Launch schedules and NET times are provider-reported plans and frequently slip or scrub.'],
  };
}

function airQualityPart(rec: WtRecord, o: DescribeOptions): Part {
  const m = metaOf<AirQualityMeta>(rec);
  const isModel = m.measurementKind === 'model' || rec.trust === 'estimated';
  return {
    subtitle: [m.provider, m.country, m.sensorType].filter(Boolean).join(' · ') || null,
    groups: [
      group('Air quality', [
        key('Source kind', isModel ? 'Atmospheric model grid (not a ground sensor)' : 'Ground particulate sensor'),
        key('PM2.5', isNum(m.pm25) ? `${m.pm25.toFixed(1)} µg/m³` : null),
        key('PM10', isNum(m.pm10) ? `${m.pm10.toFixed(1)} µg/m³` : null),
        row('European AQI', isNum(m.europeanAqi) ? String(Math.round(m.europeanAqi)) : null),
        row('US AQI', isNum(m.usAqi) ? String(Math.round(m.usAqi)) : null),
        row('NO₂', isNum(m.no2) ? `${m.no2.toFixed(1)} µg/m³` : null),
        row('Ozone (O₃)', isNum(m.o3) ? `${m.o3.toFixed(1)} µg/m³` : null),
        row('SO₂', isNum(m.so2) ? `${m.so2.toFixed(1)} µg/m³` : null),
        row('CO', isNum(m.co) ? `${Math.round(m.co)} µg/m³` : null),
        row('Dust', isNum(m.dust) ? `${m.dust.toFixed(1)} µg/m³` : null),
        row('UV index', isNum(m.uvIndex) ? m.uvIndex.toFixed(1) : null),
      ]),
      group('Station', [
        row('Sensor id', m.sensorId ?? null),
        row('Sensor / model', m.sensorType ?? null),
        row('Indoor', m.indoor === null || m.indoor === undefined ? null : F.formatBool(m.indoor)),
        row('Country', m.country ?? null),
        row('Elevation', isNum(m.elevationM) ? F.formatLength(m.elevationM, o.units) : null),
        key('Provider', m.provider ?? null),
      ]),
    ],
    caveats: isModel
      ? ['A Copernicus CAMS model estimate for the nearest grid cell. It is not a reading from a ground air-quality station.']
      : ['Citizen-operated optical particulate sensor from Sensor.Community. Readings are not calibrated regulatory air-quality measurements.'],
  };
}

function genericPart(): Part {
  return { groups: [] };
}

function partFor(rec: WtRecord, o: DescribeOptions): Part {
  switch (rec.category) {
    case 'camera':
      return cameraPart(rec, o);
    case 'aircraft':
      return aircraftPart(rec, o);
    case 'vessel':
      return vesselPart(rec, o);
    case 'earthquake':
      return earthquakePart(rec, o);
    case 'warning':
      return warningPart(rec);
    case 'natural_event':
      return eventPart(rec);
    case 'fire':
      return firePart(rec);
    case 'weather':
      return weatherPart(rec, o);
    case 'air_quality':
      return airQualityPart(rec, o);
    case 'satellite':
      return satellitePart(rec, o);
    case 'launch':
      return launchPart(rec);
    case 'infrastructure':
      return airportPart(rec, o);
    case 'cyber':
      return kevPart(rec);
    case 'outbreak':
      return outbreakPart(rec);
    case 'economy':
      return economyPart(rec);
    case 'news':
      return newsPart(rec);
    default:
      return genericPart();
  }
}

function timeLine(label: string, iso: string | null, nowMs: number): TimeLine {
  return { label, iso, absolute: F.formatUtc(iso), relative: F.formatAgo(iso, nowMs) };
}

export function describeRecord(rec: WtRecord, o: DescribeOptions): RecordView {
  const part = partFor(rec, o);
  const trust = TRUST_INFO[rec.trust];
  const fresh = FRESHNESS_INFO[rec.freshness];
  const badges: Badge[] = [
    ...(part.badges ?? []),
    { text: trust.label, color: trust.color, hint: trust.explanation },
    {
      text: fresh.label,
      color: fresh.color,
      hint: rec.freshnessBasis === 'feed' ? `${fresh.explanation} Judged by the age of the provider's feed, because this source lists events rather than readings.` : fresh.explanation,
    },
  ];
  const caveats = [...(part.caveats ?? [])];
  if (rec.locationBasis === 'approximate') caveats.push('The position is approximate.');
  if (rec.locationBasis === 'inferred') caveats.push('The position was inferred by WORLDTRACE, not given by the source.');
  if (rec.locationBasis === 'calculated') caveats.push('The position was calculated by WORLDTRACE from published orbital elements, not observed directly.');
  if (rec.confidence?.note) caveats.push(rec.confidence.note);
  const out: RecordLink[] = [];
  const sourceLink = link(`Open at ${rec.sourceName}`, rec.sourceUrl);
  if (sourceLink) out.push(sourceLink);
  for (const l of part.links ?? []) if (!out.some((x) => x.url === l.url)) out.push(l);
  return {
    kind: part.kind ?? CATEGORY_LABEL[rec.category],
    headline: rec.title,
    subtitle: part.subtitle ?? rec.summary,
    badges,
    groups: part.groups.filter((g) => g.fields.length > 0),
    caveats,
    links: out,
    times: [timeLine('Observed', rec.observedAt, o.nowMs), timeLine('Published', rec.publishedAt, o.nowMs), timeLine('Fetched by WORLDTRACE', rec.fetchedAt, o.nowMs)],
    transformations: rec.transformations ?? [],
  };
}

/** One line for lists, search results and alerts. */
export function oneLiner(rec: WtRecord, o: DescribeOptions): string {
  const join = (...parts: (string | null | undefined | false)[]): string => parts.filter((p): p is string => typeof p === 'string' && p !== '').join(' · ');
  switch (rec.category) {
    case 'camera': {
      const m = metaOf<CameraMeta>(rec);
      return join(MEDIA_TYPE_LABEL[String(m.mediaType)], m.locationName ?? m.road, m.country);
    }
    case 'aircraft': {
      const m = metaOf<AircraftMeta>(rec);
      return join(m.callsign || m.registration || m.icao24, m.onGround === true ? 'on the ground' : isNum(m.baroAltitudeM) && F.formatAltitude(m.baroAltitudeM, o.units), isNum(m.groundSpeedMs) && F.formatSpeedMs(m.groundSpeedMs, o.units));
    }
    case 'vessel': {
      const m = metaOf<VesselMeta>(rec);
      return join(m.name ?? m.mmsi, m.shipTypeLabel, isNum(m.sogKnots) && F.formatSpeedKnots(m.sogKnots, o.units));
    }
    case 'earthquake': {
      const m = metaOf<EarthquakeMeta>(rec);
      return join(isNum(m.mag) && `M ${m.mag.toFixed(1)}`, m.place);
    }
    case 'natural_event': {
      const m = metaOf<NaturalEventMeta>(rec);
      return join(Array.isArray(m.eventCategories) ? m.eventCategories.map((c) => c.title).join(', ') : null, m.status === 'closed' ? 'closed' : 'open');
    }
    case 'warning': {
      if (rec.sourceId === 'gdacs') {
        const g = metaOf<DisasterAlertMeta>(rec);
        return join(g.eventTypeName, g.alertLevel && `${g.alertLevel} alert`, g.country);
      }
      const m = metaOf<WarningMeta>(rec);
      return join(m.event, m.severity, m.areaDesc);
    }
    case 'fire': {
      const m = metaOf<FireMeta>(rec);
      return join(isNum(m.frpMw) && `${m.frpMw} MW`, m.satellite, m.acqDate);
    }
    case 'weather': {
      const m = metaOf<WeatherMeta>(rec);
      return join(F.formatTemp(m.temperatureC, o.units), m.conditions);
    }
    case 'air_quality': {
      const m = metaOf<AirQualityMeta>(rec);
      return join(
        isNum(m.pm25) && `PM2.5 ${m.pm25.toFixed(1)} µg/m³`,
        isNum(m.pm10) && `PM10 ${m.pm10.toFixed(1)} µg/m³`,
        isNum(m.europeanAqi) && `EAQI ${Math.round(m.europeanAqi)}`,
        m.provider,
      );
    }
    case 'satellite': {
      const m = metaOf<SatelliteMeta>(rec);
      return join(
        isNum(m.noradId) && `NORAD ${m.noradId}`,
        isNum(m.altitudeKm) && F.formatDistance(m.altitudeKm, o.units),
        isNum(m.velocityKmh) && F.formatSpeedKmh(m.velocityKmh, o.units),
      );
    }
    case 'launch': {
      const m = metaOf<LaunchMeta>(rec);
      return join(m.statusAbbrev ?? m.statusName, m.providerName, m.locationName);
    }
    case 'infrastructure': {
      const m = metaOf<AirportMeta>(rec);
      return join(m.typeLabel, m.municipality, m.isoCountry);
    }
    case 'cyber': {
      const m = metaOf<KevMeta>(rec);
      return join(m.cveId, m.vendorProject, m.product);
    }
    case 'economy': {
      const m = metaOf<EconomyMeta>(rec);
      return join(m.indicatorName, isNum(m.value) && String(m.value), m.period && `(${m.period})`);
    }
    case 'news': {
      const m = metaOf<NewsMeta>(rec);
      return join(m.domain, m.language);
    }
    default:
      return rec.summary ?? '';
  }
}
