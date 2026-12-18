import type { ApiErrorCode } from './types.ts';

export type ConnectorErrorKind =
  | 'not_configured'
  | 'auth'
  | 'rate_limited'
  | 'unavailable'
  | 'timeout'
  | 'bad_response'
  | 'unsupported'
  | 'not_found'
  | 'invalid_request'
  | 'internal';

export interface ConnectorErrorInit {
  sourceId?: string;
  status?: number;
  hint?: string;
  retryAfterSec?: number;
  docsUrl?: string;
  cause?: unknown;
}

/**
 * The only error type connectors should throw on purpose. The messages are shown to users, so they
 * must never contain secrets, stack traces or raw upstream bodies.
 */
export class ConnectorError extends Error {
  readonly kind: ConnectorErrorKind;
  readonly sourceId: string | undefined;
  readonly status: number | undefined;
  readonly hint: string | undefined;
  readonly retryAfterSec: number | undefined;
  readonly docsUrl: string | undefined;

  constructor(kind: ConnectorErrorKind, message: string, init: ConnectorErrorInit = {}) {
    super(message, init.cause !== undefined ? { cause: init.cause } : undefined);
    this.name = 'ConnectorError';
    this.kind = kind;
    this.sourceId = init.sourceId;
    this.status = init.status;
    this.hint = init.hint;
    this.retryAfterSec = init.retryAfterSec;
    this.docsUrl = init.docsUrl;
  }
}

export function connectorErrorToApiCode(kind: ConnectorErrorKind): ApiErrorCode {
  switch (kind) {
    case 'not_configured':
      return 'not_configured';
    case 'auth':
      return 'auth_failed';
    case 'rate_limited':
      return 'rate_limited';
    case 'timeout':
      return 'provider_timeout';
    case 'bad_response':
      return 'bad_provider_response';
    case 'unsupported':
      return 'unsupported';
    case 'not_found':
      return 'not_found';
    case 'invalid_request':
      return 'invalid_parameter';
    case 'internal':
      return 'internal_error';
    case 'unavailable':
    default:
      return 'provider_unavailable';
  }
}
