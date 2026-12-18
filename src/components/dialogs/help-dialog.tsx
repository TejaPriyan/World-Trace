'use client';
/**
 * Help: how to read what is on the map (trust, freshness, camera labels), what each layer shows, and what this
 * application does not do. The limits are listed plainly, because a map that looks complete invites trust it has not earned.
 */
import { useState } from 'react';
import { formatDuration } from '@/core/playback';
import { PALETTE } from '@/lib/theme';
import { FRESHNESS_INFO, MEDIA_BADGE_COLOR, TRUST_INFO, TRUST_ORDER } from '@/lib/trust';
import { UI_LAYERS } from '@/lib/ui-layers';
import { useApp, useAppState } from '../app-context';
import { Badge, Dialog, Tabs } from '../ui/primitives';

const CAMERA_LABELS: readonly { badge: string; text: string }[] = [
  { badge: 'LIVE', text: 'A video stream whose playlist was checked just now and whose newest piece of video is recent.' },
  { badge: 'STREAM', text: 'The provider offers a video stream, but nothing has confirmed it is playing. It is not called live until it is checked.' },
  { badge: 'NOT LIVE', text: 'The provider offers a stream, but the check says it does not look live, for example because it stopped updating.' },
  { badge: 'LIVE · YOUTUBE', text: 'A YouTube broadcast that allows embedding. YouTube said it was live when last asked; it may have ended since.' },
  { badge: 'SNAPSHOT', text: 'A still image that the provider refreshes. It is never shown as live video, however often it changes.' },
  { badge: 'TIME-LAPSE', text: 'Made by the provider from past images. It is not live.' },
  { badge: 'PLAYER LINK', text: "The provider's own player or page. What it shows has not been verified here." },
  { badge: 'OFFLINE', text: 'The provider says this camera is out of service.' },
  { badge: 'UNVERIFIED', text: 'Nothing confirms what this camera offers, so it is not shown as live.' },
];

const HAS_SPACE = UI_LAYERS.some((l) => l.group === 'space' || l.categories.includes('satellite') || l.categories.includes('launch'));
const HAS_AIR_QUALITY = UI_LAYERS.some((l) => l.categories.includes('air_quality'));

const LIMITS: readonly { title: string; text: string }[] = [
  { title: 'This is not a safety or warning service', text: 'WORLDTRACE shows what public sources publish, some minutes after they publish it. For warnings that affect you, rely on the official service for your area.' },
  { title: 'A missing record is not evidence', text: 'Aircraft and ships appear only where a receiver or provider picked them up, and cameras only where a provider lists one. An empty map area can mean nothing is there or that no source covers it. Each empty layer says which.' },
  { title: 'Fire detections are heat seen from orbit', text: 'A detection is a satellite seeing a hot spot. It is not a confirmed fire, and it can be an industrial source or a burn that was planned.' },
  { title: 'Headlines are reports, not facts', text: 'News items are what outlets published, found by a search or feed service. They have no map position and are never placed on the map.' },
  { title: 'Cameras are not copied', text: "Camera video and images load straight from each provider into your browser. WORLDTRACE does not re-host them, and a provider can move or remove a stream at any time." },
  {
    title: 'The timeline filters events only',
    text: `Dragging it back filters event layers (earthquakes, hazards, warnings, fires, headlines, disease outbreaks and vulnerabilities) by their own times. Live and reference layers (aircraft, ships, cameras, weather, airports, economic indicators${HAS_AIR_QUALITY ? ', air quality' : ''}${HAS_SPACE ? ', satellites and launches' : ''}) always show the latest data, because this browser does not keep their history.`,
  },
  { title: 'Alerts work only while the page is open', text: 'They are checked in this browser against what it has loaded. Nothing is emailed or pushed to a phone, and nothing runs when the tab is closed.' },
  { title: 'Search is not an address search', text: 'It finds countries and states it knows, records the server is holding, and airports. It does not look up streets or addresses.' },
  { title: 'Nearby is not a cause', text: 'When records of different kinds are close in place and time they are listed together. That says nothing about whether one caused or explains another.' },
  { title: 'Unknown stays unknown', text: 'When a source does not report a value the panel says "not reported". Nothing is filled in with a guess, and positions between observations are never invented.' },
  ...(HAS_AIR_QUALITY
    ? [
        {
          title: 'Air quality combines local sensors and model grids',
          text: 'Community particulate sensors are directly observed readings whose accuracy depends on mounting and calibration. Fallback air-quality values are model estimates and labelled Estimated.',
        },
      ]
    : []),
  HAS_SPACE
    ? {
        title: 'Orbital tracks are calculated and launch times can move',
        text: 'Station positions from CelesTrak are propagated from published orbital elements and labelled Calculated (except direct ISS telemetry). Upcoming launches reflect published NET schedules and can slip or hold.',
      }
    : { title: 'Space is not built yet', text: 'There are no satellite or launch layers in this version.' },
];

const SHORTCUTS: readonly { keys: string; does: string }[] = [
  { keys: '/ or Ctrl/Cmd + K', does: 'Go to the search box' },
  { keys: 'Esc', does: 'Close the open dialog, menu, layer panel, search results or record selection' },
];

function Swatch({ color }: { color: string }) {
  return <span className="mt-[5px] inline-block h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: color, boxShadow: `0 0 0 2px ${color}24` }} aria-hidden="true" />;
}

function ReadingTab() {
  return (
    <div className="space-y-4">
      <section aria-label="Trust labels" className="rounded-md border border-line/80 bg-raised/25 p-3">
        <h3 className="kicker mb-1.5">Where a record comes from</h3>
        <p className="mb-2 text-[12.5px] leading-snug text-muted">Every record carries one of these. It says who observed or said something, not how sure anyone is.</p>
        <ul className="space-y-2">
          {TRUST_ORDER.map((t) => {
            const info = TRUST_INFO[t];
            return (
              <li key={t} className="flex gap-2.5">
                <span className="w-[132px] shrink-0 pt-px">
                  <Badge color={info.color}>{info.label}</Badge>
                </span>
                <span className="text-[12.5px] leading-snug text-muted">{info.explanation}</span>
              </li>
            );
          })}
        </ul>
      </section>

      <section aria-label="Freshness" className="rounded-md border border-line/80 bg-raised/25 p-3">
        <h3 className="kicker mb-1.5">How recent it is</h3>
        <ul className="space-y-2">
          {(Object.keys(FRESHNESS_INFO) as (keyof typeof FRESHNESS_INFO)[]).map((k) => {
            const info = FRESHNESS_INFO[k];
            return (
              <li key={k} className="flex gap-2.5">
                <span className="w-[132px] shrink-0 pt-px">
                  <Badge color={info.color}>{info.label}</Badge>
                </span>
                <span className="text-[12.5px] leading-snug text-muted">{info.explanation}</span>
              </li>
            );
          })}
        </ul>
      </section>

      <section aria-label="Camera labels" className="rounded-md border border-line/80 bg-raised/25 p-3">
        <h3 className="kicker mb-1.5">Camera labels</h3>
        <ul className="space-y-2">
          {CAMERA_LABELS.map((c) => (
            <li key={c.badge} className="flex gap-2.5">
              <span className="w-[132px] shrink-0 pt-px">
                <Badge color={MEDIA_BADGE_COLOR[c.badge] ?? PALETTE.unverified}>{c.badge}</Badge>
              </span>
              <span className="text-[12.5px] leading-snug text-muted">{c.text}</span>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}

function LayersTab() {
  return (
    <ul className="space-y-2" aria-label="Layers">
      {UI_LAYERS.map((l) => (
        <li key={l.id} className="flex gap-2.5 rounded-md border border-line/80 bg-raised/25 px-3 py-2.5">
          <Swatch color={l.swatch} />
          <div className="min-w-0 flex-1">
            <p className="text-[13px] font-medium text-fg">{l.label}</p>
            <p className="mt-0.5 text-[12.5px] leading-snug text-muted">{l.blurb}</p>
            {l.legend.length > 0 ? (
              <ul className="mt-1.5 space-y-0.5">
                {l.legend.map((e) => (
                  <li key={e.label} className="flex items-center gap-1.5 text-[12px] text-muted">
                    <span className="inline-block h-2 w-2 shrink-0 rounded-full" style={{ background: e.color }} aria-hidden="true" />
                    {e.label}
                  </li>
                ))}
              </ul>
            ) : null}
            <p className="tnum mt-1.5 text-[11.5px] text-muted">
              {l.streamable ? 'Live stream when available, otherwise read' : 'Read'} every {formatDuration(l.pollSec)}
              {l.usesArea ? ' · only for the area on screen' : ''}
              {l.minZoom !== null ? ` · from zoom ${l.minZoom}` : ''}
              {!l.showsOnMap ? ' · listed, not drawn on the map' : ''}
            </p>
          </div>
        </li>
      ))}
    </ul>
  );
}

function LimitsTab({ openHealth }: { openHealth: () => void }) {
  return (
    <div className="space-y-4">
      <ul className="space-y-2" aria-label="What this application does not do">
        {LIMITS.map((l) => (
          <li key={l.title} className="rounded-md border border-line/80 bg-raised/25 px-3 py-2">
            <p className="text-[13px] font-medium text-fg">{l.title}</p>
            <p className="mt-0.5 text-[12.5px] leading-snug text-muted">{l.text}</p>
          </li>
        ))}
      </ul>
      <p className="text-[12.5px] leading-snug text-muted">
        How well each source has been checked, and whether it is answering right now, is on the{' '}
        <button type="button" className="inline-flex min-h-6 items-center text-reported underline" onClick={openHealth}>
          source health
        </button>{' '}
        screen.
      </p>
      <section aria-label="Keyboard shortcuts" className="rounded-md border border-line/80 bg-raised/25 p-3">
        <h3 className="kicker mb-1.5">Keyboard</h3>
        <ul className="space-y-1.5">
          {SHORTCUTS.map((s) => (
            <li key={s.keys} className="flex flex-wrap items-center gap-2 text-[12.5px]">
              <kbd className="min-w-[2.25rem] rounded border border-line bg-ink px-1.5 py-0.5 text-center text-[11.5px] text-fg">{s.keys}</kbd>
              <span className="text-muted">{s.does}</span>
            </li>
          ))}
        </ul>
      </section>
      <p className="text-[11.5px] leading-snug text-muted">WORLDTRACE is an independent project. It is not affiliated with any data provider named in it; their names and marks belong to them.</p>
    </div>
  );
}

function HelpBody() {
  const { store } = useApp();
  const [tab, setTab] = useState('reading');
  const tabs = [
    { id: 'reading', label: 'Reading the map' },
    { id: 'layers', label: 'Layers' },
    { id: 'limits', label: 'Limits' },
  ];
  return (
    <div className="space-y-3 p-3">
      <p className="text-[12.5px] leading-snug text-muted">WORLDTRACE puts public data on one map and says, for each record, where it came from and how recent it is. It does not turn a report into a fact.</p>
      <Tabs tabs={tabs} value={tab} onChange={setTab} label="Help sections" />
      {tab === 'reading' ? <ReadingTab /> : null}
      {tab === 'layers' ? <LayersTab /> : null}
      {tab === 'limits' ? <LimitsTab openHealth={() => store.set({ dialog: 'health' })} /> : null}
    </div>
  );
}

export function HelpDialog() {
  const { store } = useApp();
  const open = useAppState((s) => s.dialog === 'help');
  return (
    <Dialog open={open} onClose={() => store.set((s) => (s.dialog === 'help' ? { dialog: null } : {}))} title="Help" wide>
      <HelpBody />
    </Dialog>
  );
}
