/**
 * Environment access. SERVER ONLY - never import this module from a client component.
 *
 * Values that are empty or still look like placeholders ("YOUR_KEY_HERE", "changeme", ...) are treated as
 * missing, so copying `.env.example` verbatim never makes a source look configured.
 */

const PLACEHOLDER = /^(your[_ -]|<.*>$|change[_-]?me|xxx+$|todo|replace[_-]?me|placeholder|example|none$|null$|undefined$)/i;

/**
 * Some hosting platforms and POSIX shells reject variable names that start with a digit
 * (the requested `511NY_API_KEY`). The alias is accepted everywhere the primary name is.
 */
export const ENV_ALIASES: Readonly<Record<string, readonly string[]>> = {
  '511NY_API_KEY': ['NY511_API_KEY'],
};

export interface EnvReader {
  /** Trimmed value, or undefined when missing/blank/placeholder. */
  get(name: string): string | undefined;
  has(name: string): boolean;
  /** The subset of `names` that are not configured. */
  missing(names: readonly string[]): string[];
  flag(name: string, defaultValue?: boolean): boolean;
  number(name: string, defaultValue: number, opts?: { min?: number; max?: number }): number;
  list(name: string): string[];
  /** Values of variables that look secret; used to scrub logs and error messages. */
  secretValues(): string[];
}

const SECRET_NAME = /(KEY|SECRET|TOKEN|PASSWORD|DATABASE_URL|ACCOUNT|CREDENTIAL)/i;

export function createEnvReader(source: Readonly<Record<string, string | undefined>>): EnvReader {
  function raw(name: string): string | undefined {
    const direct = clean(source[name]);
    if (direct !== undefined) return direct;
    for (const alias of ENV_ALIASES[name] ?? []) {
      const v = clean(source[alias]);
      if (v !== undefined) return v;
    }
    return undefined;
  }

  return {
    get: raw,
    has: (name) => raw(name) !== undefined,
    missing: (names) => names.filter((n) => raw(n) === undefined),
    flag(name, defaultValue = false) {
      const v = raw(name);
      if (v === undefined) return defaultValue;
      return /^(1|true|yes|on)$/i.test(v);
    },
    number(name, defaultValue, opts = {}) {
      const v = raw(name);
      if (v === undefined) return defaultValue;
      const n = Number(v);
      if (!Number.isFinite(n)) return defaultValue;
      const min = opts.min ?? -Infinity;
      const max = opts.max ?? Infinity;
      return Math.min(max, Math.max(min, n));
    },
    list(name) {
      const v = raw(name);
      return v ? v.split(',').map((s) => s.trim()).filter(Boolean) : [];
    },
    secretValues() {
      return secretEntries(source).map((e) => e.value);
    },
  };
}

/**
 * The variables that look secret by name (KEY, SECRET, TOKEN, PASSWORD, DATABASE_URL, ...), with their names, for scrubbing
 * logs and for scanning build output. NEXT_PUBLIC_ variables are public by definition and are left out; so are blank,
 * placeholder and very short values. A connection string's embedded password is listed as an entry of its own, because a
 * driver's error can quote it without the rest of the string.
 */
export function secretEntries(source: Readonly<Record<string, string | undefined>>): { name: string; value: string }[] {
  const out: { name: string; value: string }[] = [];
  for (const [k, v] of Object.entries(source)) {
    if (k.startsWith('NEXT_PUBLIC_')) continue;
    const c = clean(v);
    if (c !== undefined && SECRET_NAME.test(k) && c.length >= 6) {
      out.push({ name: k, value: c });
      const pw = urlPassword(c);
      if (pw !== null && pw.length >= 6 && pw !== c) out.push({ name: `${k} (the password inside it)`, value: pw });
    }
  }
  return out;
}

/** The password in "scheme://user:password@host/...", decoded, or null when the value is not such a URL. */
function urlPassword(value: string): string | null {
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return null;
  try {
    const raw = new URL(value).password;
    if (raw === '') return null;
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  } catch {
    return null;
  }
}

function clean(v: string | undefined): string | undefined {
  if (v === undefined) return undefined;
  const t = v.trim();
  if (t === '' || PLACEHOLDER.test(t)) return undefined;
  return t;
}
