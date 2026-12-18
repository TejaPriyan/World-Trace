/**
 * Apply the SQL migrations in db/migrations to the database named by DATABASE_URL.
 *
 *   npm run db:migrate                       apply what is pending (the PostGIS migration only if the extension is installed)
 *   npm run db:migrate -- --status           show what is applied, change nothing
 *   npm run db:migrate -- --postgis=require  fail if the PostGIS extension is missing
 *   npm run db:migrate -- --postgis=skip     never apply the PostGIS migration
 *
 * DATABASE_URL comes from the environment; `.env.local` is read if it exists. The URL is never printed.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { applyMigrations, migrationStatus, parseMigrations } from '../src/server/migrations.ts';
import { connectPg } from '../src/server/pg-connect.ts';
import { createEnvReader } from '../src/core/env.ts';
import { loadEnv } from './load-env.ts';

const args = process.argv.slice(2);
const statusOnly = args.includes('--status');
const modeArg = args.find((a) => a.startsWith('--postgis='))?.slice('--postgis='.length) ?? 'auto';
if (!['auto', 'require', 'skip'].includes(modeArg)) {
  console.error('--postgis must be auto, require or skip.');
  process.exit(2);
}
const mode = modeArg as 'auto' | 'require' | 'skip';

const env = createEnvReader(loadEnv());
const url = env.get('DATABASE_URL');
if (!url) {
  console.error('DATABASE_URL is not set. Put it in .env.local or the environment, for example:');
  console.error('  DATABASE_URL=postgres://user:password@localhost:5432/worldtrace');
  process.exit(2);
}

const dir = new URL('../db/migrations/', import.meta.url);
const migrations = parseMigrations(
  readdirSync(dir).filter((f) => f.endsWith('.sql')).map((name) => ({ name, text: readFileSync(new URL(name, dir), 'utf8') })),
);

const conn = await connectPg(url, { max: 1 });
const scrub = (message: string): string => env.secretValues().reduce((m, s) => m.replaceAll(s, '[secret]'), message);
try {
  if (statusOnly) {
    for (const s of await migrationStatus(conn.db, migrations)) {
      console.log(`${s.version}_${s.name}: ${s.result === 'already_applied' ? 'applied' : s.result === 'skipped' ? s.reason : s.result}`);
    }
  } else {
    const outcomes = await applyMigrations(conn.db, migrations, { extensions: mode, log: (line) => console.log(line) });
    const applied = outcomes.filter((o) => o.result === 'applied').length;
    console.log(applied === 0 ? 'Nothing to apply.' : `Applied ${applied} migration${applied === 1 ? '' : 's'}.`);
  }
} catch (e) {
  console.error(`Migration failed: ${scrub(e instanceof Error ? e.message : String(e))}`);
  process.exitCode = 1;
} finally {
  await conn.release();
}
