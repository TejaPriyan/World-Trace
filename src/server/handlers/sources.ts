/**
 * GET /api/sources: every source WORLDTRACE can read (with what it has actually done in this process), every layer
 * and the sources behind it, and the sources that are documented but deliberately not read. Only environment
 * variable NAMES appear here, never values.
 */
import type { DocumentedSource } from '../../core/documented-sources.ts';
import type { SourceDescriptor, VerificationInfo } from '../../core/registry.ts';
import type { DataCategory } from '../../core/types.ts';
import type { AppContext } from '../app.ts';
import type { Handler } from '../http-util.ts';
import { DOCUMENTED_SOURCES } from '../../core/documented-sources.ts';
import { buildItemEnvelope, envelopeResponse } from '../../core/envelope.ts';
import { describeSource } from '../../core/registry.ts';
import { DATA_CATEGORIES } from '../../core/types.ts';
import { badRequest, guard } from '../http-util.ts';
import { candidatesFor } from '../layers.ts';
import { LAYERS } from '../layer-specs.ts';

export interface LayerInfo {
  name: string;
  categories: readonly DataCategory[];
  sources: string[];
  requiresMapArea: boolean;
  defaultLimit: number;
  maxLimit: number;
  pushEverySec: number;
}

export interface SourcesData {
  sources: SourceDescriptor[];
  layers: LayerInfo[];
  documented: readonly DocumentedSource[];
  /** How many sources sit at each evidence level. "live-probed" stays 0 until `npm run probe` has run on a networked machine. */
  verification: Record<VerificationInfo['level'], number>;
}

export function describeAll(app: AppContext): SourceDescriptor[] {
  return app.rt.registry.list().map((c) => describeSource(c.def, app.rt.env, app.rt.health.get(c.def.id), app.rt.isEnabled(c.def)));
}

export const sourcesHandler: Handler = async (req, app) => {
  const limited = guard(req, app);
  if (limited) return limited;
  const sp = new URL(req.url).searchParams;
  const category = sp.get('category');
  if (category !== null && category !== '' && !(DATA_CATEGORIES as readonly string[]).includes(category)) {
    return badRequest(app, `category must be one of: ${DATA_CATEGORIES.join(', ')}.`);
  }

  const all = describeAll(app);
  const sources = category ? all.filter((s) => s.category === category) : all;
  const verification: SourcesData['verification'] = { 'live-probed': 0, 'docs-read': 0, 'sample-seen': 0, 'search-only': 0, unverified: 0 };
  for (const s of all) verification[s.verification.level]++;

  const layers: LayerInfo[] = Object.values(LAYERS).map((spec) => ({
    name: spec.name,
    categories: spec.categories,
    sources: candidatesFor(app, spec).map((c) => c.def.id),
    requiresMapArea: spec.requireBbox === true,
    defaultLimit: spec.defaultLimit,
    maxLimit: spec.maxLimit,
    pushEverySec: spec.pushEverySec,
  }));
  const documented = category ? DOCUMENTED_SOURCES.filter((d) => d.category === category) : DOCUMENTED_SOURCES;

  const data: SourcesData = { sources, layers, documented, verification };
  const env = buildItemEnvelope({ data, nowMs: app.rt.now(), query: category ? { category } : {} });
  env.meta.count = sources.length;
  return envelopeResponse(env);
};
