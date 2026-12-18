/**
 * A minimal declaration of the part of the "pg" package this project uses.
 *
 * It is used ONLY by tsconfig.core.json (through `paths`), so the core type check can run where npm packages cannot be
 * installed. The full project (tsconfig.json, `npm run typecheck`) does not map "pg" here: it uses the real @types/pg.
 */
export interface QueryResult {
  rows: unknown[];
  rowCount: number | null;
}

export class Pool {
  constructor(config?: Record<string, unknown>);
  query(text: string, values?: unknown[]): Promise<QueryResult>;
  end(): Promise<void>;
  on(event: 'error', listener: (err: Error) => void): this;
}
