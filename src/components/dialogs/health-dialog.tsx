'use client';
/**
 * Source health: what the server reports about every source it can read, which sources are documented but not read,
 * and how well each source has actually been verified. "Working" here means a request succeeded in the running
 * server; it is never inferred from documentation.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DocumentedSource, DocumentedStatus } from '@/core/documented-sources';
import { formatDuration } from '@/core/playback';
import type { SourceDescriptor } from '@/core/registry';
import type { HealthStatus } from '@/core/types';
import { describeErrors, fetchHealth, fetchSources } from '@/lib/api-client';
import { CATEGORY_LABEL } from '@/lib/describe';
import { formatAgo, formatCount, formatUtc, humanize } from '@/lib/format';
import { AUTH_LABEL, COMMERCIAL_LABEL, DATA_MODE_LABEL } from '@/lib/source-info';
import { PALETTE } from '@/lib/theme';
import { EVIDENCE_LEVEL_COLOR, EVIDENCE_LEVEL_INFO, EVIDENCE_LEVEL_ORDER, HEALTH_INFO } from '@/lib/trust';
import { useApp, useAppState, useNow } from '../app-context';
import { ExternalLink, RefreshCw } from '../icons';
import { Badge, Button, Dialog, Notice, Row, Tabs } from '../ui/primitives';

const DOC_STATUS: Readonly<Record<DocumentedStatus, { label: string; color: string; explanation: string }>> = {
  manual_only: { label: 'Manual only', color: PALETTE.caution, explanation: 'A person may look there. WORLDTRACE does not read it automatically.' },
  none_found: { label: 'None found', color: PALETTE.unverified, explanation: 'Searched for and not found.' },
  locations_only: { label: 'Locations only', color: PALETTE.reported, explanation: 'The source lists where things are but has no live media or data to read.' },
  to_verify: { label: 'To verify', color: PALETTE.caution, explanation: 'The source exists, but its endpoints, terms or fields were not checked, so nothing is integrated.' },
  not_implemented: { label: 'Not built', color: PALETTE.unverified, explanation: 'A planned layer with no connector in this build.' },
};

type Filter = 'all' | 'working' | 'problems' | 'setup' | 'disabled' | 'idle';
const FILTERS: readonly { id: Filter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'working', label: 'Working' },
  { id: 'problems', label: 'Problems' },
  { id: 'setup', label: 'Needs setup' },
  { id: 'disabled', label: 'Disabled' },
  { id: 'idle', label: 'Not asked yet' },
];
const SETUP: ReadonlySet<HealthStatus> = new Set<HealthStatus>(['not_configured']);
const PROBLEMS: ReadonlySet<HealthStatus> = new Set<HealthStatus>(['unavailable', 'misconfigured', 'rate_limited', 'stale']);

function matches(f: Filter, s: SourceDescriptor): boolean {
  if (f === 'all') return true;
  if (f === 'working') return s.healthStatus === 'working';
  if (f === 'setup') return SETUP.has(s.healthStatus);
  if (f === 'disabled') return s.healthStatus === 'disabled';
  if (f === 'idle') return s.healthStatus === 'idle';
  return PROBLEMS.has(s.healthStatus);
}

function ProviderLink({ href, children }: { href: string; children: string }) {
  return (
    <a className="inline-flex min-h-6 items-center gap-1 break-all text-reported hover:underline" href={href} target="_blank" rel="noopener noreferrer">
      {children} <ExternalLink size={12} aria-hidden="true" />
    </a>
  );
}

function SourceRow({ s, nowMs }: { s: SourceDescriptor; nowMs: number }) {
  const h = HEALTH_INFO[s.healthStatus];
  const ev = EVIDENCE_LEVEL_INFO[s.verification.level];
  return (
    <li className="overflow-hidden rounded-md border border-line/85 bg-raised/25">
      <details>
        <summary className="flex min-h-10 cursor-pointer list-none flex-wrap items-center gap-x-2 gap-y-1 px-2.5 py-2 transition-colors hover:bg-raised">
          <Badge color={h.color} title={h.explanation}>
            {h.label}
          </Badge>
          <span className="min-w-0 flex-1 text-[13px] font-medium text-fg">{s.name}</span>
          <span className="rounded bg-ink/60 px-1.5 py-px text-[11px] text-muted">{CATEGORY_LABEL[s.category]}</span>
          <span className="tnum text-[11.5px] text-muted">{s.lastSuccessAt ? `answered ${formatAgo(s.lastSuccessAt, nowMs)}` : 'no answer yet since the server started'}</span>
        </summary>
        <div className="border-t border-line bg-ink/35 px-2.5 py-2.5">
          <dl>
            <Row label="Checked" note={ev.explanation}>
              <Badge color={EVIDENCE_LEVEL_COLOR[s.verification.level]}>{ev.label}</Badge> <span className="text-muted">on {s.verification.checkedOn}</span>
            </Row>
            <Row label="Access">{AUTH_LABEL[s.authType]}</Row>
            <Row label="Server settings" note={s.missingEnvVars.length > 0 ? `Not set: ${s.missingEnvVars.join(', ')}` : undefined}>
              {s.requiredEnvVars.length > 0 ? s.requiredEnvVars.join(', ') : 'none needed'}
            </Row>
            <Row label="Updates">{DATA_MODE_LABEL[s.dataMode]}</Row>
            <Row label="Expected interval">{s.expectedUpdateInterval}</Row>
            <Row label="Coverage">{s.coverage}</Row>
            <Row label="Licence" note={s.attribution ?? undefined}>
              {s.licence}
            </Row>
            <Row label="Commercial use" note={s.commercialNote ?? undefined}>
              {COMMERCIAL_LABEL[s.commercialUse]}
            </Row>
            <Row label="Last request">
              <span className="tnum">{s.lastAttemptAt ? `${formatUtc(s.lastAttemptAt)} · ${formatAgo(s.lastAttemptAt, nowMs)}` : 'none yet'}</span>
            </Row>
            <Row label="Last error">{s.lastError ?? 'none'}</Row>
            <Row label="Records last read">
              <span className="tnum">{s.lastRecordCount === null ? 'not read yet' : formatCount(s.lastRecordCount)}</span>
            </Row>
            {s.fallbackFor ? <Row label="Fallback for">{s.fallbackFor}</Row> : null}
          </dl>
          {s.verification.detail ? <p className="caption mt-1.5">{s.verification.detail}</p> : null}
          {s.notes.length > 0 ? (
            <ul className="mt-1.5 list-disc space-y-0.5 pl-4 text-[12px] text-muted">
              {s.notes.map((n) => (
                <li key={n}>{n}</li>
              ))}
            </ul>
          ) : null}
          <p className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[12.5px]">
            <ProviderLink href={s.documentationUrl}>Documentation</ProviderLink>
            {s.registrationUrl ? <ProviderLink href={s.registrationUrl}>Register for a key</ProviderLink> : null}
          </p>
        </div>
      </details>
    </li>
  );
}

function DocumentedRow({ d }: { d: DocumentedSource }) {
  const st = DOC_STATUS[d.status];
  const basis = d.urlBasis === 'search-result' ? 'Address came from a web search; it has not been called.' : 'Address written from memory and never called: check it before relying on it.';
  return (
    <li className="rounded-md border border-line/85 bg-raised/25 px-2.5 py-2">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <Badge color={st.color} title={st.explanation}>
          {st.label}
        </Badge>
        <span className="min-w-0 flex-1 text-[13px] font-medium text-fg">{d.name}</span>
        <span className="text-[11.5px] text-muted">
          {d.category === 'multiple' ? 'Several kinds' : CATEGORY_LABEL[d.category]} · {d.region}
        </span>
      </div>
      <p className="mt-1 text-[12px] leading-snug text-muted">{d.reason}</p>
      {d.url ? (
        <p className="mt-1 text-[12px]">
          <ProviderLink href={d.url}>{d.url}</ProviderLink>
          <span className="block text-muted">{basis}</span>
        </p>
      ) : null}
    </li>
  );
}

function HealthBody() {
  const { store, deps } = useApp();
  const health = useAppState((s) => s.health);
  const nowMs = useNow(5000);
  const [tab, setTab] = useState('sources');
  const [filter, setFilter] = useState<Filter>('all');
  const activeCtlRef = useRef<AbortController | null>(null);
  const lastPollAtRef = useRef<number>(0);

  const load = useCallback(async (): Promise<void> => {
    activeCtlRef.current?.abort();
    const ctl = new AbortController();
    activeCtlRef.current = ctl;
    lastPollAtRef.current = Date.now();
    store.set((s) => ({ health: { ...s.health, status: 'loading', error: null } }));
    const [h, src] = await Promise.all([fetchHealth(deps, ctl.signal), fetchSources(deps, ctl.signal)]);
    if (ctl.signal.aborted || h.kind === 'aborted' || src.kind === 'aborted') return;
    if (activeCtlRef.current === ctl) activeCtlRef.current = null;
    const failure = h.kind === 'failed' ? h.errors : src.kind === 'failed' ? src.errors : null;
    store.set((s) => ({
      health: {
        status: h.kind === 'ok' || src.kind === 'ok' ? 'ready' : 'failed',
        data: h.kind === 'ok' ? h.data : s.health.data,
        sources: src.kind === 'ok' ? src.data : s.health.sources,
        error: failure ? describeErrors(failure) : null,
        atMs: Date.now(),
      },
    }));
  }, [store, deps]);

  // This component exists only while the dialog is open, so the reading starts and stops with it.
  // Polling pauses while the tab is hidden and cancels any in-flight request on unmount or refresh.
  useEffect(() => {
    void load();
    const t = window.setInterval(() => {
      if (document.hidden) return;
      void load();
    }, 20_000);
    const onVisibility = (): void => {
      if (!document.hidden && Date.now() - lastPollAtRef.current >= 20_000) {
        void load();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      activeCtlRef.current?.abort();
      activeCtlRef.current = null;
      window.clearInterval(t);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [load]);

  const data = health.data;
  const sources = health.sources;
  const shown = useMemo(() => (sources ? sources.sources.filter((s) => matches(filter, s)) : []), [sources, filter]);
  const counts = useMemo(() => {
    const out = { working: 0, problems: 0, setup: 0, disabled: 0, idle: 0 };
    if (!sources) return out;
    for (const s of sources.sources) {
      if (s.healthStatus === 'working') out.working++;
      else if (PROBLEMS.has(s.healthStatus)) out.problems++;
      else if (SETUP.has(s.healthStatus)) out.setup++;
      else if (s.healthStatus === 'disabled') out.disabled++;
      else if (s.healthStatus === 'idle') out.idle++;
    }
    return out;
  }, [sources]);

  const tabs = [
    { id: 'sources', label: 'Sources', ...(sources ? { count: sources.sources.length } : {}) },
    { id: 'documented', label: 'Not read', ...(sources ? { count: sources.documented.length } : {}) },
    { id: 'evidence', label: 'Evidence' },
  ];
  const chipClass = (active: boolean): string =>
    `min-h-7 rounded-full border px-2.5 py-0.5 text-[11.5px] transition-colors ${active ? 'border-observed/60 bg-observed/15 text-fg' : 'border-line text-muted hover:bg-raised hover:text-fg'}`;
  const loading = health.status === 'loading';

  return (
    <div className="space-y-3 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="min-w-0 flex-1 text-[12.5px] text-muted">
          {health.atMs ? `Read from the server ${formatAgo(new Date(health.atMs).toISOString(), nowMs)}.` : 'Reading from the server.'} A source is &ldquo;working&rdquo; only after a request to it has succeeded in the running server.
        </p>
        <Button size="sm" onClick={() => void load()} disabled={loading}>
          <RefreshCw size={13} className={loading ? 'animate-spin' : ''} aria-hidden="true" /> Refresh
        </Button>
      </div>

      {health.error ? <Notice tone="danger">{health.error}</Notice> : null}

      {data ? (
        <section
          className="rounded-md border border-line bg-raised/35 p-3"
          style={{ borderLeftWidth: '3px', borderLeftColor: data.status === 'ok' ? PALETTE.observed : PALETTE.caution }}
          aria-label="Server summary"
        >
          <p className="text-[13px]">
            <strong className="font-semibold" style={{ color: data.status === 'ok' ? PALETTE.observed : PALETTE.caution }}>
              {data.status === 'ok' ? 'No source reports a problem.' : 'At least one source reports a problem.'}
            </strong>{' '}
            {data.summary}
          </p>
          <dl className="mt-2 grid gap-x-6 sm:grid-cols-2">
            <Row label="Server">
              {data.app.name} {data.app.version}
              {data.app.node ? ` on Node ${data.app.node}` : ''}
            </Row>
            <Row label="Running for">
              <span className="tnum">{formatDuration(data.app.uptimeSec)}</span>
            </Row>
            <Row label="Records indexed">
              <span className="tnum">{formatCount(data.recordIndex.size)}</span>
            </Row>
            <Row label="Live streams open">
              <span className="tnum">
                {data.streams.open} of {data.streams.max}
              </span>
            </Row>
            <Row label="Storage" note={data.database.note}>
              {data.database.mode === 'postgres'
                ? data.database.store.connected === null
                  ? 'PostgreSQL, nothing written yet'
                  : data.database.store.connected
                    ? 'PostgreSQL, writing copies'
                    : 'PostgreSQL, not reachable'
                : 'In memory only'}
            </Row>
          </dl>
          {data.vesselStream ? (
            <div className="mt-2 border-t border-line pt-2">
              <p className="kicker mb-1">Ship (AIS) connection</p>
              <dl className="grid gap-x-6 sm:grid-cols-2">
                <Row label="State">
                  {humanize(data.vesselStream.state)} since <span className="tnum">{formatUtc(data.vesselStream.stateSince)}</span>
                </Row>
                <Row label="Last message">{data.vesselStream.lastMessageAt ? formatAgo(data.vesselStream.lastMessageAt, nowMs) : 'none yet'}</Row>
                <Row label="Positions received">
                  <span className="tnum">{formatCount(data.vesselStream.positions)}</span>
                </Row>
                <Row label="Vessels held">
                  <span className="tnum">{formatCount(data.vesselStream.vessels)}</span>
                </Row>
                <Row label="Reconnects">
                  <span className="tnum">{formatCount(data.vesselStream.reconnects)}</span>
                </Row>
                <Row label="Last error">{data.vesselStream.lastError ?? 'none'}</Row>
              </dl>
            </div>
          ) : null}
        </section>
      ) : loading ? (
        <p className="text-[12.5px] text-muted">Reading…</p>
      ) : null}

      <Tabs tabs={tabs} value={tab} onChange={setTab} label="Health sections" />

      {tab === 'sources' ? (
        sources ? (
          <>
            <dl className="grid grid-cols-2 gap-1.5 sm:grid-cols-5" aria-label="Source status counts">
              {[
                { label: 'Working', value: counts.working, color: PALETTE.observed },
                { label: 'Problems', value: counts.problems, color: counts.problems > 0 ? PALETTE.danger : PALETTE.muted },
                { label: 'Needs setup', value: counts.setup, color: counts.setup > 0 ? PALETTE.caution : PALETTE.muted },
                { label: 'Disabled', value: counts.disabled, color: PALETTE.unverified },
                { label: 'Not asked yet', value: counts.idle, color: PALETTE.muted },
              ].map((stat) => (
                <div
                  key={stat.label}
                  className="rounded-md border border-line/80 bg-raised/35 px-2.5 py-1.5"
                  style={{ borderTopWidth: '2px', borderTopColor: stat.value > 0 ? stat.color : PALETTE.line }}
                >
                  <dt className="text-[10px] font-semibold uppercase tracking-wider text-muted">{stat.label}</dt>
                  <dd className="tnum mt-0.5 text-[15px] font-semibold" style={{ color: stat.value > 0 ? stat.color : PALETTE.muted }}>
                    {stat.value}
                  </dd>
                </div>
              ))}
            </dl>
            <div className="flex flex-wrap gap-1" role="group" aria-label="Filter sources">
              {FILTERS.map((f) => (
                <button key={f.id} type="button" className={chipClass(filter === f.id)} aria-pressed={filter === f.id} onClick={() => setFilter(f.id)}>
                  {f.label}
                </button>
              ))}
            </div>
            {shown.length === 0 ? <p className="text-[12.5px] text-muted">No source matches this filter.</p> : null}
            <ul className="space-y-1.5">
              {shown.map((s) => (
                <SourceRow key={s.id} s={s} nowMs={nowMs} />
              ))}
            </ul>
          </>
        ) : (
          <p className="text-[12.5px] text-muted">{loading ? 'Reading the source list…' : 'The source list is not available.'}</p>
        )
      ) : null}

      {tab === 'documented' ? (
        sources ? (
          <>
            <p className="text-[12.5px] text-muted">Sources that were looked at and are deliberately not read, or are planned and not built. Nothing here is counted as working.</p>
            <ul className="space-y-1.5">
              {sources.documented.map((d) => (
                <DocumentedRow key={d.id} d={d} />
              ))}
            </ul>
          </>
        ) : (
          <p className="text-[12.5px] text-muted">Not loaded.</p>
        )
      ) : null}

      {tab === 'evidence' ? (
        <section className="space-y-2" aria-label="Evidence levels">
          <p className="text-[12.5px] text-muted">How well each source has been checked, as the project recorded it. The levels run from strongest to weakest evidence.</p>
          <ul className="space-y-1.5">
            {EVIDENCE_LEVEL_ORDER.map((level) => {
              const info = EVIDENCE_LEVEL_INFO[level];
              return (
                <li key={level} className="rounded-md border border-line/85 bg-raised/25 px-2.5 py-2">
                  <div className="flex items-center justify-between gap-2">
                    <Badge color={EVIDENCE_LEVEL_COLOR[level]}>{info.label}</Badge>
                    <span className="tnum text-[13px] font-medium">{sources ? `${sources.verification[level]} of ${sources.sources.length} sources` : '…'}</span>
                  </div>
                  <p className="mt-1 text-[12px] leading-snug text-muted">{info.explanation}</p>
                </li>
              );
            })}
          </ul>
          {sources && sources.verification['live-probed'] === 0 ? (
            <Notice tone="caution">
              No source is recorded as called live. The project could not reach the providers from where it was built. Run <code>npm run probe</code> on a machine with network access to call each source and record what it actually returns.
            </Notice>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}

export function HealthDialog() {
  const { store } = useApp();
  const open = useAppState((s) => s.dialog === 'health');
  return (
    <Dialog open={open} onClose={() => store.set((s) => (s.dialog === 'health' ? { dialog: null } : {}))} title="Source health" wide>
      <HealthBody />
    </Dialog>
  );
}
