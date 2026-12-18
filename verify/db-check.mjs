/**
 * Integration check of the database layer against a REAL PostgreSQL server.
 *
 * What is real here: the PostgreSQL server, the migration files in db/migrations, the migration runner
 * (src/server/migrations.ts) and the record store (src/server/pg-store.ts), with the exact SQL they send.
 * What is stand-in: the client. The `pg` driver cannot be installed in the sandbox, so statements travel through the
 * `psql` command-line client (parameters via `\bind`, which uses the extended protocol as the driver would).
 *
 * Needs: a server reachable at PGHOST/PGPORT (default 127.0.0.1:55432) with trust authentication, and `psql`.
 *   node verify/db-check.mjs
 * PostGIS is not installed in the sandbox, so the optional spatial migration is checked only for being SKIPPED.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { createLogger } from '../src/core/log.ts';
import { makeRecord } from '../src/core/record.ts';
import { applyMigrations, migrationStatus, parseMigration, parseMigrations } from '../src/server/migrations.ts';
import { PgRecordStore } from '../src/server/pg-store.ts';

const HOST = process.env.PGHOST ?? '127.0.0.1';
const PORT = process.env.PGPORT ?? '55432';
const DB = 'wt_check';

let passed = 0;
let failed = 0;
function check(name, ok, detail = '') {
  if (ok) passed += 1;
  else failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  -- ${detail}`}`);
}

/* ---------------------------------------------------------------- psql as a Queryable */

function psqlRaw(db, input, extra = []) {
  const r = spawnSync('psql', ['-X', '-q', '-h', HOST, '-p', PORT, '-U', 'postgres', '-d', db, '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=verbose', '-A', '-t', ...extra], {
    input,
    encoding: 'utf8',
    maxBuffer: 512 * 1024 * 1024,
  });
  if (r.status !== 0) {
    const text = `${r.stderr}`.trim();
    const code = /ERROR:\s+([0-9A-Z]{5}):/.exec(text)?.[1];
    throw Object.assign(new Error(text.split('\n')[0] ?? 'psql failed'), code ? { code } : {});
  }
  return r.stdout;
}

const quoteArg = (v) => `'${String(v).replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`;

function makeDb(db) {
  return {
    async query(text, params) {
      const sql = text.trim();
      const bind = params && params.length > 0 ? `\n\\bind ${params.map(quoteArg).join(' ')} \\g\n` : ';\n';
      if (/^(select|with)\b/i.test(sql)) {
        const out = psqlRaw(db, `SELECT coalesce(json_agg(q), '[]'::json) FROM (${sql}) q${bind}`);
        return { rows: JSON.parse(out), rowCount: null };
      }
      if (/^(insert|update|delete)\b/i.test(sql)) {
        const out = psqlRaw(db, `WITH x AS (${sql} RETURNING 1) SELECT count(*) FROM x${bind}`);
        return { rows: [], rowCount: Number(out.trim()) };
      }
      // DDL and multi-statement scripts: the real driver sends these as one simple query, which is one transaction.
      psqlRaw(db, text, ['--single-transaction']);
      return { rows: [], rowCount: null };
    },
  };
}

const sql = (db, text) => psqlRaw(db, `${text};\n`).trim();

/* ---------------------------------------------------------------- setup */

sql('postgres', `DROP DATABASE IF EXISTS ${DB}`);
sql('postgres', `CREATE DATABASE ${DB}`);
const db = makeDb(DB);
console.log(sql(DB, 'SELECT version()'));

const files = readdirSync(new URL('../db/migrations/', import.meta.url)).filter((f) => f.endsWith('.sql'));
const migrations = parseMigrations(files.map((name) => ({ name, text: readFileSync(new URL(`../db/migrations/${name}`, import.meta.url), 'utf8') })));

/* ---------------------------------------------------------------- migrations */

const lines = [];
const first = await applyMigrations(db, migrations, { log: (l) => lines.push(l) });
check('first run applies the core migration', first[0]?.result === 'applied', JSON.stringify(first));
check('first run skips the PostGIS migration because the extension is not installed', first[1]?.result === 'skipped' && /postgis extension is not installed/.test(first[1].reason ?? ''), JSON.stringify(first[1]));
check('the skip is said out loud', lines.some((l) => l.includes('skipped 0002_postgis')), JSON.stringify(lines));
const second = await applyMigrations(db, migrations);
check('second run applies nothing new', second[0]?.result === 'already_applied' && second[1]?.result === 'skipped', JSON.stringify(second));
check('the bookkeeping table records exactly the applied migration', sql(DB, 'SELECT string_agg(version || name, \',\') FROM wt_schema_migrations') === '0001core');
const status = await migrationStatus(db, migrations);
check('status agrees', status[0]?.result === 'already_applied' && status[1]?.result === 'skipped');
let edited = null;
try {
  await applyMigrations(db, [parseMigration('0001_core.sql', 'CREATE TABLE sneaky (id int);\n')]);
} catch (e) {
  edited = e;
}
check('an edited, already-applied migration is refused', edited instanceof Error && /was changed after it was applied/.test(edited.message));
check('and it changed nothing', sql(DB, "SELECT count(*) FROM information_schema.tables WHERE table_name = 'sneaky'") === '0');

// A migration that fails halfway must leave nothing behind.
let atomicFailure = null;
try {
  await applyMigrations(db, [parseMigration('0003_broken.sql', 'CREATE TABLE half_done (id int);\nSELECT 1 / 0;\n')]);
} catch (e) {
  atomicFailure = e;
}
check('a migration that fails halfway is reported', atomicFailure instanceof Error && atomicFailure.code === '22012', String(atomicFailure?.message));
check('and is rolled back completely (no table, no bookkeeping row)', sql(DB, "SELECT count(*) FROM information_schema.tables WHERE table_name = 'half_done'") === '0' && sql(DB, "SELECT count(*) FROM wt_schema_migrations WHERE version = '0003'") === '0');

const cols = sql(DB, "SELECT string_agg(column_name || ':' || data_type, ',' ORDER BY ordinal_position) FROM information_schema.columns WHERE table_name = 'wt_records'");
check('wt_records has the expected columns and types', /id:text,source_id:text,category:text,title:text,summary:text,min_lon:double precision,min_lat:double precision,max_lon:double precision,max_lat:double precision,observed_at:timestamp with time zone,published_at:timestamp with time zone,fetched_at:timestamp with time zone,trust:text,data:jsonb,first_seen_at:timestamp with time zone,last_seen_at:timestamp with time zone/.test(cols), cols);
const idx = sql(DB, "SELECT string_agg(indexname, ',' ORDER BY indexname) FROM pg_indexes WHERE tablename = 'wt_records'");
check('its indexes exist', idx === 'wt_records_category_observed,wt_records_last_seen,wt_records_pkey,wt_records_source_fetched', idx);

/* ---------------------------------------------------------------- the store */

const DEF = { id: 'check-source', name: 'Check source', category: 'earthquake', licence: 'CC0', trust: 'provider_reported' };
const T0 = '2026-11-18T10:00:00.000Z';
const mk = (nativeId, over = {}) =>
  makeRecord(DEF, over.fetchedAt ?? T0, {
    nativeId,
    title: over.title ?? `Record ${nativeId}`,
    summary: over.summary ?? null,
    geometry: over.geometry === undefined ? { type: 'Point', coordinates: [80.2707, 13.0827] } : over.geometry,
    observedAt: 'observedAt' in over ? over.observedAt : '2026-11-18T09:58:00Z',
    publishedAt: over.publishedAt ?? null,
    category: over.category,
    meta: over.meta ?? {},
    ...(over.original ? { original: over.original } : {}),
  });

const logLines = [];
let released = 0;
const store = new PgRecordStore({
  open: async () => db,
  release: async () => {
    released += 1;
  },
  now: () => Date.parse('2026-11-18T10:05:00Z'),
  log: createLogger({ sink: (l) => logLines.push(l) }),
  secrets: [],
  categories: null,
  flushMs: 60_000,
  pruneEveryMs: 0,
  retentionDays: 30,
});

const hostile = { ...mk('hostile', { title: "Robert'); DROP TABLE wt_records;--", summary: 'quote \' double " backslash \\ newline \n tab \t unicode ஹைதராபாத் 日本語 😀' }), };
const withNul = mk('nul', { title: 'before\u0000after', meta: { note: 'a\u0000b' } });
const polygon = mk('poly', { geometry: { type: 'Polygon', coordinates: [[[68, 6], [98, 6], [98, 37], [68, 37], [68, 6]]] }, category: 'warning' });
const noPosition = mk('nopos', { geometry: null, observedAt: null, category: 'news' });
const withOriginal = mk('orig', { original: { raw: 'provider fields that must not be stored' }, meta: { depth: { a: { b: { c: [1, 2, { d: null }] } } }, big: 'x'.repeat(50_000) } });
const surrogate = mk('surrogate', { title: 'lone surrogate \ud800 inside' });
const good = [mk('a'), mk('b'), hostile, withNul, polygon, noPosition, withOriginal];

store.enqueue([...good, surrogate]);
await store.flush();
let st = store.status();
check('a batch containing one record the database refuses still stores all the others', st.written === good.length && st.rejected === 1 && st.queued === 0 && st.connected === true, JSON.stringify(st));
check('the refusal was a real data error and was logged by id, not by content', logLines.some((l) => l.includes('refused a record') && l.includes('check-source:surrogate') && l.includes('22')), logLines.join(' | ').slice(0, 300));
check('row count is right', sql(DB, 'SELECT count(*) FROM wt_records') === String(good.length));
check('the hostile title is stored as data and the table still exists', sql(DB, "SELECT title FROM wt_records WHERE id = 'check-source:hostile'") === "Robert'); DROP TABLE wt_records;--");

const roundTrip = async (rec) => {
  const got = await store.get(rec.id);
  const { original: _o, ...expected } = rec;
  return { got, ok: isDeepStrictEqual(JSON.parse(JSON.stringify(got)), JSON.parse(JSON.stringify(expected))) };
};
const rt = await roundTrip(good[0]);
check('a record reads back exactly as written (a point record)', rt.ok, JSON.stringify(rt.got).slice(0, 200));
check('the unicode and quoting record reads back exactly', (await roundTrip(hostile)).ok);
check('a polygon record reads back exactly', (await roundTrip(polygon)).ok);
check('a record without a position or observation time reads back exactly', (await roundTrip(noPosition)).ok);
check('deep and large meta reads back exactly, and the provider original is not stored', (await roundTrip(withOriginal)).ok && !JSON.stringify(await store.get(withOriginal.id)).includes('must not be stored'));
const nul = await store.get(withNul.id);
check('NUL characters were removed, the rest kept', nul?.title === 'beforeafter' && nul?.meta?.note === 'ab', JSON.stringify(nul?.title));
check('the refused record is not in the table', (await store.get(surrogate.id)) === null);
check('an unknown id gives null, not an error', (await store.get('check-source:nope')) === null && store.status().connected === true);

check('bounds columns: point = point', sql(DB, "SELECT min_lon || ',' || min_lat || ',' || max_lon || ',' || max_lat FROM wt_records WHERE id = 'check-source:a'") === '80.2707,13.0827,80.2707,13.0827');
check('bounds columns: polygon = its extent', sql(DB, "SELECT min_lon || ',' || min_lat || ',' || max_lon || ',' || max_lat FROM wt_records WHERE id = 'check-source:poly'") === '68,6,98,37');
check('bounds columns: no position = NULL', sql(DB, "SELECT min_lon IS NULL AND max_lat IS NULL FROM wt_records WHERE id = 'check-source:nopos'") === 't');
check('timestamps are real timestamptz values', sql(DB, "SELECT to_char(fetched_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS') || '/' || to_char(observed_at AT TIME ZONE 'UTC', 'HH24:MI') FROM wt_records WHERE id = 'check-source:a'") === '2026-11-18T10:00:00/09:58');
check('a record with no observation time has NULL observed_at', sql(DB, "SELECT observed_at IS NULL FROM wt_records WHERE id = 'check-source:nopos'") === 't');

// Rows only move forward in time.
const firstSeen = sql(DB, "SELECT first_seen_at FROM wt_records WHERE id = 'check-source:a'");
await new Promise((r) => setTimeout(r, 1100));
store.enqueue([mk('a', { title: 'NEWER copy', fetchedAt: '2026-11-18T11:00:00.000Z' })]);
await store.flush();
check('a newer copy replaces the stored one', sql(DB, "SELECT title FROM wt_records WHERE id = 'check-source:a'") === 'NEWER copy');
check('first_seen_at is kept, last_seen_at moves', sql(DB, "SELECT first_seen_at FROM wt_records WHERE id = 'check-source:a'") === firstSeen && sql(DB, "SELECT last_seen_at > first_seen_at FROM wt_records WHERE id = 'check-source:a'") === 't');
const before = store.status().written;
store.enqueue([mk('a', { title: 'OLDER copy', fetchedAt: '2026-11-18T09:00:00.000Z' })]);
await store.flush();
check('an older copy never replaces a newer one', sql(DB, "SELECT title FROM wt_records WHERE id = 'check-source:a'") === 'NEWER copy');
check('and it is not counted as written', store.status().written === before, `${store.status().written} vs ${before}`);
store.enqueue([mk('a', { title: 'SAME-TIME copy', fetchedAt: '2026-11-18T11:00:00.000Z' })]);
await store.flush();
check('a copy with the same fetch time does replace it (a re-fetch)', sql(DB, "SELECT title FROM wt_records WHERE id = 'check-source:a'") === 'SAME-TIME copy');

// Retention.
sql(DB, "UPDATE wt_records SET last_seen_at = now() - interval '100 days' WHERE id IN ('check-source:b', 'check-source:nopos')");
store.enqueue([mk('trigger-prune')]);
await store.flush();
check('records not seen for longer than the retention period are pruned', sql(DB, "SELECT count(*) FROM wt_records WHERE id IN ('check-source:b', 'check-source:nopos')") === '0' && store.status().pruned === 2, `pruned=${store.status().pruned}`);
check('records seen recently are kept', sql(DB, "SELECT count(*) FROM wt_records WHERE id = 'check-source:a'") === '1');

// A batch bigger than one statement.
const many = Array.from({ length: 1200 }, (_, i) => mk(`bulk-${i}`, { geometry: { type: 'Point', coordinates: [(i % 360) - 180 + 0.5, (i % 170) - 85 + 0.5] } }));
const batched = new PgRecordStore({ open: async () => db, now: () => Date.parse('2026-11-18T10:05:00Z'), log: createLogger({ sink: () => {} }), secrets: [], categories: null, flushMs: 60_000, batchSize: 500, retentionDays: 30 });
batched.enqueue(many);
await batched.flush();
check('1200 records go in as three batches', sql(DB, "SELECT count(*) FROM wt_records WHERE id LIKE 'check-source:bulk-%'") === '1200' && batched.status().written === 1200, JSON.stringify(batched.status()));

await store.close();
check('close releases the connection once', released === 1);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
