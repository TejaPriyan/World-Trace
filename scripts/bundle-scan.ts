/**
 * Looking for secrets in build output. Pure functions, used by scripts/check-bundle.ts and tested in
 * tests/scripts/bundle-scan.test.ts. A finding names the variable and the file; it never contains the value.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

export interface SecretEntry {
  name: string;
  value: string;
}

export type Form = 'plain' | 'url-encoded' | 'base64';

export interface Finding {
  severity: 'leak' | 'warning';
  /** A variable name, or the kind of pattern that matched. Never a value. */
  label: string;
  form: Form | 'pattern';
  /** Path relative to `base`. */
  file: string;
}

export interface ScanResult {
  files: number;
  bytes: number;
  skipped: string[];
  findings: Finding[];
}

const TEXT_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.css', '.html', '.rsc', '.json', '.map', '.txt', '.xml', '.svg', '.webmanifest']);
const MAX_FILE_BYTES = 64 * 1024 * 1024;

/** Shapes that are a leak wherever they appear in output that browsers download. */
const PATTERNS: readonly { label: string; severity: Finding['severity']; re: RegExp }[] = [
  { label: 'a private key', severity: 'leak', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { label: 'a database connection string with a password', severity: 'leak', re: /postgres(?:ql)?:\/\/[^\s'"`:@/\\]+:[^\s'"`@/\\]+@/i },
  { label: 'something shaped like an AWS access key id', severity: 'warning', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: 'something shaped like a Google API key (fine only if it is a browser key restricted to your site)', severity: 'warning', re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
];

/** The ways a secret can be written into output. */
export function forms(value: string): { form: Form; text: string }[] {
  const out: { form: Form; text: string }[] = [{ form: 'plain', text: value }];
  const encoded = encodeURIComponent(value);
  if (encoded !== value) out.push({ form: 'url-encoded', text: encoded });
  const b64 = Buffer.from(value, 'utf8').toString('base64');
  out.push({ form: 'base64', text: b64 });
  const unpadded = b64.replace(/=+$/, '');
  if (unpadded !== b64 && unpadded.length >= 6) out.push({ form: 'base64', text: unpadded });
  return out;
}

/** What one file's text contains. `generic` turns on the pattern checks (for output that browsers download). */
export function scanText(text: string, entries: readonly SecretEntry[], opts: { generic: boolean }): { label: string; form: Finding['form']; severity: Finding['severity'] }[] {
  const out: { label: string; form: Finding['form']; severity: Finding['severity'] }[] = [];
  for (const entry of entries) {
    for (const f of forms(entry.value)) {
      if (text.includes(f.text)) {
        out.push({ label: entry.name, form: f.form, severity: 'leak' });
        break; // one finding per variable per file is enough
      }
    }
  }
  if (opts.generic) {
    for (const p of PATTERNS) if (p.re.test(text)) out.push({ label: p.label, form: 'pattern', severity: p.severity });
  }
  return out;
}

function listFiles(dir: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      // Next's build cache is not output that is served or run.
      if (name === 'cache' && path.basename(path.dirname(full)) === '.next') continue;
      listFiles(full, out);
    } else out.push(full);
  }
}

/** Scan every text-like file under `root`. File paths in the result are relative to `base`. */
export function scanDirectory(root: string, entries: readonly SecretEntry[], opts: { generic: boolean; base?: string }): ScanResult {
  const base = opts.base ?? root;
  const files: string[] = [];
  listFiles(root, files);
  const result: ScanResult = { files: 0, bytes: 0, skipped: [], findings: [] };
  for (const file of files.sort()) {
    if (!TEXT_EXTENSIONS.has(path.extname(file).toLowerCase())) continue;
    const size = statSync(file).size;
    const rel = path.relative(base, file).split(path.sep).join('/');
    if (size > MAX_FILE_BYTES) {
      result.skipped.push(`${rel} (${Math.round(size / 1024 / 1024)} MB, too large to scan)`);
      continue;
    }
    result.files += 1;
    result.bytes += size;
    for (const hit of scanText(readFileSync(file, 'utf8'), entries, { generic: opts.generic })) {
      result.findings.push({ severity: hit.severity, label: hit.label, form: hit.form, file: rel });
    }
  }
  return result;
}
