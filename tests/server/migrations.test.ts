import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { describe, test } from 'node:test';
import { applyMigrations, migrationScript, migrationStatus, parseMigration, parseMigrations } from '../../src/server/migrations.ts';
import { GET_SQL, PRUNE_SQL, UPSERT_SQL } from '../../src/server/pg-store.ts';
import type { Queryable } from '../../src/server/store.ts';

/** Just enough of a database to see what the runner asks and records. */
function fakeMigrationDb(opts: { extensions?: string[] } = {}) {
  const applied = new Map<string, string>();
  const executed: string[] = [];
  const extensions = new Set(opts.extensions ?? []);
  const db: Queryable = {
    async query(text, params) {
      if (text.startsWith('CREATE TABLE IF NOT EXISTS wt_schema_migrations')) return { rows: [] };
      if (text.startsWith('SELECT version, checksum FROM wt_schema_migrations')) {
        return { rows: [...applied].map(([version, checksum]) => ({ version, checksum })) };
      }
      if (text.startsWith('SELECT 1 AS ok FROM pg_available_extensions')) return { rows: extensions.has(String(params?.[0])) ? [{ ok: 1 }] : [] };
      const m = /INSERT INTO wt_schema_migrations \(version, name, checksum\) VALUES \('(\d{4})', '([a-z0-9_]+)', '([0-9a-f]{64})'\);$/.exec(text.trimEnd());
      if (m?.[1] && m[3]) {
        executed.push(`${m[1]}_${m[2]}`);
        applied.set(m[1], m[3]);
        return { rows: [] };
      }
      throw new Error(`unexpected statement: ${text.slice(0, 80)}`);
    },
  };
  return { db, applied, executed, extensions };
}

const CORE = parseMigration('0001_core.sql', 'CREATE TABLE a (id int);\n');
const SPATIAL = parseMigration('0002_spatial.sql', '-- requires-extension: postgis\nCREATE EXTENSION IF NOT EXISTS postgis;\n');

describe('parsing migration files', () => {
  test('the number, the name and a checksum that ignores line-ending style', () => {
    const lf = parseMigration('0007_add_things.sql', 'SELECT 1;\nSELECT 2;\n');
    const crlf = parseMigration('0007_add_things.sql', 'SELECT 1;\r\nSELECT 2;\r\n');
    assert.equal(lf.version, '0007');
    assert.equal(lf.name, 'add_things');
    assert.equal(lf.requiresExtension, null);
    assert.equal(lf.checksum, crlf.checksum, 'a checkout on Windows must not look like an edited migration');
    assert.match(lf.checksum, /^[0-9a-f]{64}$/);
    assert.notEqual(lf.checksum, parseMigration('0007_add_things.sql', 'SELECT 1;\nSELECT 3;\n').checksum);
  });

  test('a first line can require an extension', () => {
    assert.equal(SPATIAL.requiresExtension, 'postgis');
    assert.equal(parseMigration('0003_x.sql', '-- Requires-Extension:   pg_trgm  \nSELECT 1;').requiresExtension, 'pg_trgm');
    assert.equal(parseMigration('0003_x.sql', 'SELECT 1;\n-- requires-extension: postgis\n').requiresExtension, null, 'only the first line counts');
  });

  test('files that are not named NNNN_name.sql are refused', () => {
    for (const bad of ['1_core.sql', '0001_Core.sql', '0001-core.sql', '0001_core.txt', '0001_.sql', '../0001_core.sql']) {
      assert.throws(() => parseMigration(bad, 'SELECT 1;'), /must be named like/, bad);
    }
  });

  test('migrations are put in order, and two with one number are refused', () => {
    const list = parseMigrations([{ name: '0002_b.sql', text: 'SELECT 2;' }, { name: '0001_a.sql', text: 'SELECT 1;' }]);
    assert.deepEqual(list.map((m) => m.version), ['0001', '0002']);
    assert.throws(() => parseMigrations([{ name: '0001_a.sql', text: 'x' }, { name: '0001_b.sql', text: 'y' }]), /share the number 0001/);
  });

  test('the script is the file plus its bookkeeping row, and is built only from validated values', () => {
    const script = migrationScript(CORE);
    assert.ok(script.startsWith('CREATE TABLE a (id int);'));
    assert.ok(script.endsWith(`VALUES ('0001', 'core', '${CORE.checksum}');`));
    assert.match(migrationScript(parseMigration('0009_x.sql', 'SELECT 1')), /^SELECT 1;\nINSERT/, 'a missing final semicolon is added');
    assert.throws(() => migrationScript({ ...CORE, name: "x'); DROP TABLE a;--" }), /unvalidated/);
    assert.throws(() => migrationScript({ ...CORE, checksum: 'nothex' }), /unvalidated/);
  });
});

describe('applying migrations', () => {
  test('a new database gets every plain migration, in order, once', async () => {
    const { db, executed } = fakeMigrationDb();
    const first = await applyMigrations(db, [CORE]);
    assert.deepEqual(first.map((o) => o.result), ['applied']);
    const second = await applyMigrations(db, [CORE]);
    assert.deepEqual(second.map((o) => o.result), ['already_applied']);
    assert.deepEqual(executed, ['0001_core'], 'the file ran once');
  });

  test('a migration that was edited after it was applied stops the run', async () => {
    const { db } = fakeMigrationDb();
    await applyMigrations(db, [CORE]);
    const edited = parseMigration('0001_core.sql', 'CREATE TABLE a (id int, extra text);\n');
    await assert.rejects(applyMigrations(db, [edited]), /was changed after it was applied/);
  });

  test('an extension migration is skipped, and says so, when the extension is not installed; a later run applies it', async () => {
    const lines: string[] = [];
    const { db, executed, extensions } = fakeMigrationDb();
    const first = await applyMigrations(db, [CORE, SPATIAL], { log: (l) => lines.push(l) });
    assert.deepEqual(first.map((o) => o.result), ['applied', 'skipped']);
    const skipped = first[1];
    assert.ok(skipped?.result === 'skipped' && /postgis extension is not installed/.test(skipped.reason));
    assert.ok(lines.some((l) => l.includes('skipped 0002_spatial') && l.includes('later run')));
    assert.deepEqual(executed, ['0001_core'], 'a skipped migration is not recorded');

    extensions.add('postgis');
    const later = await applyMigrations(db, [CORE, SPATIAL]);
    assert.deepEqual(later.map((o) => o.result), ['already_applied', 'applied']);
    assert.deepEqual(executed, ['0001_core', '0002_spatial']);
  });

  test('the extension mode can force or forbid optional migrations', async () => {
    const { db } = fakeMigrationDb();
    await assert.rejects(applyMigrations(db, [SPATIAL], { extensions: 'require' }), /needs the postgis extension/);
    const { db: withPostgis, executed } = fakeMigrationDb({ extensions: ['postgis'] });
    const off = await applyMigrations(withPostgis, [SPATIAL], { extensions: 'skip' });
    assert.deepEqual(off.map((o) => o.result), ['skipped']);
    assert.deepEqual(executed, []);
  });

  test('status reports what is applied without changing anything', async () => {
    const { db, executed } = fakeMigrationDb();
    await applyMigrations(db, [CORE]);
    const status = await migrationStatus(db, [CORE, SPATIAL]);
    assert.deepEqual(status.map((s) => s.result), ['already_applied', 'skipped']);
    const edited = parseMigration('0001_core.sql', 'something else;');
    const changed = await migrationStatus(db, [edited]);
    assert.ok(changed[0]?.result === 'skipped' && /changed since/.test(changed[0].reason));
    assert.deepEqual(executed, ['0001_core']);
  });
});

describe('the migration files that ship in db/migrations', () => {
  const dir = new URL('../../db/migrations/', import.meta.url);
  const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).map((name) => ({ name, text: readFileSync(new URL(name, dir), 'utf8') }));
  const migrations = parseMigrations(files);

  test('they parse, are numbered from 0001 without gaps, and only the spatial one needs an extension', () => {
    assert.ok(migrations.length >= 2);
    migrations.forEach((m, i) => assert.equal(m.version, String(i + 1).padStart(4, '0')));
    assert.equal(migrations[0]?.requiresExtension, null, 'the core schema works on plain PostgreSQL');
    assert.equal(migrations[1]?.requiresExtension, 'postgis');
  });

  test('the table the store writes to has every column the store names', () => {
    const core = migrations[0]?.sql ?? '';
    const insertList = /INSERT INTO wt_records AS t\s*\(([^)]*)\)/.exec(UPSERT_SQL)?.[1] ?? '';
    const columns = insertList.split(',').map((c) => c.trim()).filter(Boolean);
    assert.ok(columns.length >= 14, `found ${columns.length} columns in the store's insert`);
    for (const c of columns) assert.match(core, new RegExp(`^\\s+${c}\\s`, 'm'), `column ${c} is in 0001_core.sql`);
    assert.match(GET_SQL, /FROM wt_records/);
    assert.match(PRUNE_SQL, /last_seen_at/);
    assert.match(core, /last_seen_at\s+timestamptz/);
  });

  test('the spatial migration keeps its geometry column in step with the bounds columns', () => {
    const spatial = migrations[1]?.sql ?? '';
    assert.match(spatial, /CREATE EXTENSION IF NOT EXISTS postgis/);
    assert.match(spatial, /geometry\(Geometry, 4326\)/);
    assert.match(spatial, /USING gist \(geom\)/);
    assert.match(spatial, /BEFORE INSERT OR UPDATE OF min_lon, min_lat, max_lon, max_lat/);
  });
});
