import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { ConnectorError } from '../../src/core/errors.ts';
import { httpRequest } from '../../src/core/http.ts';
import { json, mockFetch } from '../helpers.ts';

const fast = { sleep: async () => {}, random: () => 0, retries: 2 };
const quotaBody = { error: { code: 403, message: 'quota', errors: [{ reason: 'quotaExceeded', domain: 'youtube.quota' }] } };

describe('httpRequest classifyError (provider-specific error documents)', () => {
  test('a 403 whose body says "quotaExceeded" is rate_limited, is not retried, and carries the wait', async () => {
    const { fetch, calls } = mockFetch(() => json(quotaBody, { status: 403 }));
    await assert.rejects(
      httpRequest('https://api.example.org/search?key=KEYKEYKEY1', {
        fetch,
        authenticated: true,
        ...fast,
        classifyError: (status, body) =>
          status === 403 && body.includes('quotaExceeded') ? { kind: 'rate_limited', message: 'Daily quota exhausted.', retryAfterSec: 3600 } : null,
      }),
      (e) => e instanceof ConnectorError && e.kind === 'rate_limited' && e.retryAfterSec === 3600 && e.message === 'Daily quota exhausted.' && e.status === 403,
    );
    assert.equal(calls.length, 1);
  });

  test('when the classifier declines, the default rules apply (403 with credentials = auth)', async () => {
    const { fetch } = mockFetch(() => json({ error: { errors: [{ reason: 'forbidden' }] } }, { status: 403 }));
    await assert.rejects(
      httpRequest('https://api.example.org/x', { fetch, authenticated: true, ...fast, classifyError: () => null }),
      (e) => e instanceof ConnectorError && e.kind === 'auth',
    );
  });

  test('the classifier sees at most 8 KB of an oversized error body and the request still fails cleanly', async () => {
    let seen = 0;
    const { fetch } = mockFetch(() => new Response('x'.repeat(100_000), { status: 500 }));
    await assert.rejects(
      httpRequest('https://api.example.org/x', {
        fetch,
        ...fast,
        retries: 0,
        classifyError: (_s, body) => {
          seen = body.length;
          return null;
        },
      }),
      (e) => e instanceof ConnectorError && e.kind === 'unavailable',
    );
    assert.ok(seen > 0 && seen <= 8192, `classifier saw ${seen} chars`);
  });
});
