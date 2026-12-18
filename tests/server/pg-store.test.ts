import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { DataCategory, Geometry, WtRecord } from '../../src/core/types.ts';
import { createLogger } from '../../src/core/log.ts';
import { makeRecord } from '../../src/core/record.ts';
import { GET_SQL, PRUNE_SQL, PgRecordStore, UPSERT_SQL, describeDbError, parseStoredRecord, recordToRow } from '../../src/server/pg-store.ts';
import type { Queryable } from '../../src/server/store.ts';
import { parseStoreCategories } from '../../src/server/store-config.ts';
import { NOW, NOW_MS, TEST_DEF } from '../helpers.ts';

interface Call {
  text: string;
  params: readonly unknown[] | undefined;
}
type Reply = { rows?: unknown[]; rowCount?: number } | Error | undefined;

/** A stand-in database that records every statement and answers as the test scripts it. */
function fakeDb(script?: (call: Call, n: number) => Reply) {
  const calls: Call[] = [];
  const db: Queryable = {
    async query(text, params) {
      const call = { text, params };
      calls.push(call);
      const r = script?.(call, calls.length);
      if (r instanceof Error) throw r;
      if (r) return { rows: r.rows ?? [], rowCount: r.rowCount ?? null };
      if (text === UPSERT_SQL) return { rows: [], rowCount: (JSON.parse(String(params?.[0])) as unknown[]).length };
      return { rows: [], rowCount: 0 };
    },
  };
  return { db, calls, upserts: () => calls.filter((c) => c.text === UPSERT_SQL) };
}

const dbError = (code: string, message = 'boom'): Error => Object.assign(new Error(message), { code });
const point = (lon: number, lat: number): Geometry => ({ type: 'Point', coordinates: [lon, lat] });

function mk(nativeId: string, over: { category?: DataCategory; geometry?: Geometry | null; meta?: Record<string, unknown>; fetchedAt?: string; observedAt?: string | null; title?: string } = {}): WtRecord {
  return makeRecord(TEST_DEF, over.fetchedAt ?? NOW, {
    nativeId,
    title: over.title ?? `Record ${nativeId}`,
    geometry: over.geometry === undefined ? point(78.4, 17.4) : over.geometry,
    observedAt: over.observedAt ?? null,
    ...(over.category ? { category: over.category } : {}),
    meta: over.meta ?? {},
  });
}

function makeStore(
  db: Queryable,
  over: Partial<ConstructorParameters<typeof PgRecordStore>[0]> & { logs?: string[] } = {},
) {
  const lines = over.logs ?? [];
  const log = createLogger({ sink: (line) => lines.push(line), secrets: over.secrets ?? [] });
  let nowMs = NOW_MS;
  const store = new PgRecordStore({
    open: async () => db,
    now: () => nowMs,
    log,
    secrets: [],
    categories: null,
    flushMs: 10_000, // tests flush by hand
    ...over,
  });
  return { store, advance: (ms: number) => { nowMs += ms; }, lines };
}

describe('recordToRow', () => {
  test('a point record becomes a row whose bounds are the point, without the provider original', () => {
    const rec = { ...mk('a', { observedAt: '2026-10-29T11:59:00Z', meta: { x: 1 } }), original: { secretish: 'raw provider fields' } };
    const row = recordToRow(rec);
    assert.ok(row);
    assert.equal(row.id, 'test-source:a');
    assert.deepEqual([row.min_lon, row.min_lat, row.max_lon, row.max_lat], [78.4, 17.4, 78.4, 17.4]);
    assert.equal(row.observed_at, '2026-10-29T11:59:00.000Z');
    assert.equal(row.fetched_at, NOW);
    assert.equal('original' in row.data, false, 'the provider original is not stored');
    assert.deepEqual(row.data.meta, { x: 1 });
  });

  test('a polygon is stored as its bounds, and a record without a position as nulls', () => {
    const poly: Geometry = { type: 'Polygon', coordinates: [[[70, 10], [80, 10], [80, 20], [70, 10]]] };
    const row = recordToRow(mk('p', { geometry: poly }));
    assert.deepEqual([row?.min_lon, row?.min_lat, row?.max_lon, row?.max_lat], [70, 10, 80, 20]);
    const none = recordToRow(mk('n', { geometry: null }));
    assert.deepEqual([none?.min_lon, none?.min_lat, none?.max_lon, none?.max_lat], [null, null, null, null]);
  });

  test('values the database would reject are repaired or refused, never sent', () => {
    // Out-of-range coordinates are clamped to the valid range.
    const wild = recordToRow(mk('w', { geometry: { type: 'LineString', coordinates: [[-200, -95], [190, 99]] } }));
    assert.deepEqual([wild?.min_lon, wild?.min_lat, wild?.max_lon, wild?.max_lat], [-180, -90, 180, 90]);
    // A time that is not a time becomes null; a fetch time that is not a time cannot be stored at all.
    assert.equal(recordToRow(mk('t', { observedAt: 'yesterday-ish' }))?.observed_at, null);
    assert.equal(recordToRow(mk('y', { observedAt: '+275760-09-13T00:00:00Z' }))?.observed_at, null);
    assert.equal(recordToRow(mk('f', { fetchedAt: 'not a time' })), null);
  });
});

describe('parseStoredRecord', () => {
  test('accepts a stored record and refuses damaged ones', () => {
    const good = recordToRow(mk('a'))?.data;
    assert.ok(parseStoredRecord(JSON.parse(JSON.stringify(good))));
    for (const bad of [null, 'text', 42, [], {}, { ...good, category: 'not-a-category' }, { ...good, fetchedAt: 'nope' }, { ...good, meta: null }, { ...good, geometry: { type: 'Point' } }, { ...good, title: '' }]) {
      assert.equal(parseStoredRecord(bad), null, JSON.stringify(bad)?.slice(0, 80));
    }
  });
});

describe('PgRecordStore writing', () => {
  test('queued records go out in one statement whose text never contains record data', async () => {
    const { db, upserts } = fakeDb();
    const { store } = makeStore(db);
    store.enqueue([mk('a', { title: "Robert'); DROP TABLE wt_records;--" }), mk('b')]);
    assert.equal(store.status().queued, 2);
    await store.flush();
    const writes = upserts();
    assert.equal(writes.length, 1, 'one statement for the whole batch');
    assert.ok(!writes[0]?.text.includes('DROP TABLE'), 'the statement is the constant, parameterised text');
    const sent = JSON.parse(String(writes[0]?.params?.[0])) as { id: string; title: string }[];
    assert.deepEqual(sent.map((r) => r.id), ['test-source:a', 'test-source:b']);
    assert.equal(sent[0]?.title, "Robert'); DROP TABLE wt_records;--", 'hostile text is data, carried in the parameter');
    const st = store.status();
    assert.equal(st.written, 2);
    assert.equal(st.queued, 0);
    assert.equal(st.connected, true);
    assert.equal(st.lastWriteAt, NOW);
    assert.equal(st.lastError, null);
  });

  test('the same id queued twice is written once, as the newest copy', async () => {
    const { db, upserts } = fakeDb();
    const { store } = makeStore(db);
    store.enqueue([mk('a', { title: 'old' })]);
    store.enqueue([mk('a', { title: 'new' })]);
    await store.flush();
    const sent = JSON.parse(String(upserts()[0]?.params?.[0])) as { title: string }[];
    assert.deepEqual(sent.map((r) => r.title), ['new']);
  });

  test('only the chosen categories are written; the rest are counted as skipped', async () => {
    const { db, upserts } = fakeDb();
    const { categories } = parseStoreCategories('earthquake, camera');
    const { store } = makeStore(db, { categories });
    store.enqueue([mk('q', { category: 'earthquake' }), mk('p', { category: 'aircraft' }), mk('c', { category: 'camera' }), mk('v', { category: 'vessel' })]);
    await store.flush();
    const sent = JSON.parse(String(upserts()[0]?.params?.[0])) as { category: string }[];
    assert.deepEqual(sent.map((r) => r.category).sort(), ['camera', 'earthquake']);
    assert.equal(store.status().skipped, 2);
  });

  test('a large queue is written in batches', async () => {
    const { db, upserts } = fakeDb();
    const { store } = makeStore(db, { batchSize: 2 });
    store.enqueue(['a', 'b', 'c', 'd', 'e'].map((n) => mk(n)));
    await store.flush();
    assert.deepEqual(upserts().map((c) => (JSON.parse(String(c.params?.[0])) as unknown[]).length), [2, 2, 1]);
    assert.equal(store.status().written, 5);
  });

  test('a timer writes without anyone calling flush', async () => {
    const { db, upserts } = fakeDb();
    const { store } = makeStore(db, { flushMs: 5 });
    store.enqueue([mk('a')]);
    for (let i = 0; i < 40 && upserts().length === 0; i += 1) await new Promise((r) => setTimeout(r, 10));
    assert.equal(upserts().length, 1);
    await store.close();
  });

  test('NUL characters, which the database cannot hold, are removed from the text sent', async () => {
    const { db, upserts } = fakeDb();
    const { store } = makeStore(db);
    store.enqueue([mk('a', { title: 'before\u0000after', meta: { note: 'x\u0000y' } })]);
    await store.flush();
    const text = String(upserts()[0]?.params?.[0]);
    assert.ok(!text.includes('\\u0000') && !text.includes('\u0000'));
    assert.ok(text.includes('beforeafter'));
  });
});

describe('PgRecordStore when the database misbehaves', () => {
  test('a database that cannot be reached keeps the records and recovers; the status never shows the address', async () => {
    let up = false;
    const { db } = fakeDb((call) => (up || call.text !== UPSERT_SQL ? undefined : dbError('ECONNREFUSED', 'connect ECONNREFUSED 10.1.2.3:5432')));
    const { store, lines } = makeStore(db);
    store.enqueue([mk('a'), mk('b')]);
    await store.flush();
    let st = store.status();
    assert.equal(st.connected, false);
    assert.equal(st.failedBatches, 1);
    assert.equal(st.queued, 2, 'nothing is lost while the database is away');
    assert.equal(st.lastError, 'The database could not be reached.');
    assert.ok(!JSON.stringify(st).includes('10.1.2.3'), 'the status carries no address');
    assert.ok(lines.some((l) => l.includes('10.1.2.3')), 'the server log keeps the detail');

    up = true;
    await store.flush();
    st = store.status();
    assert.equal(st.connected, true);
    assert.equal(st.queued, 0);
    assert.equal(st.written, 2);
    assert.equal(st.lastError, null);
  });

  test('while the database is away the queue is bounded, and the drops are counted', async () => {
    const { db } = fakeDb(() => dbError('ECONNREFUSED'));
    const { store } = makeStore(db, { maxQueue: 3 });
    store.enqueue(['a', 'b', 'c', 'd', 'e'].map((n) => mk(n)));
    assert.equal(store.status().queued, 3);
    assert.equal(store.status().dropped, 2);
    await store.flush();
    assert.equal(store.status().queued, 3, 'the failed batch is put back');
  });

  test('a record the database refuses is written around, so it cannot stop the others', async () => {
    const { db, upserts } = fakeDb((call) => {
      if (call.text !== UPSERT_SQL) return undefined;
      const sent = JSON.parse(String(call.params?.[0])) as { id: string }[];
      return sent.some((r) => r.id === 'test-source:bad') ? dbError('22P02', 'invalid input syntax') : undefined;
    });
    const { store } = makeStore(db);
    store.enqueue([mk('a'), mk('bad'), mk('c')]);
    await store.flush();
    const st = store.status();
    assert.equal(st.written, 2);
    assert.equal(st.rejected, 1);
    assert.equal(st.queued, 0);
    assert.equal(st.connected, true);
    assert.equal(upserts().length, 4, 'one batch, then one statement per record');
  });

  test('a record that contains a configured secret is never written; the others are', async () => {
    const secret = 'SENTINEL_KEY_do-not-store';
    const { db, upserts } = fakeDb();
    const { store, lines } = makeStore(db, { secrets: [secret] });
    store.enqueue([mk('a'), mk('leaky', { meta: { url: `https://provider.example/img.jpg?key=${secret}` } }), mk('c')]);
    await store.flush();
    const sent = JSON.parse(String(upserts()[0]?.params?.[0])) as { id: string }[];
    assert.deepEqual(sent.map((r) => r.id), ['test-source:a', 'test-source:c']);
    assert.ok(!upserts().some((c) => String(c.params?.[0]).includes(secret)));
    assert.equal(store.status().skipped, 1);
    assert.ok(lines.some((l) => l.includes('test-source:leaky')), 'the record id is logged');
    assert.ok(!lines.some((l) => l.includes(secret)), 'the secret is not');
  });

  test('a stored password in a connection error never reaches the status or the log', async () => {
    const password = 'hunter2-hunter2';
    const { db } = fakeDb(() => new Error(`password authentication failed for "wt" using ${password}`));
    const { store, lines } = makeStore(db, { secrets: [password] });
    store.enqueue([mk('a')]);
    await store.flush();
    assert.ok(!JSON.stringify(store.status()).includes(password));
    assert.ok(!lines.some((l) => l.includes(password)));
  });
});

describe('PgRecordStore reading and housekeeping', () => {
  test('get returns the stored record, null for an unknown id, and null (with a status) when the database fails', async () => {
    const rec = mk('a', { meta: { n: 7 } });
    const data = JSON.parse(JSON.stringify(recordToRow(rec)?.data)) as unknown;
    let mode: 'hit' | 'miss' | 'down' | 'damaged' = 'hit';
    const { db, calls } = fakeDb((call) => {
      if (call.text !== GET_SQL) return undefined;
      if (mode === 'down') return dbError('ECONNRESET');
      if (mode === 'miss') return { rows: [] };
      return { rows: [{ data: mode === 'damaged' ? { nope: true } : data }] };
    });
    const { store, lines } = makeStore(db);
    const got = await store.get('test-source:a');
    assert.equal(got?.id, 'test-source:a');
    assert.deepEqual(got?.meta, { n: 7 });
    assert.deepEqual(calls[0]?.params, ['test-source:a'], 'the id travels as a parameter');
    mode = 'miss';
    assert.equal(await store.get('test-source:zzz'), null);
    mode = 'damaged';
    assert.equal(await store.get('test-source:a'), null);
    assert.ok(lines.some((l) => l.includes('not shaped like a record')));
    mode = 'down';
    assert.equal(await store.get('test-source:a'), null);
    assert.equal(store.status().connected, false);
    assert.equal(store.status().lastError, 'The database could not be reached.');
  });

  test('records older than the retention period are pruned, at most once per interval, and only after a good write', async () => {
    const { db, calls } = fakeDb((call) => (call.text === PRUNE_SQL ? { rowCount: 3 } : undefined));
    const { store, advance } = makeStore(db, { retentionDays: 14, pruneEveryMs: 3_600_000 });
    const prunes = () => calls.filter((c) => c.text === PRUNE_SQL);
    await store.flush();
    assert.equal(prunes().length, 0, 'nothing has been written, so nothing is pruned');
    store.enqueue([mk('a')]);
    await store.flush();
    assert.equal(prunes().length, 1);
    assert.deepEqual(prunes()[0]?.params, [14]);
    assert.equal(store.status().pruned, 3);
    advance(60_000);
    store.enqueue([mk('b')]);
    await store.flush();
    assert.equal(prunes().length, 1, 'not again within the hour');
    advance(3_600_000);
    store.enqueue([mk('c')]);
    await store.flush();
    assert.equal(prunes().length, 2);
  });

  test('close writes what is queued and releases the connection once', async () => {
    const { db, upserts } = fakeDb();
    let released = 0;
    const { store } = makeStore(db, { release: async () => { released += 1; } });
    store.enqueue([mk('a')]);
    await store.close();
    await store.close();
    assert.equal(upserts().length, 1);
    assert.equal(released, 1);
    store.enqueue([mk('late')]);
    assert.equal(store.status().queued, 0, 'a closed store takes nothing more');
  });

  test('the driver is opened lazily, once, and a failed open is retried', async () => {
    let opens = 0;
    const { db } = fakeDb();
    const log = createLogger({ sink: () => {} });
    const store = new PgRecordStore({
      open: async () => {
        opens += 1;
        if (opens === 1) throw new Error('Cannot find package "pg" imported from pg-connect');
        return db;
      },
      now: () => NOW_MS,
      log,
      secrets: [],
      categories: null,
      flushMs: 10_000,
    });
    assert.equal(opens, 0, 'constructing the store opens nothing');
    store.enqueue([mk('a')]);
    await store.flush();
    assert.equal(store.status().lastError, 'The "pg" package is not installed. Run "npm install".');
    await store.flush();
    await store.flush();
    assert.equal(opens, 2, 'retried once, then reused');
    assert.equal(store.status().written, 1);
  });
});

describe('describeDbError and parseStoreCategories', () => {
  test('errors are described without leaking details', () => {
    assert.match(describeDbError(dbError('28P01', 'password authentication failed for user "alice"')), /refused the login/);
    assert.ok(!describeDbError(dbError('28P01', 'for user "alice"')).includes('alice'));
    assert.match(describeDbError(dbError('42P01')), /db:migrate/);
    assert.match(describeDbError(dbError('3D000')), /does not exist/);
    assert.match(describeDbError(dbError('ENOTFOUND', 'getaddrinfo ENOTFOUND db.internal')), /could not be reached/);
    assert.match(describeDbError(dbError('08006')), /could not be reached/);
    assert.match(describeDbError(new Error('Connection terminated unexpectedly')), /could not be reached/);
    assert.match(describeDbError(new TypeError('Invalid URL')), /not a valid PostgreSQL connection string/);
    assert.match(describeDbError(dbError('XX001')), /SQLSTATE XX001/);
    assert.match(describeDbError('weird'), /see the server log/);
  });

  test('the stored categories: default leaves out moving craft, "all" takes everything, a list takes exactly those', () => {
    const def = parseStoreCategories(undefined).categories;
    assert.ok(def && def.has('camera') && def.has('earthquake') && !def.has('aircraft') && !def.has('vessel'));
    assert.deepEqual(parseStoreCategories('  ').categories && [...parseStoreCategories('  ').categories!].length, [...(def ?? [])].length);
    assert.equal(parseStoreCategories('ALL').categories, null);
    const some = parseStoreCategories('Camera, fire , spaceships');
    assert.deepEqual([...(some.categories ?? [])].sort(), ['camera', 'fire']);
    assert.deepEqual(some.unknown, ['spaceships'], 'a name that is not a category is reported, not ignored silently');
  });
});
