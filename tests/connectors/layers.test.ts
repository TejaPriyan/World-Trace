/**
 * Tests for the data-layer connectors: NASA FIRMS (fires), OurAirports, CISA KEV, WHO Disease Outbreak News and
 * World Bank indicators. Every fixture is SYNTHETIC. The layouts follow what each provider's documentation or a
 * sample response showed (see `verification.detail` in each connector), so these tests prove WORLDTRACE's parsing,
 * filtering and honesty rules, not what a live provider returns today. `npm run probe` is the live check.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { MockCall } from '../helpers.ts';
import type { BBox } from '../../src/core/types.ts';
import { feetToMetres } from '../../src/core/aviation.ts';
import { ConnectorError } from '../../src/core/errors.ts';
import { KEV_DEF, KEV_MIRROR_URL, KEV_PRIMARY_URL, createKevConnector, normalizeKev } from '../../src/connectors/cyber/kev.ts';
import { WORLDBANK_BASE, WORLDBANK_DEF, WORLDBANK_INDICATORS, WORLDBANK_PARAMS, createWorldBankConnector, normalizeWorldBank } from '../../src/connectors/economy/worldbank.ts';
import { FIRMS_BASE, FIRMS_DEF, FIRMS_PARAMS, createFirmsConnector, firmsConfidence, firmsObservedAt, normalizeFirms } from '../../src/connectors/hazards/firms.ts';
import { WHO_DON_DEF, WHO_DON_URL, createWhoDonConnector, normalizeWhoDon } from '../../src/connectors/health/who-don.ts';
import { OURAIRPORTS_CSV_URL, OURAIRPORTS_DEF, OURAIRPORTS_PARAMS, autoAirportDetail, createOurAirportsConnector, parseAirports } from '../../src/connectors/infrastructure/ourairports.ts';
import { NOW, json, mockFetch, query, testRuntime, text } from '../helpers.ts';

const isKind = (kind: string) => (e: unknown): boolean => e instanceof ConnectorError && e.kind === kind;
const urlOf = (call: MockCall | undefined): URL => new URL(call?.url ?? 'about:blank');
const at = <T>(arr: readonly T[], i: number): T => {
  const v = arr[i];
  assert.ok(v !== undefined, `element ${i} should exist`);
  return v;
};
const find = <T extends { id: string }>(records: readonly T[], id: string): T => {
  const r = records.find((x) => x.id === id);
  assert.ok(r, `record ${id} should exist`);
  return r;
};
const ids = (records: readonly { id: string }[]): string[] => records.map((r) => r.id);

describe('the new source definitions are honest about how much was checked', () => {
  const defs = [FIRMS_DEF, OURAIRPORTS_DEF, KEV_DEF, WHO_DON_DEF, WORLDBANK_DEF];
  test('none claims a live probe, and each says what it checked', () => {
    for (const d of defs) {
      assert.notEqual(d.verification.level, 'live-probed', d.id);
      assert.ok((d.verification.detail ?? '').length > 40, `${d.id} should explain its verification level`);
      assert.ok(d.attribution && d.attribution.length > 0, `${d.id} needs a visible attribution`);
    }
  });
  test('FIRMS needs its key, is labelled satellite-detected and puts the key in the path', () => {
    assert.deepEqual(FIRMS_DEF.requiredEnvVars, ['NASA_FIRMS_MAP_KEY']);
    assert.equal(FIRMS_DEF.trust, 'satellite_detected');
    assert.equal(FIRMS_DEF.authType, 'api_key_path');
  });
});

/* ───────────────────────── NASA FIRMS ───────────────────────── */

const KEY = 'ab12cd34ef56ab12cd34ef56ab12cd34';

const VIIRS_CSV = [
  'latitude,longitude,bright_ti4,scan,track,acq_date,acq_time,satellite,instrument,confidence,version,bright_ti5,frp,daynight',
  '17.1234,78.5432,330.5,0.39,0.36,2026-10-29,0742,N,VIIRS,n,2.0NRT,295.1,4.2,D',
  '17.2,78.6,350.1,0.4,0.37,2026-10-29,0742,N,VIIRS,h,2.0NRT,300.2,22.5,D',
  '91,78.7,330,0.4,0.4,2026-10-29,0742,N,VIIRS,l,2.0NRT,290,1.1,D', // impossible latitude
  '17.3,78.8,330,0.4,0.4,2026-10-29,2575,N,VIIRS,l,2.0NRT,290,0.9,N', // there is no 25:75
  '17.2,78.6,350.1,0.4,0.37,2026-10-29,0742,N,VIIRS,h,2.0NRT,300.2,22.5,D', // exact duplicate
  '17.4,78.9,,0.4,0.4,2026-10-29,0743,N,VIIRS,l,2.0NRT,,,N', // no brightness, no power
  '',
].join('\n');

const MODIS_CSV = [
  'latitude,longitude,brightness,scan,track,acq_date,acq_time,satellite,instrument,confidence,version,bright_t31,frp,daynight',
  '-33.5,150.2,340.2,1.1,1.0,2026-10-29,0215,Terra,MODIS,85,6.1NRT,301.5,35.0,N',
  '-33.6,150.3,320.0,1.2,1.1,2026-10-29,0215,Terra,MODIS,25,6.1NRT,299.0,8.0,N',
  '-33.7,150.4,325.0,1.0,1.0,2026-10-29,0215,Terra,MODIS,55,6.1NRT,300.0,12.0,N',
].join('\n');

const STRONG_ID = 'nasa-firms:VIIRS_SNPP_NRT_2026-10-29_0742_17.2000_78.6000';

describe('NASA FIRMS: normalisation', () => {
  test('keeps real detections, drops impossible and duplicate rows, and sorts the strongest first', () => {
    const { records, skips, rows, omitted } = normalizeFirms(VIIRS_CSV, 'VIIRS_SNPP_NRT', NOW);
    assert.equal(rows, 6);
    assert.equal(records.length, 4);
    assert.equal(omitted, 0);
    assert.deepEqual(skips.reasons, { 'invalid coordinates': 1, 'duplicate detection': 1 });
    assert.deepEqual(records.map((r) => r.meta.frpMw), [22.5, 4.2, 0.9, null]);
  });

  test('a detection is described as what it is: a satellite thermal anomaly with its own time and confidence', () => {
    const r = find(normalizeFirms(VIIRS_CSV, 'VIIRS_SNPP_NRT', NOW).records, STRONG_ID);
    assert.equal(r.category, 'fire');
    assert.equal(r.trust, 'satellite_detected');
    assert.equal(r.locationBasis, 'reported');
    assert.deepEqual(r.geometry, { type: 'Point', coordinates: [78.6, 17.2] });
    assert.equal(r.observedAt, '2026-10-29T07:42:00.000Z');
    assert.equal(r.fetchedAt, NOW);
    assert.equal(r.publishedAt, null);
    assert.equal(r.sourceUrl, null, 'no link is invented');
    assert.equal(r.confidence?.level, 'high');
    assert.equal(r.title, 'Thermal anomaly (VIIRS)');
    assert.match(r.summary ?? '', /not a confirmed fire/);
    assert.deepEqual(r.meta, {
      product: 'VIIRS_SNPP_NRT',
      satellite: 'N',
      instrument: 'VIIRS',
      confidenceRaw: 'h',
      frpMw: 22.5,
      brightnessK: 350.1,
      brightness2K: 300.2,
      scanKm: 0.4,
      trackKm: 0.37,
      dayNight: 'day',
      acqDate: '2026-10-29',
      acqTimeUtc: '0742',
      version: '2.0NRT',
    });
  });

  test('an impossible acquisition time leaves the observation time unknown instead of guessing', () => {
    const r = find(normalizeFirms(VIIRS_CSV, 'VIIRS_SNPP_NRT', NOW).records, 'nasa-firms:VIIRS_SNPP_NRT_2026-10-29_2575_17.3000_78.8000');
    assert.equal(r.observedAt, null);
    assert.ok(r.transformations?.some((t) => /detection time is unknown/.test(t)));
    assert.doesNotMatch(r.summary ?? '', / UTC/);
  });

  test('missing power and brightness stay null rather than becoming zero', () => {
    const r = find(normalizeFirms(VIIRS_CSV, 'VIIRS_SNPP_NRT', NOW).records, 'nasa-firms:VIIRS_SNPP_NRT_2026-10-29_0743_17.4000_78.9000');
    assert.equal(r.meta.frpMw, null);
    assert.equal(r.meta.brightnessK, null);
    assert.equal(r.meta.brightness2K, null);
    assert.doesNotMatch(r.summary ?? '', /radiative power/);
    assert.equal(r.confidence?.level, 'low');
    assert.equal(r.meta.dayNight, 'night');
  });

  test('MODIS rows are read by their own column names, with the confidence percentage mapped to a level', () => {
    const { records } = normalizeFirms(MODIS_CSV, 'MODIS_NRT', NOW);
    assert.deepEqual(records.map((r) => [r.meta.frpMw, r.confidence?.level]), [
      [35, 'high'],
      [12, 'medium'],
      [8, 'low'],
    ]);
    const top = at(records, 0);
    assert.equal(top.title, 'Thermal anomaly (MODIS)');
    assert.equal(top.meta.brightnessK, 340.2, 'MODIS names the brightness column "brightness"');
    assert.equal(top.meta.brightness2K, 301.5, 'and the second channel "bright_t31"');
    assert.equal(top.meta.satellite, 'Terra');
  });

  test('a cap keeps the strongest detections and reports how many were left out', () => {
    const { records, omitted } = normalizeFirms(VIIRS_CSV, 'VIIRS_SNPP_NRT', NOW, 2);
    assert.deepEqual(records.map((r) => r.meta.frpMw), [22.5, 4.2]);
    assert.equal(omitted, 2);
  });

  test('a response that is not the expected CSV is a bad response, not an empty result', () => {
    assert.throws(() => normalizeFirms('<html><body>Maintenance</body></html>', 'VIIRS_SNPP_NRT', NOW), isKind('bad_response'));
    assert.throws(() => normalizeFirms('foo,bar\n1,2\n', 'VIIRS_SNPP_NRT', NOW), isKind('bad_response'));
    assert.throws(() => normalizeFirms('', 'VIIRS_SNPP_NRT', NOW), isKind('bad_response'));
  });

  test('observation time: the HHMM value is padded, and impossible dates and times give null', () => {
    assert.equal(firmsObservedAt('2026-10-29', '0742'), '2026-10-29T07:42:00.000Z');
    assert.equal(firmsObservedAt('2026-10-29', '742'), '2026-10-29T07:42:00.000Z');
    assert.equal(firmsObservedAt('2026-10-29', '5'), '2026-10-29T00:05:00.000Z');
    assert.equal(firmsObservedAt('2026-10-29', '2400'), null);
    assert.equal(firmsObservedAt('2026-10-29', '2360'), null);
    assert.equal(firmsObservedAt('2026-10-29', '07:42'), null);
    assert.equal(firmsObservedAt('2026-02-30', '0100'), null, 'Date would roll 30 February over into March');
    assert.equal(firmsObservedAt('29/10/2026', '0100'), null);
    assert.equal(firmsObservedAt(null, '0100'), null);
    assert.equal(firmsObservedAt('2026-10-29', null), null);
  });

  test('confidence: VIIRS letters and words, MODIS percentages, and nothing for anything else', () => {
    assert.equal(firmsConfidence('l')?.level, 'low');
    assert.equal(firmsConfidence('n')?.level, 'medium');
    assert.equal(firmsConfidence('H')?.level, 'high');
    assert.equal(firmsConfidence('nominal')?.level, 'medium');
    assert.equal(firmsConfidence('29')?.level, 'low');
    assert.equal(firmsConfidence('30')?.level, 'medium');
    assert.equal(firmsConfidence('79')?.level, 'medium');
    assert.equal(firmsConfidence('80')?.level, 'high');
    assert.equal(firmsConfidence('100')?.level, 'high');
    assert.equal(firmsConfidence('101'), null);
    assert.equal(firmsConfidence('certain'), null);
    assert.equal(firmsConfidence(''), null);
    assert.equal(firmsConfidence(null), null);
  });

  test('parameters accept only documented values', () => {
    const source = at(FIRMS_PARAMS, 0);
    const days = at(FIRMS_PARAMS, 1);
    assert.equal(source.validate('MODIS_NRT'), 'MODIS_NRT');
    assert.equal(source.validate('modis_nrt'), null, 'product names are case-sensitive in the URL');
    assert.equal(source.validate('LANDSAT_NRT'), null);
    assert.equal(days.validate('1'), '1');
    assert.equal(days.validate(' 5 '), '5');
    assert.equal(days.validate('0'), null);
    assert.equal(days.validate('6'), null);
    assert.equal(days.validate('10'), null);
  });
});

describe('NASA FIRMS: connector', () => {
  test('without a key it reports not_configured and makes no request', async () => {
    const { fetch, calls } = mockFetch(() => text(VIIRS_CSV));
    const { rt } = testRuntime({ env: {}, fetch });
    await assert.rejects(createFirmsConnector().fetch(rt.ctx(), query({ bbox: [77, 16, 80, 19] })), isKind('not_configured'));
    assert.equal(calls.length, 0);
  });

  test('without a map area it refuses instead of asking FIRMS for the whole planet', async () => {
    const { fetch, calls } = mockFetch(() => text(VIIRS_CSV));
    const { rt } = testRuntime({ env: { NASA_FIRMS_MAP_KEY: KEY }, fetch });
    await assert.rejects(createFirmsConnector().fetch(rt.ctx(), query()), isKind('invalid_request'));
    assert.equal(calls.length, 0);
  });

  test('the key goes in the URL path, the area is rounded, the defaults are VIIRS SNPP and one day', async () => {
    const { fetch, calls } = mockFetch(() => text(VIIRS_CSV));
    const { rt } = testRuntime({ env: { NASA_FIRMS_MAP_KEY: KEY }, fetch });
    const out = await createFirmsConnector().fetch(rt.ctx(), query({ bbox: [77.123456, 16.5, 79.987654, 18.25] }));
    assert.equal(calls.length, 1);
    assert.equal(at(calls, 0).url, `${FIRMS_BASE}/${KEY}/VIIRS_SNPP_NRT/77.123,16.5,79.988,18.25/1`);
    assert.equal(out.records.length, 4);
    assert.equal(out.skipped, 2);
    assert.equal(out.providerTimestamp, null);
    assert.ok(out.notes?.some((n) => /not a confirmed fire/.test(n)));
    assert.ok(!JSON.stringify(out).includes(KEY), 'the key must not appear anywhere in the output');
  });

  test('a chosen product and day range are used', async () => {
    const { fetch, calls } = mockFetch(() => text(MODIS_CSV));
    const { rt } = testRuntime({ env: { NASA_FIRMS_MAP_KEY: KEY }, fetch });
    const out = await createFirmsConnector().fetch(rt.ctx(), query({ bbox: [150, -34, 151, -33], params: { source: 'MODIS_NRT', days: '3' } }));
    assert.equal(at(calls, 0).url, `${FIRMS_BASE}/${KEY}/MODIS_NRT/150,-34,151,-33/3`);
    assert.equal(out.records.length, 3);
  });

  test('a whole-world view uses the documented "world" area', async () => {
    const { fetch, calls } = mockFetch(() => text(VIIRS_CSV));
    const { rt } = testRuntime({ env: { NASA_FIRMS_MAP_KEY: KEY }, fetch });
    await createFirmsConnector().fetch(rt.ctx(), query({ bbox: [-180, -90, 180, 90] }));
    assert.equal(at(calls, 0).url, `${FIRMS_BASE}/${KEY}/VIIRS_SNPP_NRT/world/1`);
  });

  test('a view across the antimeridian becomes two requests, and a detection returned twice is kept once', async () => {
    const { fetch, calls } = mockFetch(() => text(VIIRS_CSV));
    const { rt } = testRuntime({ env: { NASA_FIRMS_MAP_KEY: KEY }, fetch });
    const out = await createFirmsConnector().fetch(rt.ctx(), query({ bbox: [170, -10, -170, 10] }));
    assert.equal(calls.length, 2);
    assert.deepEqual(
      calls.map((c) => c.url.split('/').slice(-2, -1)[0]),
      ['170,-10,180,10', '-180,-10,-170,10'],
    );
    assert.equal(out.records.length, 4, 'the same four detections came back from both requests');
    assert.ok(out.notes?.some((n) => /Used 2 FIRMS requests/.test(n)));
  });

  test('an empty answer is reported as "none seen", and says that this does not prove there is no fire', async () => {
    const { fetch } = mockFetch(() => text('latitude,longitude,bright_ti4,scan,track,acq_date,acq_time,satellite,instrument,confidence,version,bright_ti5,frp,daynight\n'));
    const { rt } = testRuntime({ env: { NASA_FIRMS_MAP_KEY: KEY }, fetch });
    const out = await createFirmsConnector().fetch(rt.ctx(), query({ bbox: [77, 16, 80, 19] }));
    assert.equal(out.records.length, 0);
    assert.equal(out.emptyReason, 'no_results');
    assert.match(out.message ?? '', /does not prove/);
  });

  const failures: [string, number, string, string][] = [
    ['an invalid key reported with HTTP 200', 200, 'Invalid MAP_KEY.', 'auth'],
    ['an invalid key reported with HTTP 400', 400, 'Invalid MAP_KEY.', 'auth'],
    ['a transaction-limit message with HTTP 200', 200, 'Exceeding allowed transaction limit.', 'rate_limited'],
    ['an HTML page with HTTP 200', 200, '<html><body>Maintenance</body></html>', 'bad_response'],
    ['an empty body with HTTP 200', 200, '', 'bad_response'],
  ];
  for (const [label, status, body, kind] of failures) {
    test(`${label} is classified as ${kind}, and the key stays out of the message`, async () => {
      const { fetch } = mockFetch(() => text(body, { status }));
      const { rt } = testRuntime({ env: { NASA_FIRMS_MAP_KEY: KEY }, fetch });
      await assert.rejects(createFirmsConnector().fetch(rt.ctx(), query({ bbox: [77, 16, 80, 19] })), (e: unknown) => {
        assert.ok(e instanceof ConnectorError);
        assert.equal(e.kind, kind);
        assert.ok(!e.message.includes(KEY));
        assert.ok(!(e.hint ?? '').includes(KEY));
        if (kind === 'rate_limited') assert.equal(e.retryAfterSec, 600);
        return true;
      });
    });
  }

  test('HTTP 429 is a rate limit that honours Retry-After', async () => {
    const { fetch } = mockFetch(() => new Response('slow down', { status: 429, headers: { 'retry-after': '1200' } }));
    const { rt } = testRuntime({ env: { NASA_FIRMS_MAP_KEY: KEY }, fetch });
    await assert.rejects(createFirmsConnector().fetch(rt.ctx(), query({ bbox: [77, 16, 80, 19] })), (e: unknown) => {
      assert.ok(e instanceof ConnectorError);
      assert.equal(e.kind, 'rate_limited');
      assert.equal(e.retryAfterSec, 1200);
      return true;
    });
  });
});

/* ───────────────────────── OurAirports ───────────────────────── */

const AIRPORTS_CSV = [
  'id,ident,type,name,latitude_deg,longitude_deg,elevation_ft,continent,iso_country,iso_region,municipality,scheduled_service,icao_code,iata_code,gps_code,local_code,home_link,wikipedia_link,keywords',
  '3632,VOHS,large_airport,Rajiv Gandhi International Airport,17.2313,78.4298,2024,AS,IN,IN-TG,Hyderabad,yes,VOHS,HYD,VOHS,,https://www.hyderabad.aero/,https://en.wikipedia.org/wiki/Rajiv_Gandhi_International_Airport,"Shamshabad, HYD"',
  '3633,VOTP,medium_airport,Tirupati Airport,13.6325,79.5433,350,AS,IN,IN-AP,Tirupati,yes,VOTP,TIR,VOTP,,,,',
  '9001,VOXX,small_airport,"Small, Quoted ""Field""",15.5,78.0,,AS,IN,IN-AP,Somewhere,no,,,VOXX,,javascript:alert(1),https://en.wikipedia.org/wiki/Example,',
  '9002,IN-0001,heliport,Hospital Helipad,15.6,78.1,100,AS,IN,IN-AP,Kurnool,no,,,,,,,',
  '9003,IN-0002,seaplane_base,Backwater Seaplane Base,9.9,76.3,0,AS,IN,IN-KL,Kochi,no,,,,,,,',
  '9004,VOCL,closed_airport,Old Closed Field,15.7,78.2,,AS,IN,IN-AP,Nandyal,no,,,,,,,',
  '9005,WEIRD,space_port,Not An Airport,10,10,,AS,IN,IN-AP,X,no,,,,,,,', // unknown type
  '9006,NONAME,small_airport,,10,10,,AS,IN,IN-AP,X,no,,,,,,,', // no name
  '9007,NOCOORD,small_airport,No Coordinates,,,,AS,IN,IN-AP,X,no,,,,,,,', // no position
  '9008,VOHS,small_airport,Duplicate Ident,17.3,78.5,,AS,IN,IN-TG,X,no,,,,,,,', // second use of an ident
  '9009,NULLISL,small_airport,Null Island Strip,0,0,,AF,ZZ,ZZ-X,Y,no,,,,,,,', // 0,0 is a placeholder
  '9010,PROTO,constructor,Prototype Key Field,12,12,,AS,IN,IN-AP,X,no,,,,,,,', // an Object.prototype key as a type
  '9011,ZZAM1,large_airport,Antimeridian East,-15.0,179.9,10,OC,FJ,FJ-N,Z,yes,NFAA,AAA,NFAA,,,,',
  '9012,ZZAM2,large_airport,Antimeridian West,-15.1,-179.9,10,OC,FJ,FJ-E,Z,yes,NFAB,AAB,NFAB,,,,',
  '9013,EGLL,large_airport,Far Away International,51.5,-0.4,25,EU,GB,GB-ENG,London,yes,EGLL,LHR,EGLL,,,,',
  '',
].join('\n');

const INDIA_CLOSE: BBox = [76, 8, 80, 18]; // 40 sq deg: every open airfield type
const INDIA_WIDE: BBox = [60, 5, 100, 35]; // 1200 sq deg: large and medium
const WORLD: BBox = [-180, -60, 180, 80]; // 50400 sq deg: large only
const ACROSS_DATELINE: BBox = [170, -20, -170, -10];

describe('OurAirports: parsing', () => {
  test('keeps usable airfields and reports exactly why each of the others was skipped', () => {
    const { entries, skips } = parseAirports(AIRPORTS_CSV);
    assert.deepEqual(entries.map((e) => e.ident), ['VOHS', 'VOTP', 'VOXX', 'IN-0001', 'IN-0002', 'VOCL', 'ZZAM1', 'ZZAM2', 'EGLL']);
    assert.deepEqual(skips.reasons, { 'unrecognised type': 2, 'missing ident or name': 1, 'no usable coordinates': 2, 'duplicate ident': 1 });
  });

  test('quoted fields keep their commas and quotes, and only web links survive', () => {
    const { entries } = parseAirports(AIRPORTS_CSV);
    const small = entries.find((e) => e.ident === 'VOXX');
    assert.ok(small);
    assert.equal(small.name, 'Small, Quoted "Field"');
    assert.equal(small.home, null, 'a javascript: link must never be kept');
    assert.equal(small.wiki, 'https://en.wikipedia.org/wiki/Example');
    assert.equal(small.elevationFt, null);
    assert.equal(small.scheduled, false);
  });

  test('a file without the expected columns is a bad response', () => {
    assert.throws(() => parseAirports('foo,bar\n1,2\n'), isKind('bad_response'));
    assert.throws(() => parseAirports('<html>not csv</html>'), isKind('bad_response'));
  });

  test('the level of detail grows as the view gets closer', () => {
    assert.equal(autoAirportDetail([0, 0, 10, 10]), 'all');
    assert.equal(autoAirportDetail([0, 0, 30, 10]), 'all', 'exactly 300 square degrees is still close');
    assert.equal(autoAirportDetail([0, 0, 31, 10]), 'regional');
    assert.equal(autoAirportDetail([0, 0, 100, 30]), 'regional', 'exactly 3000 square degrees is still regional');
    assert.equal(autoAirportDetail([0, 0, 100, 31]), 'major');
    assert.equal(autoAirportDetail(ACROSS_DATELINE), 'all', 'width is measured across the antimeridian');
  });

  test('the detail parameter accepts only its three values', () => {
    const detail = at(OURAIRPORTS_PARAMS, 0);
    assert.equal(detail.validate('major'), 'major');
    assert.equal(detail.validate('regional'), 'regional');
    assert.equal(detail.validate('all'), 'all');
    assert.equal(detail.validate('everything'), null);
  });
});

describe('OurAirports: connector', () => {
  const csvFetch = () => mockFetch(() => text(AIRPORTS_CSV));

  test('a close view lists every open airfield type, by size and then name, and never closed airfields', async () => {
    const { fetch, calls } = csvFetch();
    const { rt } = testRuntime({ fetch });
    const out = await createOurAirportsConnector().fetch(rt.ctx(), query({ bbox: INDIA_CLOSE }));
    assert.equal(at(calls, 0).url, OURAIRPORTS_CSV_URL);
    assert.deepEqual(ids(out.records), ['ourairports:VOHS', 'ourairports:VOTP', 'ourairports:VOXX', 'ourairports:IN-0001', 'ourairports:IN-0002']);
    assert.equal(out.skipped, 6);
  });

  test('a record is reference data: exact position, no observation time, converted elevation, a link to the airfield page', async () => {
    const { fetch } = csvFetch();
    const { rt } = testRuntime({ fetch });
    const out = await createOurAirportsConnector().fetch(rt.ctx(), query({ bbox: INDIA_CLOSE }));
    const r = find(out.records, 'ourairports:VOHS');
    assert.equal(r.category, 'infrastructure');
    assert.equal(r.title, 'Rajiv Gandhi International Airport');
    assert.equal(r.summary, 'Large airport · Hyderabad, IN · HYD / VOHS');
    assert.deepEqual(r.geometry, { type: 'Point', coordinates: [78.4298, 17.2313] });
    assert.equal(r.locationBasis, 'exact');
    assert.equal(r.observedAt, null);
    assert.equal(r.trust, 'provider_reported');
    assert.equal(r.sourceUrl, 'https://ourairports.com/airports/VOHS/');
    assert.equal(r.meta.elevationM, feetToMetres(2024));
    assert.equal(r.meta.iataCode, 'HYD');
    assert.equal(r.meta.icaoCode, 'VOHS');
    assert.equal(r.meta.typeLabel, 'Large airport');
    assert.equal(r.meta.scheduledService, true);
    assert.ok(r.transformations?.some((t) => /converted to metres/.test(t)));
  });

  test('a mid-zoom view adds medium airports, and a world view shows large airports only', async () => {
    const { fetch } = csvFetch();
    const { rt } = testRuntime({ fetch });
    const c = createOurAirportsConnector();
    assert.deepEqual(ids((await c.fetch(rt.ctx(), query({ bbox: INDIA_WIDE }))).records), ['ourairports:VOHS', 'ourairports:VOTP']);
    assert.deepEqual(ids((await c.fetch(rt.ctx(), query({ bbox: WORLD }))).records), ['ourairports:ZZAM1', 'ourairports:ZZAM2', 'ourairports:EGLL', 'ourairports:VOHS']);
  });

  test('an explicit detail level overrides the zoom-based one', async () => {
    const { fetch } = csvFetch();
    const { rt } = testRuntime({ fetch });
    const out = await createOurAirportsConnector().fetch(rt.ctx(), query({ bbox: INDIA_WIDE, params: { detail: 'all' } }));
    assert.deepEqual(ids(out.records), ['ourairports:VOHS', 'ourairports:VOTP', 'ourairports:VOXX', 'ourairports:IN-0001', 'ourairports:IN-0002']);
  });

  test('a view across the antimeridian finds airfields on both sides', async () => {
    const { fetch } = csvFetch();
    const { rt } = testRuntime({ fetch });
    const out = await createOurAirportsConnector().fetch(rt.ctx(), query({ bbox: ACROSS_DATELINE }));
    assert.deepEqual(ids(out.records), ['ourairports:ZZAM1', 'ourairports:ZZAM2']);
  });

  test('text search matches name, ident, IATA code and town, and can find a closed airfield', async () => {
    const { fetch } = csvFetch();
    const { rt } = testRuntime({ fetch });
    const c = createOurAirportsConnector();
    const search = async (q: string, bbox: BBox | null = null) => ids((await c.fetch(rt.ctx(), query({ q, bbox }))).records);
    assert.deepEqual(await search('hyd'), ['ourairports:VOHS']);
    assert.deepEqual(await search('VOTP'), ['ourairports:VOTP']);
    assert.deepEqual(await search('tirupati'), ['ourairports:VOTP']);
    assert.deepEqual(await search('closed'), ['ourairports:VOCL']);
    assert.deepEqual(await search('airport', INDIA_CLOSE), ['ourairports:VOHS', 'ourairports:VOTP']);
    const closed = find((await c.fetch(rt.ctx(), query({ q: 'closed' }))).records, 'ourairports:VOCL');
    assert.equal(closed.meta.typeLabel, 'Closed airport');
  });

  test('the result limit is honoured and the omission is reported', async () => {
    const { fetch } = csvFetch();
    const { rt } = testRuntime({ fetch });
    const out = await createOurAirportsConnector().fetch(rt.ctx(), query({ bbox: INDIA_CLOSE, limit: 2 }));
    assert.deepEqual(ids(out.records), ['ourairports:VOHS', 'ourairports:VOTP']);
    assert.ok(out.notes?.some((n) => /3 more airfields match/.test(n)));
  });

  test('an area with no airfields is reported as empty, not as an error', async () => {
    const { fetch } = csvFetch();
    const { rt } = testRuntime({ fetch });
    const out = await createOurAirportsConnector().fetch(rt.ctx(), query({ bbox: [-60, -50, -50, -40] }));
    assert.equal(out.records.length, 0);
    assert.equal(out.emptyReason, 'no_results');
  });

  test('it needs a map area or a search text', async () => {
    const { fetch, calls } = csvFetch();
    const { rt } = testRuntime({ fetch });
    await assert.rejects(createOurAirportsConnector().fetch(rt.ctx(), query()), isKind('invalid_request'));
    assert.equal(calls.length, 0);
  });

  test('the file is downloaded once and reused for a day, then fetched again', async () => {
    const { fetch, calls } = csvFetch();
    const { rt, clock } = testRuntime({ fetch });
    const c = createOurAirportsConnector();
    await c.fetch(rt.ctx(), query({ bbox: INDIA_CLOSE }));
    clock.advance(3_600_000);
    await c.fetch(rt.ctx(), query({ bbox: WORLD }));
    assert.equal(calls.length, 1, 'a second request within the day uses the copy in memory');
    clock.advance(24 * 3_600_000);
    await c.fetch(rt.ctx(), query({ bbox: INDIA_CLOSE }));
    assert.equal(calls.length, 2, 'after 25 hours the file is downloaded again');
  });

  test('two requests arriving together on a cold start share one download', async () => {
    const { fetch, calls } = mockFetch(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return text(AIRPORTS_CSV);
    });
    const { rt } = testRuntime({ fetch });
    const c = createOurAirportsConnector();
    const [a, b] = await Promise.all([c.fetch(rt.ctx(), query({ bbox: INDIA_CLOSE })), c.fetch(rt.ctx(), query({ bbox: WORLD }))]);
    assert.equal(calls.length, 1);
    assert.ok(a.records.length > 0 && b.records.length > 0);
  });

  test('a failed daily refresh keeps serving the old copy, says so, and does not hammer the host', async () => {
    const { fetch, calls } = mockFetch((_call, n) => (n === 1 ? text(AIRPORTS_CSV) : text('maintenance', { status: 503 })));
    const { rt, clock } = testRuntime({ fetch });
    const c = createOurAirportsConnector();
    await c.fetch(rt.ctx(), query({ bbox: INDIA_CLOSE }));
    clock.advance(25 * 3_600_000);
    const stale = await c.fetch(rt.ctx(), query({ bbox: INDIA_CLOSE }));
    assert.ok(stale.records.length > 0, 'the previous copy is still served');
    assert.ok(stale.notes?.some((n) => /refresh of the airport file failed/.test(n)));
    const attempts = calls.length;
    assert.ok(attempts > 1, 'a refresh was attempted');
    await c.fetch(rt.ctx(), query({ bbox: INDIA_CLOSE }));
    assert.equal(calls.length, attempts, 'no new attempt within ten minutes of the failure');
    clock.advance(11 * 60_000);
    await c.fetch(rt.ctx(), query({ bbox: INDIA_CLOSE }));
    assert.ok(calls.length > attempts, 'it tries again after ten minutes');
  });

  test('a first download that fails is an error, because there is nothing to serve', async () => {
    const { fetch } = mockFetch(() => text('maintenance', { status: 503 }));
    const { rt } = testRuntime({ fetch });
    await assert.rejects(createOurAirportsConnector().fetch(rt.ctx(), query({ bbox: INDIA_CLOSE })), isKind('unavailable'));
  });

  test('a file with the right header but no usable rows is a bad response', async () => {
    const header = AIRPORTS_CSV.split('\n')[0] ?? '';
    const { fetch } = mockFetch(() => text(`${header}\n`));
    const { rt } = testRuntime({ fetch });
    await assert.rejects(createOurAirportsConnector().fetch(rt.ctx(), query({ bbox: INDIA_CLOSE })), isKind('bad_response'));
  });
});

/* ───────────────────────── CISA KEV ───────────────────────── */

const KEV_BODY = {
  title: 'CISA Catalog of Known Exploited Vulnerabilities',
  catalogVersion: '2026.10.29',
  dateReleased: '2026-10-29T15:02:11.123Z',
  count: 7,
  vulnerabilities: [
    {
      cveID: 'CVE-2026-1111',
      vendorProject: 'Acme',
      product: 'Widget Server',
      vulnerabilityName: 'Acme Widget Server Remote Code Execution',
      dateAdded: '2026-10-28',
      shortDescription: 'Allows an unauthenticated attacker to run code.',
      requiredAction: 'Apply mitigations per vendor instructions.',
      dueDate: '2026-11-18',
      knownRansomwareCampaignUse: 'Known',
      notes: 'https://vendor.example/advisory',
      cwes: ['CWE-78', null],
    },
    {
      cveID: 'cve-2025-22222',
      vendorProject: 'Globex',
      product: 'Router OS',
      vulnerabilityName: 'Globex Router OS Authentication Bypass',
      dateAdded: '2026-10-01',
      shortDescription: 'Bypass.',
      requiredAction: 'Apply updates.',
      dueDate: '2026-10-22',
      knownRansomwareCampaignUse: 'Unknown',
      notes: '',
      cwes: [],
    },
    { cveID: 'CVE-2025-22222', vendorProject: 'Globex', product: 'Router OS', dateAdded: '2026-10-01' }, // duplicate once upper-cased
    { cveID: 'NOT-A-CVE', vendorProject: 'X', product: 'Y' },
    { cveID: 'CVE-2024-3333', vendorProject: 'Initech', product: 'Reports', vulnerabilityName: 'Initech Reports Path Traversal', dateAdded: '2026-02-30', dueDate: 'soon' },
    'junk',
    { vendorProject: 'No id' },
  ],
};

describe('CISA KEV: normalisation', () => {
  test('keeps valid entries newest first and counts what it dropped', () => {
    const { records, skips, total, matched, providerTimestamp } = normalizeKev(KEV_BODY, NOW);
    assert.deepEqual(ids(records), ['cisa-kev:CVE-2026-1111', 'cisa-kev:CVE-2025-22222', 'cisa-kev:CVE-2024-3333']);
    assert.deepEqual(skips.reasons, { 'duplicate CVE id': 1, 'invalid CVE id': 2, 'malformed entry': 1 });
    assert.equal(total, 3);
    assert.equal(matched, 3);
    assert.equal(providerTimestamp, '2026-10-29T15:02:11.123Z');
  });

  test('a record is a catalogue entry, not an attack: no location, a publication date, and a link to the NVD', () => {
    const r = find(normalizeKev(KEV_BODY, NOW).records, 'cisa-kev:CVE-2026-1111');
    assert.equal(r.category, 'cyber');
    assert.equal(r.title, 'CVE-2026-1111 · Acme Widget Server Remote Code Execution');
    assert.equal(r.summary, 'Acme Widget Server: Allows an unauthenticated attacker to run code.');
    assert.equal(r.geometry, null);
    assert.equal(r.locationBasis, 'none');
    assert.equal(r.observedAt, null);
    assert.equal(r.publishedAt, '2026-10-28T00:00:00.000Z');
    assert.equal(r.sourceUrl, 'https://nvd.nist.gov/vuln/detail/CVE-2026-1111');
    assert.deepEqual(r.meta, {
      cveId: 'CVE-2026-1111',
      vendorProject: 'Acme',
      product: 'Widget Server',
      vulnerabilityName: 'Acme Widget Server Remote Code Execution',
      dateAdded: '2026-10-28',
      dueDate: '2026-11-18',
      requiredAction: 'Apply mitigations per vendor instructions.',
      knownRansomwareCampaignUse: 'Known',
      notes: 'https://vendor.example/advisory',
      cwes: ['CWE-78'],
    });
  });

  test('lower-case ids are normalised, and impossible dates become null instead of a rolled-over day', () => {
    const { records } = normalizeKev(KEV_BODY, NOW);
    assert.ok(records.some((r) => r.id === 'cisa-kev:CVE-2025-22222'));
    const odd = find(records, 'cisa-kev:CVE-2024-3333');
    assert.equal(odd.meta.dateAdded, null, '30 February does not exist');
    assert.equal(odd.meta.dueDate, null);
    assert.equal(odd.publishedAt, null);
  });

  test('a text filter matches id, vendor, product and name, and a cap keeps the newest', () => {
    assert.deepEqual(ids(normalizeKev(KEV_BODY, NOW, { q: 'GLOBEX' }).records), ['cisa-kev:CVE-2025-22222']);
    assert.deepEqual(ids(normalizeKev(KEV_BODY, NOW, { q: 'path traversal' }).records), ['cisa-kev:CVE-2024-3333']);
    assert.deepEqual(ids(normalizeKev(KEV_BODY, NOW, { q: 'cve-2026' }).records), ['cisa-kev:CVE-2026-1111']);
    const capped = normalizeKev(KEV_BODY, NOW, { max: 1 });
    assert.deepEqual(ids(capped.records), ['cisa-kev:CVE-2026-1111']);
    assert.equal(capped.matched, 3);
  });

  test('a body without a vulnerabilities array is a bad response', () => {
    assert.throws(() => normalizeKev({ vulnerabilities: 'none' }, NOW), isKind('bad_response'));
    assert.throws(() => normalizeKev([], NOW), isKind('bad_response'));
    assert.throws(() => normalizeKev(null, NOW), isKind('bad_response'));
  });
});

describe('CISA KEV: connector', () => {
  test('uses the CISA file when it works', async () => {
    const { fetch, calls } = mockFetch(() => json(KEV_BODY));
    const { rt } = testRuntime({ fetch });
    const out = await createKevConnector().fetch(rt.ctx(), query());
    assert.deepEqual(calls.map((c) => c.url), [KEV_PRIMARY_URL]);
    assert.equal(out.records.length, 3);
    assert.equal(out.providerTimestamp, '2026-10-29T15:02:11.123Z');
    assert.ok(out.notes?.some((n) => /does not|says nothing about where/.test(n)));
    assert.ok(!out.notes?.some((n) => /mirror/.test(n)));
  });

  test('falls back to the CISA-run GitHub mirror and says so', async () => {
    const { fetch, calls } = mockFetch((call) => (call.url === KEV_PRIMARY_URL ? text('denied', { status: 403 }) : json(KEV_BODY)));
    const { rt } = testRuntime({ fetch });
    const out = await createKevConnector().fetch(rt.ctx(), query());
    assert.deepEqual(calls.map((c) => c.url), [KEV_PRIMARY_URL, KEV_MIRROR_URL]);
    assert.equal(out.records.length, 3);
    assert.ok(out.notes?.some((n) => /GitHub mirror was read instead/.test(n)));
  });

  test('an HTML block page from the primary also triggers the fallback', async () => {
    const { fetch, calls } = mockFetch((call) => (call.url === KEV_PRIMARY_URL ? text('<html>Access denied</html>') : json(KEV_BODY)));
    const { rt } = testRuntime({ fetch });
    const out = await createKevConnector().fetch(rt.ctx(), query());
    assert.equal(calls.length, 2);
    assert.equal(out.records.length, 3);
  });

  test('when both fail the error keeps the first kind and says the mirror failed as well', async () => {
    const { fetch } = mockFetch(() => text('down', { status: 503 }));
    const { rt } = testRuntime({ fetch });
    await assert.rejects(createKevConnector().fetch(rt.ctx(), query()), (e: unknown) => {
      assert.ok(e instanceof ConnectorError);
      assert.equal(e.kind, 'unavailable');
      assert.match(e.message, /The GitHub mirror failed as well/);
      return true;
    });
  });

  test('a search that matches nothing is an empty result with a reason', async () => {
    const { fetch } = mockFetch(() => json(KEV_BODY));
    const { rt } = testRuntime({ fetch });
    const out = await createKevConnector().fetch(rt.ctx(), query({ q: 'no such product' }));
    assert.equal(out.records.length, 0);
    assert.equal(out.emptyReason, 'no_results');
  });
});

/* ───────────────────────── WHO Disease Outbreak News ───────────────────────── */

const WHO_BODY = {
  '@odata.context': 'https://www.who.int/api/news/$metadata#diseaseoutbreaknews',
  value: [
    {
      Id: 'aaaa-1111',
      DonId: '2026-DON555',
      Title: 'Cholera - Exampleland',
      OverrideTitle: null,
      UseOverrideTitle: false,
      PublicationDateAndTime: '2026-10-27T09:00:00Z',
      PublicationDate: '2026-10-27T00:00:00Z',
      LastModified: '2026-10-28T10:00:00Z',
      UrlName: '2026-DON555',
      ItemDefaultUrl: '/2026-DON555',
      Summary: '<p>On <b>20 October</b> WHO was notified of cases &amp; deaths.</p>',
    },
    {
      Id: 'bbbb-2222',
      DonId: '2026-DON554',
      Title: null,
      OverrideTitle: 'Avian influenza A(H5N1) - Sampleland',
      PublicationDate: '2026-10-20T00:00:00Z',
      LastModified: '2026-10-21T08:00:00Z',
      UrlName: '2026-DON554',
      ItemDefaultUrl: '/2026-DON554',
      Summary: 'Plain text summary.',
    },
    { Id: 'aaaa-1111', Title: 'Cholera - Exampleland (duplicate)' },
    { Title: 'A report with no identifier' },
    { Id: 'cccc-3333', Title: 'Report with a suspicious link', PublicationDateAndTime: '2026-10-10T09:00:00Z', ItemDefaultUrl: '/../../evil' },
    { Id: 'dddd-4444', Title: 'Report with an absolute link', PublicationDateAndTime: '2026-10-09T09:00:00Z', ItemDefaultUrl: 'https://evil.example/x' },
    'junk',
  ],
};

describe('WHO Disease Outbreak News', () => {
  test('keeps real reports newest first and counts what it dropped', () => {
    const { records, providerTimestamp, skips } = normalizeWhoDon(WHO_BODY, NOW);
    assert.deepEqual(ids(records), ['who-don:aaaa-1111', 'who-don:bbbb-2222', 'who-don:cccc-3333', 'who-don:dddd-4444']);
    assert.deepEqual(skips.reasons, { 'duplicate id': 1, 'missing id or title': 1, 'malformed item': 1 });
    assert.equal(providerTimestamp, '2026-10-28T10:00:00.000Z', 'the newest LastModified');
  });

  test('a report is a WHO statement: no location, HTML removed, a built link, and the publication time', () => {
    const r = find(normalizeWhoDon(WHO_BODY, NOW).records, 'who-don:aaaa-1111');
    assert.equal(r.category, 'outbreak');
    assert.equal(r.title, 'Cholera - Exampleland');
    assert.equal(r.summary, 'On 20 October WHO was notified of cases & deaths.');
    assert.equal(r.geometry, null);
    assert.equal(r.locationBasis, 'none');
    assert.equal(r.observedAt, null);
    assert.equal(r.publishedAt, '2026-10-27T09:00:00.000Z');
    assert.equal(r.sourceUrl, 'https://www.who.int/emergencies/disease-outbreak-news/item/2026-DON555');
    assert.deepEqual(r.meta, { donId: '2026-DON555', urlName: '2026-DON555', lastModified: '2026-10-28T10:00:00.000Z' });
    assert.ok(r.transformations?.some((t) => /No coordinates/.test(t)));
  });

  test('the override title is used when there is no title, and the date-only field is the fallback', () => {
    const r = find(normalizeWhoDon(WHO_BODY, NOW).records, 'who-don:bbbb-2222');
    assert.equal(r.title, 'Avian influenza A(H5N1) - Sampleland');
    assert.equal(r.publishedAt, '2026-10-20T00:00:00.000Z');
  });

  test('a link that is not a plain path on who.int is dropped rather than trusted', () => {
    const records = normalizeWhoDon(WHO_BODY, NOW).records;
    assert.equal(find(records, 'who-don:cccc-3333').sourceUrl, null);
    assert.equal(find(records, 'who-don:dddd-4444').sourceUrl, null);
  });

  test('a text filter searches title and summary', () => {
    assert.deepEqual(ids(normalizeWhoDon(WHO_BODY, NOW, 'cholera').records), ['who-don:aaaa-1111']);
    assert.deepEqual(ids(normalizeWhoDon(WHO_BODY, NOW, 'plain text').records), ['who-don:bbbb-2222']);
    assert.deepEqual(ids(normalizeWhoDon(WHO_BODY, NOW, 'ebola').records), []);
  });

  test('a response without a value array is a bad response', () => {
    assert.throws(() => normalizeWhoDon({ value: 'x' }, NOW), isKind('bad_response'));
    assert.throws(() => normalizeWhoDon([], NOW), isKind('bad_response'));
  });

  test('the connector asks for the newest 25 reports and notes that they are statements, not case counts', async () => {
    const { fetch, calls } = mockFetch(() => json(WHO_BODY));
    const { rt } = testRuntime({ fetch });
    const out = await createWhoDonConnector().fetch(rt.ctx(), query());
    const url = urlOf(at(calls, 0));
    assert.equal(`${url.origin}${url.pathname}`, WHO_DON_URL);
    assert.equal(url.searchParams.get('$top'), '25');
    assert.equal(url.searchParams.get('$orderby'), 'PublicationDateAndTime desc');
    assert.equal(out.records.length, 4);
    assert.equal(out.skipped, 3);
    assert.ok(out.notes?.some((n) => /not live case counts/.test(n)));
  });

  test('an unmatched search is an empty result with a reason', async () => {
    const { fetch } = mockFetch(() => json(WHO_BODY));
    const { rt } = testRuntime({ fetch });
    const out = await createWhoDonConnector().fetch(rt.ctx(), query({ q: 'ebola' }));
    assert.equal(out.records.length, 0);
    assert.equal(out.emptyReason, 'no_results');
  });
});

/* ───────────────────────── World Bank ───────────────────────── */

const wbMeta = { page: 1, pages: 1, per_page: 8, total: 3, sourceid: '2', lastupdated: '2026-07-01' };
const wbRow = (indicatorId: string, indicatorName: string, date: string, value: number | null) => ({
  indicator: { id: indicatorId, value: indicatorName },
  country: { id: 'IN', value: 'India' },
  countryiso3code: 'IND',
  date,
  value,
  unit: '',
  obs_status: '',
  decimal: 0,
});
const wbBody = (indicatorId: string, rows: ReturnType<typeof wbRow>[]) => [wbMeta, rows];
const GDP = 'NY.GDP.MKTP.CD';
const wbGdp = () => wbBody(GDP, [wbRow(GDP, 'GDP (current US$)', '2025', null), wbRow(GDP, 'GDP (current US$)', '2024', 3912686578645.5), wbRow(GDP, 'GDP (current US$)', '2023', 3550000000000)]);

describe('World Bank: normalisation', () => {
  test('takes the newest year that has a value, and says which year it describes', () => {
    const r = normalizeWorldBank(wbGdp(), 'IN', GDP, NOW);
    assert.ok(r);
    assert.equal(decodeURIComponent(r.id), `worldbank:IN:${GDP}`);
    assert.equal(r.category, 'economy');
    assert.equal(r.title, 'India · GDP (current US$)');
    assert.equal(r.summary, '3.91 trillion (2024)');
    assert.equal(r.geometry, null);
    assert.equal(r.observedAt, null, 'an annual statistic has no observation instant');
    assert.equal(r.publishedAt, '2026-07-01T00:00:00.000Z');
    assert.equal(r.sourceUrl, `https://data.worldbank.org/indicator/${GDP}?locations=IND`);
    assert.deepEqual(r.meta, {
      countryId: 'IN',
      countryName: 'India',
      iso3: 'IND',
      indicatorId: GDP,
      indicatorName: 'GDP (current US$)',
      period: '2024',
      value: 3912686578645.5,
      unit: null,
      datasetUpdated: '2026-07-01',
    });
    assert.ok(r.transformations?.some((t) => /describes that year, not today/.test(t)));
  });

  test('percentages, millions and billions are written the way a person would', () => {
    const pct = normalizeWorldBank(wbBody('FP.CPI.TOTL.ZG', [wbRow('FP.CPI.TOTL.ZG', 'Inflation, consumer prices (annual %)', '2024', 4.9512)]), 'IN', 'FP.CPI.TOTL.ZG', NOW);
    assert.equal(pct?.summary, '4.95% (2024)');
    const pop = normalizeWorldBank(wbBody('SP.POP.TOTL', [wbRow('SP.POP.TOTL', 'Population, total', '2024', 1428627663)]), 'IN', 'SP.POP.TOTL', NOW);
    assert.equal(pop?.summary, '1.43 billion (2024)');
    const small = normalizeWorldBank(wbBody('SP.POP.TOTL', [wbRow('SP.POP.TOTL', 'Population, total', '2024', 12345)]), 'IN', 'SP.POP.TOTL', NOW);
    assert.equal(small?.summary, '12345 (2024)');
  });

  test('no published value at all gives null, never a zero', () => {
    assert.equal(normalizeWorldBank(wbBody(GDP, [wbRow(GDP, 'GDP (current US$)', '2025', null)]), 'IN', GDP, NOW), null);
    assert.equal(normalizeWorldBank([wbMeta, null], 'IN', GDP, NOW), null);
    assert.equal(normalizeWorldBank([wbMeta, []], 'IN', GDP, NOW), null);
  });

  test('an impossible "last updated" date is not turned into a publication time', () => {
    const r = normalizeWorldBank([{ ...wbMeta, lastupdated: '2026-02-30' }, [wbRow(GDP, 'GDP (current US$)', '2024', 1)]], 'IN', GDP, NOW);
    assert.equal(r?.publishedAt, null);
  });

  test('the error body for an invalid value is an invalid request; other shapes are bad responses', () => {
    const invalid = [{ message: [{ id: '120', key: 'Invalid value', value: 'The provided parameter value is not valid' }] }];
    assert.throws(() => normalizeWorldBank(invalid, 'ZZZ', GDP, NOW), isKind('invalid_request'));
    assert.throws(() => normalizeWorldBank({ message: 'x' }, 'IN', GDP, NOW), isKind('bad_response'));
    assert.throws(() => normalizeWorldBank([{ message: [{ id: '999' }] }], 'IN', GDP, NOW), isKind('bad_response'));
    assert.throws(() => normalizeWorldBank(['x', 'y'], 'IN', GDP, NOW), isKind('bad_response'));
  });
});

describe('World Bank: connector', () => {
  /** Answers every indicator request with data for that indicator. */
  const wbFetch = (over: (call: MockCall) => Response | undefined = () => undefined) =>
    mockFetch((call) => {
      const early = over(call);
      if (early) return early;
      const id = decodeURIComponent(urlOf(call).pathname.split('/').at(-1) ?? '');
      const name = WORLDBANK_INDICATORS[id] ?? id;
      return json(wbBody(id, [wbRow(id, name, '2024', 42)]));
    });

  test('asks for every curated indicator for the world when nothing is chosen, one request each', async () => {
    const { fetch, calls } = wbFetch();
    const { rt } = testRuntime({ fetch });
    const out = await createWorldBankConnector().fetch(rt.ctx(), query());
    assert.equal(calls.length, Object.keys(WORLDBANK_INDICATORS).length);
    for (const c of calls) {
      const u = urlOf(c);
      assert.ok(u.href.startsWith(`${WORLDBANK_BASE}/country/WLD/indicator/`), u.href);
      assert.equal(u.searchParams.get('format'), 'json');
      assert.equal(u.searchParams.get('per_page'), '8');
    }
    assert.equal(out.records.length, 6);
    assert.ok(out.notes?.some((n) => /not a live figure/.test(n)));
  });

  test('a chosen country and indicator list narrow the requests', async () => {
    const { fetch, calls } = wbFetch();
    const { rt } = testRuntime({ fetch });
    const out = await createWorldBankConnector().fetch(rt.ctx(), query({ params: { country: 'IN', indicators: `${GDP},SP.POP.TOTL` } }));
    assert.equal(calls.length, 2);
    assert.deepEqual(calls.map((c) => urlOf(c).pathname), ['/v2/country/IN/indicator/NY.GDP.MKTP.CD', '/v2/country/IN/indicator/SP.POP.TOTL']);
    assert.equal(out.records.length, 2);
  });

  test('one failing indicator does not hide the others, and the gap is reported', async () => {
    const { fetch } = wbFetch((call) => (call.url.includes('/NY.GDP.PCAP.CD?') ? text('down', { status: 503 }) : undefined));
    const { rt } = testRuntime({ fetch });
    const out = await createWorldBankConnector().fetch(rt.ctx(), query({ params: { country: 'IN' } }));
    assert.equal(out.records.length, 5);
    assert.ok(out.notes?.some((n) => /1 of 6 indicator requests failed \(unavailable\)/.test(n)));
  });

  test('an indicator with no published value is listed as missing instead of being shown as zero', async () => {
    const { fetch } = wbFetch((call) => (call.url.includes('/SL.UEM.TOTL.ZS?') ? json(wbBody('SL.UEM.TOTL.ZS', [wbRow('SL.UEM.TOTL.ZS', 'Unemployment', '2024', null)])) : undefined));
    const { rt } = testRuntime({ fetch });
    const out = await createWorldBankConnector().fetch(rt.ctx(), query({ params: { country: 'IN' } }));
    assert.equal(out.records.length, 5);
    assert.equal(out.skipped, 1);
    assert.ok(out.notes?.some((n) => /No published value was found for: SL\.UEM\.TOTL\.ZS/.test(n)));
  });

  test('when every request fails the first error is thrown', async () => {
    const { fetch } = mockFetch(() => text('down', { status: 503 }));
    const { rt } = testRuntime({ fetch });
    await assert.rejects(createWorldBankConnector().fetch(rt.ctx(), query({ params: { country: 'IN' } })), isKind('unavailable'));
  });

  test('an unknown country is reported as an invalid request', async () => {
    const { fetch } = mockFetch(() => json([{ message: [{ id: '120', key: 'Invalid value', value: 'The provided parameter value is not valid' }] }]));
    const { rt } = testRuntime({ fetch });
    await assert.rejects(createWorldBankConnector().fetch(rt.ctx(), query({ params: { country: 'ZZZ' } })), isKind('invalid_request'));
  });

  test('parameters: a country code of two or three letters, and only the curated indicators', () => {
    const country = at(WORLDBANK_PARAMS, 0);
    const indicators = at(WORLDBANK_PARAMS, 1);
    assert.equal(country.validate('in'), 'IN');
    assert.equal(country.validate(' ind '), 'IND');
    assert.equal(country.validate('WLD'), 'WLD');
    assert.equal(country.validate('I'), null);
    assert.equal(country.validate('INDIA'), null);
    assert.equal(country.validate('../x'), null);
    assert.equal(indicators.validate(GDP), GDP);
    assert.equal(indicators.validate(`${GDP},SP.POP.TOTL`), `${GDP},SP.POP.TOTL`);
    assert.equal(indicators.validate('NY.GDP.MKTP.CD,../../x'), null);
    assert.equal(indicators.validate('SP.POP.TOTL,NOT.AN.INDICATOR'), null);
  });
});
