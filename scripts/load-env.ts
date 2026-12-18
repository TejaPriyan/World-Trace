/**
 * The environment for command-line scripts: the process environment, plus `.env.local` if it exists.
 * A real environment variable always wins over the file. Values are never printed by anything here.
 */
import { readFileSync } from 'node:fs';

export function loadEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  try {
    const text = readFileSync(new URL('../.env.local', import.meta.url), 'utf8');
    for (const line of text.split(/\r?\n/)) {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
      if (!m || !m[1] || line.trimStart().startsWith('#')) continue;
      if (env[m[1]] === undefined) env[m[1]] = m[2]?.replace(/^(['"])(.*)\1$/, '$2');
    }
  } catch {
    // No .env.local: the environment alone is used.
  }
  return env;
}
