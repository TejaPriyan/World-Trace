'use client';
/**
 * The selected record: what the source reported (Details), where it came from and how far to trust it (Source: the
 * source inspector), and what else is nearby (Nearby). A camera also gets its viewer at the top.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { AirQualityMeta, AircraftMeta, EarthquakeMeta, FireMeta, LaunchMeta, SatelliteMeta, VesselMeta, WeatherMeta } from '@/core/meta';
import { describePlayback, isCameraRecord } from '@/core/playback';
import type { CameraPlayback } from '@/core/playback';
import type { WtRecord } from '@/core/types';
import { clearSelection, focusRecord } from '@/lib/actions';
import { describeErrors, fetchRecordDetail } from '@/lib/api-client';
import { MAX_WALL, toggleSaved, toggleWall } from '@/lib/app-store';
import { nearby } from '@/lib/correlate';
import { degToCompass, describeRecord } from '@/lib/describe';
import type { RecordView } from '@/lib/describe';
import { recordPosition } from '@/lib/features';
import {
  NOT_REPORTED,
  formatAgo,
  formatAltitude,
  formatCount,
  formatDistance,
  formatSpeedKmh,
  formatSpeedKnots,
  formatSpeedMs,
  formatTemp,
  formatUtc,
  formatVerticalRate,
  humanize,
} from '@/lib/format';
import type { Units } from '@/lib/format';
import { AUTH_LABEL, COMMERCIAL_LABEL, DATA_MODE_LABEL, previewJson } from '@/lib/source-info';
import { PALETTE } from '@/lib/theme';
import { isHistorical, visibleAsOf } from '@/lib/timeline';
import { EVIDENCE_LEVEL_INFO, HEALTH_INFO, TRUST_INFO } from '@/lib/trust';
import { LAYER_IDS } from '@/lib/ui-layers';
import type { RecordDetail } from '@/server/handlers/records';
import { useApp, useAppState, useNow } from '../app-context';
import { CameraViewer } from '../camera/camera-viewer';
import { Bookmark, Check, Copy, Crosshair, ExternalLink, LayoutGrid, RefreshCw, X } from '../icons';
import { Badge, Button, Notice, Tabs } from '../ui/primitives';
import { RecordRow, SectionTitle } from './record-list';

const H3 = 'kicker mb-1';

/** A labelled value row whose label column compresses down to 96 px on narrow phones (< 360 px). */
function DetailRow({ label, children, note }: { label: string; children: ReactNode; note?: string | undefined }) {
  return (
    <div className="grid grid-cols-[minmax(96px,132px)_1fr] gap-x-3 py-[5px] text-[12.5px]">
      <dt className="text-muted">{label}</dt>
      <dd className="min-w-0 break-words">
        {children}
        {note ? <span className="mt-0.5 block text-[11.5px] leading-snug text-muted">{note}</span> : null}
      </dd>
    </div>
  );
}

function ExternalLinkItem({ href, children }: { href: string; children: string }) {
  return (
    <a className="inline-flex min-h-6 items-center gap-1 text-reported hover:underline" href={href} target="_blank" rel="noopener noreferrer">
      {children} <ExternalLink size={12} aria-hidden="true" />
    </a>
  );
}

/* ------------------------------------------------------------------ */
/* Telemetry KPI cards                                                 */
/* ------------------------------------------------------------------ */

interface TelemetryCard {
  label: string;
  value: string;
  sub?: string | null;
  accent?: string;
  alert?: boolean;
}

interface TelemetrySummary {
  title: string;
  accent: string;
  note?: string | null;
  banner?: string | null;
  cards: TelemetryCard[];
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function bearingShort(deg: number | null | undefined): string {
  return isNum(deg) ? `${Math.round(deg)}° ${degToCompass(deg)}` : NOT_REPORTED;
}

function buildTelemetry(rec: WtRecord, units: Units, nowMs: number): TelemetrySummary | null {
  switch (rec.category) {
    case 'aircraft': {
      const m = rec.meta as Partial<AircraftMeta>;
      const squawkEmergency = m.squawk === '7500' || m.squawk === '7600' || m.squawk === '7700';
      const flagEmergency = typeof m.emergency === 'string' && m.emergency.trim() !== '' && m.emergency.trim().toLowerCase() !== 'none';
      const emergency = squawkEmergency || flagEmergency;
      const banner = squawkEmergency
        ? `Emergency transponder code ${m.squawk}${flagEmergency ? ` (${m.emergency})` : ''}. Broadcast by the aircraft; not independently verified.`
        : flagEmergency
          ? `Emergency flag (${m.emergency}) reported by the provider; not independently verified.`
          : null;
      const onGround = m.onGround === true;
      const altVal =
        onGround && !isNum(m.baroAltitudeM) && !isNum(m.geoAltitudeM)
          ? 'On ground'
          : isNum(m.baroAltitudeM)
            ? formatAltitude(m.baroAltitudeM, units)
            : formatAltitude(m.geoAltitudeM, units);
      const altSub = isNum(m.baroAltitudeM) ? 'barometric' : isNum(m.geoAltitudeM) ? 'geometric' : onGround ? 'transponder' : null;
      return {
        title: 'Flight telemetry',
        accent: emergency ? PALETTE.danger : PALETTE.observed,
        banner,
        cards: [
          { label: 'Altitude', value: altVal, sub: altSub },
          { label: 'Speed', value: formatSpeedMs(m.groundSpeedMs, units) },
          { label: 'Track', value: bearingShort(m.trackDeg) },
          { label: 'Vert rate', value: formatVerticalRate(m.verticalRateMs, units) },
        ],
      };
    }
    case 'vessel': {
      const m = rec.meta as Partial<VesselMeta>;
      const hdg = isNum(m.headingDeg) && m.headingDeg < 360 ? m.headingDeg : null;
      return {
        title: 'Vessel telemetry',
        accent: PALETTE.observed,
        cards: [
          { label: 'SOG', value: formatSpeedKnots(m.sogKnots, units) },
          { label: 'COG', value: bearingShort(m.cogDeg) },
          { label: 'Heading', value: bearingShort(hdg) },
          { label: 'Nav status', value: m.navStatusLabel ?? NOT_REPORTED },
        ],
      };
    }
    case 'earthquake': {
      const m = rec.meta as Partial<EarthquakeMeta>;
      const accent =
        m.alert === 'red' || m.alert === 'orange' || (isNum(m.mag) && m.mag >= 6)
          ? PALETTE.danger
          : isNum(m.mag) && m.mag >= 4.5
            ? PALETTE.detected
            : isNum(m.mag) && m.mag >= 2.5
              ? PALETTE.caution
              : PALETTE.news;
      const alertAccent =
        m.alert === 'red'
          ? PALETTE.danger
          : m.alert === 'orange'
            ? PALETTE.detected
            : m.alert === 'yellow'
              ? PALETTE.caution
              : m.alert === 'green'
                ? PALETTE.observed
                : undefined;
      return {
        title: 'Seismic solution',
        accent,
        cards: [
          { label: 'Magnitude', value: isNum(m.mag) ? `M ${m.mag.toFixed(1)}` : NOT_REPORTED, sub: m.magType ?? null, accent },
          { label: 'Depth', value: isNum(m.depthKm) ? formatDistance(m.depthKm, units) : NOT_REPORTED },
          { label: 'PAGER alert', value: m.alert ? humanize(m.alert) : NOT_REPORTED, ...(alertAccent ? { accent: alertAccent } : {}) },
          {
            label: 'Tsunami flag',
            value: m.tsunami === true ? 'Flagged' : m.tsunami === false ? 'Not set' : NOT_REPORTED,
            alert: m.tsunami === true,
          },
        ],
      };
    }
    case 'weather': {
      const m = rec.meta as Partial<WeatherMeta>;
      return {
        title: 'Model conditions',
        accent: PALETTE.estimated,
        note: 'Nearest grid cell estimate, not a weather station reading.',
        cards: [
          {
            label: 'Temperature',
            value: formatTemp(m.temperatureC, units),
            sub: isNum(m.apparentTemperatureC) ? `feels ${formatTemp(m.apparentTemperatureC, units)}` : null,
          },
          {
            label: 'Wind',
            value: isNum(m.windSpeedKmh) ? formatSpeedKmh(m.windSpeedKmh, units) : NOT_REPORTED,
            sub: isNum(m.windDirectionDeg) ? `from ${degToCompass(m.windDirectionDeg)}` : null,
          },
          { label: 'Pressure', value: isNum(m.pressureHpa) ? `${Math.round(m.pressureHpa)} hPa` : NOT_REPORTED },
          { label: 'Humidity', value: isNum(m.humidityPct) ? `${Math.round(m.humidityPct)}%` : NOT_REPORTED },
        ],
      };
    }
    case 'air_quality': {
      const m = rec.meta as Partial<AirQualityMeta>;
      const aqi = isNum(m.usAqi) ? m.usAqi : isNum(m.europeanAqi) ? m.europeanAqi : null;
      const aqiLabel = isNum(m.usAqi) ? 'US AQI' : isNum(m.europeanAqi) ? 'EU AQI' : 'AQI';
      const isModel = m.measurementKind === 'model' || rec.trust === 'estimated';
      const accent = isModel ? PALETTE.estimated : PALETTE.observed;
      const aqiAccent = isNum(aqi) ? (aqi >= 150 ? PALETTE.danger : aqi >= 100 ? PALETTE.detected : aqi >= 50 ? PALETTE.caution : accent) : undefined;
      const fourthCard: TelemetryCard = isNum(m.no2)
        ? { label: 'NO₂', value: `${m.no2.toFixed(1)} µg/m³` }
        : isNum(m.o3)
          ? { label: 'Ozone (O₃)', value: `${m.o3.toFixed(1)} µg/m³` }
          : isNum(m.uvIndex)
            ? { label: 'UV index', value: m.uvIndex.toFixed(1) }
            : { label: 'Measurement', value: m.measurementKind ? humanize(m.measurementKind) : NOT_REPORTED, sub: m.sensorType ?? null };
      return {
        title: 'Air quality',
        accent,
        note: isModel ? 'Atmospheric model estimate, not a local sensor reading.' : null,
        cards: [
          { label: aqiLabel, value: isNum(aqi) ? String(Math.round(aqi)) : NOT_REPORTED, ...(aqiAccent ? { accent: aqiAccent } : {}) },
          { label: 'PM2.5', value: isNum(m.pm25) ? `${m.pm25.toFixed(1)} µg/m³` : NOT_REPORTED },
          { label: 'PM10', value: isNum(m.pm10) ? `${m.pm10.toFixed(1)} µg/m³` : NOT_REPORTED },
          fourthCard,
        ],
      };
    }
    case 'satellite': {
      const m = rec.meta as Partial<SatelliteMeta>;
      const isCalculated = m.positionMethod === 'keplerian_omm' || rec.trust === 'calculated';
      return {
        title: 'Orbital state',
        accent: isCalculated ? PALETTE.calculated : PALETTE.observed,
        note: isCalculated ? 'Propagated from published orbital elements.' : null,
        cards: [
          { label: 'Altitude', value: isNum(m.altitudeKm) ? formatDistance(m.altitudeKm, units) : NOT_REPORTED },
          { label: 'Velocity', value: isNum(m.velocityKmh) ? formatSpeedKmh(m.velocityKmh, units) : NOT_REPORTED },
          isNum(m.inclinationDeg)
            ? { label: 'Inclination', value: `${m.inclinationDeg.toFixed(1)}°`, sub: isNum(m.periodMin) ? `${Math.round(m.periodMin)} min orbit` : null }
            : { label: 'Orbit period', value: isNum(m.periodMin) ? `${Math.round(m.periodMin)} min` : NOT_REPORTED },
          m.visibility
            ? { label: 'Visibility', value: humanize(m.visibility), sub: isNum(m.noradId) ? `NORAD ${m.noradId}` : null }
            : { label: 'NORAD ID', value: isNum(m.noradId) ? String(m.noradId) : NOT_REPORTED },
        ],
      };
    }
    case 'launch': {
      const m = rec.meta as Partial<LaunchMeta>;
      const netIso = m.net ?? m.windowStart ?? rec.observedAt;
      const status = m.statusAbbrev ?? m.statusName ?? null;
      const statusAccent =
        status && /\bgo\b|success/i.test(status)
          ? PALETTE.observed
          : status && /hold|tbd|tbc/i.test(status)
            ? PALETTE.caution
            : status && /fail/i.test(status)
              ? PALETTE.danger
              : PALETTE.reported;
      return {
        title: 'Launch status',
        accent: PALETTE.reported,
        cards: [
          { label: 'NET', value: netIso ? formatAgo(netIso, nowMs) : NOT_REPORTED, sub: netIso ? formatUtc(netIso) : null },
          {
            label: 'Status',
            value: status ?? NOT_REPORTED,
            sub: isNum(m.probability) && m.probability >= 0 ? `${Math.round(m.probability)}% weather prob.` : m.netPrecision ?? null,
            accent: statusAccent,
          },
          { label: 'Vehicle', value: m.rocketName ?? NOT_REPORTED, sub: m.orbitName ?? null },
          { label: 'Provider', value: m.providerName ?? m.padName ?? NOT_REPORTED },
        ],
      };
    }
    case 'fire': {
      const m = rec.meta as Partial<FireMeta>;
      return {
        title: 'Detection metrics',
        accent: PALETTE.detected,
        cards: [
          { label: 'Fire power', value: isNum(m.frpMw) ? `${m.frpMw} MW` : NOT_REPORTED },
          { label: 'Brightness', value: isNum(m.brightnessK) ? `${m.brightnessK} K` : NOT_REPORTED },
          { label: 'Confidence', value: m.confidenceRaw ?? NOT_REPORTED },
          { label: 'Pass', value: m.dayNight ? humanize(m.dayNight) : NOT_REPORTED },
        ],
      };
    }
    default:
      return null;
  }
}

function TelemetryCards({ rec, units, nowMs }: { rec: WtRecord; units: Units; nowMs: number }) {
  const summary = useMemo(() => buildTelemetry(rec, units, nowMs), [rec, units, nowMs]);
  if (!summary) return null;
  return (
    <section aria-label={summary.title} className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <h3 className="kicker flex items-center gap-1.5">
          <span className="inline-block h-1.5 w-1.5 rounded-full" style={{ background: summary.accent }} aria-hidden="true" />
          {summary.title}
        </h3>
        {summary.note ? <span className="truncate text-[10.5px] text-muted">{summary.note}</span> : null}
      </div>
      {summary.banner ? <Notice tone="danger">{summary.banner}</Notice> : null}
      <div className="grid grid-cols-2 gap-1.5">
        {summary.cards.map((card) => {
          const missing = card.value === NOT_REPORTED;
          const borderAccent = card.alert ? PALETTE.danger : card.accent ?? summary.accent;
          return (
            <div
              key={card.label}
              className="rounded-md border border-line/85 bg-raised/55 px-2.5 py-2"
              style={{ borderTopWidth: '2px', borderTopColor: missing ? PALETTE.line : borderAccent }}
            >
              <p className="text-[10px] font-semibold uppercase tracking-wider text-muted">{card.label}</p>
              <p
                className={missing ? 'mt-0.5 text-[12px] text-muted' : 'tnum mt-0.5 truncate text-[14px] font-semibold leading-tight text-fg'}
                style={!missing && (card.alert || card.accent) ? { color: card.alert ? PALETTE.danger : card.accent } : undefined}
                title={card.value}
              >
                {card.value}
              </p>
              {card.sub ? (
                <p className="tnum mt-0.5 truncate text-[10.5px] text-muted" title={card.sub}>
                  {card.sub}
                </p>
              ) : null}
            </div>
          );
        })}
      </div>
    </section>
  );
}

/* ------------------------------------------------------------------ */
/* Details                                                             */
/* ------------------------------------------------------------------ */

function DetailsTab({ rec, view, units, nowMs }: { rec: WtRecord; view: RecordView; units: Units; nowMs: number }) {
  return (
    <div className="space-y-4 px-3 py-3">
      <TelemetryCards rec={rec} units={units} nowMs={nowMs} />
      {view.groups.map((g) => (
        <section key={g.title}>
          <h3 className={H3}>{g.title}</h3>
          <dl>
            {g.fields.map((f) => (
              <DetailRow key={f.label} label={f.label} note={f.note}>
                {f.value}
              </DetailRow>
            ))}
          </dl>
        </section>
      ))}
      <section>
        <h3 className={H3}>Times</h3>
        <dl>
          {view.times.map((t) => (
            <DetailRow key={t.label} label={t.label}>
              <span className="tnum">{t.absolute}</span>
              {t.iso ? <span className="tnum text-muted"> · {t.relative}</span> : null}
            </DetailRow>
          ))}
        </dl>
      </section>
      {view.links.length > 0 ? (
        <section>
          <h3 className={H3}>Links</h3>
          <ul className="space-y-1 text-[12.5px]">
            {view.links.map((l) => (
              <li key={l.url}>
                <ExternalLinkItem href={l.url}>{l.label}</ExternalLinkItem>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {view.transformations.length > 0 ? (
        <section>
          <h3 className={H3}>What WORLDTRACE changed</h3>
          <ul className="list-disc space-y-0.5 pl-4 text-[12.5px] text-muted">
            {view.transformations.map((t) => (
              <li key={t}>{t}</li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Source inspector                                                    */
/* ------------------------------------------------------------------ */

function CopyJson({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return (
    <Button
      size="sm"
      variant="ghost"
      onClick={() => {
        void (async () => {
          try {
            await navigator.clipboard.writeText(text);
            setDone(true);
            window.setTimeout(() => setDone(false), 1500);
          } catch {
            /* the clipboard is not available here; the text can still be selected by hand */
          }
        })();
      }}
    >
      {done ? <Check size={13} /> : <Copy size={13} />} {done ? 'Copied' : 'Copy'}
    </Button>
  );
}

function SourceTab({ rec, detail, status, error, onRetry, nowMs }: { rec: WtRecord; detail: RecordDetail | null; status: string; error: string | null; onRetry: () => void; nowMs: number }) {
  const trust = TRUST_INFO[rec.trust];
  const s = detail?.source ?? null;
  const original = detail?.record.original ?? rec.original ?? null;
  const json = original ? previewJson(original) : null;
  return (
    <div className="space-y-4 px-3 py-3">
      <section>
        <h3 className={H3}>This record</h3>
        <dl>
          <DetailRow label="Source">{rec.sourceName}</DetailRow>
          <DetailRow label="Record id">
            <code className="break-all text-[12px]">{rec.id}</code>
          </DetailRow>
          <DetailRow label="How it is known" note={trust.explanation}>
            <Badge color={trust.color}>{trust.label}</Badge>
          </DetailRow>
          <DetailRow label="Position basis">{humanize(rec.locationBasis)}</DetailRow>
          <DetailRow label="Confidence" note={rec.confidence?.note}>
            {rec.confidence ? humanize(rec.confidence.level) : NOT_REPORTED}
          </DetailRow>
          <DetailRow label="Licence">{rec.licence}</DetailRow>
        </dl>
      </section>

      {status === 'loading' && !s ? <p className="text-[12.5px] text-muted">Reading the source&apos;s details…</p> : null}
      {error && !s ? (
        <Notice tone="caution">
          {error}{' '}
          <button type="button" className="inline-flex min-h-6 items-center underline" onClick={onRetry}>
            Try again
          </button>
        </Notice>
      ) : null}

      {s ? (
        <>
          <section>
            <h3 className={H3}>Source status</h3>
            <dl>
              <DetailRow label="Health" note={HEALTH_INFO[s.healthStatus].explanation}>
                <Badge color={HEALTH_INFO[s.healthStatus].color}>{HEALTH_INFO[s.healthStatus].label}</Badge>
              </DetailRow>
              <DetailRow label="Last request">
                <span className="tnum">{formatUtc(s.lastAttemptAt)}</span>
                {s.lastAttemptAt ? <span className="tnum text-muted"> · {formatAgo(s.lastAttemptAt, nowMs)}</span> : null}
              </DetailRow>
              <DetailRow label="Last success">
                <span className="tnum">{formatUtc(s.lastSuccessAt)}</span>
                {s.lastSuccessAt ? <span className="tnum text-muted"> · {formatAgo(s.lastSuccessAt, nowMs)}</span> : null}
              </DetailRow>
              <DetailRow label="Last error">{s.lastError ?? 'none'}</DetailRow>
              <DetailRow label="Records last read">
                <span className="tnum">{formatCount(s.lastRecordCount)}</span>
              </DetailRow>
              <DetailRow label="Failures in a row">
                <span className="tnum">{String(s.consecutiveFailures)}</span>
              </DetailRow>
            </dl>
          </section>

          <section>
            <h3 className={H3}>Access and terms</h3>
            <dl>
              <DetailRow label="Access">{AUTH_LABEL[s.authType]}</DetailRow>
              <DetailRow label="Server settings" note={s.missingEnvVars.length > 0 ? `Missing: ${s.missingEnvVars.join(', ')}` : undefined}>
                {s.requiredEnvVars.length > 0 ? s.requiredEnvVars.join(', ') : 'none needed'}
              </DetailRow>
              <DetailRow label="Updates">{DATA_MODE_LABEL[s.dataMode]}</DetailRow>
              <DetailRow label="Expected interval">{s.expectedUpdateInterval}</DetailRow>
              <DetailRow label="Coverage">{s.coverage}</DetailRow>
              <DetailRow label="Licence">{s.licence}</DetailRow>
              <DetailRow label="Commercial use" note={s.commercialNote ?? undefined}>
                {COMMERCIAL_LABEL[s.commercialUse]}
              </DetailRow>
              <DetailRow label="Attribution">{s.attribution ?? 'none required'}</DetailRow>
            </dl>
          </section>

          <section>
            <h3 className={H3}>How well this source has been checked</h3>
            <p className="text-[12.5px]">
              <strong className="font-semibold">{EVIDENCE_LEVEL_INFO[s.verification.level].label}</strong> on {s.verification.checkedOn}.
            </p>
            <p className="caption mt-0.5">{EVIDENCE_LEVEL_INFO[s.verification.level].explanation}</p>
            {s.verification.detail ? <p className="caption mt-0.5">{s.verification.detail}</p> : null}
          </section>

          {s.notes.length > 0 ? (
            <section>
              <h3 className={H3}>Notes</h3>
              <ul className="list-disc space-y-0.5 pl-4 text-[12.5px] text-muted">
                {s.notes.map((n) => (
                  <li key={n}>{n}</li>
                ))}
              </ul>
            </section>
          ) : null}

          <section>
            <h3 className={H3}>Provider links</h3>
            <ul className="space-y-1 text-[12.5px]">
              <li>
                <ExternalLinkItem href={s.documentationUrl}>Documentation</ExternalLinkItem>
              </li>
              {s.registrationUrl ? (
                <li>
                  <ExternalLinkItem href={s.registrationUrl}>Register for a key</ExternalLinkItem>
                </li>
              ) : null}
            </ul>
          </section>
        </>
      ) : null}

      <section>
        <SectionTitle right={json ? <CopyJson text={json.text} /> : undefined}>Original provider fields</SectionTitle>
        {json ? (
          <>
            <pre className="max-h-64 overflow-auto rounded-md border border-line bg-ink p-2 text-[11.5px] leading-snug">{json.text}</pre>
            {json.truncated ? <p className="caption mt-1">Cut short for display.</p> : null}
          </>
        ) : (
          <p className="caption">{status === 'loading' ? 'Reading…' : 'The provider’s original fields are not available for this record.'}</p>
        )}
      </section>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Nearby                                                              */
/* ------------------------------------------------------------------ */

function NearbyTab({ rec, nowMs }: { rec: WtRecord; nowMs: number }) {
  const { store } = useApp();
  const units = useAppState((s) => s.settings.units);
  const enabled = useAppState((s) => s.enabled);
  const layers = useAppState((s) => s.layers);
  const timeline = useAppState((s) => s.timeline);
  const historical = isHistorical(timeline);
  const hasPosition = recordPosition(rec) !== null;
  const hits = useMemo(() => {
    if (!hasPosition) return [];
    const records: WtRecord[] = [];
    for (const id of LAYER_IDS) {
      if (!enabled[id]) continue;
      records.push(...visibleAsOf(layers[id].records, id, timeline));
    }
    return nearby(rec, records, { radiusKm: 50, limit: 25 });
  }, [rec, hasPosition, enabled, layers, timeline]);
  return (
    <div className="px-2 py-3">
      {!hasPosition ? (
        <p className="px-1 text-[12.5px] text-muted">This record has no position, so nothing can be listed near it.</p>
      ) : (
        <>
          <p className="caption px-1 pb-2">
            Within 50 km, among the records {historical ? 'shown for the selected timeline moment' : 'loaded on the map right now'}. Distance only: being near says nothing about whether records are related.
          </p>
          {hits.length === 0 ? (
            <p className="px-1 text-[12.5px] text-muted">Nothing else is loaded within 50 km.</p>
          ) : (
            <ul className="space-y-0.5">
              {hits.map((h) => (
                <RecordRow
                  key={h.rec.id}
                  rec={h.rec}
                  nowMs={nowMs}
                  units={units}
                  onSelect={(r) => focusRecord(store, r)}
                  trailing={<span className="tnum shrink-0 pt-0.5 text-[11px] text-muted">{formatDistance(h.distanceKm, units)}</span>}
                />
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* The panel                                                           */
/* ------------------------------------------------------------------ */

function pickNewestRecord(listRec: WtRecord | null, detailRec: WtRecord | null): WtRecord | null {
  if (listRec && !detailRec) return listRec;
  if (!listRec && detailRec) return detailRec;
  if (!listRec || !detailRec) return null;
  const tList = Date.parse(listRec.fetchedAt);
  const tDetail = Date.parse(detailRec.fetchedAt);
  if (Number.isFinite(tDetail) && (!Number.isFinite(tList) || tDetail >= tList)) return detailRec;
  return listRec;
}

export function RecordPanel() {
  const id = useAppState((s) => s.selectedId);
  if (!id) return null;
  return <RecordPanelInner key={id} id={id} />;
}

function RecordPanelInner({ id }: { id: string }) {
  const { store, deps } = useApp();
  const selected = useAppState((s) => s.selected);
  const detail = useAppState((s) => s.detail);
  const units = useAppState((s) => s.settings.units);
  const savedIds = useAppState((s) => s.saved);
  const wall = useAppState((s) => s.wall);
  const nowMs = useNow(15_000);
  const [tab, setTab] = useState('details');
  const [override, setOverride] = useState<CameraPlayback | null>(null);
  const [wallNote, setWallNote] = useState<string | null>(null);
  const loadCtlRef = useRef<AbortController | null>(null);

  const load = useCallback(
    async (recordId: string, refresh: boolean): Promise<void> => {
      loadCtlRef.current?.abort();
      const ctl = new AbortController();
      loadCtlRef.current = ctl;
      store.set((s) => ({ detail: { id: recordId, status: 'loading', data: s.detail.id === recordId ? s.detail.data : null, error: null, atMs: s.detail.atMs } }));
      const res = await fetchRecordDetail(deps, recordId, { refresh }, ctl.signal);
      if (ctl.signal.aborted || res.kind === 'aborted' || store.get().selectedId !== recordId) return;
      if (loadCtlRef.current === ctl) loadCtlRef.current = null;
      if (res.kind === 'ok') store.set({ detail: { id: recordId, status: 'ready', data: res.data, error: null, atMs: Date.now() } });
      else store.set((s) => ({ detail: { id: recordId, status: 'failed', data: s.detail.id === recordId ? s.detail.data : null, error: describeErrors(res.errors), atMs: s.detail.atMs } }));
    },
    [store, deps],
  );

  useEffect(() => {
    void load(id, false);
    return () => {
      loadCtlRef.current?.abort();
      loadCtlRef.current = null;
    };
  }, [id, load]);

  const forThis = detail.id === id ? detail : null;
  const listRec = selected?.id === id ? selected : null;
  const detailRec = forThis?.data?.record ?? null;
  const rec: WtRecord | null = pickNewestRecord(listRec, detailRec);
  const view = useMemo(() => (rec ? describeRecord(rec, { units, nowMs }) : null), [rec, units, nowMs]);
  const local = useMemo(() => (rec && isCameraRecord(rec) ? describePlayback(rec, nowMs) : null), [rec, nowMs]);
  const playback = override ?? forThis?.data?.playback ?? local;
  const reloadRecord = useCallback(() => {
    setOverride(null);
    void load(id, true);
  }, [id, load]);

  if (!rec || !view) {
    return (
      <div className="p-3">
        <div className="flex justify-end lg:pr-8">
          <Button variant="ghost" size="iconSm" aria-label="Back to overview" onClick={() => clearSelection(store)}>
            <X size={16} />
          </Button>
        </div>
        {forThis?.status === 'failed' ? (
          <div className="mt-2 space-y-2">
            <Notice tone="caution">
              {forThis.error ?? 'This record could not be read.'} It may have left the view or been withdrawn by its provider.
            </Notice>
            <Button size="sm" onClick={reloadRecord}>
              <RefreshCw size={13} /> Try again
            </Button>
          </div>
        ) : (
          <p className="text-[12.5px] text-muted">Reading this record…</p>
        )}
      </div>
    );
  }

  const isSaved = savedIds.some((x) => x.id === rec.id);
  const onWall = wall.includes(rec.id);
  const canLocate = recordPosition(rec) !== null;
  const tabs = [
    { id: 'details', label: 'Details' },
    { id: 'source', label: 'Source' },
    { id: 'nearby', label: 'Nearby' },
  ];

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="shrink-0 border-b border-line px-3 pb-2.5 pt-3">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <p className="kicker">{view.kind}</p>
            <h2 className="mt-0.5 break-words text-[15px] font-semibold leading-snug">{view.headline}</h2>
            {view.subtitle ? <p className="mt-0.5 text-[12.5px] leading-snug text-muted">{view.subtitle}</p> : null}
          </div>
          <Button variant="ghost" size="iconSm" className="shrink-0 lg:mr-8" aria-label="Back to overview" onClick={() => clearSelection(store)}>
            <X size={16} />
          </Button>
        </div>
        <div className="mt-2 flex flex-wrap gap-1">
          {view.badges.map((b, i) => (
            <Badge key={`${b.text}-${i}`} color={b.color} title={b.hint}>
              {b.text}
            </Badge>
          ))}
        </div>
        <div className="mt-2.5 flex flex-wrap gap-1.5">
          {canLocate ? (
            <Button size="sm" onClick={() => focusRecord(store, rec)}>
              <Crosshair size={13} /> Locate
            </Button>
          ) : null}
          <Button size="sm" aria-pressed={isSaved} onClick={() => toggleSaved(store, rec, Date.now())}>
            <Bookmark size={13} fill={isSaved ? 'currentColor' : 'none'} /> {isSaved ? 'Saved' : 'Save'}
          </Button>
          {playback ? (
            <>
              <Button
                size="sm"
                aria-pressed={onWall}
                onClick={() => setWallNote(toggleWall(store, rec.id) === 'full' ? `The camera wall holds ${MAX_WALL} cameras. Remove one first.` : null)}
              >
                <LayoutGrid size={13} /> {onWall ? 'On the wall' : 'Add to camera wall'}
              </Button>
              <Button size="sm" variant="ghost" onClick={reloadRecord} disabled={forThis?.status === 'loading'}>
                <RefreshCw size={13} className={forThis?.status === 'loading' ? 'animate-spin' : ''} /> Reload
              </Button>
            </>
          ) : null}
        </div>
        {wallNote ? <Notice className="mt-2" tone="caution">{wallNote}</Notice> : null}
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {playback ? (
          <div className="px-3 pt-3">
            <CameraViewer playback={playback} onPlayback={setOverride} onNeedRecordRefresh={reloadRecord} />
          </div>
        ) : null}
        {forThis?.data?.fromStorage ? (
          <div className="px-3 pt-3">
            <Notice tone="caution">
              Stored copy. This server saved this record earlier (fetched {formatUtc(forThis.data.record.fetchedAt)}) and could not get a newer one just now, so it may be out of date.
            </Notice>
          </div>
        ) : null}
        {view.caveats.length > 0 ? (
          <div className="space-y-1.5 px-3 pt-3">
            {view.caveats.map((c) => (
              <Notice key={c} tone="caution">
                {c}
              </Notice>
            ))}
          </div>
        ) : null}
        <div className="mt-3 px-3">
          <Tabs tabs={tabs} value={tab} onChange={setTab} label="Record sections" />
        </div>
        {tab === 'details' ? <DetailsTab rec={rec} view={view} units={units} nowMs={nowMs} /> : null}
        {tab === 'source' ? <SourceTab rec={rec} detail={forThis?.data ?? null} status={forThis?.status ?? 'idle'} error={forThis?.error ?? null} onRetry={reloadRecord} nowMs={nowMs} /> : null}
        {tab === 'nearby' ? <NearbyTab rec={rec} nowMs={nowMs} /> : null}
      </div>
    </div>
  );
}
