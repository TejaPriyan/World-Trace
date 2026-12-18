import type { Connector } from '../../core/connector.ts';
import type { SatelliteMeta } from '../../core/meta.ts';
import type { SourceDefinition } from '../../core/registry.ts';
import type { WtRecord } from '../../core/types.ts';
import { ConnectorError } from '../../core/errors.ts';
import { toIso } from '../../core/freshness.ts';
import { pointOrNull } from '../../core/geo.ts';
import { isRecord, num, pickFields, str } from '../../core/guards.ts';
import { httpRequest } from '../../core/http.ts';
import { SkipCounter, makeRecord } from '../../core/record.ts';
import { providerHttp } from '../_http.ts';
import { propagateOmm } from './orbit.ts';

export const CELESTRAK_STATIONS_URL = 'https://celestrak.org/NORAD/elements/gp.php?GROUP=stations&FORMAT=json';

export const CELESTRAK_DEF: SourceDefinition = {
  id: 'celestrak',
  name: 'CelesTrak GP (space stations, calculated)',
  category: 'satellite',
  baseUrl: 'https://celestrak.org/NORAD/elements/gp.php',
  documentationUrl: 'https://celestrak.org/NORAD/documentation/gp-data-formats.php',
  authType: 'none',
  requiredEnvVars: [],
  dataMode: 'calculated',
  coverage: 'Active crewed and modular space stations tracked in the CelesTrak GP stations group (worldwide orbits).',
  expectedUpdateInterval: 'CelesTrak GP element sets update roughly every 2 hours; WORLDTRACE caches for 1 hour.',
  licence: 'Public domain (US Space Force 18 SDS GP data curated by CelesTrak, 501(c)(3))',
  attribution: 'Orbital elements: CelesTrak (https://celestrak.org)',
  commercialUse: 'yes',
  enabled: true,
  trust: 'calculated',
  freshness: { basis: 'feed', policy: { liveWithinSec: 6 * 3600, staleAfterSec: 24 * 3600, expireAfterSec: 72 * 3600 } },
  ttlSec: 3600,
  staleIfErrorSec: 6 * 3600,
  minIntervalMs: 600_000,
  verification: {
    level: 'sample-seen',
    checkedOn: '2026-12-18',
    detail:
      'OMM JSON array schema confirmed from celestrak.org/NORAD/elements/gp.php?GROUP=stations&FORMAT=json: OBJECT_NAME, OBJECT_ID, EPOCH, MEAN_MOTION, ECCENTRICITY, INCLINATION, RA_OF_ASC_NODE, ARG_OF_PERICENTER, MEAN_ANOMALY, NORAD_CAT_ID, MEAN_MOTION_DOT. Live probe outcomes are recorded separately by npm run probe.',
  },
  notes: [
    'Subsatellite positions are CALCULATED by WORLDTRACE using Keplerian propagation with J2 secular perturbations from CelesTrak OMM elements, not measured by a live tracking sensor.',
    'Respects CelesTrak GP rate policy: cached for 1 hour with at least 10 minutes between upstream calls and retries disabled.',
    'All records carry trust: "calculated" and locationBasis: "calculated".',
  ],
};

const ORIGINAL_KEYS = [
  'OBJECT_NAME',
  'OBJECT_ID',
  'EPOCH',
  'MEAN_MOTION',
  'ECCENTRICITY',
  'INCLINATION',
  'RA_OF_ASC_NODE',
  'ARG_OF_PERICENTER',
  'MEAN_ANOMALY',
  'NORAD_CAT_ID',
  'REV_AT_EPOCH',
  'MEAN_MOTION_DOT',
] as const;

export function normalizeCelesTrak(
  json: unknown,
  nowMs: number,
): { records: WtRecord<SatelliteMeta>[]; providerTimestamp: string | null; skips: SkipCounter } {
  if (!Array.isArray(json)) {
    throw new ConnectorError('bad_response', 'CelesTrak GP response did not contain a JSON array of elements.', {
      sourceId: CELESTRAK_DEF.id,
    });
  }
  const fetchedAt = new Date(nowMs).toISOString();
  const skips = new SkipCounter();
  const seen = new Set<number>();
  const records: WtRecord<SatelliteMeta>[] = [];
  let newestEpoch: string | null = null;

  for (const item of json as unknown[]) {
    if (!isRecord(item)) {
      skips.add('malformed element set');
      continue;
    }
    const norad = num(item.NORAD_CAT_ID);
    const name = str(item.OBJECT_NAME, 120);
    const epochIso = toIso(item.EPOCH, { assumeUtc: true });
    const meanMotion = num(item.MEAN_MOTION);
    const ecc = num(item.ECCENTRICITY);
    const inc = num(item.INCLINATION);
    const raan = num(item.RA_OF_ASC_NODE);
    const argp = num(item.ARG_OF_PERICENTER);
    const meanAnom = num(item.MEAN_ANOMALY);
    if (
      norad === null ||
      !name ||
      !epochIso ||
      meanMotion === null ||
      ecc === null ||
      inc === null ||
      raan === null ||
      argp === null ||
      meanAnom === null
    ) {
      skips.add('missing orbital elements');
      continue;
    }
    const noradId = Math.round(norad);
    if (seen.has(noradId)) {
      skips.add('duplicate norad id');
      continue;
    }
    seen.add(noradId);
    if (newestEpoch === null || epochIso > newestEpoch) newestEpoch = epochIso;

    const propagated = propagateOmm(
      {
        epochMs: Date.parse(epochIso),
        meanMotionRevPerDay: meanMotion,
        eccentricity: ecc,
        inclinationDeg: inc,
        raanDeg: raan,
        argPericenterDeg: argp,
        meanAnomalyDeg: meanAnom,
        meanMotionDot: num(item.MEAN_MOTION_DOT),
      },
      nowMs,
    );
    if (!propagated) {
      skips.add('unpropagatable orbit');
      continue;
    }
    const geometry = pointOrNull(propagated.lon, propagated.lat, Math.round(propagated.altKm * 1000));
    if (!geometry) {
      skips.add('invalid coordinates');
      continue;
    }

    const meta: SatelliteMeta = {
      noradId,
      objectName: name,
      objectId: str(item.OBJECT_ID, 40),
      altitudeKm: propagated.altKm,
      velocityKmh: propagated.velocityKmh,
      inclinationDeg: Math.round(inc * 100) / 100,
      meanMotionRevPerDay: Math.round(meanMotion * 10_000) / 10_000,
      periodMin: propagated.periodMin,
      eccentricity: ecc,
      visibility: null,
      footprintKm: null,
      elementEpoch: epochIso,
      positionMethod: 'keplerian_omm',
      provider: 'CelesTrak GP',
    };

    records.push(
      makeRecord<SatelliteMeta>(CELESTRAK_DEF, fetchedAt, {
        nativeId: noradId,
        title: name,
        summary: `Calculated position · ${propagated.altKm.toFixed(0)} km alt · ${inc.toFixed(1)}° incl · NORAD ${noradId}`,
        geometry,
        locationBasis: 'calculated',
        trust: 'calculated',
        observedAt: null,
        publishedAt: epochIso,
        sourceUrl: `https://celestrak.org/NORAD/elements/gp.php?CATNR=${noradId}&FORMAT=json`,
        confidence: {
          level: 'medium',
          note: 'Calculated from published CelesTrak OMM elements using Keplerian + J2 propagation; not a live sensor observation.',
        },
        meta,
        original: pickFields(item, ORIGINAL_KEYS),
        transformations: [
          `Subsatellite position [lon, lat, altKm] calculated by WORLDTRACE at ${fetchedAt} from CelesTrak OMM elements (epoch ${epochIso}) using Keplerian propagation with J2 secular perturbations.`,
          'Altitude converted from kilometres to metres for the GeoJSON third coordinate; meta.altitudeKm stores kilometres.',
        ],
      }),
    );
  }
  return { records, providerTimestamp: newestEpoch, skips };
}

export function createCelesTrakConnector(): Connector {
  return {
    def: CELESTRAK_DEF,
    bboxMode: 'none',
    async fetch(ctx, q) {
      const res = await httpRequest(
        CELESTRAK_STATIONS_URL,
        providerHttp(ctx, CELESTRAK_DEF, {
          timeoutMs: 15_000,
          retries: 0,
          maxBytes: 2 * 1024 * 1024,
          ...(q.signal ? { signal: q.signal } : {}),
        }),
      );
      const { records, providerTimestamp, skips } = normalizeCelesTrak(res.json(), ctx.now());
      const note = skips.summary();
      return {
        records,
        providerTimestamp,
        skipped: skips.total,
        notes: [
          ...(note ? [note] : []),
          'Station positions are calculated by WORLDTRACE from CelesTrak OMM elements (not measured directly).',
        ],
      };
    },
  };
}
