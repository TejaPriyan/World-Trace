import type { ListQuery } from '../core/params.ts';
import type { AppContext } from './app.ts';
import { errorResponse } from '../core/envelope.ts';
import { clientKey } from '../core/rate-limit.ts';

export interface RouteContext {
  /** Dynamic path segments, already decoded by the framework adapter. */
  params?: Record<string, string | undefined>;
}

/** A route handler: plain Web Request in, Web Response out. No framework types, so tests call it directly. */
export type Handler = (req: Request, app: AppContext, ctx?: RouteContext) => Promise<Response>;

/** Spend `cost` tokens from the caller's bucket. Returns the 429 response when the bucket is empty. */
export function guard(req: Request, app: AppContext, cost = 1): Response | null {
  const decision = app.limiter.take(clientKey(req.headers, app.trustProxy), cost);
  if (decision.allowed) return null;
  const res = errorResponse('rate_limited', 'Too many requests to WORLDTRACE. Slow down; the limit refills continuously.', app.rt.now(), {
    retryAfterSec: decision.retryAfterSec,
    hint: `Retry in ${decision.retryAfterSec} s.`,
  });
  res.headers.set('retry-after', String(decision.retryAfterSec));
  return res;
}

/** Turn an unexpected exception into a generic 500. The details go to the (redacting) log, never to the client. */
export function safely(handler: Handler): Handler {
  return async (req, app, ctx) => {
    try {
      return await handler(req, app, ctx);
    } catch (e) {
      let path = '';
      try {
        path = new URL(req.url).pathname;
      } catch {
        /* ignore */
      }
      app.rt.log.error('route crashed', { path, error: e instanceof Error ? { name: e.name, message: e.message, stack: e.stack } : String(e) });
      return errorResponse('internal_error', 'WORLDTRACE hit an unexpected error while handling this request.', app.rt.now());
    }
  };
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/**
 * The record id from the route. Record ids look like "source:native-id"; a framework that did not decode the
 * path segment hands over "source%3Anative-id", so that form is decoded once. Null when missing or absurdly long.
 */
export function idParam(ctx: RouteContext | undefined): string | null {
  const raw = ctx?.params?.id;
  if (!raw) return null;
  const id = raw.includes(':') ? raw : safeDecode(raw);
  return id.length > 0 && id.length <= 400 ? id : null;
}

/** A 400 for a bad parameter, in the standard envelope. */
export function badRequest(app: AppContext, message: string, hint?: string): Response {
  return errorResponse('invalid_parameter', message, app.rt.now(), hint ? { hint } : {});
}

/**
 * The origin of the page the browser is showing, used to ask whether a provider's CORS headers would let that page
 * read a stream. It comes from configuration (PUBLIC_ORIGIN), then from the request's Origin or Referer header.
 * Forwarded-host headers are not trusted. Null when nothing says.
 */
export function requestOrigin(req: Request, app: AppContext): string | null {
  for (const candidate of [app.rt.env.get('PUBLIC_ORIGIN'), req.headers.get('origin'), req.headers.get('referer')]) {
    if (!candidate) continue;
    try {
      const u = new URL(candidate);
      if (u.protocol === 'http:' || u.protocol === 'https:') return u.origin;
    } catch {
      /* not a URL ("null", garbage): try the next one */
    }
  }
  return null;
}

/** The validated query as a flat string map, for `meta.query`. */
export function echoQuery(q: ListQuery): Record<string, string> {
  const out: Record<string, string> = { limit: String(q.limit) };
  if (q.bbox) out.bbox = q.bbox.join(',');
  if (q.q) out.q = q.q;
  if (q.category) out.category = q.category;
  if (q.sources) out.sources = q.sources.join(',');
  for (const [k, v] of Object.entries(q.params)) out[k] = v;
  return out;
}

/** The raw query string as a flat map (used when validation failed and there is no parsed query to echo). */
export function echoRaw(sp: URLSearchParams): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of sp.entries()) if (Object.keys(out).length < 30) out[k.slice(0, 40)] = v.slice(0, 200);
  return out;
}
