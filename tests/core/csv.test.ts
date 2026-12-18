import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { cell, parseCsv, parseCsvTable } from '../../src/core/csv.ts';

describe('parseCsv', () => {
  test('plain rows with LF, CRLF and a missing final newline', () => {
    assert.deepEqual(parseCsv('a,b,c\n1,2,3\n'), [['a', 'b', 'c'], ['1', '2', '3']]);
    assert.deepEqual(parseCsv('a,b\r\n1,2\r\n3,4'), [['a', 'b'], ['1', '2'], ['3', '4']]);
    assert.deepEqual(parseCsv(''), []);
  });

  test('quoted fields keep commas, line breaks and doubled quotes', () => {
    const text = '"Hamburg Test, ""Quoted"" Field",2,"line1\nline2"\n"",x,""\n';
    assert.deepEqual(parseCsv(text), [['Hamburg Test, "Quoted" Field', '2', 'line1\nline2'], ['', 'x', '']]);
  });

  test('empty fields, a trailing comma and a byte-order mark', () => {
    assert.deepEqual(parseCsv('a,,c\n,b,\n'), [['a', '', 'c'], ['', 'b', '']]);
    assert.deepEqual(parseCsv('a,b,'), [['a', 'b', '']]);
    assert.deepEqual(parseCsv('﻿a,b\n'), [['a', 'b']]);
  });

  test('malformed input never throws and keeps what it can', () => {
    assert.deepEqual(parseCsv('a,"unterminated\nstill'), [['a', 'unterminated\nstill']]);
    assert.deepEqual(parseCsv('"ok"junk,b'), [['ok', 'b']]);
  });

  test('maxRows stops early', () => {
    assert.equal(parseCsv('1\n2\n3\n4\n', 2).length, 2);
  });

  test('a large unquoted file parses quickly', () => {
    const line = '12.34567,77.12345,330.5,0.4,0.37,2026-11-02,0412,N20,VIIRS,n,2.0NRT,295.1,4.8,N\n';
    const text = `latitude,longitude\n${line.repeat(200_000)}`;
    const t0 = Date.now();
    const rows = parseCsv(text);
    assert.equal(rows.length, 200_001);
    assert.ok(Date.now() - t0 < 3000, `took ${Date.now() - t0} ms`);
  });
});

describe('parseCsvTable and cell', () => {
  const text = ' Latitude , LONGITUDE,name,name\n\n51.5,-0.12,"London, UK",dup\n  ,0,short\n';

  test('header names are trimmed and lower-cased, blank lines dropped, the first duplicate column wins', () => {
    const t = parseCsvTable(text);
    assert.ok(t);
    assert.deepEqual(t.header, ['latitude', 'longitude', 'name', 'name']);
    assert.equal(t.rows.length, 2);
    assert.equal(cell(t, t.rows[0] ?? [], 'name'), 'London, UK');
  });

  test('cell returns null for a missing column, a short row or an empty value, and trims', () => {
    const t = parseCsvTable(text);
    assert.ok(t);
    const second = t.rows[1] ?? [];
    assert.equal(cell(t, second, 'latitude'), null, 'whitespace only');
    assert.equal(cell(t, second, 'longitude'), '0');
    assert.equal(cell(t, second, 'name'), 'short');
    assert.equal(cell(t, second, 'nope'), null);
    assert.equal(cell(t, ['x'], 'longitude'), null, 'the row is shorter than the header');
  });

  test('no header at all is null; a header without data has no rows', () => {
    assert.equal(parseCsvTable(''), null);
    assert.equal(parseCsvTable('\n\n'), null);
    assert.deepEqual(parseCsvTable('a,b\n')?.rows, []);
  });
});
