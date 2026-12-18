import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { buildItemEnvelope, envelopeResponse, errorEnvelope, errorResponse, noRequestFailure } from '../../src/core/envelope.ts';
import type { ApiError } from '../../src/core/types.ts';

const NOW = Date.parse('2026-01-01T00:00:00Z');
const err = (code: ApiError['code']): ApiError => ({ code, message: `a ${code} message` });

describe('envelope: ok means the request was served', () => {
  test('a refused request is ok:false, with the matching HTTP status', async () => {
    for (const [code, status] of [
      ['invalid_parameter', 400],
      ['not_found', 404],
      ['unsupported', 422],
    ] as const) {
      const env = errorEnvelope([err(code)], NOW);
      assert.equal(env.ok, false, `${code} must not report ok:true`);
      assert.equal(env.data, null);
      const res = envelopeResponse(env);
      assert.equal(res.status, status);
      const body = (await res.json()) as { ok: boolean; errors: ApiError[] };
      assert.equal(body.ok, false);
      assert.equal(body.errors[0]?.code, code);
    }
  });

  test('errorResponse gives the same: status and ok agree', async () => {
    const res = errorResponse('invalid_parameter', 'bbox is too large', NOW);
    assert.equal(res.status, 400);
    assert.equal(((await res.json()) as { ok: boolean }).ok, false);
  });

  test('a provider failure with nothing to show is ok:false', () => {
    for (const code of ['auth_failed', 'rate_limited', 'provider_unavailable', 'provider_timeout', 'bad_provider_response', 'internal_error'] as const) {
      assert.equal(errorEnvelope([err(code)], NOW).ok, false, code);
    }
  });

  test('"not configured" and "disabled" are normal states: ok:true, HTTP 200, and the reason is still listed', async () => {
    for (const code of ['not_configured', 'disabled'] as const) {
      const env = errorEnvelope([err(code)], NOW);
      assert.equal(env.ok, true, code);
      const res = envelopeResponse(env);
      assert.equal(res.status, 200, code);
      assert.equal(((await res.json()) as { errors: ApiError[] }).errors[0]?.code, code);
    }
  });

  test('an item that was found is ok:true even if a side note is attached', () => {
    const env = buildItemEnvelope({ data: { id: 'x' }, errors: [err('rate_limited')], nowMs: NOW });
    assert.equal(env.ok, true);
  });

  test('one request error among normal-state errors still makes the answer ok:false', () => {
    assert.equal(noRequestFailure([err('not_configured'), err('invalid_parameter')]), false);
    assert.equal(noRequestFailure([err('not_configured'), err('disabled')]), true);
    assert.equal(noRequestFailure([]), true);
  });
});
