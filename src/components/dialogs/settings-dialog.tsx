'use client';
/**
 * Settings: display units, map shape, basemap colour, live updates, and what this browser keeps. Everything here is
 * the person's own choice, stored in their own browser, and none of it is a secret.
 */
import { useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { resetPersonalData } from '@/lib/actions';
import type { Settings } from '@/lib/app-store';
import { MAX_WALL } from '@/lib/app-store';
import { DEFAULT_ATTRIBUTION } from '@/lib/map-style';
import { STORAGE_KEY, clearPrefs } from '@/lib/persist';
import { useApp, useAppState } from '../app-context';
import { BASEMAP } from '../basemap';
import { browserStorage } from '../storage';
import { Button, Dialog, Notice, Row, Segmented, Switch } from '../ui/primitives';

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-2 px-4 py-3.5" aria-label={title}>
      <h3 className="kicker">{title}</h3>
      {children}
    </section>
  );
}

/** A setting with its control on the right and what it does underneath. */
function Setting({ label, note, children }: { label: string; note: string; children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-3 rounded-md border border-line/70 bg-raised/25 px-3 py-2.5">
      <div className="min-w-0 flex-1">
        <p className="text-[13px] font-medium text-fg">{label}</p>
        <p className="mt-0.5 text-[12px] leading-snug text-muted">{note}</p>
      </div>
      <div className="shrink-0 pt-0.5">{children}</div>
    </div>
  );
}

function SettingsBody() {
  const { store } = useApp();
  const settings = useAppState((s) => s.settings);
  const rules = useAppState((s) => s.rules.length);
  const saved = useAppState((s) => s.saved.length);
  const wall = useAppState((s) => s.wall.length);
  const [confirming, setConfirming] = useState(false);
  const [cleared, setCleared] = useState(false);
  const storing = useMemo(() => browserStorage() !== null, []);
  const patch = (p: Partial<Settings>): void => store.set((s) => ({ settings: { ...s.settings, ...p } }));

  return (
    <div className="divide-y divide-line">
      <Section title="Display">
        <Setting label="Units" note="Altitude, speed, distance and temperature in the record panels. Values are converted for display only; the source's own figures are never altered.">
          <Segmented
            label="Units"
            value={settings.units}
            onChange={(units) => patch({ units })}
            options={[
              { id: 'metric', label: 'Metric' },
              { id: 'imperial', label: 'Imperial' },
            ]}
          />
        </Setting>
        <Setting label="Map shape" note="A globe, or the flat web-map projection. Flat is easier to compare distances on; the globe shows how far apart places really are.">
          <Segmented
            label="Map shape"
            value={settings.projection}
            onChange={(projection) => patch({ projection })}
            options={[
              { id: 'globe', label: 'Globe' },
              { id: 'mercator', label: 'Flat map' },
            ]}
          />
        </Setting>
        <Setting
          label="Dark basemap"
          note={BASEMAP.canDarken ? 'Recolours the basemap to the dark palette in this browser. The map data is the same either way.' : 'Your own map style is shown exactly as it is, so this cannot change it.'}
        >
          <Switch label="Dark basemap" checked={settings.darkBasemap && BASEMAP.canDarken} disabled={!BASEMAP.canDarken} onChange={(darkBasemap) => patch({ darkBasemap })} />
        </Setting>
      </Section>

      <Section title="Updates">
        <Setting
          label="Live stream"
          note="On: fast-changing layers arrive over one live connection when this browser can open it. Off: each layer asks the server again on its own schedule. Nothing is requested while this tab is hidden."
        >
          <Switch label="Live stream" checked={settings.useStream} onChange={(useStream) => patch({ useStream })} />
        </Setting>
      </Section>

      <Section title="Map credits">
        <p className="text-[12.5px] leading-snug text-muted">{BASEMAP.note}</p>
        {BASEMAP.custom ? null : (
          <p className="text-[12.5px]">
            {DEFAULT_ATTRIBUTION.map((a, i) => (
              <span key={a.url}>
                {i > 0 ? ' · ' : ''}
                <a href={a.url} target="_blank" rel="noopener noreferrer" className="text-reported hover:underline">
                  {a.label}
                </a>
              </span>
            ))}
          </p>
        )}
      </Section>

      <Section title="On this device">
        <p className="text-[12.5px] leading-snug text-muted">
          Your choices are kept in this browser only: the settings above, which layers are on, alert rules and the alerts they raised, saved items and the camera wall. Records, camera images and keys are never stored.
        </p>
        {storing ? null : <Notice tone="caution">This browser is blocking storage, so your choices last only until the page is closed.</Notice>}
        <dl className="rounded-md border border-line/70 bg-raised/25 px-3 py-1.5">
          <Row label="Alert rules">
            <span className="tnum">{rules}</span>
          </Row>
          <Row label="Saved items">
            <span className="tnum">{saved}</span>
          </Row>
          <Row label="Camera wall">
            <span className="tnum">
              {wall} of {MAX_WALL}
            </span>
          </Row>
          <Row label="Stored under">
            <code className="text-[11.5px]">{STORAGE_KEY}</code>
          </Row>
        </dl>
        {cleared ? <Notice tone="info">Saved data cleared. Settings are back to their defaults.</Notice> : null}
        {confirming ? (
          <div className="space-y-2 pt-1">
            <p className="text-[12.5px]">Remove everything stored here and reset the settings above? This cannot be undone.</p>
            <div className="flex gap-2">
              <Button
                variant="danger"
                size="sm"
                onClick={() => {
                  resetPersonalData(store);
                  clearPrefs(browserStorage());
                  setConfirming(false);
                  setCleared(true);
                }}
              >
                Yes, clear it
              </Button>
              <Button size="sm" onClick={() => setConfirming(false)}>
                Keep it
              </Button>
            </div>
          </div>
        ) : (
          <div className="pt-1">
            <Button
              variant="danger"
              size="sm"
              onClick={() => {
                setCleared(false);
                setConfirming(true);
              }}
            >
              Clear saved data
            </Button>
          </div>
        )}
      </Section>
    </div>
  );
}

export function SettingsDialog() {
  const { store } = useApp();
  const open = useAppState((s) => s.dialog === 'settings');
  return (
    <Dialog open={open} onClose={() => store.set((s) => (s.dialog === 'settings' ? { dialog: null } : {}))} title="Settings">
      <SettingsBody />
    </Dialog>
  );
}
