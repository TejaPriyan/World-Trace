/**
 * True for a YYYY-MM-DD string that is a real calendar date. `Date` can silently roll an impossible day over into the
 * next month ("2026-02-30" becomes 2 March), so a round trip is checked instead of trusting the parse.
 */
export function isCalendarDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00.000Z`);
  return Number.isFinite(d.getTime()) && d.toISOString().startsWith(s);
}
