import type { ConnectorErrorKind } from './errors.ts';
import { ConnectorError } from './errors.ts';
import type { Lane, Limiter } from './limiter.ts';
import { QueueWaitError } from './limiter.ts';
import { redactText, redactUrl } from './redact.ts';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export const DEFAULT_USER_AGENT =
  'WORLDTRACE/0.1 (open-source geospatial atlas; set WORLDTRACE_USER_AGENT to include your contact URL)';

export interface HttpOptions {
  sourceId?: string;
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
  /** Per-attempt timeout. Default 10 s. The timeout also covers reading the body. */
  timeoutMs?: number;
  /**
   * Extra attempts after the first (GET only). Default 1. Only quick failures are retried: a network error and a 5xx.
   * A timeout is not retried: the time is already spent, and the next refresh is the retry.
   */
  retries?: number;
  retryBaseMs?: number;
  /** Hard cap on the response body. Default 5 MiB. */
  maxBytes?: number;
  /** A 429 with Retry-After at or below this is waited out once; longer waits surface as rate_limited. Default 5. */
  maxRetryAfterSec?: number;
  /** What to report as the wait when a 429 carries no Retry-After at all, in seconds. Without it such a 429 has no wait of its own. */
  defaultRetryAfterSec?: number;
  /**
   * The server-wide cap on requests open at once. A request waits for its turn BEFORE its timeout starts, so time spent in
   * line is never mistaken for the provider being slow.
   */
  limiter?: Limiter;
  /** "bulk" for a large download, so it uses the small separate allowance instead of crowding out the ordinary calls. */
  lane?: Lane;
  /** True when credentials were attached; changes how 401/403 are reported. */
  authenticated?: boolean;
  /** Secret values to scrub from any message. */
  secrets?: readonly string[];
  signal?: AbortSignal;
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  docsUrl?: string;
  accept?: string;
  userAgent?: string;
  /**
   * Lets a connector recognise provider-specific error bodies, e.g. a 403 that actually means "daily quota
   * exceeded". Receives the status and up to 8 KB of the body; return null to fall back to the default rules.
   */
  classifyError?: (status: number, body: string) => { kind: ConnectorErrorKind; message?: string; retryAfterSec?: number } | null;
}

export interface HttpResult {
  /** The request URL with secrets masked. */
  url: string;
  status: number;
  headers: Headers;
  contentType: string | null;
  bytes: number;
  durationMs: number;
  fetchedAt: string;
  attempts: number;
  text: string;
  json<T = unknown>(): T;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export function parseRetryAfter(value: string | null, nowMs: number): number | undefined {
  if (!value) return undefined;
  const t = value.trim();
  if (/^\d+(\.\d+)?$/.test(t)) return Math.max(0, Math.ceil(Number(t)));
  const d = Date.parse(t);
  if (Number.isFinite(d)) return Math.max(0, Math.ceil((d - nowMs) / 1000));
  return undefined;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return 'provider';
  }
}

function errorCode(e: unknown): string | undefined {
  const anyE = e as { code?: unknown; cause?: { code?: unknown } } | null;
  const c = anyE?.cause?.code ?? anyE?.code;
  return typeof c === 'string' ? c : undefined;
}

async function readCapped(res: Response, maxBytes: number): Promise<{ text: string; bytes: number }> {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    try {
      await res.body?.cancel();
    } catch {
      /* ignore */
    }
    throw new ConnectorError('bad_response', `Response too large (${declared} bytes; limit ${maxBytes}).`);
  }
  if (!res.body) {
    const t = await res.text();
    const bytes = new TextEncoder().encode(t).byteLength;
    if (bytes > maxBytes) throw new ConnectorError('bad_response', `Response too large (limit ${maxBytes} bytes).`);
    return { text: t, bytes };
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      try {
        await reader.cancel();
      } catch {
        /* ignore */
      }
      throw new ConnectorError('bad_response', `Response too large (limit ${maxBytes} bytes).`);
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    all.set(c, offset);
    offset += c.byteLength;
  }
  return { text: new TextDecoder('utf-8').decode(all), bytes: total };
}

/** Read at most `maxBytes` of a body (used only to recognise provider error documents), then cancel the rest. */
async function readHead(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return (await res.text()).slice(0, maxBytes);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
      if (total >= maxBytes) break;
    }
  } catch {
    /* a broken error body is not worth failing over */
  } finally {
    try {
      await reader.cancel();
    } catch {
      /* ignore */
    }
  }
  const all = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    all.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder('utf-8').decode(all).slice(0, maxBytes);
}

/**
 * Hardened outbound GET/POST for provider APIs: timeout, body-size cap, bounded retries with full-jitter
 * exponential backoff, Retry-After handling, status classification and secret redaction.
 * Throws ConnectorError only; messages never contain secrets or raw upstream bodies.
 */
export async function httpRequest(url: string, opts: HttpOptions = {}): Promise<HttpResult> {
  const doFetch: FetchLike = opts.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const sleep = opts.sleep ?? defaultSleep;
  const random = opts.random ?? Math.random;
  const method = opts.method ?? 'GET';
  const maxAttempts = method === 'GET' ? 1 + Math.max(0, opts.retries ?? 1) : 1;
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const maxBytes = opts.maxBytes ?? 5 * 1024 * 1024;
  const secrets = opts.secrets ?? [];
  // Query parameters are masked by name; a key placed in the URL path (NASA FIRMS) is masked by value.
  const safeUrl = redactText(redactUrl(url), secrets);
  const host = hostOf(url);
  const errInit = { sourceId: opts.sourceId, docsUrl: opts.docsUrl };

  const headers: Record<string, string> = {
    'user-agent': opts.userAgent ?? DEFAULT_USER_AGENT,
    accept: opts.accept ?? 'application/json, text/plain;q=0.9, */*;q=0.5',
  };
  for (const [k, v] of Object.entries(opts.headers ?? {})) headers[k.toLowerCase()] = v;

  async function once(attempt: number): Promise<HttpResult> {
    // Wait for a place BEFORE the timeout starts: time spent in line is this server being busy, not the provider being slow.
    const release = opts.limiter ? await opts.limiter.acquire(host, { lane: opts.lane, signal: opts.signal }) : null;
    // An explicit timer that is always cleared. It covers reading the body too, and behaves identically in
    // servers, scripts and tests (AbortSignal.timeout() uses an unref'd timer that cannot keep a script alive).
    const timeoutCtl = new AbortController();
    const timer = setTimeout(() => timeoutCtl.abort(), timeoutMs);
    try {
      return await attemptOnce(attempt, timeoutCtl.signal);
    } finally {
      clearTimeout(timer);
      release?.();
    }
  }

  async function attemptOnce(attempt: number, timeoutSignal: AbortSignal): Promise<HttpResult> {
    const started = Date.now();
    const signal = opts.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal;

    let res: Response;
    try {
      res = await doFetch(url, { method, headers, body: opts.body, signal, redirect: 'follow' });
    } catch (e) {
      if (opts.signal?.aborted) throw new ConnectorError('unavailable', 'Request cancelled.', { ...errInit, cause: e });
      if (timeoutSignal.aborted) {
        throw new ConnectorError('timeout', `Timed out after ${timeoutMs} ms contacting ${host}.`, { ...errInit, cause: e });
      }
      const code = errorCode(e);
      if (code === 'UND_ERR_CONNECT_TIMEOUT') {
        // The connection was never made. The time is already spent and a second try rarely differs, so this is a timeout
        // that is not retried, with a hint about what usually causes it.
        throw new ConnectorError('timeout', `Could not open a connection to ${host} in time (UND_ERR_CONNECT_TIMEOUT).`, {
          ...errInit,
          cause: e,
          hint: 'The host did not answer the connection attempt: the provider may be down or blocking this network, or this computer may have no working route to it (a broken IPv6 route is a common cause). See docs/DEPLOYMENT.md, "Slow or timing-out providers".',
        });
      }
      throw new ConnectorError('unavailable', `Network error contacting ${host}${code ? ` (${code})` : ''}.`, {
        ...errInit,
        cause: e,
      });
    }

    const status = res.status;
    if (status === 429) {
      // Most providers use Retry-After; OpenSky reports the wait in X-Rate-Limit-Retry-After-Seconds instead.
      const retryAfterSec =
        parseRetryAfter(res.headers.get('retry-after') ?? res.headers.get('x-rate-limit-retry-after-seconds'), Date.now()) ?? opts.defaultRetryAfterSec;
      try {
        await res.body?.cancel();
      } catch {
        /* ignore */
      }
      throw new ConnectorError('rate_limited', `${host} is rate limiting requests (HTTP 429).`, {
        ...errInit,
        status,
        retryAfterSec,
        hint: 'Wait before retrying; WORLDTRACE backs off automatically.',
      });
    }
    if (!res.ok) {
      let bodyHead = '';
      if (opts.classifyError) {
        bodyHead = await readHead(res, 8192);
      } else {
        try {
          await res.body?.cancel();
        } catch {
          /* ignore */
        }
      }
      const custom = opts.classifyError?.(status, bodyHead) ?? null;
      if (custom) {
        throw new ConnectorError(custom.kind, custom.message ?? `${host} returned HTTP ${status}.`, {
          ...errInit,
          status,
          retryAfterSec: custom.retryAfterSec,
        });
      }
      if (status === 401 || (status === 403 && opts.authenticated)) {
        throw new ConnectorError(
          'auth',
          opts.authenticated
            ? `${host} rejected the configured credentials (HTTP ${status}).`
            : `${host} requires credentials (HTTP ${status}).`,
          { ...errInit, status, hint: 'Check the API key / token in your environment configuration.' },
        );
      }
      if (status === 403) {
        throw new ConnectorError('unavailable', `${host} denied access (HTTP 403).`, { ...errInit, status });
      }
      if (status === 404) throw new ConnectorError('not_found', `${host} returned HTTP 404.`, { ...errInit, status });
      if (status >= 500) throw new ConnectorError('unavailable', `${host} returned HTTP ${status}.`, { ...errInit, status });
      throw new ConnectorError('bad_response', `${host} rejected the request (HTTP ${status}).`, { ...errInit, status });
    }

    let body: { text: string; bytes: number };
    try {
      body = await readCapped(res, maxBytes);
    } catch (e) {
      if (e instanceof ConnectorError) throw new ConnectorError(e.kind, e.message, { ...errInit, status });
      if (opts.signal?.aborted) throw new ConnectorError('unavailable', 'Request cancelled.', { ...errInit, cause: e });
      if (timeoutSignal.aborted) {
        throw new ConnectorError('timeout', `Timed out reading the response from ${host}.`, { ...errInit, cause: e });
      }
      throw new ConnectorError('unavailable', `Connection to ${host} dropped while reading the response.`, {
        ...errInit,
        cause: e,
      });
    }

    const contentType = res.headers.get('content-type');
    const text = body.text;
    return {
      url: safeUrl,
      status,
      headers: res.headers,
      contentType,
      bytes: body.bytes,
      durationMs: Date.now() - started,
      fetchedAt: new Date().toISOString(),
      attempts: attempt,
      text,
      json<T = unknown>(): T {
        try {
          return JSON.parse(text) as T;
        } catch {
          const looksHtml = /html/i.test(contentType ?? '') || /^\s*</.test(text);
          throw new ConnectorError(
            'bad_response',
            looksHtml
              ? `${host} returned an HTML page instead of JSON (possible outage, block page or login wall).`
              : `${host} returned a response that is not valid JSON${contentType ? ` (${contentType.split(';')[0]})` : ''}.`,
            { ...errInit, status },
          );
        }
      },
    };
  }

  let lastError: ConnectorError | undefined;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await once(attempt);
    } catch (e) {
      const err =
        e instanceof ConnectorError
          ? e
          : new ConnectorError('internal', redactText(e instanceof Error ? e.message : 'Unexpected error', secrets), errInit);
      lastError = err;
      if (attempt >= maxAttempts) break;
      if (err instanceof QueueWaitError) break; // the wait for a turn was the failure; another wait in line would not help
      if (err.kind === 'rate_limited') {
        const wait = err.retryAfterSec;
        if (wait !== undefined && wait <= (opts.maxRetryAfterSec ?? 5)) {
          await sleep(wait * 1000 + Math.floor(random() * 250));
          continue;
        }
        break;
      }
      if (err.kind === 'unavailable') {
        if (opts.signal?.aborted) break;
        if (err.status !== undefined && err.status < 500) break; // e.g. HTTP 403: retrying cannot help

        const ceiling = Math.min(8000, (opts.retryBaseMs ?? 400) * 2 ** (attempt - 1));
        await sleep(Math.floor(random() * ceiling));
        continue;
      }
      break;
    }
  }
  throw lastError ?? new ConnectorError('internal', 'Request failed.', errInit);
}

/** GET and parse JSON in one call. */
export async function getJson<T = unknown>(url: string, opts: HttpOptions = {}): Promise<{ data: T; http: HttpResult }> {
  const http = await httpRequest(url, opts);
  return { data: http.json<T>(), http };
}
