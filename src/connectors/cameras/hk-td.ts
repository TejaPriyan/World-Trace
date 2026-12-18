import type { Connector } from '../../core/connector.ts';
import type { CameraMeta } from '../../core/meta.ts';
import type { SourceDefinition } from '../../core/registry.ts';
import type { WtRecord } from '../../core/types.ts';
import { ConnectorError } from '../../core/errors.ts';
import { httpUrlOrNull, num } from '../../core/guards.ts';
import { httpRequest } from '../../core/http.ts';
import { SkipCounter } from '../../core/record.ts';
import { iso, providerHttp } from '../_http.ts';
import { xmlBlocks, xmlTagText } from '../_xml.ts';
import { buildCameraRecord } from './common.ts';

export const HK_TD_CAMERAS_URL =
  'https://static.data.gov.hk/td/traffic-snapshot-images/code/Traffic_Camera_Locations_En.xml';

export const HK_TD_CAMERAS_DEF: SourceDefinition = {
  id: 'hk-td-cctv',
  name: 'Hong Kong Transport Dept CCTV (DATA.GOV.HK)',
  category: 'camera',
  baseUrl: HK_TD_CAMERAS_URL,
  documentationUrl: 'https://data.gov.hk/en-data/dataset/hk-td-tis_2-traffic-snapshot-images',
  authType: 'none',
  requiredEnvVars: [],
  dataMode: 'near_realtime',
  coverage: 'Hong Kong road network (Hong Kong Island, Kowloon, New Territories and Lantau).',
  expectedUpdateInterval: 'Traffic snapshot images refresh periodically (about every 2 minutes per DATA.GOV.HK; not stamped in the location XML).',
  licence: 'DATA.GOV.HK Terms and Conditions (free for commercial and non-commercial use with attribution)',
  attribution: 'Hong Kong Transport Department / DATA.GOV.HK',
  commercialUse: 'yes',
  enabled: true,
  trust: 'directly_observed',
  freshness: { basis: 'observed', policy: { liveWithinSec: 15 * 60, staleAfterSec: 2 * 3600, expireAfterSec: 24 * 3600 } },
  ttlSec: 300,
  staleIfErrorSec: 1800,
  minIntervalMs: 5000,
  verification: {
    level: 'sample-seen',
    checkedOn: '2026-12-18',
    detail:
      'XML structure confirmed from Traffic_Camera_Locations_En.xml (<image-list><image> with key, region, district, description, easting, northing, latitude, longitude, url). Live probe outcomes are recorded separately by npm run probe.',
  },
  notes: [
    'All Hong Kong Transport Department feeds are still JPEG snapshots, never live video streams.',
    'The location XML does not carry per-image timestamps, so lastImageAt stays unreported.',
  ],
};

export function normalizeHkTdCameras(
  xml: string,
  fetchedAt: string,
): { records: WtRecord<CameraMeta>[]; skips: SkipCounter } {
  if (!/<image-list[\s>]/i.test(xml) && !/<image[\s>]/i.test(xml)) {
    throw new ConnectorError('bad_response', 'Hong Kong Transport Dept response was not the expected camera XML.', {
      sourceId: HK_TD_CAMERAS_DEF.id,
    });
  }
  const skips = new SkipCounter();
  const seen = new Set<string>();
  const records: WtRecord<CameraMeta>[] = [];

  for (const block of xmlBlocks(xml, 'image')) {
    const key = xmlTagText(block, 'key');
    if (!key) {
      skips.add('missing key');
      continue;
    }
    if (seen.has(key)) {
      skips.add('duplicate key');
      continue;
    }
    seen.add(key);

    const region = xmlTagText(block, 'region');
    const district = xmlTagText(block, 'district');
    const description = xmlTagText(block, 'description');
    const lat = num(xmlTagText(block, 'latitude'));
    const lon = num(xmlTagText(block, 'longitude'));
    const imageUrl = httpUrlOrNull(xmlTagText(block, 'url'));

    const rec = buildCameraRecord(
      HK_TD_CAMERAS_DEF,
      fetchedAt,
      {
        nativeId: key,
        title: description ?? `${district ?? 'Hong Kong'} camera ${key}`,
        lon,
        lat,
        media: { imageUrl },
        provider: 'Hong Kong Transport Department',
        operator: 'Hong Kong Transport Department',
        locationName: district ?? region,
        country: 'HK',
        region,
        playbackNotes: [
          'Still traffic snapshot image published by the Hong Kong Transport Department (DATA.GOV.HK). It is not live video.',
          'The camera location XML does not state the capture timestamp of each snapshot.',
        ],
        original: { key, region, district, description, url: imageUrl },
      },
      skips,
    );
    if (rec) records.push(rec);
  }
  return { records, skips };
}

export function createHkTdCamerasConnector(): Connector {
  return {
    def: HK_TD_CAMERAS_DEF,
    bboxMode: 'none',
    async fetch(ctx, q) {
      const res = await httpRequest(
        HK_TD_CAMERAS_URL,
        providerHttp(ctx, HK_TD_CAMERAS_DEF, {
          accept: 'application/xml, text/xml;q=0.9, */*;q=0.5',
          timeoutMs: 15_000,
          maxBytes: 4 * 1024 * 1024,
          ...(q.signal ? { signal: q.signal } : {}),
        }),
      );
      const { records, skips } = normalizeHkTdCameras(res.text, iso(ctx));
      const note = skips.summary();
      return { records, skipped: skips.total, notes: note ? [note] : [] };
    },
  };
}
