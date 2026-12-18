import type { Connector } from '../../core/connector.ts';
import type { CameraMeta } from '../../core/meta.ts';
import type { SourceDefinition } from '../../core/registry.ts';
import type { WtRecord } from '../../core/types.ts';
import { ConnectorError } from '../../core/errors.ts';
import { fmtAge } from '../../core/freshness.ts';
import { bool, httpUrlOrNull, isRecord, num, pickFields, str } from '../../core/guards.ts';
import { httpRequest } from '../../core/http.ts';
import { SkipCounter } from '../../core/record.ts';
import { iso, providerHttp } from '../_http.ts';
import { buildCameraRecord, mediaKindFromUrl, reported } from './common.ts';

export const CALTRANS_DEF: SourceDefinition = {
  id: 'caltrans-cctv',
  name: 'Caltrans CCTV (CWWP2)',
  category: 'camera',
  baseUrl: 'https://cwwp2.dot.ca.gov/data/',
  documentationUrl: 'https://cwwp2.dot.ca.gov/documentation/cctv/cctv.htm',
  authType: 'none',
  requiredEnvVars: [],
  dataMode: 'near_realtime',
  coverage: 'California state highways, in 12 Caltrans districts. Which fields a district reports varies.',
  expectedUpdateInterval: 'Per camera: imageData.static.currentImageUpdateFrequency, in minutes',
  licence: 'Caltrans CWWP conditions of use (no charge)',
  attribution: 'Cameras: California Department of Transportation (Caltrans)',
  commercialUse: 'unknown',
  commercialNote: 'The page says there is no charge and refers to "Conditions Of Use", whose text was not read.',
  enabled: true,
  trust: 'directly_observed',
  freshness: { basis: 'observed', policy: { liveWithinSec: 15 * 60, staleAfterSec: 2 * 3600, expireAfterSec: 24 * 3600 } },
  ttlSec: 300,
  staleIfErrorSec: 1800,
  minIntervalMs: 5000,
  verification: {
    level: 'docs-read',
    checkedOn: '2026-10-31',
    detail:
      'The CWWP2 CCTV field reference was read: data.cctv.index, location.* (latitude, longitude, direction, route, locationName ...), inService ("true", "false" or "Not Reported"), imageData.streamingVideoURL and imageData.static.currentImageURL / currentImageUpdateFrequency (minutes), with "Not Reported" for unavailable values. The page lists per-district CSV/TXT/XML files (e.g. /data/d1/cctv/cctvStatusD01.csv) but did not name the JSON files, so the .json URL pattern is extended by analogy and is unconfirmed. The stream format is not stated; only an .m3u8 URL is treated as HLS. Field report (second-hand, 2026-11-23, from the operator who ran this project on Windows with `npm run probe`; not repeated in the build environment): the twelve district .json files were reported to work, returning 3,615 cameras in all, so the inferred file names are consistent with that report; but reading them took about 36 s when every file arrived and about 64 s when some timed out (the earlier version of this connector read them four at a time and made the whole cameras layer wait). The files are large (they are read two at a time now) and Caltrans is the slowest camera source seen. On 2026-12-03 the probe is reported to have returned 3,614 cameras in 35.3 s: the files are read no faster than before, and what the second round changed is that the cameras layer no longer waits for them (it answers after LAYER_SOFT_DEADLINE_SEC and shows Caltrans as still loading), which was checked with a held-back stand-in source and, on 2026-12-05, once against the real provider by the operator: a cold /api/cameras call returned in 6.6 s with HTTP 200 and Caltrans reported as still loading (seen with curl, not in a browser).',
  },
  notes: [
    'A camera with a streaming URL that is HLS is live video; otherwise its current image is a snapshot. The record timestamp in the feed is in Pacific time without an offset and is not used as an image time.',
    'Caltrans states that camera video and still images are neither retained nor archived.',
    'The twelve district files are read two at a time through the shared "bulk" lane of the outbound request limiter. If the first two requests both time out and nothing has arrived, the rest are not tried. A district that fails keeps its cameras from the last good read (up to 30 minutes) and the notes say so. The cameras layer does not wait for this source: after LAYER_SOFT_DEADLINE_SEC (6 s by default) it answers with the other providers\' cameras and marks Caltrans as still loading, and the Caltrans cameras appear when the files have arrived.',
  ],
};

const DISTRICTS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] as const;
/**
 * District files are read by this many workers at a time. Two, not twelve and not four: the files are large downloads
 * that share a small lane with the other big downloads (airports, Digitraffic), and two workers always leave a place in
 * that lane for them. Each worker reuses its connection for its next file.
 */
export const CALTRANS_WORKERS = 2;
/**
 * When this many files in a row time out and none has arrived, Caltrans is treated as unreachable and the rest are not
 * tried: asking the other ten files would only keep the shared lane busy for another minute with the same result.
 */
export const CALTRANS_GIVE_UP_AFTER = 2;

export function caltransUrl(district: number): string {
  return `${CALTRANS_DEF.baseUrl}d${district}/cctv/cctvStatusD${String(district).padStart(2, '0')}.json`;
}

export function normalizeCaltransDistrict(json: unknown, district: number, fetchedAt: string, skips: SkipCounter): WtRecord<CameraMeta>[] {
  const data = isRecord(json) ? json.data : null;
  const rows = Array.isArray(data) ? data : isRecord(data) ? [data] : null;
  if (!rows) {
    throw new ConnectorError('bad_response', `Caltrans district ${district} did not return a "data" wrapper.`, { sourceId: CALTRANS_DEF.id });
  }
  const out: WtRecord<CameraMeta>[] = [];
  for (const row of rows) {
    const c = isRecord(row) ? (isRecord(row.cctv) ? row.cctv : row) : null;
    if (!c || !isRecord(c.location)) {
      skips.add('malformed camera');
      continue;
    }
    const index = str(c.index);
    if (!index) {
      skips.add('missing index');
      continue;
    }
    const loc = c.location;
    const img = isRecord(c.imageData) ? c.imageData : {};
    const stat = isRecord(img.static) ? img.static : {};
    const video = httpUrlOrNull(reported(img.streamingVideoURL));
    const kind = video ? mediaKindFromUrl(video) : null;
    const inService = bool(reported(c.inService));
    const freqMin = num(reported(stat.currentImageUpdateFrequency));
    const route = [reported(loc.route), reported(loc.routeSuffix)].filter((x): x is string => x !== null).join('');
    const name = reported(loc.locationName);
    const rec = buildCameraRecord(
      CALTRANS_DEF,
      fetchedAt,
      {
        nativeId: `D${district}-${index}`,
        title: name ?? reported(img.imageDescription),
        lon: num(loc.longitude),
        lat: num(loc.latitude),
        media: {
          imageUrl: httpUrlOrNull(reported(stat.currentImageURL)),
          hlsUrl: kind === 'hls' ? video : null,
          dashUrl: kind === 'dash' ? video : null,
          videoFileUrl: kind === 'video_file' ? video : null,
          viewerUrl: kind === 'other' ? video : null,
          offline: inService === false,
        },
        provider: 'Caltrans CWWP2',
        operator: `Caltrans District ${district}`,
        road: route || null,
        direction: reported(loc.direction),
        locationName: name,
        country: 'US',
        region: 'California',
        inService,
        snapshotRefreshSec: freqMin !== null && freqMin > 0 ? Math.round(freqMin * 60) : null,
        playbackNotes: [
          ...(kind === 'hls' ? ['Video is an HLS stream from Caltrans. Whether it is playing right now is only known once a player loads it.'] : []),
          ...(kind === 'other' ? ['The streaming URL is not an HLS or DASH URL, so it is offered only as a link to the provider.'] : []),
          'Image times are not provided by the feed (only the refresh interval).',
        ],
        original: {
          ...pickFields(c, ['index', 'inService']),
          location: pickFields(loc, ['district', 'county', 'nearbyPlace', 'route', 'direction', 'postmile']),
          imageDescription: reported(img.imageDescription),
        },
      },
      skips,
    );
    if (rec) out.push(rec);
  }
  return out;
}

/** A district as it was last read successfully, kept so that one failing file does not make its cameras vanish. */
interface GoodCopy {
  readAt: number;
  records: WtRecord<CameraMeta>[];
}

export function createCaltransConnector(): Connector {
  const lastGood = new Map<number, GoodCopy>();
  return {
    def: CALTRANS_DEF,
    bboxMode: 'none',
    async fetch(ctx) {
      // The files are big downloads: they use the limiter's bulk lane and are read two at a time.
      const opts = providerHttp(ctx, CALTRANS_DEF, { maxBytes: 10 * 1024 * 1024, timeoutMs: 20_000, lane: 'bulk' });
      const bodies: { district: number; json: unknown }[] = [];
      const failures: { district: number; error: unknown; message: string }[] = [];
      const waiting: number[] = [...DISTRICTS];
      const notTried: number[] = [];
      let timeoutsInARow = 0;
      let arrived = 0;

      const worker = async (): Promise<void> => {
        for (;;) {
          const district = waiting.shift();
          if (district === undefined) return;
          try {
            const res = await httpRequest(caltransUrl(district), opts);
            bodies.push({ district, json: res.json() as unknown });
            arrived++;
            timeoutsInARow = 0;
          } catch (error) {
            failures.push({ district, error, message: error instanceof Error ? error.message.slice(0, 100) : 'request failed' });
            timeoutsInARow = error instanceof ConnectorError && error.kind === 'timeout' ? timeoutsInARow + 1 : 0;
            if (arrived === 0 && timeoutsInARow >= CALTRANS_GIVE_UP_AFTER) notTried.push(...waiting.splice(0));
          }
        }
      };
      await Promise.all(Array.from({ length: CALTRANS_WORKERS }, worker));

      const first = failures[0];
      if (bodies.length === 0 && first) throw first.error;

      const fetchedAt = iso(ctx);
      const skips = new SkipCounter();
      const records: WtRecord<CameraMeta>[] = [];
      for (const b of bodies) {
        try {
          const read = normalizeCaltransDistrict(b.json, b.district, fetchedAt, skips);
          records.push(...read);
          lastGood.set(b.district, { readAt: ctx.now(), records: read });
        } catch (error) {
          failures.push({ district: b.district, error, message: error instanceof Error ? error.message.slice(0, 100) : 'unreadable response' });
        }
      }

      // A district that could not be read this time keeps its cameras from the last good read, for as long as the
      // source's own stale window allows. Records keep the fetchedAt of the read they came from, so nothing looks newer.
      const reused: string[] = [];
      for (const d of [...failures.map((f) => f.district), ...notTried].sort((a, b) => a - b)) {
        const copy = lastGood.get(d);
        if (!copy || ctx.now() - copy.readAt > CALTRANS_DEF.staleIfErrorSec * 1000) continue;
        records.push(...copy.records);
        reused.push(`${d} (${fmtAge(ctx.now() - copy.readAt)} ago)`);
      }

      const notes: string[] = [];
      if (failures.length > 0) {
        const list = failures.sort((a, b) => a.district - b.district).map((f) => `${f.district} (${f.message})`).join('; ');
        notes.push(`${failures.length} of ${DISTRICTS.length} districts returned no data: ${list}.`);
      }
      if (notTried.length > 0) {
        notes.push(`${notTried.length} more ${notTried.length === 1 ? 'district was' : 'districts were'} not tried (${notTried.sort((a, b) => a - b).join(', ')}) because the first requests to Caltrans timed out.`);
      }
      if (reused.length > 0) notes.push(`Cameras of district${reused.length === 1 ? '' : 's'} ${reused.join(', ')} are shown from the last successful read, because they could not be read this time.`);
      const skipNote = skips.summary();
      if (skipNote) notes.push(skipNote);
      return { records, skipped: skips.total, notes };
    },
  };
}
