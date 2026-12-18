/**
 * The browser bundle must never contain server code. Credentials are read only by the server (src/core/env.ts and the
 * connectors), so the simplest way to keep them out of the bundle is to make sure nothing the browser runs can import
 * them. This is a static check of the source files; scripts/check-bundle.ts checks the real build output.
 *
 * Browser-side code is everything under src/components and src/lib, plus the two page files. A type-only import
 * (`import type ...`) is erased by the compiler and is allowed, so the browser code can share the API's types.
 */
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('../../', import.meta.url)));
const SRC = path.join(ROOT, 'src');

/** Paths (relative to src, without extension) that the browser must never import at runtime. */
const FORBIDDEN_PREFIXES = ['server/', 'connectors/'];
const FORBIDDEN_CORE = ['core/env', 'core/runtime', 'core/run-source', 'core/http', 'core/registry', 'core/cache', 'core/gate', 'core/rate-limit', 'core/url-safety'];

/** Module specifiers that a file pulls in at runtime (everything except `import type` and `export type ... from`). */
export function runtimeImports(source: string): string[] {
  const out: string[] = [];
  const stripped = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  for (const m of stripped.matchAll(/(^|[;\n])\s*(import|export)\s+(type\s+)?([^;'"]*?)\s*from\s*['"]([^'"]+)['"]/g)) {
    if (m[3]) continue; // `import type` / `export type`: erased
    if (m[2] === 'export' && !/[{*]/.test(m[4] ?? '')) continue;
    if (m[5]) out.push(m[5]);
  }
  for (const m of stripped.matchAll(/(^|[;\n])\s*import\s*['"]([^'"]+)['"]/g)) if (m[2]) out.push(m[2]); // side-effect import
  for (const m of stripped.matchAll(/\bimport\(\s*['"]([^'"]+)['"]\s*\)/g)) if (m[1]) out.push(m[1]); // dynamic import
  return out;
}

function resolveInSrc(fromFile: string, specifier: string): string | null {
  let abs: string;
  if (specifier.startsWith('@/')) abs = path.join(SRC, specifier.slice(2));
  else if (specifier.startsWith('.')) abs = path.resolve(path.dirname(fromFile), specifier);
  else return null; // a package
  const rel = path.relative(SRC, abs).split(path.sep).join('/');
  return rel.startsWith('..') ? null : rel.replace(/\.(ts|tsx)$/, '');
}

function isForbidden(rel: string): boolean {
  return FORBIDDEN_PREFIXES.some((p) => rel.startsWith(p)) || FORBIDDEN_CORE.includes(rel);
}

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full));
    else if (/\.(ts|tsx)$/.test(name)) out.push(full);
  }
  return out;
}

const BROWSER_FILES = [
  ...sourceFiles(path.join(SRC, 'components')),
  ...sourceFiles(path.join(SRC, 'lib')),
  path.join(SRC, 'app', 'page.tsx'),
  path.join(SRC, 'app', 'layout.tsx'),
];

describe('the scanner itself', () => {
  test('finds runtime imports and skips type-only ones', () => {
    const src = [
      "import type { A } from '@/server/x';",
      "import { B } from '@/server/y';",
      "import C from '../connectors/z';",
      "export type { D } from '../server/q';",
      "export { E } from '../server/r';",
      "import '../server/side';",
      "const f = () => import('../server/lazy');",
      "// import { G } from '../server/commented';",
      "/* import { H } from '../server/blocked'; */",
      "import { useState } from 'react';",
    ].join('\n');
    assert.deepEqual(runtimeImports(src).sort(), ['../connectors/z', '../server/lazy', '../server/r', '../server/side', '@/server/y', 'react']);
  });

  test('resolves aliases and relative paths against src, and knows what is forbidden', () => {
    const from = path.join(SRC, 'components', 'panels', 'x.tsx');
    assert.equal(resolveInSrc(from, '@/server/app.ts'), 'server/app');
    assert.equal(resolveInSrc(from, '../../core/env'), 'core/env');
    assert.equal(resolveInSrc(from, 'react'), null);
    assert.ok(isForbidden('server/app') && isForbidden('connectors/cameras/windy') && isForbidden('core/env'));
    assert.ok(!isForbidden('core/freshness') && !isForbidden('lib/format'));
  });

  test('there are browser-side files to check', () => {
    assert.ok(BROWSER_FILES.length > 40, `found ${BROWSER_FILES.length}`);
  });
});

describe('browser-side code', () => {
  test('never imports server code, a connector or the environment reader at runtime', () => {
    const offenders: string[] = [];
    for (const file of BROWSER_FILES) {
      for (const spec of runtimeImports(readFileSync(file, 'utf8'))) {
        const rel = resolveInSrc(file, spec);
        if (rel !== null && isForbidden(rel)) offenders.push(`${path.relative(ROOT, file)} imports ${spec}`);
      }
    }
    assert.deepEqual(offenders, []);
  });

  test('reads only NEXT_PUBLIC_ variables from process.env', () => {
    const offenders: string[] = [];
    for (const file of BROWSER_FILES) {
      for (const m of readFileSync(file, 'utf8').matchAll(/process\.env\.([A-Za-z0-9_]+)|process\.env\[/g)) {
        if (!m[1] || !m[1].startsWith('NEXT_PUBLIC_')) offenders.push(`${path.relative(ROOT, file)}: ${m[0]}`);
      }
    }
    assert.deepEqual(offenders, []);
  });

  test('the only public variable is the map style URL', () => {
    const names = new Set<string>();
    for (const file of BROWSER_FILES) for (const m of readFileSync(file, 'utf8').matchAll(/process\.env\.(NEXT_PUBLIC_[A-Za-z0-9_]+)/g)) if (m[1]) names.add(m[1]);
    assert.deepEqual([...names], ['NEXT_PUBLIC_MAP_STYLE_URL']);
  });
});
