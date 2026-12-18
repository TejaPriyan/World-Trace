/** The clock and timers the page's background jobs use, so tests can drive them by hand. */
export interface TimerEnv {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}
