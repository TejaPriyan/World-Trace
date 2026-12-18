/**
 * Consistency of the real source registry, the layers, the documented-but-unread list and .env.example.
 * These tests read no network and call no provider; they check that what the code claims about itself hangs together
 * and that nothing is claimed that was not done (for instance, that no source says it was probed live).
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DOCUMENTED_SOURCES } from '../../src/core/documented-sources.ts';
import { createApp } from '../../src/server/app.ts';
import { handlers } from '../../src/server/handlers/index.ts';
import { LAYERS } from '../../src/server/layer-specs.ts';
import { silentLogger } from '../../src/core/log.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const app = createApp({ env: {}, log: silentLogger });
const defs = app.rt.registry.list().map((c) => c.def);

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(name)) out.push(p);
  }
  return out;
}

describe('the source registry says only what is true', () => {
  test('there are sources, ids are unique, and every source is reachable through a layer', () => {
    assert.ok(defs.length >= 20, `expected a full registry, found ${defs.length}`);
    assert.equal(new Set(defs.map((d) => d.id)).size, defs.length);
    const served = new Set(Object.values(LAYERS).flatMap((l) => l.categories));
    for (const d of defs) assert.ok(served.has(d.category), `${d.id} (${d.category}) is not served by any layer`);
  });

  test('nothing claims to have been probed live: that is only recorded by `npm run probe` on a networked machine', () => {
    for (const d of defs) {
      assert.notEqual(d.verification.level, 'live-probed', d.id);
      assert.match(d.verification.checkedOn, /^\d{4}-\d{2}-\d{2}$/, `${d.id} needs a check date`);
    }
  });

  test('every backup source names a primary that exists and covers the same kind of data', () => {
    for (const d of defs) {
      if (!d.fallbackFor) continue;
      const primary = defs.find((p) => p.id === d.fallbackFor);
      assert.ok(primary, `${d.id} backs up ${d.fallbackFor}, which is not registered`);
      assert.equal(primary.category, d.category, `${d.id} and its primary must be the same category`);
      assert.equal(primary.fallbackFor, undefined, `${d.id}'s primary must not itself be a backup`);
    }
  });

  test('every source tells a person where to read about it, how it is licensed, and where to register when it needs a key', () => {
    for (const d of defs) {
      assert.ok(d.documentationUrl.startsWith('https://'), `${d.id} documentation URL`);
      assert.ok(d.baseUrl.startsWith('https://') || d.baseUrl.startsWith('wss://'), `${d.id} base URL must be encrypted`);
      assert.ok(d.licence.length > 2, `${d.id} licence`);
      assert.ok(d.coverage.length > 5, `${d.id} coverage`);
      if (d.requiredEnvVars.length > 0) assert.ok(d.registrationUrl?.startsWith('https://'), `${d.id} needs a registration link`);
      if (d.authType !== 'none' && d.authType !== 'registration_required') assert.ok(d.requiredEnvVars.length > 0 || (d.optionalEnvVars ?? []).length > 0, `${d.id} has an auth type but names no variable`);
    }
  });

  test('a source that is non-commercial or has unclear terms says so', () => {
    for (const d of defs) {
      if (d.commercialUse === 'no' || d.commercialUse === 'conditional' || d.commercialUse === 'unknown') {
        assert.ok((d.commercialNote ?? '').length > 10 || (d.notes ?? []).length > 0, `${d.id} should explain its commercial-use limit`);
      }
    }
  });

  test('sources that are documented but not read never appear as working sources', () => {
    const ids = new Set(defs.map((d) => d.id));
    assert.equal(new Set(DOCUMENTED_SOURCES.map((d) => d.id)).size, DOCUMENTED_SOURCES.length, 'documented ids are unique');
    for (const d of DOCUMENTED_SOURCES) {
      assert.ok(!ids.has(d.id), `${d.id} is documented as not read, but a connector is registered for it`);
      assert.ok(d.reason.length > 40, `${d.id} needs a real reason`);
      if (d.url === null) assert.equal(d.urlBasis, 'none', `${d.id}: no URL means no URL basis`);
      else assert.notEqual(d.urlBasis, 'none', `${d.id}: a URL needs a basis`);
    }
  });
});

describe('the specification\'s routes and environment variables exist', () => {
  test('every required API route has a handler', () => {
    for (const name of ['health', 'sources', 'cameras', 'camera', 'cameraStream', 'flights', 'vessels', 'news', 'events', 'earthquakes', 'fires', 'weather', 'airquality', 'satellites', 'launches', 'infrastructure', 'search'] as const) {
      assert.equal(typeof handlers[name], 'function', name);
    }
  });

  const example = readFileSync(join(ROOT, '.env.example'), 'utf8');
  const mentioned = new Set(example.match(/\b[A-Z0-9][A-Z0-9_]{3,}\b/g) ?? []);

  test('.env.example lists every variable the specification names', () => {
    for (const v of [
      'WINDY_WEBCAMS_API_KEY',
      'LTA_DATAMALL_ACCOUNT_KEY',
      '511NY_API_KEY',
      'YOUTUBE_DATA_API_KEY',
      'AISSTREAM_API_KEY',
      'OPENSKY_CLIENT_ID',
      'OPENSKY_CLIENT_SECRET',
      'NASA_FIRMS_MAP_KEY',
      'DATABASE_URL',
      'NEXT_PUBLIC_MAP_STYLE_URL',
    ]) {
      assert.ok(mentioned.has(v), `${v} is missing from .env.example`);
    }
  });

  test('.env.example never holds a value: it is a template, and credentials stay out of source control', () => {
    for (const line of example.split(/\r?\n/)) {
      const m = /^([A-Z0-9_]+)=(.*)$/.exec(line);
      if (!m) continue;
      const [, name = '', value = ''] = m;
      if (/KEY|SECRET|TOKEN|PASSWORD|ACCOUNT|DATABASE_URL|CLIENT_ID/.test(name)) assert.equal(value, '', `${name} must be empty in the template`);
    }
  });

  test('every environment variable the code reads is documented in .env.example', () => {
    const read = new Map<string, string>();
    const patterns = [
      /\benv\.(?:get|has|flag|number|list)\(\s*'([A-Za-z0-9_]+)'/g,
      /process\.env\.([A-Z][A-Z0-9_]*)/g,
      /process\.env\[\s*'([A-Za-z0-9_]+)'\s*\]/g,
    ];
    for (const file of walk(join(ROOT, 'src'))) {
      const text = readFileSync(file, 'utf8');
      for (const re of patterns) for (const m of text.matchAll(re)) if (m[1]) read.set(m[1], relative(ROOT, file));
    }
    for (const d of defs) for (const v of [...d.requiredEnvVars, ...(d.optionalEnvVars ?? [])]) read.set(v, `source ${d.id}`);
    assert.ok(read.size > 15, 'the scan should find the variables the code uses');
    const undocumented = [...read].filter(([v]) => !mentioned.has(v)).map(([v, where]) => `${v} (${where})`);
    assert.deepEqual(undocumented, [], 'these variables are read but not listed in .env.example');
  });
});
