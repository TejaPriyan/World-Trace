/**
 * The build-output secret scanner (scripts/bundle-scan.ts) and its command (scripts/check-bundle.ts).
 *
 * Every test here uses made-up values. What this proves is that the scanner finds a value it knows in the three ways it
 * can be written, finds nothing in clean output, reports names and paths and never a value, and exits with the right
 * status. It does not prove anything about a real `next build`, which has not been run where this was written.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { forms, scanDirectory, scanText } from '../../scripts/bundle-scan.ts';

const ROOT = path.resolve(fileURLToPath(new URL('../../', import.meta.url)));
const SECRET = 'SENTINEL_WINDY_do-not-leak';
const ENTRIES = [{ name: 'WINDY_WEBCAMS_API_KEY', value: SECRET }];
const NOOP = { generic: false };

const scratch = mkdtempSync(path.join(tmpdir(), 'wt-bundle-scan-'));
after(() => rmSync(scratch, { recursive: true, force: true }));

function tree(name: string, files: Record<string, string | Buffer>): string {
  const root = path.join(scratch, name);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return root;
}

describe('forms', () => {
  test('a value of safe characters is written plainly or as base64', () => {
    assert.deepEqual(forms('abcdef123456').map((f) => f.form), ['plain', 'base64']);
  });

  test('characters that URLs escape add the url-encoded form', () => {
    const f = forms('p@ss word/1');
    assert.deepEqual(f.map((x) => x.form), ['plain', 'url-encoded', 'base64', 'base64']);
    assert.equal(f[1]?.text, 'p%40ss%20word%2F1');
  });

  test('padded base64 is also tried without its padding', () => {
    const f = forms('abc def');
    assert.deepEqual(f.map((x) => x.text), ['abc def', 'abc%20def', 'YWJjIGRlZg==', 'YWJjIGRlZg']);
  });
});

describe('scanText: values it knows', () => {
  test('finds the value written plainly, and names the variable', () => {
    const hits = scanText(`var k="${SECRET}";`, ENTRIES, NOOP);
    assert.deepEqual(hits, [{ label: 'WINDY_WEBCAMS_API_KEY', form: 'plain', severity: 'leak' }]);
  });

  test('finds it URL-encoded', () => {
    const entries = [{ name: 'LTA_DATAMALL_ACCOUNT_KEY', value: 'a b/c+d==' }];
    const hits = scanText('fetch("/x?key=a%20b%2Fc%2Bd%3D%3D")', entries, NOOP);
    assert.deepEqual(hits, [{ label: 'LTA_DATAMALL_ACCOUNT_KEY', form: 'url-encoded', severity: 'leak' }]);
  });

  test('finds it base64-encoded, with or without padding', () => {
    const encoded = Buffer.from(SECRET).toString('base64');
    assert.equal(scanText(`atob("${encoded}")`, ENTRIES, NOOP)[0]?.form, 'base64');
    const unpadded = encoded.replace(/=+$/, '');
    assert.equal(scanText(`atob("${unpadded}")`, ENTRIES, NOOP)[0]?.form, 'base64');
  });

  test('reports a variable once per file however many times, or in however many forms, it appears', () => {
    const encoded = Buffer.from(SECRET).toString('base64');
    const hits = scanText(`${SECRET} ${SECRET} ${encoded}`, ENTRIES, NOOP);
    assert.equal(hits.length, 1);
  });

  test('reports each leaking variable separately', () => {
    const entries = [...ENTRIES, { name: 'AISSTREAM_API_KEY', value: 'SENTINEL_AIS_do-not-leak' }];
    const hits = scanText(`${SECRET} and SENTINEL_AIS_do-not-leak`, entries, NOOP);
    assert.deepEqual(hits.map((h) => h.label).sort(), ['AISSTREAM_API_KEY', 'WINDY_WEBCAMS_API_KEY']);
  });

  test('finds nothing in text that does not contain it', () => {
    assert.deepEqual(scanText('const key = process.env.NEXT_PUBLIC_MAP_STYLE_URL;', ENTRIES, NOOP), []);
  });

  test('matching is exact: a different case or a prefix of the value is not a match', () => {
    assert.deepEqual(scanText(SECRET.toLowerCase(), ENTRIES, NOOP), []);
    assert.deepEqual(scanText(SECRET.slice(0, -3), ENTRIES, NOOP), []);
  });

  test('a finding never carries the value', () => {
    const hits = scanText(SECRET, ENTRIES, NOOP);
    assert.ok(!JSON.stringify(hits).includes(SECRET));
  });
});

describe('scanText: shapes that are never meant to be public', () => {
  const generic = { generic: true };

  test('a private key header is a leak', () => {
    const hits = scanText('-----BEGIN RSA PRIVATE KEY-----\nMIIE...', [], generic);
    assert.equal(hits.length, 1);
    assert.equal(hits[0]?.severity, 'leak');
    assert.equal(hits[0]?.form, 'pattern');
  });

  test('a connection string with a password is a leak; one without is not', () => {
    assert.equal(scanText('"postgres://wt:hunter2hunter2@db.internal:5432/wt"', [], generic)[0]?.severity, 'leak');
    assert.equal(scanText('"postgresql://wt:hunter2hunter2@db.internal/wt"', [], generic)[0]?.severity, 'leak');
    assert.deepEqual(scanText('"postgres://localhost:5432/wt"', [], generic), []);
    assert.deepEqual(scanText('"postgres://wt@db.internal/wt"', [], generic), []);
  });

  test('key-shaped strings are warnings, not leaks, because a browser key is allowed to be public', () => {
    const aws = scanText('AKIAABCDEFGHIJKLMNOP', [], generic);
    assert.equal(aws[0]?.severity, 'warning');
    const google = scanText(`AIza${'a'.repeat(35)}`, [], generic);
    assert.equal(google[0]?.severity, 'warning');
  });

  test('the pattern checks are off when generic is false (server output names these shapes legitimately)', () => {
    assert.deepEqual(scanText('-----BEGIN PRIVATE KEY----- postgres://u:pw1234@h/d', [], NOOP), []);
  });
});

describe('scanDirectory', () => {
  test('finds a leak, reports its path relative to the base with forward slashes, and counts what it read', () => {
    const root = tree('leaky', {
      'static/chunks/app.js': `console.log("${SECRET}")`,
      'static/chunks/other.js': 'console.log("clean")',
      'static/css/site.css': 'body{color:red}',
    });
    const r = scanDirectory(path.join(root, 'static'), ENTRIES, { generic: true, base: root });
    assert.equal(r.files, 3);
    assert.deepEqual(r.findings, [{ severity: 'leak', label: 'WINDY_WEBCAMS_API_KEY', form: 'plain', file: 'static/chunks/app.js' }]);
  });

  test('a clean tree has no findings (negative control)', () => {
    const root = tree('clean', { 'a.js': 'x', 'b/c.html': '<p>hello</p>', 'd.json': '{"a":1}' });
    const r = scanDirectory(root, ENTRIES, { generic: true });
    assert.equal(r.files, 3);
    assert.deepEqual(r.findings, []);
    assert.deepEqual(r.skipped, []);
  });

  test('looks inside source maps, HTML, JSON and RSC payloads', () => {
    const root = tree('kinds', {
      'x.js.map': `{"sourcesContent":["${SECRET}"]}`,
      'page.html': `<script>window.k="${SECRET}"</script>`,
      'data.json': `{"k":"${SECRET}"}`,
      'page.rsc': `1:"${SECRET}"`,
    });
    const r = scanDirectory(root, ENTRIES, NOOP);
    assert.deepEqual(r.findings.map((f) => f.file).sort(), ['data.json', 'page.html', 'page.rsc', 'x.js.map']);
  });

  test('ignores files that are not text (fonts, images)', () => {
    const root = tree('binary', { 'media/font.woff2': Buffer.from(SECRET), 'media/pic.png': Buffer.from(SECRET) });
    const r = scanDirectory(root, ENTRIES, NOOP);
    assert.equal(r.files, 0);
    assert.deepEqual(r.findings, []);
  });

  test("ignores Next's build cache, which is neither served nor run, but not a directory merely named cache elsewhere", () => {
    const root = tree('withcache', {
      '.next/cache/webpack/x.js': SECRET,
      '.next/static/cache/y.js': SECRET,
      '.next/static/app.js': 'clean',
    });
    const r = scanDirectory(path.join(root, '.next'), ENTRIES, { generic: false, base: root });
    assert.deepEqual(r.findings.map((f) => f.file), ['.next/static/cache/y.js']);
  });

  test('no finding, in any field, contains the value in any form', () => {
    const encoded = Buffer.from(SECRET).toString('base64');
    const root = tree('noleakinreport', { 'a.js': SECRET, 'b.js': encoded });
    const r = scanDirectory(root, ENTRIES, NOOP);
    assert.equal(r.findings.length, 2);
    const text = JSON.stringify(r);
    assert.ok(!text.includes(SECRET) && !text.includes(encoded));
  });
});

describe('npm run check:bundle (scripts/check-bundle.ts)', () => {
  const script = path.join(ROOT, 'scripts', 'check-bundle.ts');
  const hasEnvLocal = existsSync(path.join(ROOT, '.env.local'));

  function run(args: string[], env: Record<string, string>) {
    const r = spawnSync(process.execPath, [script, ...args], { env: { PATH: process.env['PATH'] ?? '', NODE_ENV: 'test', ...env }, encoding: 'utf8', timeout: 60_000 });
    return { status: r.status, out: r.stdout, err: r.stderr, all: `${r.stdout}\n${r.stderr}` };
  }

  test('exits 1 on a leak, names the variable and the file, and never prints the value', () => {
    const root = tree('cmd-leak', { 'static/app.js': `x("${SECRET}")`, 'static/b.js': 'clean' });
    const r = run([root], { WINDY_WEBCAMS_API_KEY: SECRET });
    assert.equal(r.status, 1, r.all);
    assert.match(r.out, /LEAK\s+WINDY_WEBCAMS_API_KEY \(plain\) in .*static\/app\.js/);
    assert.match(r.all, /Do not deploy this build/);
    assert.ok(!r.all.includes(SECRET));
  });

  test('finds the encoded forms too, still without printing the value', () => {
    const encoded = Buffer.from(SECRET).toString('base64');
    const root = tree('cmd-b64', { 'static/app.js': `atob("${encoded}")` });
    const r = run([root], { WINDY_WEBCAMS_API_KEY: SECRET });
    assert.equal(r.status, 1, r.all);
    assert.match(r.out, /\(base64\)/);
    assert.ok(!r.all.includes(SECRET) && !r.all.includes(encoded));
  });

  test('exits 0 on clean output and says which variables it looked for', () => {
    const root = tree('cmd-clean', { 'static/app.js': 'console.log("hello")' });
    const r = run([root], { WINDY_WEBCAMS_API_KEY: SECRET });
    assert.equal(r.status, 0, r.all);
    assert.match(r.out, /Checked for \d+ secret values?, from \d+ variables?: .*WINDY_WEBCAMS_API_KEY/);
    assert.match(r.out, /No secret value or secret-looking pattern found/);
  });

  test('catches a database password that appears without the rest of the connection string', () => {
    const root = tree('cmd-dbpw', { 'static/app.js': 'x("pa55w0rd-sentinel")' });
    const r = run([root], { DATABASE_URL: 'postgres://wt:pa55w0rd-sentinel@db.internal:5432/wt' });
    assert.equal(r.status, 1, r.all);
    assert.match(r.out, /DATABASE_URL \(the password inside it\)/);
    assert.ok(!r.all.includes('pa55w0rd-sentinel'));
  });

  test('exits 1 on a private key even when no secret variable is set', () => {
    const root = tree('cmd-pem', { 'static/app.js': '"-----BEGIN PRIVATE KEY-----"' });
    const r = run([root], {});
    assert.equal(r.status, 1, r.all);
    assert.match(r.out, /LEAK\s+a private key in/);
  });

  test('does not apply the pattern checks to server output', () => {
    const root = tree('cmd-server/server', { 'chunks/a.js': '"-----BEGIN PRIVATE KEY-----"' });
    const r = run([root], {});
    assert.equal(r.status, 0, r.all);
  });

  test('warns, rather than claiming a pass, when it has no secret to look for', { skip: hasEnvLocal && 'a .env.local here would supply secrets' }, () => {
    const root = tree('cmd-nosecrets', { 'static/app.js': 'x' });
    const r = run([root], {});
    assert.equal(r.status, 0, r.all);
    assert.match(r.out, /NOTE: no secret-looking variable is set/);
  });

  test('exits 2, and says to build first, when there is nothing to scan', () => {
    const r = run([path.join(scratch, 'does-not-exist')], {});
    assert.equal(r.status, 2, r.all);
    assert.match(r.err, /npm run build/);
  });

  test('ignores a public variable even if its value appears in the output', () => {
    const root = tree('cmd-public', { 'static/app.js': 'x("https://tiles.example/style.json")' });
    const r = run([root], { NEXT_PUBLIC_MAP_STYLE_URL: 'https://tiles.example/style.json' });
    assert.equal(r.status, 0, r.all);
  });
});
