/**
 * Database migrations: numbered .sql files in db/migrations, applied in order, each in one transaction, each recorded
 * with a checksum so a file that changes after it was applied is noticed rather than silently ignored.
 *
 * A file whose first line says `-- requires-extension: <name>` is applied only when that extension is installed on the
 * server. Otherwise it is skipped, says so, and is not recorded, so a later run applies it once the extension exists.
 * (This is how PostGIS stays optional.)
 *
 * The runner needs only `Queryable`. The file text and the bookkeeping row are sent as ONE simple-protocol query, which
 * PostgreSQL runs as a single transaction: if any statement fails, nothing in that migration is kept.
 */
import { createHash } from 'node:crypto';
import type { Queryable } from './store.ts';

export interface Migration {
  /** "0001" */
  version: string;
  /** "core" */
  name: string;
  /** Normalised to LF, so a checkout on Windows has the same checksum. */
  sql: string;
  checksum: string;
  requiresExtension: string | null;
}

const FILE_NAME = /^(\d{4})_([a-z0-9_]+)\.sql$/;
const REQUIRES = /^--\s*requires-extension:\s*([a-z0-9_]+)\s*$/i;

/** Parse one migration file. Throws on a file name that is not `NNNN_name.sql`. */
export function parseMigration(fileName: string, text: string): Migration {
  const m = FILE_NAME.exec(fileName);
  if (!m || !m[1] || !m[2]) throw new Error(`Migration file "${fileName}" must be named like 0001_name.sql (four digits, lower-case name).`);
  const sql = text.replaceAll('\r\n', '\n');
  const first = sql.split('\n', 1)[0] ?? '';
  const req = REQUIRES.exec(first.trim());
  return {
    version: m[1],
    name: m[2],
    sql,
    checksum: createHash('sha256').update(sql).digest('hex'),
    requiresExtension: req?.[1]?.toLowerCase() ?? null,
  };
}

/** Parse a set of files and check the numbering: no duplicates, in order. */
export function parseMigrations(files: readonly { name: string; text: string }[]): Migration[] {
  const list = files.map((f) => parseMigration(f.name, f.text)).sort((a, b) => a.version.localeCompare(b.version));
  for (let i = 1; i < list.length; i += 1) {
    if (list[i]?.version === list[i - 1]?.version) throw new Error(`Two migrations share the number ${list[i]?.version}.`);
  }
  return list;
}

export type MigrationOutcome =
  | { version: string; name: string; result: 'applied' }
  | { version: string; name: string; result: 'already_applied' }
  | { version: string; name: string; result: 'skipped'; reason: string };

export interface MigrationOptions {
  /** auto: apply the optional extension migrations when the extension is installed. skip: never. require: fail if missing. */
  extensions?: 'auto' | 'skip' | 'require';
  log?: (line: string) => void;
}

const TABLE = 'wt_schema_migrations';

/** SQL for one migration plus its bookkeeping row. Only validated, plain values are put into the text. */
export function migrationScript(m: Migration): string {
  if (!/^\d{4}$/.test(m.version) || !/^[a-z0-9_]+$/.test(m.name) || !/^[0-9a-f]{64}$/.test(m.checksum)) {
    throw new Error('Refusing to build a migration script from an unvalidated migration.');
  }
  const body = m.sql.trimEnd().endsWith(';') ? m.sql : `${m.sql};`;
  return `${body}\nINSERT INTO ${TABLE} (version, name, checksum) VALUES ('${m.version}', '${m.name}', '${m.checksum}');`;
}

async function extensionAvailable(db: Queryable, name: string): Promise<boolean> {
  const res = await db.query('SELECT 1 AS ok FROM pg_available_extensions WHERE name = $1', [name]);
  return res.rows.length > 0;
}

/** Apply every pending migration, in order. Returns what happened to each file. Throws on the first failure. */
export async function applyMigrations(db: Queryable, migrations: readonly Migration[], opts: MigrationOptions = {}): Promise<MigrationOutcome[]> {
  const log = opts.log ?? (() => {});
  const mode = opts.extensions ?? 'auto';
  await db.query(`CREATE TABLE IF NOT EXISTS ${TABLE} (version text PRIMARY KEY, name text NOT NULL, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
  const res = await db.query(`SELECT version, checksum FROM ${TABLE}`);
  const applied = new Map<string, string>();
  for (const row of res.rows) {
    const r = row as { version?: unknown; checksum?: unknown };
    if (typeof r.version === 'string' && typeof r.checksum === 'string') applied.set(r.version, r.checksum);
  }

  const out: MigrationOutcome[] = [];
  for (const m of migrations) {
    const have = applied.get(m.version);
    if (have !== undefined) {
      if (have !== m.checksum) {
        throw new Error(`Migration ${m.version}_${m.name} was changed after it was applied (the recorded checksum differs). Add a new migration instead of editing an applied one.`);
      }
      out.push({ version: m.version, name: m.name, result: 'already_applied' });
      continue;
    }
    if (m.requiresExtension !== null) {
      if (mode === 'skip') {
        const reason = `extension migrations are switched off (${m.requiresExtension})`;
        log(`skipped ${m.version}_${m.name}: ${reason}`);
        out.push({ version: m.version, name: m.name, result: 'skipped', reason });
        continue;
      }
      if (!(await extensionAvailable(db, m.requiresExtension))) {
        const reason = `the ${m.requiresExtension} extension is not installed on this server`;
        if (mode === 'require') throw new Error(`Migration ${m.version}_${m.name} needs ${reason}.`);
        log(`skipped ${m.version}_${m.name}: ${reason}. It will be applied by a later run once the extension is installed.`);
        out.push({ version: m.version, name: m.name, result: 'skipped', reason });
        continue;
      }
    }
    await db.query(migrationScript(m));
    log(`applied ${m.version}_${m.name}`);
    out.push({ version: m.version, name: m.name, result: 'applied' });
  }
  return out;
}

/** Which migrations are recorded as applied, without changing anything. Missing bookkeeping table = none applied. */
export async function migrationStatus(db: Queryable, migrations: readonly Migration[]): Promise<MigrationOutcome[]> {
  let applied = new Map<string, string>();
  try {
    const res = await db.query(`SELECT version, checksum FROM ${TABLE}`);
    applied = new Map(res.rows.flatMap((row) => {
      const r = row as { version?: unknown; checksum?: unknown };
      return typeof r.version === 'string' && typeof r.checksum === 'string' ? [[r.version, r.checksum] as [string, string]] : [];
    }));
  } catch {
    // The table does not exist yet: nothing has been applied.
  }
  return migrations.map((m) => {
    const have = applied.get(m.version);
    if (have === undefined) return { version: m.version, name: m.name, result: 'skipped' as const, reason: 'not applied yet' };
    if (have !== m.checksum) return { version: m.version, name: m.name, result: 'skipped' as const, reason: 'applied, but the file has changed since' };
    return { version: m.version, name: m.name, result: 'already_applied' as const };
  });
}
