/**
 * Plain-language labels for the fields of a source description (how it is accessed, how it updates, what its licence
 * allows). The `Record<...>` types make the compiler insist that every value of the underlying union has a label.
 */
import type { AuthType, CommercialUse, DataMode } from '../core/registry.ts';

export const AUTH_LABEL: Readonly<Record<AuthType, string>> = {
  none: 'No key needed',
  api_key_header: 'API key, sent in a header by the server',
  api_key_query: 'API key, added to the request by the server',
  api_key_path: 'API key, part of the request address, added by the server',
  api_key_message: 'API key, sent in the first message of a WebSocket by the server',
  oauth2_client_credentials: 'OAuth 2 client credentials, handled by the server',
  registration_required: 'Registration required',
};

export const DATA_MODE_LABEL: Readonly<Record<DataMode, string>> = {
  realtime_stream: 'Real-time stream',
  near_realtime: 'Near real time (polled)',
  periodic: 'Published periodically',
  static_reference: 'Static reference data',
  calculated: 'Calculated by WORLDTRACE',
  directory: 'A directory of providers',
};

export const COMMERCIAL_LABEL: Readonly<Record<CommercialUse, string>> = {
  yes: 'Commercial use is allowed',
  no: 'Not for commercial use',
  conditional: 'Commercial use has conditions',
  unknown: 'Commercial terms not confirmed',
};

/** The JSON of a provider's original fields, cut to a length the panel can show. */
export function previewJson(value: unknown, maxChars = 6000): { text: string; truncated: boolean } {
  let text: string;
  try {
    text = JSON.stringify(value, null, 2) ?? '';
  } catch {
    return { text: 'The original fields could not be shown.', truncated: false };
  }
  if (text.length <= maxChars) return { text, truncated: false };
  return { text: `${text.slice(0, maxChars)}\n…`, truncated: true };
}
