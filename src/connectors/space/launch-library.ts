import type { Connector } from '../../core/connector.ts';
import type { LaunchMeta } from '../../core/meta.ts';
import type { SourceDefinition } from '../../core/registry.ts';
import type { WtRecord } from '../../core/types.ts';
import { ConnectorError } from '../../core/errors.ts';
import { toIso } from '../../core/freshness.ts';
import { pointOrNull } from '../../core/geo.ts';
import { asArray, bool, httpUrlOrNull, isRecord, num, pickFields, str, truncate } from '../../core/guards.ts';
import { httpRequest } from '../../core/http.ts';
import { SkipCounter, makeRecord } from '../../core/record.ts';
import { iso, providerHttp } from '../_http.ts';

export const LAUNCH_LIBRARY_URL = 'https://ll.thespacedevs.com/2.3.0/launches/upcoming/?limit=25';

export const LAUNCH_LIBRARY_DEF: SourceDefinition = {
  id: 'launch-library-2',
  name: 'Launch Library 2 (upcoming orbital launches)',
  category: 'launch',
  baseUrl: 'https://ll.thespacedevs.com/2.3.0/launches/upcoming/',
  documentationUrl: 'https://thespacedevs.com/llapi',
  authType: 'none',
  requiredEnvVars: [],
  dataMode: 'periodic',
  coverage: 'Global upcoming orbital rocket launches with pad coordinates and launch windows.',
  expectedUpdateInterval: 'Schedule updates as launch agencies revise NET times and launch readiness.',
  licence: 'Apache-2.0',
  attribution: 'The Space Devs / Launch Library 2 (https://thespacedevs.com)',
  commercialUse: 'yes',
  enabled: true,
  trust: 'provider_reported',
  freshness: { basis: 'feed', policy: { liveWithinSec: 2 * 3600, staleAfterSec: 12 * 3600, expireAfterSec: 48 * 3600 } },
  ttlSec: 900,
  staleIfErrorSec: 6 * 3600,
  minIntervalMs: 300_000,
  verification: {
    level: 'sample-seen',
    checkedOn: '2026-12-18',
    detail:
      'Launch Library 2 v2.3.0 JSON response confirmed from ll.thespacedevs.com/2.3.0/launches/upcoming/: results[] with id, url, name, slug, status, last_updated, net, net_precision, window_start, window_end, probability, weather_concerns, webcast_live, launch_service_provider, rocket.configuration, mission, pad (latitude, longitude, name, country, location). Live probe outcomes are recorded separately by npm run probe.',
  },
  notes: [
    'Keyless Launch Library 2 access is limited to 15 requests per hour; WORLDTRACE caches for 15 minutes with at least 5 minutes between calls and retries disabled.',
    'Positions mark the scheduled launch pad, and NET (No Earlier Than) times are subject to slips or scrubs.',
  ],
};

function nestedObj(v: unknown, key: string): Record<string, unknown> | null {
  if (!isRecord(v)) return null;
  const sub = v[key];
  return isRecord(sub) ? sub : null;
}

export function normalizeLaunchLibrary(
  json: unknown,
  fetchedAt: string,
): { records: WtRecord<LaunchMeta>[]; providerTimestamp: string | null; skips: SkipCounter } {
  if (!isRecord(json) || !Array.isArray(json.results)) {
    throw new ConnectorError('bad_response', 'Launch Library 2 response did not contain a "results" array.', {
      sourceId: LAUNCH_LIBRARY_DEF.id,
    });
  }
  const skips = new SkipCounter();
  const seen = new Set<string>();
  const records: WtRecord<LaunchMeta>[] = [];
  let newestUpdate: string | null = null;

  for (const item of asArray(json.results)) {
    if (!isRecord(item)) {
      skips.add('malformed launch');
      continue;
    }
    const id = str(item.id, 80);
    const name = str(item.name, 240);
    if (!id || !name) {
      skips.add('missing id or name');
      continue;
    }
    if (seen.has(id)) {
      skips.add('duplicate id');
      continue;
    }
    seen.add(id);

    const statusObj = nestedObj(item, 'status');
    const netPrecObj = nestedObj(item, 'net_precision');
    const lspObj = nestedObj(item, 'launch_service_provider');
    const rocketObj = nestedObj(item, 'rocket');
    const rocketCfg = nestedObj(rocketObj, 'configuration');
    const missionObj = nestedObj(item, 'mission');
    const orbitObj = nestedObj(missionObj, 'orbit');
    const padObj = nestedObj(item, 'pad');
    const locObj = nestedObj(padObj, 'location');
    const countryObj = nestedObj(padObj, 'country') ?? nestedObj(locObj, 'country');
    const imageObj = nestedObj(item, 'image');

    const padLat = padObj ? num(padObj.latitude) : null;
    const padLon = padObj ? num(padObj.longitude) : null;
    const geometry = pointOrNull(padLon, padLat);

    const lastUpdated = toIso(item.last_updated);
    if (lastUpdated && (newestUpdate === null || lastUpdated > newestUpdate)) newestUpdate = lastUpdated;

    const net = toIso(item.net);
    const statusName = statusObj ? str(statusObj.name, 80) : null;
    const statusAbbrev = statusObj ? str(statusObj.abbrev, 24) : null;
    const providerName = lspObj ? str(lspObj.name, 160) : null;
    const padName = padObj ? str(padObj.name, 160) : null;
    const locationName = locObj ? str(locObj.name, 160) : null;

    const meta: LaunchMeta = {
      launchId: id,
      slug: str(item.slug, 200),
      statusName,
      statusAbbrev,
      statusDescription: statusObj ? str(statusObj.description, 400) : null,
      net,
      netPrecision: netPrecObj ? str(netPrecObj.name, 60) : null,
      windowStart: toIso(item.window_start),
      windowEnd: toIso(item.window_end),
      providerName,
      providerType: nestedObj(lspObj, 'type') ? str(nestedObj(lspObj, 'type')?.name, 60) : null,
      rocketName: rocketCfg ? str(rocketCfg.name, 160) : null,
      missionName: missionObj ? str(missionObj.name, 160) : null,
      missionType: missionObj ? str(missionObj.type, 80) : null,
      orbitName: orbitObj ? str(orbitObj.name, 120) : null,
      padName,
      locationName,
      countryCode: countryObj ? str(countryObj.alpha_2_code, 8) : null,
      probability: num(item.probability),
      weatherConcerns: str(item.weather_concerns, 300),
      webcastLive: bool(item.webcast_live),
      imageUrl: imageObj ? httpUrlOrNull(imageObj.image_url) : null,
    };

    const missionDesc = missionObj ? str(missionObj.description, 800) : null;
    const summary = missionDesc
      ? truncate(missionDesc, 400)
      : [statusName, providerName, locationName].filter(Boolean).join(' · ') || null;

    records.push(
      makeRecord<LaunchMeta>(LAUNCH_LIBRARY_DEF, fetchedAt, {
        nativeId: id,
        title: name,
        summary,
        geometry,
        locationBasis: geometry ? 'reported' : 'none',
        observedAt: null,
        publishedAt: lastUpdated,
        sourceUrl: httpUrlOrNull(item.url),
        meta,
        original: pickFields(item, ['id', 'name', 'slug', 'net', 'window_start', 'window_end', 'last_updated', 'probability', 'webcast_live']),
        transformations: [
          geometry
            ? 'Position marks the scheduled launch pad reported by Launch Library 2.'
            : 'No pad coordinates were reported for this launch, so it is listed without a map marker.',
        ],
      }),
    );
  }
  return { records, providerTimestamp: newestUpdate, skips };
}

export function createLaunchLibraryConnector(): Connector {
  return {
    def: LAUNCH_LIBRARY_DEF,
    bboxMode: 'none',
    async fetch(ctx, q) {
      const res = await httpRequest(
        LAUNCH_LIBRARY_URL,
        providerHttp(ctx, LAUNCH_LIBRARY_DEF, {
          timeoutMs: 15_000,
          retries: 0,
          maxBytes: 4 * 1024 * 1024,
          ...(q.signal ? { signal: q.signal } : {}),
        }),
      );
      const { records, providerTimestamp, skips } = normalizeLaunchLibrary(res.json(), iso(ctx));
      const note = skips.summary();
      return { records, providerTimestamp, skipped: skips.total, notes: note ? [note] : [] };
    },
  };
}
