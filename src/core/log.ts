import { redactObject, redactText } from './redact.ts';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
  child(fields: Record<string, unknown>): Logger;
}

export interface LoggerOptions {
  level?: LogLevel;
  /** Secret values that must never appear in log output. */
  secrets?: readonly string[];
  sink?: (line: string, level: LogLevel) => void;
  base?: Record<string, unknown>;
  now?: () => number;
}

function defaultSink(line: string, level: LogLevel): void {
  if (level === 'error' || level === 'warn') console.error(line);
  else console.log(line);
}

/** Structured JSON logger. Every message and field passes through the redactor before it is written. */
export function createLogger(opts: LoggerOptions = {}): Logger {
  const min = ORDER[opts.level ?? 'info'];
  const secrets = opts.secrets ?? [];
  const sink = opts.sink ?? defaultSink;
  const now = opts.now ?? Date.now;

  function make(base: Record<string, unknown>): Logger {
    const emit = (level: LogLevel, msg: string, fields?: Record<string, unknown>): void => {
      if (ORDER[level] < min) return;
      const body = redactObject({ ...base, ...fields }, secrets) as Record<string, unknown>;
      sink(
        JSON.stringify({ ts: new Date(now()).toISOString(), level, msg: redactText(msg, secrets), ...body }),
        level,
      );
    };
    return {
      debug: (m, f) => emit('debug', m, f),
      info: (m, f) => emit('info', m, f),
      warn: (m, f) => emit('warn', m, f),
      error: (m, f) => emit('error', m, f),
      child: (f) => make({ ...base, ...f }),
    };
  }
  return make(opts.base ?? {});
}

export const silentLogger: Logger = createLogger({ sink: () => {} });
