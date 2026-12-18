/**
 * The built-in place list (country selector, place search) and the in-memory record index behind search and detail
 * lookups. Fixtures are synthetic.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { WtRecord } from '../../src/core/types.ts';
import { PLACES, COUNTRIES, bboxCentre, findPlaces, placeById } from '../../src/core/places.ts';
import { makeRecord } from '../../src/core/record.ts';
import { RecordIndex, recordMentions, scoreRecord } from '../../src/server/record-index.ts';
import { NOW, TEST_DEF } from '../helpers.ts';

describe('places', () => {
  test('ids and codes are unique, and every extent is a real box', () => {
    assert.equal(new Set(PLACES.map((p) => p.id)).size, PLACES.length);
    assert.equal(new Set(PLACES.map((p) => p.code)).size, PLACES.length);
    for (const p of PLACES) {
      const [w, s, e, n] = p.bbox;
      assert.ok(w >= -180 && e <= 180 && s >= -90 && n <= 90, `${p.name} is within the world`);
      assert.ok(w < e && s < n, `${p.name} has positive width and height`);
    }
  });

  test('every Indian state sits inside the extent given for India', () => {
    const india = placeById('country:IN');
    assert.ok(india, 'India is listed');
    const states = PLACES.filter((p) => p.kind === 'region');
    assert.ok(states.length >= 16, 'the main Indian states are listed');
    for (const p of states) {
      assert.equal(p.parent, 'IN', p.name);
      const [w, s, e, n] = p.bbox;
      assert.ok(w >= india.bbox[0] && s >= india.bbox[1] && e <= india.bbox[2] && n <= india.bbox[3], `${p.name} is inside India's extent`);
    }
    assert.ok(placeById('region:IN-AP'), 'Andhra Pradesh is selectable');
  });

  test('a name, a code or a part of a name finds the place, countries before regions at equal strength', () => {
    assert.equal(findPlaces('india')[0]?.place.id, 'country:IN');
    assert.equal(findPlaces('IN')[0]?.place.id, 'country:IN', 'an exact country code');
    assert.equal(findPlaces('andhra')[0]?.place.id, 'region:IN-AP');
    assert.equal(findPlaces('in-ap')[0]?.place.id, 'region:IN-AP', 'an exact region code');
    assert.ok(findPlaces('land').length > 1, 'a word fragment matches several');
  });

  test('accents are ignored in both directions', () => {
    assert.equal(findPlaces('cote d')[0]?.place.name, "Côte d'Ivoire");
    assert.equal(findPlaces('turkiye')[0]?.place.name, 'Türkiye');
    assert.equal(findPlaces('sao tome')[0]?.place.code, 'ST');
  });

  test('a one-letter query, nonsense and the limit are handled', () => {
    assert.deepEqual(findPlaces('a'), []);
    assert.deepEqual(findPlaces('zzzzqqqq'), []);
    assert.equal(findPlaces('an', 3).length, 3);
    assert.ok(COUNTRIES.length > 150);
  });

  test('the centre of a box, including one across the antimeridian', () => {
    assert.deepEqual(bboxCentre([70, 5, 90, 25]), { lon: 80, lat: 15 });
    const across = bboxCentre([170, -20, -170, -10]);
    assert.equal(Math.abs(across.lon), 180);
    assert.equal(across.lat, -15);
  });
});

describe('record index: scoring', () => {
  const rec = (over: { title: string; summary?: string | null; meta?: Record<string, unknown> }): WtRecord =>
    makeRecord(TEST_DEF, NOW, { nativeId: over.title, title: over.title, summary: over.summary ?? null, meta: over.meta ?? {} });

  test('an exact identifier beats an identifier prefix, which beats a title match', () => {
    const exact = scoreRecord(rec({ title: 'Some flight', meta: { callsign: 'UAL123' } }), 'ual123');
    const prefix = scoreRecord(rec({ title: 'Some flight', meta: { callsign: 'UAL1234' } }), 'ual123');
    const title = scoreRecord(rec({ title: 'UAL123 heavy' }), 'ual123');
    assert.deepEqual(exact, { score: 100, matchedOn: 'identifier' });
    assert.deepEqual(prefix, { score: 88, matchedOn: 'identifier' });
    assert.equal(title?.matchedOn, 'title');
    assert.ok((title?.score ?? 0) < 88);
  });

  test('title matches rank exact, prefix, word prefix, then anywhere', () => {
    const s = (title: string): number | undefined => scoreRecord(rec({ title }), 'hyd')?.score;
    assert.equal(s('Hyd'), 95);
    assert.equal(s('Hyderabad airport'), 80);
    assert.equal(s('Rajiv Gandhi Hyderabad'), 65);
    assert.equal(s('Secunderabad Hyd'), 65);
    assert.equal(s('Fishydish'), 45);
    assert.equal(s('Chennai'), undefined);
  });

  test('place names and summaries match only when the title did not, and rank lowest', () => {
    const place = scoreRecord(rec({ title: 'M 4.2', meta: { locationName: 'near Hyderabad' } }), 'hyderabad');
    const summary = scoreRecord(rec({ title: 'M 4.2', summary: 'felt in Hyderabad' }), 'hyderabad');
    assert.deepEqual(place, { score: 30, matchedOn: 'text' });
    assert.deepEqual(summary, { score: 20, matchedOn: 'text' });
  });

  test('fields that are not identifiers or names are never searched', () => {
    assert.equal(scoreRecord(rec({ title: 'Plain', meta: { internalToken: 'findme-123' } }), 'findme'), null);
  });

  test('a mention is a substring anywhere a person can read, which scoring alone does not credit', () => {
    const airport = rec({ title: 'John F Kennedy International Airport', summary: 'Large airport · New York, US · JFK / KJFK', meta: { icaoCode: 'KJFK', iataCode: 'JFK', municipality: 'New York' } });
    assert.equal(scoreRecord(airport, 'jfk')?.matchedOn, 'identifier', 'the IATA code is an exact identifier match');
    // Only the ICAO code holds "jfk" here, inside "KJFK": no exact match, no prefix, not in the title.
    const bare = rec({ title: 'John F Kennedy International Airport', summary: null, meta: { icaoCode: 'KJFK' } });
    assert.equal(scoreRecord(bare, 'jfk'), null);
    assert.equal(recordMentions(bare, 'jfk'), true);
    assert.equal(recordMentions(airport, 'new yor'), true, 'a place name field');
    assert.equal(recordMentions(airport, 'kennedy'), true, 'the title');
    assert.equal(recordMentions(rec({ title: 'Plain', summary: 'felt in Hyderabad' }), 'hyderabad'), true, 'the summary');
  });

  test('a record that mentions the text nowhere is not a mention, and fields that are not searched do not count', () => {
    assert.equal(recordMentions(rec({ title: 'Delhi Airport', summary: 'Large airport · New Delhi, IN', meta: { icaoCode: 'VIDP' } }), 'zzqqxx'), false);
    assert.equal(recordMentions(rec({ title: 'Plain', meta: { internalToken: 'findme-123' } }), 'findme'), false);
    assert.equal(recordMentions(rec({ title: 'Plain', summary: null }), 'findme'), false);
  });
});

describe('record index: storage and search', () => {
  const make = (id: string, over: { title?: string; category?: WtRecord['category']; meta?: Record<string, unknown> } = {}): WtRecord => ({
    ...makeRecord(TEST_DEF, NOW, { nativeId: id, title: over.title ?? `Thing ${id}`, meta: over.meta ?? {} }),
    ...(over.category ? { category: over.category } : {}),
  });

  test('put and get, and the least recently seen records are forgotten first', () => {
    const idx = new RecordIndex(100);
    idx.put(Array.from({ length: 100 }, (_, i) => make(`r${i}`)), 1);
    assert.equal(idx.size, 100);
    idx.put([make('r0')], 2); // seen again: now the newest
    idx.put([make('extra')], 3);
    assert.equal(idx.size, 100);
    assert.ok(idx.get('test-source:r0'), 'a record seen again survives');
    assert.equal(idx.get('test-source:r1'), undefined, 'the oldest unseen record went');
    assert.equal(idx.get('test-source:extra')?.seenAtMs, 3);
  });

  test('search needs two characters, honours categories and the limit, and orders by score then title', () => {
    const idx = new RecordIndex(100);
    idx.put(
      [
        make('1', { title: 'Delhi airport', category: 'infrastructure' }),
        make('2', { title: 'Delhi camera', category: 'camera' }),
        make('3', { title: 'New Delhi report', category: 'news' }),
        make('4', { title: 'Mumbai', category: 'camera' }),
      ],
      1,
    );
    assert.deepEqual(idx.search('d'), []);
    assert.deepEqual(idx.search('  '), []);
    const all = idx.search('delhi');
    assert.deepEqual(all.map((h) => h.record.title), ['Delhi airport', 'Delhi camera', 'New Delhi report']);
    assert.deepEqual(idx.search('delhi', { categories: ['camera'] }).map((h) => h.record.title), ['Delhi camera']);
    assert.equal(idx.search('delhi', { limit: 1 }).length, 1);
  });
});
