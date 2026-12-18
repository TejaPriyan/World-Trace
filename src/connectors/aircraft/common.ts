import type { AircraftMeta } from '../../core/meta.ts';
import type { SourceDefinition } from '../../core/registry.ts';
import type { TrustBasis, WtRecord } from '../../core/types.ts';
import { pointOrNull } from '../../core/geo.ts';
import { makeRecord } from '../../core/record.ts';
import { truncate } from '../../core/guards.ts';

/**
 * A position that the aircraft broadcast itself (ADS-B, FLARM) is "directly observed". Positions that a network
 * computed (multilateration), re-broadcast (TIS-B, ADS-R) or took from radar are the provider's report.
 */
export function trustForPositionSource(source: AircraftMeta['positionSource']): TrustBasis {
  return source === 'ADS-B' || source === 'FLARM' ? 'directly_observed' : 'provider_reported';
}

export interface AircraftRecordInput {
  meta: AircraftMeta;
  lon: unknown;
  lat: unknown;
  observedAt: string | null;
  transformations: string[];
  original?: Record<string, unknown>;
}

/** Returns null when the aircraft has no usable position (and nothing is invented to replace it). */
export function buildAircraftRecord(def: SourceDefinition, fetchedAt: string, input: AircraftRecordInput): WtRecord<AircraftMeta> | null {
  const geometry = pointOrNull(input.lon, input.lat);
  if (!geometry) return null;
  const m = input.meta;
  const trust = trustForPositionSource(m.positionSource);
  const notes = [...input.transformations];
  if (trust === 'provider_reported' && m.positionSource === 'MLAT') {
    notes.push('The position was computed by multilateration from several receivers; the aircraft did not broadcast it.');
  }
  return makeRecord<AircraftMeta>(def, fetchedAt, {
    nativeId: m.icao24,
    title: truncate(m.callsign ?? m.registration ?? m.icao24.toUpperCase(), 40),
    summary: [m.aircraftType, m.callsign && m.registration ? m.registration : null, m.registrationCountry].filter((x): x is string => Boolean(x)).join(' · ') || null,
    geometry,
    locationBasis: 'exact',
    observedAt: input.observedAt,
    trust,
    meta: m,
    ...(input.original ? { original: input.original } : {}),
    transformations: notes,
  });
}
