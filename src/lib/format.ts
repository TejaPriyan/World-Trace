/**
 * Turning numbers and timestamps into text. A missing value is always "not reported", never zero or a blank.
 */

export type Units = 'metric' | 'imperial';

export const NOT_REPORTED = 'not reported';

const isNum = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);

export function formatAgo(iso: string | null | undefined, nowMs: number): string {
  if (!iso) return NOT_REPORTED;
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return NOT_REPORTED;
  const sec = Math.round((nowMs - t) / 1000);
  if (sec < -90) return `in ${spanText(-sec)}`; // a timestamp in the future: say so, do not hide it
  if (sec < 5) return 'just now';
  return `${spanText(sec)} ago`;
}

function spanText(sec: number): string {
  if (sec < 90) return `${sec} s`;
  const min = Math.round(sec / 60);
  if (min < 90) return `${min} min`;
  const h = sec / 3600;
  if (h < 36) return `${h.toFixed(h < 10 ? 1 : 0)} h`;
  const d = sec / 86_400;
  return `${d.toFixed(d < 10 ? 1 : 0)} d`;
}

/** "29 Oct 2026, 12:00:00 UTC". */
export function formatUtc(iso: string | null | undefined): string {
  if (!iso) return NOT_REPORTED;
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return NOT_REPORTED;
  const p = (n: number): string => String(n).padStart(2, '0');
  const mon = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getUTCMonth()] ?? '';
  return `${d.getUTCDate()} ${mon} ${d.getUTCFullYear()}, ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} UTC`;
}

/** "12:04:33" in UTC, for the clock. */
export function formatClock(ms: number): string {
  const d = new Date(ms);
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}

export function formatCoord(lon: number, lat: number, digits = 4): string {
  const ns = lat >= 0 ? 'N' : 'S';
  const ew = lon >= 0 ? 'E' : 'W';
  return `${Math.abs(lat).toFixed(digits)}° ${ns}, ${Math.abs(lon).toFixed(digits)}° ${ew}`;
}

export function formatCount(n: number | null | undefined): string {
  if (!isNum(n)) return NOT_REPORTED;
  return new Intl.NumberFormat('en-US').format(n);
}

/** Short form for the status bar: 1 204 becomes "1.2k". */
export function formatCompact(n: number): string {
  if (n < 1000) return String(n);
  if (n < 10_000) return `${(n / 1000).toFixed(1)}k`;
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

export function formatAltitude(m: number | null | undefined, units: Units): string {
  if (!isNum(m)) return NOT_REPORTED;
  return units === 'imperial' ? `${Math.round(m * 3.280839895).toLocaleString('en-US')} ft` : `${Math.round(m).toLocaleString('en-US')} m`;
}

export function formatSpeedMs(ms: number | null | undefined, units: Units): string {
  if (!isNum(ms)) return NOT_REPORTED;
  return units === 'imperial' ? `${Math.round(ms * 1.943844)} kt` : `${Math.round(ms * 3.6)} km/h`;
}

export function formatSpeedKnots(kn: number | null | undefined, units: Units): string {
  if (!isNum(kn)) return NOT_REPORTED;
  return units === 'imperial' ? `${kn.toFixed(1)} kt` : `${(kn * 1.852).toFixed(1)} km/h`;
}

export function formatSpeedKmh(kmh: number | null | undefined, units: Units): string {
  if (!isNum(kmh)) return NOT_REPORTED;
  return units === 'imperial' ? `${Math.round(kmh / 1.609344)} mph` : `${Math.round(kmh)} km/h`;
}

export function formatVerticalRate(ms: number | null | undefined, units: Units): string {
  if (!isNum(ms)) return NOT_REPORTED;
  const v = units === 'imperial' ? Math.round(ms * 196.850394) : Math.round(ms * 10) / 10;
  const unit = units === 'imperial' ? 'ft/min' : 'm/s';
  return `${v > 0 ? '+' : ''}${v} ${unit}`;
}

export function formatTemp(c: number | null | undefined, units: Units): string {
  if (!isNum(c)) return NOT_REPORTED;
  return units === 'imperial' ? `${Math.round(c * 1.8 + 32)}°F` : `${Math.round(c)}°C`;
}

export function formatLength(m: number | null | undefined, units: Units): string {
  if (!isNum(m)) return NOT_REPORTED;
  return units === 'imperial' ? `${Math.round(m * 3.280839895)} ft` : `${Math.round(m)} m`;
}

export function formatDistance(km: number, units: Units): string {
  if (units === 'imperial') {
    const mi = km / 1.609344;
    return mi < 10 ? `${mi.toFixed(1)} mi` : `${Math.round(mi)} mi`;
  }
  return km < 10 ? `${km.toFixed(1)} km` : `${Math.round(km)} km`;
}

export function formatDegrees(deg: number | null | undefined): string {
  if (!isNum(deg)) return NOT_REPORTED;
  return `${Math.round(deg)}°`;
}

/** "wildfire_open" becomes "Wildfire open". */
export function humanize(s: string | null | undefined): string {
  if (!s) return NOT_REPORTED;
  const t = s.replace(/[_-]+/g, ' ').trim();
  return t.charAt(0).toUpperCase() + t.slice(1);
}

export function formatBool(b: boolean | null | undefined, yes = 'yes', no = 'no'): string {
  return b === true ? yes : b === false ? no : NOT_REPORTED;
}

export function orNotReported(s: string | null | undefined): string {
  return s ? s : NOT_REPORTED;
}
