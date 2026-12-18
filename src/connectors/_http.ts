import type { ConnectorContext } from '../core/connector.ts';
import type { HttpOptions } from '../core/http.ts';
import type { SourceDefinition } from '../core/registry.ts';

/** Standard outbound options for a connector: injected fetch, UA, secret scrubbing, docs link in errors. */
export function providerHttp(ctx: ConnectorContext, def: SourceDefinition, extra: Partial<HttpOptions> = {}): HttpOptions {
  return {
    sourceId: def.id,
    fetch: ctx.fetch,
    userAgent: ctx.userAgent,
    secrets: ctx.secrets,
    sleep: ctx.sleep,
    random: ctx.random,
    docsUrl: def.documentationUrl,
    ...(ctx.limiter ? { limiter: ctx.limiter } : {}),
    ...extra,
  };
}

export function iso(ctx: ConnectorContext): string {
  return new Date(ctx.now()).toISOString();
}
