/**
 * SANDBOX VERIFICATION RIG: build step.
 *
 * Bundles the REAL interface code (src/components, src/lib, src/core) and the REAL server code (src/server,
 * src/connectors wiring, the src/app/api route modules) with esbuild, replacing only the packages the sandbox could not
 * install (maplibre-gl, hls.js, dashjs, lucide-react, next/dynamic) with the stand-ins in verify/stubs. Tailwind styles
 * are compiled with the real tailwindcss package from src/app/globals.css.
 *
 * Nothing here is part of the product. The folder is shipped as source so the checks quoted in docs/TESTING.md can be
 * repeated; verify/dist (its output) is not shipped, and the folder is excluded from lint, from the real TypeScript
 * project and from the Docker image. See verify/README.md.
 *
 *   node verify/build.mjs
 */
import { build } from 'esbuild';
import { compile } from 'tailwindcss';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const src = path.join(root, 'src');
export const dist = path.join(here, 'dist');

function lucideSource() {
  const icons = readFileSync(path.join(src, 'components', 'icons.ts'), 'utf8');
  const m = /import\s*\{([^}]*)\}\s*from\s*'lucide-react'/.exec(icons);
  if (!m) throw new Error('icons.ts: no lucide-react import found');
  const names = m[1]
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => s.split(/\s+as\s+/)[0].trim());
  return `import { makeIcon } from './lucide-base.tsx';\n${names.map((n) => `export const ${n} = makeIcon(${JSON.stringify(n)});`).join('\n')}\n`;
}

const stubPlugin = {
  name: 'worldtrace-verify-stubs',
  setup(b) {
    const stub = (f) => path.join(here, 'stubs', f);
    const fixed = {
      'maplibre-gl': stub('maplibre-gl.ts'),
      'maplibre-gl/dist/maplibre-gl.css': stub('maplibre-gl.css'),
      'hls.js': stub('hls.ts'),
      dashjs: stub('dashjs.ts'),
      'next/dynamic': stub('next-dynamic.tsx'),
    };
    b.onResolve({ filter: /^(maplibre-gl|hls\.js|dashjs|next\/dynamic)(\/.*)?$/ }, (a) => (fixed[a.path] ? { path: fixed[a.path] } : undefined));
    b.onResolve({ filter: /^lucide-react$/ }, () => ({ path: 'lucide-react', namespace: 'stub-lucide' }));
    b.onLoad({ filter: /.*/, namespace: 'stub-lucide' }, () => ({ contents: lucideSource(), loader: 'tsx', resolveDir: path.join(here, 'stubs') }));
    b.onResolve({ filter: /^@\// }, (a) => b.resolve('./' + a.path.slice(2), { resolveDir: src, kind: a.kind, importer: a.importer }));
  },
};

const common = {
  bundle: true,
  jsx: 'automatic',
  tsconfig: path.join(root, 'tsconfig.json'),
  plugins: [stubPlugin],
  logLevel: 'warning',
  logOverride: { 'ignored-directive': 'silent' },
  define: { 'process.env.NODE_ENV': '"production"', 'process.env.NEXT_PUBLIC_MAP_STYLE_URL': 'undefined' },
};

function* walk(dir) {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist') continue;
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) yield* walk(p);
    else yield p;
  }
}

/**
 * Tailwind's real scanner only picks plausible class names. This rig's scan takes every token, so it must drop the ones
 * that can never be a class: a regular expression's source such as `[a-z0-9_])?(?:` is read by Tailwind as an arbitrary
 * property and produces a rule with an invalid selector, which makes the browser discard the rest of the stylesheet.
 */
function balanced(token) {
  const pairs = { ')': '(', ']': '[' };
  const stack = [];
  for (const ch of token) {
    if (ch === '(' || ch === '[') stack.push(ch);
    else if (ch === ')' || ch === ']') if (stack.pop() !== pairs[ch]) return false;
  }
  return stack.length === 0;
}

async function buildCss() {
  const globals = path.join(src, 'app', 'globals.css');
  const compiler = await compile(readFileSync(globals, 'utf8'), {
    base: path.dirname(globals),
    loadStylesheet: async (id, base) => {
      const file = id === 'tailwindcss' ? path.join(root, 'node_modules', 'tailwindcss', 'index.css') : id.startsWith('tailwindcss/') ? path.join(root, 'node_modules', id) : path.resolve(base, id);
      return { path: file, base: path.dirname(file), content: readFileSync(file, 'utf8') };
    },
    loadModule: async (id) => {
      throw new Error(`The rig does not load Tailwind plugins or configs (asked for ${id}).`);
    },
  });
  // A generous scan: every token in every source file. Tailwind ignores the ones that are not utilities.
  const candidates = new Set();
  for (const dir of [src, here]) {
    for (const file of walk(dir)) {
      if (!/\.(tsx?|css)$/.test(file)) continue;
      for (const t of readFileSync(file, 'utf8').split(/[\s"'`{}<>;]+/)) if (t && !t.includes('\\') && balanced(t)) candidates.add(t);
    }
  }
  const css = compiler.build([...candidates]);
  writeFileSync(path.join(dist, 'styles.css'), css);
  return css.length;
}

export async function buildAll() {
  mkdirSync(dist, { recursive: true });
  const client = await build({
    ...common,
    entryPoints: [path.join(here, 'entry.tsx')],
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    outfile: path.join(dist, 'app.js'),
    metafile: true,
  });
  const server = await build({
    ...common,
    entryPoints: [path.join(here, 'harness-server.ts')],
    format: 'esm',
    platform: 'node',
    target: 'node22',
    outfile: path.join(dist, 'harness-server.mjs'),
    // The real PostgreSQL driver is not part of the rig (the app loads it only when DATABASE_URL is set, and the rig sets none).
    external: ['pg'],
    define: { 'process.env.NODE_ENV': '"production"' },
    banner: { js: "import { createRequire as __wtRequire } from 'node:module'; const require = __wtRequire(import.meta.url);" },
  });
  const ssr = await build({
    ...common,
    entryPoints: [path.join(here, 'ssr-entry.tsx')],
    format: 'esm',
    platform: 'node',
    target: 'node22',
    outfile: path.join(dist, 'ssr.mjs'),
    external: ['pg'],
    loader: { '.css': 'empty' },
    banner: { js: "import { createRequire as __wtRequire } from 'node:module'; const require = __wtRequire(import.meta.url);" },
  });
  const cssBytes = await buildCss();
  writeFileSync(
    path.join(dist, 'index.html'),
    `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
    <title>WORLDTRACE (sandbox rig)</title>
    <link rel="stylesheet" href="/styles.css" />
    <link rel="stylesheet" href="/app.css" />
    <style>#root { height: 100%; }</style>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/app.js"></script>
  </body>
</html>
`,
  );
  const size = (file) => statSync(path.join(dist, file)).size;
  return { clientBytes: size('app.js'), serverBytes: size('harness-server.mjs'), ssrBytes: size('ssr.mjs'), cssBytes, warnings: [...client.warnings, ...server.warnings, ...ssr.warnings].length, metafile: client.metafile };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const t = Date.now();
  buildAll()
    .then((r) => {
      console.log(`built in ${Date.now() - t} ms: client ${r.clientBytes} B, server ${r.serverBytes} B, ssr ${r.ssrBytes} B, css ${r.cssBytes} B, ${r.warnings} warning(s)`);
    })
    .catch((e) => {
      console.error(e);
      process.exit(1);
    });
}
