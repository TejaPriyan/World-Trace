/**
 * Alert rules. They run in the browser, on the records the open page has loaded, and only while the page is open:
 * nothing here sends an email or a push notification, and the interface says so. An alert reports that a record
 * matched a rule, with the record's own trust label and time. It never says an event is confirmed.
 */
import type { BBox, DataCategory, TrustBasis, WtRecord } from '../core/types.ts';
import { bboxContains, haversineKm } from '../core/geo.ts';
import { placeById } from '../core/places.ts';
import type { DescribeOptions } from './describe.ts';
import { oneLiner } from './describe.ts';
import { isEmergency, recordPosition } from './features.ts';
import { formatCoord } from './format.ts';
import { recordTimeMs } from './timeline.ts';
import { LAYER_BY_ID } from './ui-layers.ts';
import type { LayerId } from './ui-layers.ts';

export type AlertArea =
  | { kind: 'anywhere' }
  | { kind: 'box'; bbox: BBox; label: string }
  | { kind: 'circle'; lon: number; lat: number; radiusKm: number; label: string };

export const ALERT_CATEGORIES = ['earthquake', 'warning', 'fire', 'aircraft', 'news', 'cyber'] as const;
export type AlertCategory = (typeof ALERT_CATEGORIES)[number];

export interface AlertRule {
  id: string;
  name: string;
  enabled: boolean;
  createdAt: string;
  category: AlertCategory;
  area: AlertArea;
  /** earthquake */
  minMagnitude?: number;
  /** warning: 1 minor, 2 moderate, 3 severe, 4 extreme */
  minSeverity?: number;
  /** fire, in megawatts */
  minFrpMw?: number;
  /** news and cyber: a word or phrase in the headline or catalogue entry */
  keyword?: string;
  /** Records older than this (by the provider's own time) never match. */
  maxAgeMin: number;
}

export interface AlertEvent {
  key: string;
  ruleId: string;
  ruleName: string;
  recordId: string;
  category: DataCategory;
  title: string;
  detail: string;
  trust: TrustBasis;
  sourceName: string;
  /** The provider's time for the record, or null. */
  recordTime: string | null;
  /** When this browser raised the alert. */
  raisedAt: string;
  position: [number, number] | null;
}

export const CATEGORY_FOR_ALERT: Readonly<Record<AlertCategory, readonly DataCategory[]>> = {
  earthquake: ['earthquake'],
  warning: ['warning'],
  fire: ['fire'],
  aircraft: ['aircraft'],
  news: ['news'],
  cyber: ['cyber'],
};

export const SEVERITY_LABEL: Readonly<Record<number, string>> = { 1: 'Minor or green', 2: 'Moderate', 3: 'Severe or orange', 4: 'Extreme or red' };

/** NWS severity words and GDACS alert colours on one scale. 0 when the record says nothing usable. */
export function severityRank(rec: WtRecord): number {
  const m = rec.meta as { severity?: unknown; alertLevel?: unknown };
  const word = String(m.severity ?? m.alertLevel ?? '').toLowerCase();
  switch (word) {
    case 'minor':
    case 'green':
      return 1;
    case 'moderate':
      return 2;
    case 'severe':
    case 'orange':
      return 3;
    case 'extreme':
    case 'red':
      return 4;
    default:
      return 0;
  }
}

export function inArea(area: AlertArea, pos: [number, number] | null): boolean {
  if (area.kind === 'anywhere') return true;
  if (!pos) return false; // a record with no position cannot be inside an area
  if (area.kind === 'box') return bboxContains(area.bbox, pos[0], pos[1]);
  return haversineKm(area.lat, area.lon, pos[1], pos[0]) <= area.radiusKm;
}

/** Why a rule would flood or never fire, or null when it is sound. */
export function validateRule(rule: AlertRule): string | null {
  if (!rule.name.trim()) return 'Give the rule a name.';
  if (!(rule.maxAgeMin >= 1 && rule.maxAgeMin <= 60 * 24 * 7)) return 'Maximum age must be between 1 minute and 7 days.';
  if (rule.category === 'fire' && rule.area.kind === 'anywhere') return 'Fire detections are numerous. Choose an area for this rule.';
  if (rule.category === 'aircraft' && rule.area.kind === 'anywhere') return 'Aircraft are only loaded for the area on screen. Choose an area for this rule.';
  if ((rule.category === 'news' || rule.category === 'cyber') && rule.area.kind !== 'anywhere') return 'News headlines and vulnerability entries have no map position, so this rule cannot use an area.';
  if ((rule.category === 'news' || rule.category === 'cyber') && !rule.keyword?.trim()) return 'Enter a word or phrase to look for.';
  if (rule.area.kind === 'circle' && !(rule.area.radiusKm > 0 && rule.area.radiusKm <= 5000)) return 'The radius must be between 1 and 5,000 km.';
  if (rule.category === 'earthquake' && rule.minMagnitude !== undefined && !(rule.minMagnitude >= 0 && rule.minMagnitude <= 10)) return 'Magnitude must be between 0 and 10.';
  return null;
}

function matches(rule: AlertRule, rec: WtRecord, nowMs: number): boolean {
  if (!CATEGORY_FOR_ALERT[rule.category].includes(rec.category)) return false;
  const t = recordTimeMs(rec);
  if (t === null) return false; // without the provider's time there is no way to say it is recent
  if (nowMs - t > rule.maxAgeMin * 60_000 || t - nowMs > 10 * 60_000) return false;
  if (!inArea(rule.area, recordPosition(rec))) return false;
  const m = rec.meta as Record<string, unknown>;
  switch (rule.category) {
    case 'earthquake': {
      const mag = typeof m.mag === 'number' ? m.mag : null;
      return mag !== null && mag >= (rule.minMagnitude ?? 0);
    }
    case 'warning':
      return severityRank(rec) >= (rule.minSeverity ?? 1);
    case 'fire': {
      const frp = typeof m.frpMw === 'number' ? m.frpMw : 0;
      return frp >= (rule.minFrpMw ?? 0);
    }
    case 'aircraft':
      return isEmergency(m as Parameters<typeof isEmergency>[0]);
    case 'news':
    case 'cyber': {
      const needle = (rule.keyword ?? '').trim().toLowerCase();
      if (!needle) return false;
      const hay = rec.category === 'news' ? rec.title : [rec.title, m.cveId, m.vendorProject, m.product, m.vulnerabilityName].filter((x) => typeof x === 'string').join(' ');
      return hay.toLowerCase().includes(needle);
    }
  }
}

export const MAX_EVENTS_PER_RULE = 10;
export const MAX_SEEN_KEYS = 600;

export interface EvaluateResult {
  events: AlertEvent[];
  /** The seen keys to keep, oldest first, trimmed to MAX_SEEN_KEYS. */
  seen: string[];
}

/** Which rule-and-record pairs are new since `seen`. Pure: the caller stores the result. */
export function evaluateRules(rules: readonly AlertRule[], records: readonly WtRecord[], seen: readonly string[], nowMs: number, describe: DescribeOptions): EvaluateResult {
  const seenSet = new Set(seen);
  const nextSeen = [...seen];
  const events: AlertEvent[] = [];
  for (const rule of rules) {
    if (!rule.enabled || validateRule(rule) !== null) continue;
    let raised = 0;
    for (const rec of records) {
      if (!matches(rule, rec, nowMs)) continue;
      const key = `${rule.id}|${rec.id}`;
      if (seenSet.has(key)) continue;
      seenSet.add(key);
      nextSeen.push(key); // remembered even past the cap on events, so a flood is not replayed next time
      if (raised >= MAX_EVENTS_PER_RULE) continue;
      raised++;
      events.push({
        key,
        ruleId: rule.id,
        ruleName: rule.name,
        recordId: rec.id,
        category: rec.category,
        title: rec.title,
        detail: oneLiner(rec, describe),
        trust: rec.trust,
        sourceName: rec.sourceName,
        recordTime: rec.observedAt ?? rec.publishedAt,
        raisedAt: new Date(nowMs).toISOString(),
        position: recordPosition(rec),
      });
    }
  }
  return { events, seen: nextSeen.slice(-MAX_SEEN_KEYS) };
}

export function newRuleId(nowMs: number, rand: () => number = Math.random): string {
  return `rule-${nowMs.toString(36)}-${Math.floor(rand() * 36 ** 4).toString(36)}`;
}

/* ------------------------------------------------------------------ */
/* Describing and building rules, for the rule builder.                */
/* ------------------------------------------------------------------ */

export const MAX_RULES = 50;

export const CATEGORY_NAME: Readonly<Record<AlertCategory, string>> = {
  earthquake: 'Earthquakes',
  warning: 'Official warnings',
  fire: 'Satellite fire detections',
  aircraft: 'Aircraft emergencies',
  news: 'News headlines',
  cyber: 'Exploited vulnerabilities (CISA)',
};

/** How far back a new rule looks, in minutes, until the person changes it. */
export const DEFAULT_MAX_AGE_MIN: Readonly<Record<AlertCategory, number>> = { earthquake: 1440, warning: 1440, fire: 360, aircraft: 30, news: 360, cyber: 10_080 };

export const MAX_AGE_CHOICES: readonly { min: number; label: string }[] = [
  { min: 15, label: '15 minutes' },
  { min: 30, label: '30 minutes' },
  { min: 60, label: '1 hour' },
  { min: 360, label: '6 hours' },
  { min: 1440, label: '24 hours' },
  { min: 4320, label: '3 days' },
  { min: 10_080, label: '7 days' },
];

/** The layer whose loaded records a rule is checked against. A rule can only match what that layer holds. */
export const ALERT_LAYER: Readonly<Record<AlertCategory, LayerId>> = {
  earthquake: 'earthquakes',
  warning: 'events',
  fire: 'fires',
  aircraft: 'flights',
  news: 'news',
  cyber: 'cyber',
};

export interface RuleNeeds {
  layer: LayerId;
  layerLabel: string;
  layerOn: boolean;
  /** The layer is read only for the map area on screen, so the rule can match only while its area is in view. */
  viewOnly: boolean;
}

export function ruleNeeds(rule: AlertRule, enabled: Readonly<Record<LayerId, boolean>>): RuleNeeds {
  const layer = ALERT_LAYER[rule.category];
  const ui = LAYER_BY_ID[layer];
  return { layer, layerLabel: ui.label, layerOn: enabled[layer] === true, viewOnly: ui.usesArea };
}

/** "15 min", "1 h", "24 h", "3 d". */
export function formatAgeMin(min: number): string {
  const m = Math.round(min);
  if (m < 60) return `${m} min`;
  if (m < 2880) return m % 60 === 0 ? `${m / 60} h` : `${(m / 60).toFixed(1)} h`;
  return m % 1440 === 0 ? `${m / 1440} d` : `${(m / 1440).toFixed(1)} d`;
}

export function describeArea(area: AlertArea): string {
  switch (area.kind) {
    case 'anywhere':
      return 'anywhere';
    case 'box':
      return `inside ${area.label}`;
    case 'circle':
      return `within ${area.radiusKm} km of ${area.label}`;
  }
}

/** What a rule looks for, apart from where and how recent. */
function whatParts(rule: AlertRule): string[] {
  const parts: string[] = [CATEGORY_NAME[rule.category]];
  switch (rule.category) {
    case 'earthquake':
      parts.push(rule.minMagnitude !== undefined && rule.minMagnitude > 0 ? `magnitude ${rule.minMagnitude} or more` : 'any magnitude');
      break;
    case 'warning': {
      const level = rule.minSeverity ?? 1;
      parts.push(`severity "${SEVERITY_LABEL[level] ?? level}" or higher`);
      break;
    }
    case 'fire':
      parts.push(rule.minFrpMw !== undefined && rule.minFrpMw > 0 ? `${rule.minFrpMw} MW or more` : 'any intensity');
      break;
    case 'aircraft':
      parts.push('emergency squawk or emergency flag');
      break;
    case 'news':
    case 'cyber':
      parts.push(`containing "${(rule.keyword ?? '').trim()}"`);
      break;
  }
  return parts;
}

/** One line for the rules list, in the rule's own terms. */
export function describeRule(rule: AlertRule): string {
  const parts = whatParts(rule);
  if (rule.category !== 'news' && rule.category !== 'cyber') parts.push(describeArea(rule.area));
  parts.push(`provider time within the last ${formatAgeMin(rule.maxAgeMin)}`);
  return parts.join(' · ');
}

export type AreaChoice = 'anywhere' | 'view' | 'circle' | 'place';

/** The rule builder's fields, as the person typed them. `buildRule` turns them into a rule or says what is wrong. */
export interface RuleForm {
  name: string;
  category: AlertCategory;
  area: AreaChoice;
  /** A place id, for `area: 'place'`. */
  placeId: string;
  radiusKm: string;
  minMagnitude: string;
  minSeverity: string;
  minFrpMw: string;
  keyword: string;
  maxAgeMin: string;
}

/** Which ways of choosing an area make sense for a kind of rule. */
export function areaChoicesFor(category: AlertCategory): readonly AreaChoice[] {
  if (category === 'news' || category === 'cyber') return ['anywhere'];
  if (category === 'fire' || category === 'aircraft') return ['view', 'circle', 'place'];
  return ['anywhere', 'view', 'circle', 'place'];
}

export function emptyForm(category: AlertCategory = 'earthquake'): RuleForm {
  return {
    name: '',
    category,
    area: areaChoicesFor(category)[0] ?? 'anywhere',
    placeId: '',
    radiusKm: '300',
    minMagnitude: '5',
    minSeverity: '3',
    minFrpMw: '',
    keyword: '',
    maxAgeMin: String(DEFAULT_MAX_AGE_MIN[category]),
  };
}

/** Change what the rule watches, keeping what was typed and fixing what no longer applies. */
export function switchCategory(form: RuleForm, category: AlertCategory): RuleForm {
  const choices = areaChoicesFor(category);
  return {
    ...form,
    category,
    area: choices.includes(form.area) ? form.area : (choices[0] ?? 'anywhere'),
    maxAgeMin: String(DEFAULT_MAX_AGE_MIN[category]),
  };
}

export interface BuildContext {
  nowMs: number;
  /** The map as it is now; the "map view" and "around the map centre" areas are taken from it. */
  view: { center: [number, number]; bbox: BBox } | null;
  id?: string;
}

export interface BuiltRule {
  rule: AlertRule | null;
  error: string | null;
}

const MAX_NAME = 120;

type Parsed = { value: number | null; bad: boolean };
function parseNumber(text: string): Parsed {
  const t = text.trim();
  if (t === '') return { value: null, bad: false };
  const n = Number(t);
  return Number.isFinite(n) ? { value: n, bad: false } : { value: null, bad: true };
}

const fail = (error: string): BuiltRule => ({ rule: null, error });

/**
 * Turn the builder's fields into a rule, or say what is wrong in words the person can act on. A blank threshold means
 * "no threshold", not zero; a name left blank is made from what the rule looks for.
 */
export function buildRule(form: RuleForm, ctx: BuildContext): BuiltRule {
  let area: AlertArea;
  switch (form.area) {
    case 'anywhere':
      area = { kind: 'anywhere' };
      break;
    case 'view': {
      if (!ctx.view) return fail('The map has not loaded yet, so there is no view to use.');
      const [w, s, e, n] = ctx.view.bbox;
      area = { kind: 'box', bbox: [w, s, e, n], label: `the map view when this rule was made (${w.toFixed(1)}, ${s.toFixed(1)} to ${e.toFixed(1)}, ${n.toFixed(1)})` };
      break;
    }
    case 'circle': {
      if (!ctx.view) return fail('The map has not loaded yet, so there is no centre to use.');
      const r = parseNumber(form.radiusKm);
      if (r.value === null) return fail('Enter the radius in kilometres.');
      area = { kind: 'circle', lon: ctx.view.center[0], lat: ctx.view.center[1], radiusKm: r.value, label: `the map centre when this rule was made (${formatCoord(ctx.view.center[0], ctx.view.center[1], 2)})` };
      break;
    }
    case 'place': {
      const p = placeById(form.placeId);
      if (!p) return fail('Choose a country or state.');
      area = { kind: 'box', bbox: p.bbox, label: `${p.name} (an approximate rectangle, not the border)` };
      break;
    }
  }

  const rule: AlertRule = { id: ctx.id ?? newRuleId(ctx.nowMs), name: '', enabled: true, createdAt: new Date(ctx.nowMs).toISOString(), category: form.category, area, maxAgeMin: 0 };

  const age = parseNumber(form.maxAgeMin);
  if (age.value === null) return fail('Choose how recent a record must be.');
  rule.maxAgeMin = age.value;

  switch (form.category) {
    case 'earthquake': {
      const m = parseNumber(form.minMagnitude);
      if (m.bad) return fail('Magnitude must be a number, or left blank for any size.');
      if (m.value !== null) rule.minMagnitude = m.value;
      break;
    }
    case 'warning': {
      const v = parseNumber(form.minSeverity);
      if (v.value === null || v.bad || ![1, 2, 3, 4].includes(v.value)) return fail('Choose a severity from 1 to 4.');
      rule.minSeverity = v.value;
      break;
    }
    case 'fire': {
      const f = parseNumber(form.minFrpMw);
      if (f.bad || (f.value !== null && f.value < 0)) return fail('Fire intensity must be a number of megawatts, 0 or more, or left blank.');
      if (f.value !== null) rule.minFrpMw = f.value;
      break;
    }
    case 'aircraft':
      break;
    case 'news':
    case 'cyber': {
      const k = form.keyword.trim();
      if (k.length > MAX_NAME) return fail(`Keep the word or phrase under ${MAX_NAME} characters.`);
      if (k) rule.keyword = k;
      break;
    }
  }

  const typed = form.name.trim();
  if (typed.length > MAX_NAME) return fail(`Keep the name under ${MAX_NAME} characters.`);
  rule.name = typed || whatParts(rule).join(', ');

  const error = validateRule(rule);
  return error ? fail(error) : { rule, error: null };
}
