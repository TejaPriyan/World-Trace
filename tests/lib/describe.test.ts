import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { RecordView } from '../../src/lib/describe.ts';
import { degToCompass, describeRecord, oneLiner } from '../../src/lib/describe.ts';
import { NOT_REPORTED } from '../../src/lib/format.ts';
import { NOW_MS, camera, point, rec } from './fixtures.ts';

const metric = { units: 'metric', nowMs: NOW_MS } as const;
const imperial = { units: 'imperial', nowMs: NOW_MS } as const;

const allFields = (v: RecordView) => v.groups.flatMap((g) => g.fields);
const field = (v: RecordView, label: string) => allFields(v).find((f) => f.label === label);
const badge = (v: RecordView, text: string) => v.badges.find((b) => b.text === text);

describe('cameras are described from evidence, never from marketing', () => {
  it('calls a still image a snapshot and says it is not live video', () => {
    const v = describeRecord(camera({ mediaType: 'snapshot' }), metric);
    assert.ok(badge(v, 'SNAPSHOT'), 'badge');
    assert.equal(badge(v, 'LIVE'), undefined);
    assert.ok(v.caveats.some((c) => /not live video/i.test(c)));
    assert.equal(field(v, 'Type')?.value, 'Still image (snapshot)');
  });

  it('shows an unchecked stream as STREAM, not LIVE', () => {
    const v = describeRecord(camera({ mediaType: 'live_video', streamKind: 'hls', streamUrl: 'https://example.invalid/a.m3u8', snapshotUrl: null }), metric);
    assert.ok(badge(v, 'STREAM'));
    assert.equal(badge(v, 'LIVE'), undefined);
  });

  it('says plainly when the provider does not give the time of the newest image', () => {
    const v = describeRecord(camera({ lastImageAt: null }), metric);
    assert.equal(field(v, 'Newest image time')?.value, NOT_REPORTED);
    assert.match(field(v, 'Newest image time')?.note ?? '', /does not say/);
  });

  it('uses the refresh interval only when the provider states one', () => {
    assert.match(field(describeRecord(camera({ snapshotRefreshSec: 20 }), metric), 'Still image refresh')?.value ?? '', /every 20 s/);
    assert.match(field(describeRecord(camera({ snapshotRefreshSec: null }), metric), 'Still image refresh')?.value ?? '', /not stated/);
  });

  it('survives a camera record whose meta is incomplete', () => {
    const odd = rec({ category: 'camera', meta: {} });
    const v = describeRecord(odd, metric);
    assert.ok(v.headline);
    assert.ok(v.badges.length >= 2, 'trust and freshness badges still appear');
  });
});

describe('what a missing value looks like', () => {
  it('writes "not reported", never zero or blank', () => {
    const v = describeRecord(rec({ category: 'aircraft', meta: { callsign: null, baroAltitudeM: null, groundSpeedMs: null, trackDeg: null, onGround: null, icao24: 'abc123' } }), metric);
    for (const label of ['Callsign', 'Barometric altitude', 'Ground speed', 'Track']) assert.equal(field(v, label)?.value, NOT_REPORTED, label);
    assert.equal(field(v, 'On the ground')?.value, NOT_REPORTED);
  });

  it('does not turn an aircraft on the ground into an altitude of zero', () => {
    const v = describeRecord(rec({ category: 'aircraft', meta: { onGround: true, baroAltitudeM: null, geoAltitudeM: null, icao24: 'abc123' } }), metric);
    assert.equal(field(v, 'Barometric altitude')?.value, 'on the ground');
  });

  it('keeps a real value of zero', () => {
    const v = describeRecord(rec({ category: 'aircraft', meta: { baroAltitudeM: 0, groundSpeedMs: 0, trackDeg: 0, icao24: 'abc123' } }), metric);
    assert.equal(field(v, 'Barometric altitude')?.value, '0 m');
    assert.equal(field(v, 'Ground speed')?.value, '0 km/h');
    assert.equal(field(v, 'Track')?.value, '0° (N)');
  });
});

describe('units', () => {
  const plane = rec({ category: 'aircraft', meta: { baroAltitudeM: 10_000, groundSpeedMs: 250, verticalRateMs: -5, icao24: 'abc123' } });
  it('shows metres and km/h', () => {
    const v = describeRecord(plane, metric);
    assert.equal(field(v, 'Barometric altitude')?.value, '10,000 m');
    assert.equal(field(v, 'Ground speed')?.value, '900 km/h');
    assert.equal(field(v, 'Vertical rate')?.value, '-5 m/s');
  });
  it('shows feet and knots', () => {
    const v = describeRecord(plane, imperial);
    assert.equal(field(v, 'Barometric altitude')?.value, '32,808 ft');
    assert.equal(field(v, 'Ground speed')?.value, '486 kt');
    assert.equal(field(v, 'Vertical rate')?.value, '-984 ft/min');
  });
  it('shows earthquake depth as a depth below the surface, not an altitude', () => {
    const q = rec({ category: 'earthquake', meta: { mag: 5.1, magType: 'mb', depthKm: 35 } });
    assert.equal(field(describeRecord(q, metric), 'Depth')?.value, '35 km below the surface');
    assert.equal(field(describeRecord(q, imperial), 'Depth')?.value, '22 mi below the surface');
  });
});

describe('caveats that stop a record from being over-read', () => {
  it('says a fire detection is not a confirmed fire', () => {
    const v = describeRecord(rec({ category: 'fire', trust: 'satellite_detected', meta: { frpMw: 12.5, satellite: 'N20', confidenceRaw: 'n', acqDate: '2026-10-29', acqTimeUtc: '0942' } }), metric);
    assert.ok(v.caveats.some((c) => /not a confirmed fire/.test(c)));
    assert.equal(field(v, 'Acquired')?.value, '2026-10-29 09:42 UTC');
    assert.ok(badge(v, 'Satellite-detected'));
  });

  it('says a headline is a report with no position, and that publisher country is not event location', () => {
    const v = describeRecord(rec({ category: 'news', geometry: null, trust: 'news_reported', meta: { domain: 'example.invalid', publisherCountry: 'Testland', language: 'English', duplicates: 2, alsoReportedBy: ['a.invalid', 'b.invalid'] } }), metric);
    assert.ok(v.caveats.some((c) => /not checked whether the report is accurate/.test(c)));
    assert.match(field(v, 'Publisher country')?.note ?? '', /not where the event happened/);
    assert.equal(field(v, 'Also reported by')?.value, 'a.invalid, b.invalid');
  });

  it('says a weather value is a model value', () => {
    const v = describeRecord(rec({ category: 'weather', trust: 'estimated', meta: { temperatureC: 21.4, windSpeedKmh: 14, windDirectionDeg: 270, conditions: 'Partly cloudy' } }), metric);
    assert.ok(v.caveats.some((c) => /not a reading from a weather station/.test(c)));
    assert.equal(field(v, 'Temperature')?.value, '21°C');
    assert.equal(field(v, 'Wind')?.value, '14 km/h from 270° (W)');
  });

  it('says a vessel destination is only what the crew typed in', () => {
    const v = describeRecord(rec({ category: 'vessel', meta: { name: 'SYNTHETIC STAR', mmsi: '123456789', destination: 'NOWHERE', headingDeg: 511, cogDeg: 12, sogKnots: 8 } }), metric);
    assert.match(field(v, 'Destination')?.note ?? '', /declared destination, not a verified route/);
    assert.equal(field(v, 'Heading')?.value, NOT_REPORTED, 'heading 511 means not available');
    assert.equal(field(v, 'Speed over ground')?.value, '14.8 km/h');
  });

  it('says zone-based warnings are listed but not drawn', () => {
    const v = describeRecord(rec({ category: 'warning', geometry: null, trust: 'provider_reported', meta: { issuer: 'Synthetic Weather Service', event: 'Flood Watch', severity: 'Moderate', hasGeometry: false } }), metric);
    assert.ok(v.caveats.some((c) => /no map shape/.test(c)));
    assert.equal(v.kind, 'Warning from Synthetic Weather Service');
  });

  it('says what a vulnerability listing does and does not mean', () => {
    const v = describeRecord(rec({ category: 'cyber', geometry: null, trust: 'provider_reported', meta: { cveId: 'CVE-0000-0000', vendorProject: 'Synthetic', product: 'Widget', dateAdded: '2026-10-01', dueDate: '2026-10-22', knownRansomwareCampaignUse: 'Unknown' } }), metric);
    assert.ok(v.caveats.some((c) => /does not say where, by whom/.test(c)));
    assert.match(field(v, 'Federal remediation due')?.note ?? '', /US federal agencies/);
  });

  it('says outbreak reports carry no coordinates', () => {
    const v = describeRecord(rec({ category: 'outbreak', geometry: null, meta: { donId: '0000-DON000' } }), metric);
    assert.ok(v.caveats.some((c) => /no coordinates/.test(c)));
  });

  it('notes approximate, inferred and calculated positions', () => {
    assert.ok(describeRecord(rec({ category: 'weather', locationBasis: 'approximate' }), metric).caveats.includes('The position is approximate.'));
    assert.ok(describeRecord(rec({ category: 'news', locationBasis: 'inferred' }), metric).caveats.some((c) => /inferred by WORLDTRACE/.test(c)));
    assert.ok(describeRecord(rec({ category: 'satellite', trust: 'calculated', locationBasis: 'calculated' }), metric).caveats.some((c) => /calculated by WORLDTRACE/.test(c)));
  });

  it('describes satellites, launches and air quality with honest caveats', () => {
    const sat = describeRecord(
      rec({
        category: 'satellite',
        trust: 'calculated',
        locationBasis: 'calculated',
        meta: { noradId: 25544, objectName: 'ISS (ZARYA)', altitudeKm: 420.5, velocityKmh: 27550, inclinationDeg: 51.64, positionMethod: 'keplerian_omm', provider: 'CelesTrak GP' },
      }),
      metric,
    );
    assert.ok(badge(sat, 'Calculated'));
    assert.equal(field(sat, 'NORAD catalogue id')?.value, '25544');
    assert.ok(sat.caveats.some((c) => /Keplerian \+ J2/.test(c)));

    const launch = describeRecord(
      rec({
        category: 'launch',
        trust: 'provider_reported',
        meta: { statusName: 'Go for Launch', net: '2026-12-18T17:10:00Z', providerName: 'Test Space', rocketName: 'Orbiter 1', padName: 'LC-1', locationName: 'Test Cosmodrome' },
      }),
      metric,
    );
    assert.equal(field(launch, 'Status')?.value, 'Go for Launch');
    assert.ok(launch.caveats.some((c) => /slip or scrub/.test(c)));

    const aqModel = describeRecord(
      rec({
        category: 'air_quality',
        trust: 'estimated',
        locationBasis: 'approximate',
        meta: { measurementKind: 'model', pm25: 12.4, pm10: 19.2, europeanAqi: 42, provider: 'Open-Meteo (CAMS)' },
      }),
      metric,
    );
    assert.equal(field(aqModel, 'PM2.5')?.value, '12.4 µg/m³');
    assert.ok(aqModel.caveats.some((c) => /not a reading from a ground/.test(c)));
  });

  it('tells GDACS alerts from NWS warnings and says the level is automatic', () => {
    const v = describeRecord(rec({ category: 'warning', sourceId: 'gdacs', trust: 'provider_reported', meta: { eventTypeName: 'Tropical Cyclone', alertLevel: 'Orange', country: 'Testland' } }), metric);
    assert.equal(v.kind, 'Disaster alert');
    assert.match(field(v, 'Alert level')?.note ?? '', /impact model, not by a person/);
  });
});

describe('links', () => {
  it('keeps only http and https links', () => {
    const v = describeRecord(
      rec({ category: 'earthquake', sourceUrl: 'https://example.invalid/event', meta: { detailUrl: 'javascript:alert(1)', mag: 4 } }),
      metric,
    );
    assert.deepEqual(v.links.map((l) => l.url), ['https://example.invalid/event']);
    const c = describeRecord(camera({ viewerUrl: 'data:text/html,<script>1</script>' }), metric);
    assert.equal(c.links.length, 0);
  });

  it('does not list the same link twice', () => {
    const v = describeRecord(rec({ category: 'earthquake', sourceUrl: 'https://example.invalid/e', meta: { detailUrl: 'https://example.invalid/e' } }), metric);
    assert.equal(v.links.length, 1);
  });
});

describe('badges and times', () => {
  it('always carries a trust badge and a freshness badge', () => {
    const v = describeRecord(rec({ category: 'aircraft', trust: 'directly_observed', freshness: 'stale' }), metric);
    assert.ok(badge(v, 'Observed'));
    assert.ok(badge(v, 'Stale'));
  });

  it('explains that event freshness is judged by the feed', () => {
    const r = { ...rec({ category: 'earthquake', freshness: 'live' }), freshnessBasis: 'feed' as const };
    assert.match(describeRecord(r, metric).badges.find((b) => b.text === 'Current')?.hint ?? '', /feed/);
  });

  it('shows all three timestamps, with "not reported" for a missing one', () => {
    const v = describeRecord(rec({ category: 'earthquake', observedAt: '2026-10-29T11:00:00Z', publishedAt: null }), metric);
    assert.equal(v.times.length, 3);
    assert.equal(v.times[0]?.relative, '60 min ago');
    assert.equal(v.times[1]?.absolute, NOT_REPORTED);
    assert.equal(v.times[2]?.label, 'Fetched by WORLDTRACE');
  });
});

describe('one-line summaries', () => {
  it('builds a short line per kind of record', () => {
    assert.equal(oneLiner(rec({ category: 'earthquake', meta: { mag: 5.14, place: '10 km N of Nowhere' } }), metric), 'M 5.1 · 10 km N of Nowhere');
    assert.equal(oneLiner(rec({ category: 'aircraft', meta: { callsign: 'SYN1', baroAltitudeM: 1000, groundSpeedMs: 100, icao24: 'abc123' } }), metric), 'SYN1 · 1,000 m · 360 km/h');
    assert.equal(oneLiner(rec({ category: 'aircraft', meta: { icao24: 'abc123', onGround: true } }), metric), 'abc123 · on the ground');
    assert.equal(oneLiner(camera({ mediaType: 'snapshot', locationName: 'A junction', country: 'Testland' }), metric), 'Still image (snapshot) · A junction · Testland');
    assert.equal(oneLiner(rec({ category: 'cyber', geometry: null, meta: { cveId: 'CVE-0-0', vendorProject: 'V', product: 'P' } }), metric), 'CVE-0-0 · V · P');
  });

  it('never prints "undefined" or "null"', () => {
    for (const category of ['camera', 'aircraft', 'vessel', 'earthquake', 'natural_event', 'warning', 'fire', 'weather', 'air_quality', 'satellite', 'launch', 'infrastructure', 'cyber', 'economy', 'news', 'outbreak'] as const) {
      const r = rec({ category, geometry: point(1, 2), meta: {} });
      assert.doesNotMatch(oneLiner(r, metric), /undefined|null|NaN/, category);
      const v = describeRecord(r, metric);
      for (const f of allFields(v)) assert.doesNotMatch(f.value, /undefined|null|NaN/, `${category}/${f.label}`);
    }
  });
});

describe('compass', () => {
  it('names the sixteen points', () => {
    assert.equal(degToCompass(0), 'N');
    assert.equal(degToCompass(90), 'E');
    assert.equal(degToCompass(225), 'SW');
    assert.equal(degToCompass(359), 'N');
    assert.equal(degToCompass(-90), 'W');
  });
});
