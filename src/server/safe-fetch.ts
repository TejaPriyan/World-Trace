/**
 * SSRF-safe outbound fetcher for the few places where the SERVER touches a URL that came from a provider
 * (for example, checking that an HLS playlist is reachable). It is never given a user-typed URL.
 *
 * Defences, in order: the URL must pass `checkMediaUrl`; the host name is resolved here and EVERY returned
 * address must be public; the connection is then made to that exact address (so a second, different DNS answer
 * cannot be used to rebind to an internal host) with the original host name kept for SNI, certificate
 * verification and the Host header; redirects are followed manually and each hop is checked again; response
 * size and time are capped.
 */
import type { IncomingHttpHeaders } from 'node:http';
import type { RequestOptions as HttpsRequestOptions } from 'node:https';
import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpRequestNode } from 'node:http';
import { request as httpsRequestNode } from 'node:https';
import { ConnectorError } from '../core/errors.ts';
import { redactUrl } from '../core/redact.ts';
import { checkMediaUrl, isPublicAddress } from '../core/url-safety.ts';

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}
export type Resolver = (hostname: string) => Promise<ResolvedAddress[]>;

export interface TransportRequest {
  url: URL;
  /** The already-validated address to connect to. */
  address: ResolvedAddress;
  method: 'GET' | 'HEAD';
  headers: Record<string, string>;
  timeoutMs: number;
  maxBytes: number;
  signal?: AbortSignal;
}
export interface TransportResponse {
  status: number;
  headers: Record<string, string | undefined>;
  body: Uint8Array;
}
export type Transport = (req: TransportRequest) => Promise<TransportResponse>;

export interface SafeFetchDeps {
  resolve?: Resolver;
  transport?: Transport;
  /** Address policy. Only tests should replace this. */
  isPublic?: (ip: string) => boolean;
}

export interface SafeFetchOptions {
  method?: 'GET' | 'HEAD';
  maxBytes?: number;
  timeoutMs?: number;
  maxRedirects?: number;
  accept?: string;
  userAgent?: string;
  httpsOnly?: boolean;
  allowedPorts?: readonly number[];
  signal?: AbortSignal;
  /** Sent as the Origin header, so a provider answers with the CORS headers a browser on that origin would see. */
  origin?: string;
}

export interface SafeFetchResult {
  /** Final URL with secrets masked. */
  finalUrl: string;
  status: number;
  ok: boolean;
  contentType: string | null;
  headers: Record<string, string | undefined>;
  bytes: number;
  text: string;
  redirects: number;
  address: string;
}

const defaultResolve: Resolver = async (hostname) => {
  const out = await dnsLookup(hostname, { all: true, verbatim: true });
  return out.map((a) => ({ address: a.address, family: a.family === 6 ? 6 : 4 }));
};

function lowerHeaders(h: IncomingHttpHeaders): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(h)) out[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : v;
  return out;
}

/** Connects to the pre-validated address, keeping the original host name for SNI, certificate checks and Host. */
export const nodeTransport: Transport = (req) =>
  new Promise<TransportResponse>((resolve, reject) => {
    const secure = req.url.protocol === 'https:';
    const options: HttpsRequestOptions = {
      host: req.address.address,
      port: req.url.port ? Number(req.url.port) : secure ? 443 : 80,
      method: req.method,
      path: `${req.url.pathname}${req.url.search}`,
      headers: { ...req.headers, host: req.url.host },
      timeout: req.timeoutMs,
    };
    if (secure) options.servername = req.url.hostname;
    if (req.signal) options.signal = req.signal;
    const r = (secure ? httpsRequestNode : httpRequestNode)(options, (res) => {
      const chunks: Uint8Array[] = [];
      let total = 0;
      res.on('data', (c: Uint8Array) => {
        total += c.byteLength;
        if (total > req.maxBytes) {
          res.destroy(new Error('response_too_large'));
          return;
        }
        chunks.push(c);
      });
      res.on('end', () => {
        const body = new Uint8Array(total);
        let offset = 0;
        for (const c of chunks) {
          body.set(c, offset);
          offset += c.byteLength;
        }
        resolve({ status: res.statusCode ?? 0, headers: lowerHeaders(res.headers), body });
      });
      res.on('error', reject);
    });
    r.on('timeout', () => r.destroy(new Error('request_timeout')));
    r.on('error', reject);
    r.end();
  });

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

export function createSafeFetcher(deps: SafeFetchDeps = {}): (url: string, opts?: SafeFetchOptions) => Promise<SafeFetchResult> {
  const resolve = deps.resolve ?? defaultResolve;
  const transport = deps.transport ?? nodeTransport;
  const isPublic = deps.isPublic ?? isPublicAddress;

  return async function safeFetch(rawUrl, opts = {}) {
    const method = opts.method ?? 'GET';
    const maxBytes = opts.maxBytes ?? 512 * 1024;
    const timeoutMs = opts.timeoutMs ?? 8000;
    const maxRedirects = opts.maxRedirects ?? 3;
    const headers: Record<string, string> = {
      'user-agent': opts.userAgent ?? 'WORLDTRACE/0.1 (stream check)',
      accept: opts.accept ?? '*/*',
      'accept-encoding': 'identity',
    };
    if (opts.origin) headers['origin'] = opts.origin;

    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), timeoutMs);
    const signal = opts.signal ? AbortSignal.any([opts.signal, deadline.signal]) : deadline.signal;
    try {
      let current = rawUrl;
      for (let hop = 0; hop <= maxRedirects; hop++) {
        const checked = checkMediaUrl(current, {
          ...(opts.httpsOnly !== undefined ? { httpsOnly: opts.httpsOnly } : {}),
          ...(opts.allowedPorts ? { allowedPorts: opts.allowedPorts } : {}),
        });
        if (!checked.ok) {
          throw new ConnectorError('invalid_request', `URL rejected by the safety check (${checked.reason}).`);
        }
        const host = checked.url.hostname;

        let addrs: ResolvedAddress[];
        try {
          addrs = await resolve(host);
        } catch {
          throw new ConnectorError('unavailable', `DNS lookup failed for ${host}.`);
        }
        const first = addrs[0];
        if (!first) throw new ConnectorError('unavailable', `${host} did not resolve to any address.`);
        if (addrs.some((a) => !isPublic(a.address))) {
          throw new ConnectorError('invalid_request', `URL rejected: ${host} resolves to a non-public address.`);
        }

        let res: TransportResponse;
        try {
          res = await transport({ url: checked.url, address: first, method, headers, timeoutMs, maxBytes, signal });
        } catch (e) {
          if (e instanceof ConnectorError) throw e;
          const msg = e instanceof Error ? e.message : '';
          if (msg === 'response_too_large') throw new ConnectorError('bad_response', `Response too large (limit ${maxBytes} bytes).`);
          if (opts.signal?.aborted) throw new ConnectorError('unavailable', 'Request cancelled.');
          if (msg === 'request_timeout' || deadline.signal.aborted) {
            throw new ConnectorError('timeout', `Timed out after ${timeoutMs} ms contacting ${host}.`);
          }
          const code = (e as { code?: unknown } | null)?.code;
          throw new ConnectorError('unavailable', `Network error contacting ${host}${typeof code === 'string' ? ` (${code})` : ''}.`);
        }

        if (REDIRECTS.has(res.status)) {
          const location = res.headers['location'];
          if (!location) throw new ConnectorError('bad_response', `${host} sent a redirect without a Location header.`);
          try {
            current = new URL(location, checked.url).toString();
          } catch {
            throw new ConnectorError('bad_response', `${host} sent an invalid redirect target.`);
          }
          continue;
        }

        return {
          finalUrl: redactUrl(checked.url),
          status: res.status,
          ok: res.status >= 200 && res.status < 300,
          contentType: res.headers['content-type'] ?? null,
          headers: res.headers,
          bytes: res.body.byteLength,
          text: method === 'HEAD' ? '' : new TextDecoder('utf-8').decode(res.body),
          redirects: hop,
          address: first.address,
        };
      }
      throw new ConnectorError('bad_response', `Too many redirects (limit ${maxRedirects}).`);
    } finally {
      clearTimeout(timer);
    }
  };
}
