/**
 * Scans build output for secrets. Run it after `npm run build`, in the same shell (or with the same .env.local) as the
 * build, so that it knows your real values:
 *
 *   npm run check:bundle                       .next/static (what browsers download) and .next/server (what the server runs)
 *   npm run check:bundle -- some/dir other/dir scan those directories instead
 *
 * It looks for the VALUE of every secret-looking variable (names containing KEY, SECRET, TOKEN, PASSWORD, ACCOUNT,
 * CREDENTIAL, or DATABASE_URL) written plainly, URL-encoded or base64-encoded, and, in output that browsers download, a
 * few shapes that are never meant to be public (private keys, database connection strings with a password). It prints
 * variable NAMES and file paths, never a value, and exits 1 if it finds a leak.
 *
 * A scan can only find values it knows. If no secret variable is set in this shell it says so, and the way to get a
 * meaningful result is to build and scan once with distinctive made-up values (see docs/DEPLOYMENT.md, "Checking that
 * keys stay on the server").
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { secretEntries } from '../src/core/env.ts';
import { loadEnv } from './load-env.ts';
import { scanDirectory } from './bundle-scan.ts';
import type { Finding } from './bundle-scan.ts';

const repoRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const args = process.argv.slice(2).filter((a) => !a.startsWith('--'));
// public/ is served to browsers as it is, so it is scanned with the rest.
const defaultRoots = ['.next/static', '.next/server', ...(existsSync(path.join(repoRoot, 'public')) ? ['public'] : [])];
const roots = (args.length > 0 ? args : defaultRoots).map((r) => path.resolve(repoRoot, r));
const inRepo = (p: string): boolean => {
  const rel = path.relative(repoRoot, p);
  return !rel.startsWith('..') && !path.isAbsolute(rel);
};
/** Paths in the report: relative to the repository, or to the scanned directory's parent when it lies elsewhere. */
const baseFor = (root: string): string => (inRepo(root) ? repoRoot : path.dirname(root));
const shown = (p: string): string => path.relative(baseFor(p), p) || '.';

const missing = roots.filter((r) => !existsSync(r));
if (missing.length > 0) {
  for (const m of missing) console.error(`${shown(m)} does not exist.`);
  console.error('Run `npm run build` first, or name the directories to scan.');
  process.exit(2);
}

const entries = secretEntries(loadEnv());
const names = [...new Set(entries.map((e) => e.name))];
// A connection string counts twice (the whole string, and the password inside it), so values can outnumber variables.
const variableCount = new Set(entries.map((e) => e.name.replace(/ \(the password inside it\)$/, ''))).size;

let files = 0;
let bytes = 0;
const findings: Finding[] = [];
const skipped: string[] = [];
for (const root of roots) {
  // Generic shapes are checked in what browsers download; server output legitimately contains code that names them.
  const isServerTree = path.basename(root) === 'server';
  const r = scanDirectory(root, entries, { generic: !isServerTree, base: baseFor(root) });
  files += r.files;
  bytes += r.bytes;
  findings.push(...r.findings);
  skipped.push(...r.skipped);
}

console.log(`Scanned ${files} files (${(bytes / 1024 / 1024).toFixed(1)} MB) under ${roots.map(shown).join(', ')}.`);
if (names.length > 0) console.log(`Checked for ${names.length} secret value${names.length === 1 ? '' : 's'}, from ${variableCount} variable${variableCount === 1 ? '' : 's'}: ${names.join(', ')}.`);
else console.log('NOTE: no secret-looking variable is set in this shell, so only the generic patterns were checked. That proves little; see docs/DEPLOYMENT.md, "Checking that keys stay on the server".');
for (const s of skipped) console.log(`Skipped ${s}`);

const leaks = findings.filter((f) => f.severity === 'leak');
const warnings = findings.filter((f) => f.severity === 'warning');
for (const f of leaks) console.log(`LEAK     ${f.label}${f.form === 'pattern' ? '' : ` (${f.form})`} in ${f.file}`);
for (const f of warnings) console.log(`WARNING  ${f.label} in ${f.file}`);

if (leaks.length > 0) {
  console.error(`\n${leaks.length} leak${leaks.length === 1 ? '' : 's'} found. Do not deploy this build.`);
  process.exit(1);
}
console.log(warnings.length > 0 ? '\nNo secret value found; see the warnings above.' : '\nNo secret value or secret-looking pattern found.');
