import type { ConnectorError, ConnectorErrorKind } from './errors.ts';
import type { HealthStatus } from './types.ts';
import { redactText } from './redact.ts';
import { truncate } from './guards.ts';

export interface SourceRuntimeState {
  sourceId: string;
  status: HealthStatus;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
  lastErrorKind: ConnectorErrorKind | null;
  consecutiveFailures: number;
  lastRecordCount: number | null;
  lastSkipped: number | null;
  /** The provider's own "generated/updated" stamp from the last good response, when it supplies one. */
  lastProviderTimestamp: string | null;
  lastDurationMs: number | null;
  lastMessage: string | null;
  /** Number of real upstream attempts in this process (cache hits do not count). */
  attempts: number;
}

export function statusForError(kind: ConnectorErrorKind): HealthStatus {
  switch (kind) {
    case 'not_configured':
      return 'not_configured';
    case 'auth':
      return 'misconfigured';
    case 'rate_limited':
      return 'rate_limited';
    default:
      return 'unavailable';
  }
}

/** Per-process record of what each source actually did. The status dashboard is driven only by this. */
export class HealthStore {
  private readonly states = new Map<string, SourceRuntimeState>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  private iso(): string {
    return new Date(this.now()).toISOString();
  }

  private ensure(id: string): SourceRuntimeState {
    let s = this.states.get(id);
    if (!s) {
      s = {
        sourceId: id,
        status: 'idle',
        lastAttemptAt: null,
        lastSuccessAt: null,
        lastError: null,
        lastErrorKind: null,
        consecutiveFailures: 0,
        lastRecordCount: null,
        lastSkipped: null,
        lastProviderTimestamp: null,
        lastDurationMs: null,
        lastMessage: null,
        attempts: 0,
      };
      this.states.set(id, s);
    }
    return s;
  }

  get(id: string): SourceRuntimeState | undefined {
    return this.states.get(id);
  }

  all(): SourceRuntimeState[] {
    return [...this.states.values()];
  }

  markAttempt(id: string): void {
    const s = this.ensure(id);
    s.lastAttemptAt = this.iso();
    s.attempts += 1;
  }

  recordSuccess(
    id: string,
    info: { recordCount: number; skipped?: number; providerTimestamp?: string | null; durationMs: number; message?: string | null },
  ): void {
    const s = this.ensure(id);
    s.status = 'working';
    s.lastSuccessAt = this.iso();
    s.lastError = null;
    s.lastErrorKind = null;
    s.consecutiveFailures = 0;
    s.lastRecordCount = info.recordCount;
    s.lastSkipped = info.skipped ?? 0;
    s.lastProviderTimestamp = info.providerTimestamp ?? null;
    s.lastDurationMs = info.durationMs;
    s.lastMessage = info.message ?? null;
  }

  recordFailure(id: string, err: ConnectorError, durationMs?: number, secrets: readonly string[] = []): void {
    const s = this.ensure(id);
    s.status = statusForError(err.kind);
    s.lastError = truncate(redactText(err.message, secrets), 300);
    s.lastErrorKind = err.kind;
    s.consecutiveFailures += 1;
    if (durationMs !== undefined) s.lastDurationMs = durationMs;
    s.lastMessage = s.lastError;
  }

  setStatus(id: string, status: HealthStatus, message?: string | null): void {
    const s = this.ensure(id);
    s.status = status;
    if (message !== undefined) s.lastMessage = message;
  }
}
