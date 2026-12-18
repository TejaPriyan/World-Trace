/**
 * Defensive accessors for untrusted provider JSON. They never throw and never invent values:
 * anything that is missing or malformed comes back as `null`.
 */

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

/** Trimmed non-empty string (finite numbers are stringified); null otherwise. */
export function str(v: unknown, maxLen = 4000): string | null {
  let s: string | null = null;
  if (typeof v === 'string') s = v.trim();
  else if (typeof v === 'number' && Number.isFinite(v)) s = String(v);
  if (s === null || s === '') return null;
  return s.length > maxLen ? s.slice(0, maxLen) : s;
}

/** Finite number. Numeric strings are accepted; empty strings, NaN and Infinity are not. */
export function num(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string') {
    const t = v.trim();
    if (t === '') return null;
    const n = Number(t);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

export function bool(v: unknown): boolean | null {
  if (typeof v === 'boolean') return v;
  if (v === 1 || v === '1' || v === 'true' || v === 'TRUE' || v === 'True') return true;
  if (v === 0 || v === '0' || v === 'false' || v === 'FALSE' || v === 'False') return false;
  return null;
}

/** Read a dotted path ("a.b.0.c") from untrusted data. */
export function dig(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  for (const part of path.split('.')) {
    if (cur === null || cur === undefined) return undefined;
    if (Array.isArray(cur)) {
      const i = Number(part);
      if (!Number.isInteger(i)) return undefined;
      cur = cur[i];
    } else if (typeof cur === 'object') {
      cur = (cur as Record<string, unknown>)[part];
    } else {
      return undefined;
    }
  }
  return cur;
}

/** Copy selected keys of a provider object (for the source inspector's "original fields"). */
export function pickFields(obj: unknown, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!isRecord(obj)) return out;
  for (const k of keys) {
    if (k in obj && obj[k] !== undefined) out[k] = obj[k];
  }
  return out;
}

/** Cosmetic HTML removal for provider text that will be rendered as plain text. */
export function stripHtml(s: string): string {
  return s
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

export function truncate(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

/** True for absolute http(s) URLs. Provider-supplied links are only ever shown when this holds. */
export function isHttpUrl(v: unknown): v is string {
  if (typeof v !== 'string') return false;
  try {
    const u = new URL(v);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

/** Returns the URL when it is an absolute http(s) URL, otherwise null. */
export function httpUrlOrNull(v: unknown): string | null {
  const s = str(v, 2048);
  return s !== null && isHttpUrl(s) ? s : null;
}
