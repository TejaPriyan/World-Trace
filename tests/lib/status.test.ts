import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { SourceReport } from '../../src/core/types.ts';
import type { AppState } from '../../src/lib/app-store.ts';
import { emptyLayer, initialState, withBlocked, withFailure, withSnapshot } from '../../src/lib/app-store.ts';
import { connectionChip, layerLine, problemLines, sourceReports, sourceTally, totals } from '../../src/lib/status.ts';
import { NOW, NOW_MS, point, rec } from './fixtures.ts';

const quake = (n: number) => rec({ id: `usgs:${n}`, category: 'earthquake', geometry: point(n, n), meta: { mag: 4 } });

const report = (over: Partial<SourceReport> = {}): SourceReport => ({
  sourceId: 'usgs',
  name: 'USGS',
  status: 'working',
  recordCount: 2,
  fetchedAt: NOW,
  lastSuccessfulAt: NOW,
  cache: 'miss',
  stale: false,
  licence: 'Public domain',
  docsUrl: 'https://example.invalid/docs',
  ...over,
});

const read = (over: Partial<Parameters<typeof withSnapshot>[1]> = {}): Parameters<typeof withSnapshot>[1] => ({
  records: [quake(1), quake(2)],
  truncated: false,
  generatedAt: NOW,
  sources: [report()],
  errors: [],
  ...over,
});

function stateWith(layers: Partial<Record<keyof AppState['layers'], AppState['layers'][keyof AppState['layers']]>>, over: Partial<AppState> = {}): AppState {
  const s = initialState();
  return { ...s, layers: { ...s.layers, ...layers }, ...over };
}

describe('connectionChip', () => {
  it('says offline before anything else', () => {
    const c = connectionChip({ ...initialState(), online: false });
    assert.equal(c.label, 'Offline');
    assert.equal(c.tone, 'bad');
  });

  it('reports an unreachable server only for a layer that is on', () => {
    const failed = withFailure(emptyLayer('idle'), [{ code: 'server_unreachable', message: 'x' }]);
    const on = stateWith({ earthquakes: failed });
    assert.equal(connectionChip(on).label, 'Server unreachable');
    const off = stateWith({ flights: failed }); // flights is off by default
    assert.notEqual(connectionChip(off).label, 'Server unreachable');
  });

  it('describes the stream states honestly', () => {
    const base = initialState();
    assert.equal(connectionChip({ ...base, stream: 'open' }).label, 'Live stream');
    assert.equal(connectionChip({ ...base, stream: 'connecting' }).label, 'Connecting');
    const failed = connectionChip({ ...base, stream: 'failed' });
    assert.equal(failed.label, 'Polling');
    assert.equal(failed.tone, 'warn');
    assert.equal(connectionChip({ ...base, stream: 'off' }).tone, 'ok');
  });

  it('says so when no layer is on', () => {
    const base = initialState();
    const none = { ...base, enabled: Object.fromEntries(Object.keys(base.enabled).map((k) => [k, false])) as AppState['enabled'] };
    assert.equal(connectionChip(none).label, 'No layers on');
  });
});

describe('layerLine', () => {
  const now = NOW_MS + 30_000;

  it('covers the states with no records', () => {
    const s = stateWith({ cameras: emptyLayer('loading'), events: withBlocked('Zoom in to load ships.'), earthquakes: emptyLayer('idle') });
    assert.equal(layerLine(s.layers.flights, now).text, 'Off');
    assert.equal(layerLine(s.layers.cameras, now).text, 'Loading.');
    assert.equal(layerLine(s.layers.events, now).text, 'Zoom in to load ships.');
    assert.equal(layerLine(s.layers.earthquakes, now).text, 'Waiting for the map.');
  });

  it('describes a healthy read with its age and path', () => {
    const l = withSnapshot(emptyLayer('loading'), read(), 'stream', NOW_MS, null);
    const line = layerLine(l, now);
    assert.equal(line.tone, 'ok');
    assert.match(line.text, /^2 shown · updated 30 s ago · live stream$/);
  });

  it('says how many exist when a read is cut short', () => {
    const cut = withSnapshot(emptyLayer('loading'), read({ truncated: true }), 'poll', NOW_MS, null);
    assert.match(layerLine(cut, now).text, /2 shown \(more exist than were loaded\)/);
    const counted = withSnapshot(emptyLayer('loading'), read({ truncated: true, total: 1500 }), 'poll', NOW_MS, null);
    assert.match(layerLine(counted, now).text, /^2 of 1,500 shown/);
  });

  it('never shows a bare zero: an empty read says why', () => {
    const noKey = withSnapshot(emptyLayer('loading'), read({ records: [], emptyReason: 'missing_credentials', emptyDetail: 'Set FIRMS.' }), 'poll', NOW_MS, null);
    const line = layerLine(noKey, now);
    assert.equal(line.tone, 'warn');
    assert.match(line.text, /Needs a key on the server/);
    assert.match(line.text, /Set FIRMS\./);
    const none = withSnapshot(emptyLayer('loading'), read({ records: [] }), 'poll', NOW_MS, null);
    const line2 = layerLine(none, now);
    assert.equal(line2.text, 'Nothing reported for this view.');
    assert.equal(line2.tone, 'idle');
  });

  it('keeps the last good data visible and says it is old after a failure', () => {
    const good = withSnapshot(emptyLayer('loading'), read(), 'poll', NOW_MS, null);
    const bad = withFailure(good, [{ code: 'provider_unavailable', message: 'USGS did not answer.' }]);
    const line = layerLine(bad, NOW_MS + 120_000);
    assert.equal(line.tone, 'bad');
    assert.match(line.text, /^Showing the last good data, from 2 min ago\. USGS did not answer\./);
    assert.equal(bad.records.length, 2);
  });

  it('flags stale source data and real source problems, while ignoring not_configured and disabled on ready layers', () => {
    const stale = withSnapshot(emptyLayer('loading'), read({ sources: [report({ stale: true })] }), 'poll', NOW_MS, null);
    const a = layerLine(stale, now);
    assert.equal(a.tone, 'warn');
    assert.match(a.text, /older read/);
    const partial = withSnapshot(emptyLayer('loading'), read({ errors: [{ code: 'provider_timeout', message: 'slow' }] }), 'poll', NOW_MS, null);
    assert.match(layerLine(partial, now).text, /1 source problem$/);
    const setupOnly = withSnapshot(
      emptyLayer('loading'),
      read({
        errors: [
          { code: 'not_configured', message: 'No key.', sourceId: 'windy' },
          { code: 'disabled', message: 'Disabled.', sourceId: 'tfl' },
        ],
      }),
      'poll',
      NOW_MS,
      null,
    );
    const calm = layerLine(setupOnly, now);
    assert.equal(calm.tone, 'ok');
    assert.doesNotMatch(calm.text, /source problem/);
  });
});

describe('source tally and totals', () => {
  it('counts the latest report per source, and only for layers that are on', () => {
    const quakes = withSnapshot(emptyLayer('loading'), read({ sources: [report({ sourceId: 'usgs', name: 'USGS', status: 'working', fetchedAt: '2026-10-29T11:00:00.000Z' })] }), 'poll', NOW_MS, null);
    const events = withSnapshot(
      emptyLayer('loading'),
      read({
        sources: [
          report({ sourceId: 'usgs', name: 'USGS', status: 'unavailable', fetchedAt: '2026-10-29T12:00:00.000Z' }),
          report({ sourceId: 'eonet', name: 'EONET', status: 'not_configured' }),
          report({ sourceId: 'nws', name: 'NWS', status: 'stale' }),
          report({ sourceId: 'gdacs', name: 'GDACS', status: 'rate_limited' }),
        ],
      }),
      'poll',
      NOW_MS,
      null,
    );
    const offLayer = withSnapshot(emptyLayer('loading'), read({ sources: [report({ sourceId: 'firms', name: 'FIRMS', status: 'working' })] }), 'poll', NOW_MS, null);
    const s = stateWith({ earthquakes: quakes, events, fires: offLayer });
    const reports = sourceReports(s);
    assert.deepEqual(
      reports.map((r) => r.sourceId),
      ['eonet', 'gdacs', 'nws', 'usgs'],
    );
    assert.equal(reports.find((r) => r.sourceId === 'usgs')?.status, 'unavailable'); // the newer report wins
    assert.deepEqual(sourceTally(s), { total: 4, working: 0, stale: 1, needsSetup: 1, failing: 2, other: 0 });
  });

  it('totals records, real problems and the last successful read of the layers that are on', () => {
    const a = withSnapshot(
      emptyLayer('loading'),
      read({ errors: [{ code: 'not_configured', message: 'No key.', sourceId: 'windy' }, { code: 'disabled', message: 'Off.', sourceId: 'tfl' }] }),
      'poll',
      NOW_MS,
      null,
    );
    const b = withFailure(withSnapshot(emptyLayer('loading'), read({ records: [quake(3)] }), 'poll', NOW_MS + 5000, null), [{ code: 'provider_timeout', message: 'slow' }]);
    const off = withSnapshot(emptyLayer('loading'), read({ records: [quake(4), quake(5), quake(6)] }), 'poll', NOW_MS + 9000, null);
    const t = totals(stateWith({ earthquakes: a, events: b, flights: off }));
    assert.deepEqual(t, { layersOn: 3, shown: 3, problems: 1, lastOkMs: NOW_MS + 5000 });
  });

  it('lists each distinct real problem once and excludes not_configured and disabled', () => {
    const e = { code: 'provider_unavailable' as const, message: 'GDACS did not answer.', sourceId: 'gdacs' };
    const rate = { code: 'rate_limited' as const, message: 'Slow down.', hint: 'Backing off.', sourceId: 'gdelt-doc' };
    const s = stateWith({
      earthquakes: withFailure(emptyLayer('idle'), [e]),
      events: withFailure(emptyLayer('idle'), [
        e,
        rate,
        { code: 'not_configured', message: 'No key.', hint: 'Set X.', sourceId: 'nws' },
        { code: 'disabled', message: 'Disabled.', sourceId: 'swpc' },
      ]),
    });
    const lines = problemLines(s);
    assert.equal(lines.length, 2);
    assert.equal(lines[0]?.message, 'GDACS did not answer.');
    assert.equal(lines[1]?.message, 'Slow down. Backing off.');
  });
});
