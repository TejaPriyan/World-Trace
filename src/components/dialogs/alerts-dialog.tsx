'use client';
/**
 * Alerts: the rules the person has made, the alerts they raised, and a builder for new rules.
 *
 * Alerts are checked in this browser, against the records this page has loaded, and only while the page is open.
 * Nothing is emailed or pushed. An alert says a record matched a rule; it never says an event is confirmed.
 */
import { useEffect, useMemo, useState } from 'react';
import { COUNTRIES, PLACES, placeById } from '@/core/places';
import { FOCUS_ZOOM, focusById } from '@/lib/actions';
import type { AlertEvent, AlertRule, AreaChoice, RuleForm } from '@/lib/alerts';
import {
  ALERT_CATEGORIES,
  CATEGORY_NAME,
  MAX_AGE_CHOICES,
  MAX_RULES,
  SEVERITY_LABEL,
  areaChoicesFor,
  buildRule,
  describeRule,
  emptyForm,
  ruleNeeds,
  switchCategory,
  validateRule,
} from '@/lib/alerts';
import { toggleLayer } from '@/lib/app-store';
import { formatAgo, formatUtc } from '@/lib/format';
import { TRUST_INFO } from '@/lib/trust';
import { useApp, useAppState, useNow } from '../app-context';
import { Plus, Trash2 } from '../icons';
import { Badge, Button, Dialog, FIELD_CLASS, Field, Notice, Switch, Tabs } from '../ui/primitives';

const AREA_LABEL: Readonly<Record<AreaChoice, string>> = {
  anywhere: 'Anywhere',
  view: 'The map view as it is now',
  circle: 'Around the map centre',
  place: 'A country or state',
};

const COUNTRY_OPTIONS = [...COUNTRIES].sort((a, b) => a.name.localeCompare(b.name));
const REGION_OPTIONS = PLACES.filter((p) => p.kind === 'region')
  .map((p) => {
    const parentName = p.parent ? (placeById(`country:${p.parent}`)?.name ?? placeById(p.parent)?.name ?? p.parent) : 'region';
    return { id: p.id, label: `${p.name} (${parentName})` };
  })
  .sort((a, b) => a.label.localeCompare(b.label));

function EventRow({ e, nowMs }: { e: AlertEvent; nowMs: number }) {
  const { store } = useApp();
  const trust = TRUST_INFO[e.trust];
  return (
    <li>
      <button
        type="button"
        onClick={() => focusById(store, e.recordId, e.position, FOCUS_ZOOM[e.category] ?? 9)}
        className="w-full rounded-md border border-line/85 bg-raised/35 px-3 py-2 text-left transition-colors hover:border-line hover:bg-raised"
      >
        <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <Badge color={trust.color} title={trust.explanation}>
            {trust.label}
          </Badge>
          <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-fg">{e.title}</span>
        </span>
        <span className="mt-0.5 block text-[12px] text-muted">{e.detail}</span>
        <span className="tnum mt-1 block text-[11.5px] text-muted">
          Rule &ldquo;{e.ruleName}&rdquo; · {e.sourceName} · {e.recordTime ? `provider time ${formatUtc(e.recordTime)}` : 'no provider time'} · raised {formatAgo(e.raisedAt, nowMs)}
        </span>
      </button>
    </li>
  );
}

function RuleRow({ rule }: { rule: AlertRule }) {
  const { store } = useApp();
  const layers = useAppState((s) => s.enabled);
  const needs = ruleNeeds(rule, layers);
  const invalid = validateRule(rule);
  const setEnabled = (on: boolean): void => store.set((s) => ({ rules: s.rules.map((r) => (r.id === rule.id ? { ...r, enabled: on } : r)) }));
  return (
    <li className="rounded-md border border-line/85 bg-raised/30 px-3 py-2.5">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <p className="text-[13px] font-medium text-fg">{rule.name}</p>
          <p className="mt-0.5 text-[12px] leading-snug text-muted">{describeRule(rule)}</p>
        </div>
        <Switch label={`Rule "${rule.name}" is on`} checked={rule.enabled} onChange={setEnabled} />
        <Button size="iconSm" variant="ghost" aria-label={`Delete the rule "${rule.name}"`} onClick={() => store.set((s) => ({ rules: s.rules.filter((r) => r.id !== rule.id) }))}>
          <Trash2 size={14} aria-hidden="true" />
        </Button>
      </div>
      {invalid ? <p className="mt-1.5 text-[12px] text-caution">This rule is not valid and is skipped: {invalid}</p> : null}
      {rule.enabled && !invalid && !needs.layerOn ? (
        <p className="mt-1.5 text-[12px] text-caution">
          The {needs.layerLabel} layer is off, so this rule cannot match anything.{' '}
          <button type="button" className="inline-flex min-h-6 items-center underline" onClick={() => toggleLayer(store, needs.layer, true)}>
            Switch it on
          </button>
        </p>
      ) : null}
      {rule.enabled && !invalid && needs.layerOn && needs.viewOnly ? <p className="mt-1 text-[11.5px] text-muted">This layer loads only the map area on screen, so the rule can match only while its area is in view.</p> : null}
    </li>
  );
}

function RuleBuilder({ onDone, onCancel }: { onDone: () => void; onCancel: (() => void) | null }) {
  const { store } = useApp();
  const view = useAppState((s) => s.view);
  const layers = useAppState((s) => s.enabled);
  const count = useAppState((s) => s.rules.length);
  const [form, setForm] = useState<RuleForm>(() => emptyForm());
  const [previewNowMs] = useState(() => Date.now());
  const set = (patch: Partial<RuleForm>): void => setForm((f) => ({ ...f, ...patch }));

  const built = useMemo(() => buildRule(form, { nowMs: previewNowMs, view: view ? { center: view.center, bbox: view.bbox } : null }), [form, view, previewNowMs]);
  const needs = built.rule ? ruleNeeds(built.rule, layers) : null;
  const areas = areaChoicesFor(form.category);
  const full = count >= MAX_RULES;

  const add = (): void => {
    // Built again now so the id and the creation time are those of this moment, not of the last keystroke.
    const fresh = buildRule(form, { nowMs: Date.now(), view: view ? { center: view.center, bbox: view.bbox } : null });
    if (!fresh.rule) return;
    const rule = fresh.rule;
    store.set((s) => ({ rules: s.rules.length >= MAX_RULES ? s.rules : [...s.rules, rule] }));
    setForm(emptyForm());
    onDone();
  };

  return (
    <form
      className="space-y-3 rounded-md border border-line p-3"
      aria-label="New alert rule"
      onSubmit={(e) => {
        e.preventDefault();
        add();
      }}
    >
      <h3 className="kicker">New rule</h3>

      <Field label="What to watch" htmlFor="wt-rule-category">
        <select
          id="wt-rule-category"
          className={FIELD_CLASS}
          value={form.category}
          onChange={(e) => {
            const category = e.target.value as RuleForm['category'];
            setForm((f) => switchCategory(f, category));
          }}
        >
          {ALERT_CATEGORIES.map((c) => (
            <option key={c} value={c}>
              {CATEGORY_NAME[c]}
            </option>
          ))}
        </select>
      </Field>

      {form.category === 'earthquake' ? (
        <Field label="Smallest magnitude" htmlFor="wt-rule-mag" hint="Leave blank for any size. Magnitudes are the catalogue's own and may be revised.">
          <input id="wt-rule-mag" className={FIELD_CLASS} inputMode="decimal" placeholder="any" value={form.minMagnitude} onChange={(e) => set({ minMagnitude: e.target.value })} />
        </Field>
      ) : null}
      {form.category === 'warning' ? (
        <Field label="Lowest severity" htmlFor="wt-rule-sev" hint="Weather-service words and GDACS colours are put on one scale. A warning with no severity never matches.">
          <select id="wt-rule-sev" className={FIELD_CLASS} value={form.minSeverity} onChange={(e) => set({ minSeverity: e.target.value })}>
            {[1, 2, 3, 4].map((n) => (
              <option key={n} value={String(n)}>
                {SEVERITY_LABEL[n]}
              </option>
            ))}
          </select>
        </Field>
      ) : null}
      {form.category === 'fire' ? (
        <Field label="Smallest intensity, in megawatts" htmlFor="wt-rule-frp" hint="Fire radiative power as the satellite product reports it. Leave blank for any. A detection is heat seen from orbit, not a confirmed fire.">
          <input id="wt-rule-frp" className={FIELD_CLASS} inputMode="decimal" placeholder="any" value={form.minFrpMw} onChange={(e) => set({ minFrpMw: e.target.value })} />
        </Field>
      ) : null}
      {form.category === 'aircraft' ? (
        <p className="text-[12px] leading-snug text-muted">Matches an aircraft sending the emergency code 7500, 7600 or 7700, or one the provider flags as an emergency. A code is a signal, not proof: it is sometimes set by mistake or in a test.</p>
      ) : null}
      {form.category === 'news' || form.category === 'cyber' ? (
        <Field
          label="Word or phrase"
          htmlFor="wt-rule-kw"
          hint={form.category === 'news' ? 'Looks in the headline only. A match means a report mentions it. It does not confirm anything.' : 'Looks in the CVE id, vendor, product and name of catalogue entries.'}
        >
          <input id="wt-rule-kw" className={FIELD_CLASS} value={form.keyword} onChange={(e) => set({ keyword: e.target.value })} />
        </Field>
      ) : null}

      {areas.length > 1 ? (
        <Field label="Where" htmlFor="wt-rule-area">
          <select id="wt-rule-area" className={FIELD_CLASS} value={form.area} onChange={(e) => set({ area: e.target.value as AreaChoice })}>
            {areas.map((a) => (
              <option key={a} value={a}>
                {AREA_LABEL[a]}
              </option>
            ))}
          </select>
        </Field>
      ) : (
        <p className="text-[12px] leading-snug text-muted">These records have no map position, so a rule for them cannot be limited to an area.</p>
      )}
      {form.area === 'circle' && areas.includes('circle') ? (
        <Field label="Radius, in kilometres" htmlFor="wt-rule-radius" hint="Measured from where the map centre is when you add the rule.">
          <input id="wt-rule-radius" className={FIELD_CLASS} inputMode="decimal" value={form.radiusKm} onChange={(e) => set({ radiusKm: e.target.value })} />
        </Field>
      ) : null}
      {form.area === 'place' && areas.includes('place') ? (
        <Field label="Country or state" htmlFor="wt-rule-place" hint="A country or state is matched by an approximate rectangle around it, not by its border, so a point just outside the border can match.">
          <select id="wt-rule-place" className={FIELD_CLASS} value={form.placeId} onChange={(e) => set({ placeId: e.target.value })}>
            <option value="">Choose…</option>
            <optgroup label="States and regions">
              {REGION_OPTIONS.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ))}
            </optgroup>
            <optgroup label="Countries">
              {COUNTRY_OPTIONS.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </optgroup>
          </select>
        </Field>
      ) : null}

      <Field label="Only records from the last" htmlFor="wt-rule-age" hint="Counted from the provider's own time for the record, not from when this page first saw it. A record with no time never matches.">
        <select id="wt-rule-age" className={FIELD_CLASS} value={form.maxAgeMin} onChange={(e) => set({ maxAgeMin: e.target.value })}>
          {MAX_AGE_CHOICES.map((a) => (
            <option key={a.min} value={String(a.min)}>
              {a.label}
            </option>
          ))}
        </select>
      </Field>

      <Field label="Name" htmlFor="wt-rule-name" hint="Optional. Left blank, the rule is named from what it looks for.">
        <input id="wt-rule-name" className={FIELD_CLASS} maxLength={120} placeholder={built.rule?.name ?? ''} value={form.name} onChange={(e) => set({ name: e.target.value })} />
      </Field>

      {built.rule ? (
        <p className="rounded-md bg-raised px-2.5 py-2 text-[12px] leading-snug">
          <span className="font-medium">This rule will alert on: </span>
          {describeRule(built.rule)}
        </p>
      ) : (
        <p className="text-[12px] leading-snug text-caution" role="status">
          {built.error}
        </p>
      )}
      {needs && !needs.layerOn ? (
        <Notice tone="caution">
          The {needs.layerLabel} layer is off. A rule only looks at records a layer has loaded, so this one will not alert until the layer is on.{' '}
          <button type="button" className="inline-flex min-h-6 items-center underline" onClick={() => toggleLayer(store, needs.layer, true)}>
            Switch it on
          </button>
        </Notice>
      ) : null}
      {needs && needs.layerOn && needs.viewOnly ? <p className="text-[11.5px] leading-snug text-muted">This layer loads only the map area on screen, so the rule can match only while its area is in view.</p> : null}
      {full ? <p className="text-[12px] text-caution">You have reached the limit of {MAX_RULES} rules. Delete one to add another.</p> : null}

      <div className="flex gap-2">
        <Button type="submit" variant="solid" disabled={!built.rule || full}>
          <Plus size={14} aria-hidden="true" /> Add rule
        </Button>
        {onCancel ? (
          <Button onClick={onCancel}>Cancel</Button>
        ) : null}
      </div>
    </form>
  );
}

function AlertsBody() {
  const { store } = useApp();
  const rules = useAppState((s) => s.rules);
  const events = useAppState((s) => s.alertEvents);
  const unread = useAppState((s) => s.alertsUnread);
  const nowMs = useNow(15_000);
  const [tab, setTab] = useState(() => (store.get().rules.length === 0 ? 'rules' : 'alerts'));
  const [building, setBuilding] = useState(() => store.get().rules.length === 0);

  // Looking at the list is reading it, including alerts that arrive while it is open.
  useEffect(() => {
    if (unread !== 0) store.set({ alertsUnread: 0 });
  }, [unread, store]);

  const tabs = [
    { id: 'alerts', label: 'Alerts', count: events.length },
    { id: 'rules', label: 'Rules', count: rules.length },
  ];

  return (
    <div className="space-y-3 p-3">
      <Notice tone="info">
        Alerts are checked in this browser, against the records this page has loaded, and only while it is open. Nothing is emailed or sent to your phone. An alert says a record matched your rule, with the record&rsquo;s own trust label and time. It never says an event is confirmed.
      </Notice>
      <Tabs tabs={tabs} value={tab} onChange={setTab} label="Alerts sections" />

      {tab === 'alerts' ? (
        <section aria-label="Alerts raised" className="space-y-2">
          {events.length === 0 ? (
            <p className="text-[12.5px] text-muted">
              {rules.length === 0
                ? 'No alerts yet, and no rules to raise them. Add a rule in the Rules tab.'
                : 'No alerts yet. When a loaded record matches one of your rules while this page is open, it appears here.'}
            </p>
          ) : (
            <>
              <div className="flex items-center justify-between gap-2">
                <p className="text-[12.5px] text-muted">Newest first. Choose one to see the record.</p>
                <Button size="sm" onClick={() => store.set({ alertEvents: [] })}>
                  Clear the list
                </Button>
              </div>
              <ul className="space-y-1.5">
                {events.map((e) => (
                  <EventRow key={e.key} e={e} nowMs={nowMs} />
                ))}
              </ul>
              <p className="text-[11.5px] text-muted">Clearing the list does not make the same records alert again: this browser remembers which it has already raised.</p>
            </>
          )}
        </section>
      ) : null}

      {tab === 'rules' ? (
        <section aria-label="Alert rules" className="space-y-2">
          {rules.length > 0 ? (
            <ul className="space-y-1.5">
              {rules.map((r) => (
                <RuleRow key={r.id} rule={r} />
              ))}
            </ul>
          ) : (
            <p className="text-[12.5px] text-muted">No rules yet.</p>
          )}
          {building ? (
            <RuleBuilder onDone={() => setBuilding(false)} onCancel={rules.length > 0 ? () => setBuilding(false) : null} />
          ) : (
            <Button onClick={() => setBuilding(true)}>
              <Plus size={14} aria-hidden="true" /> New rule
            </Button>
          )}
        </section>
      ) : null}
    </div>
  );
}

export function AlertsDialog() {
  const { store } = useApp();
  const open = useAppState((s) => s.dialog === 'alerts');
  return (
    <Dialog open={open} onClose={() => store.set((s) => (s.dialog === 'alerts' ? { dialog: null } : {}))} title="Alerts">
      <AlertsBody />
    </Dialog>
  );
}
