/**
 * Secret redaction helpers. Anything that can end up in logs, error messages, API responses or the
 * source inspector must pass through these first.
 */

const SENSITIVE_PARAM_NAME =
  /^(key|api[-_]?key|apikey|x[-_]?api[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|token|auth|authorization|signature|sig|secret|client[-_]?secret|password|passwd|pwd|account[-_]?key|accountkey|app[-_]?key|appkey|map[-_]?key|mapkey|session|sid|jwt|bearer|credential|credentials)$/i;

const SENSITIVE_KEY_IN_OBJECT =
  /(api[-_]?key|apikey|secret|token|password|passwd|authorization|signature|account[-_]?key|credential|cookie)/i;

export const REDACTED = '[REDACTED]';

/** Mask user-info and sensitive query parameters of a URL while keeping it human readable. */
export function redactUrl(input: string | URL): string {
  const raw = typeof input === 'string' ? input : input.toString();
  const hashIdx = raw.indexOf('#');
  const noHash = hashIdx >= 0 ? raw.slice(0, hashIdx) : raw;
  const qIdx = noHash.indexOf('?');
  let base = qIdx >= 0 ? noHash.slice(0, qIdx) : noHash;
  const query = qIdx >= 0 ? noHash.slice(qIdx + 1) : '';

  // user:pass@host
  base = base.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, `$1${REDACTED}@`);

  if (!query) return base;
  const redacted = query
    .split('&')
    .map((pair) => {
      const eq = pair.indexOf('=');
      if (eq < 0) return pair;
      const name = decodeSafe(pair.slice(0, eq));
      return SENSITIVE_PARAM_NAME.test(name) ? `${pair.slice(0, eq)}=${REDACTED}` : pair;
    })
    .join('&');
  return `${base}?${redacted}`;
}

function decodeSafe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/**
 * Replace known secret values and common `?key=...` / `Bearer ...` patterns inside free text.
 * `secrets` shorter than 6 characters are ignored to avoid shredding ordinary words.
 */
export function redactText(text: string, secrets: readonly string[] = []): string {
  let out = text;
  for (const s of secrets) {
    if (typeof s === 'string' && s.length >= 6) out = out.split(s).join(REDACTED);
  }
  out = out.replace(
    /([?&;](?:key|api[-_]?key|apikey|access[-_]?token|token|auth|signature|sig|secret|password|accountkey|client[-_]?secret|appkey|app[-_]?key)=)[^&\s"'<>]+/gi,
    `$1${REDACTED}`,
  );
  out = out.replace(/(authorization:\s*(?:bearer|basic)\s+)[^\s"']+/gi, `$1${REDACTED}`);
  out = out.replace(/(bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, `$1${REDACTED}`);
  return out;
}

/** Deep-copy `value`, masking properties whose names look sensitive. Cycles are replaced by "[Circular]". */
export function redactObject(value: unknown, secrets: readonly string[] = [], depth = 0, seen = new WeakSet<object>()): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactText(value, secrets);
  if (typeof value !== 'object') return value;
  if (depth > 6) return '[Truncated]';
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  if (value instanceof Error) {
    return { name: value.name, message: redactText(value.message, secrets) };
  }
  if (Array.isArray(value)) return value.map((v) => redactObject(v, secrets, depth + 1, seen));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = SENSITIVE_KEY_IN_OBJECT.test(k) ? REDACTED : redactObject(v, secrets, depth + 1, seen);
  }
  return out;
}
