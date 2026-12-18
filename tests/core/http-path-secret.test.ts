/**
 * NASA FIRMS puts its key in the URL path, where the by-name masking of query parameters cannot see it. The caller
 * declares such a key in `secrets`, and httpRequest must mask it in the URL it reports back.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { isCalendarDate } from '../../src/core/calendar.ts';
import { httpRequest } from '../../src/core/http.ts';
import { mockFetch, text } from '../helpers.ts';

const KEY = 'k3y-abcdef-0123456789';

describe('httpRequest: a secret placed in the URL path', () => {
  test('is sent to the provider but masked in the URL that is reported back', async () => {
    const { fetch, calls } = mockFetch(() => text('ok'));
    const res = await httpRequest(`https://provider.test/api/${KEY}/data?format=csv`, { fetch, secrets: [KEY] });
    assert.equal(calls[0]?.url, `https://provider.test/api/${KEY}/data?format=csv`, 'the real key is what goes on the wire');
    assert.equal(res.url, 'https://provider.test/api/[REDACTED]/data?format=csv');
  });

  test('query parameters are still masked by name, in the same request', async () => {
    const { fetch } = mockFetch(() => text('ok'));
    const res = await httpRequest(`https://provider.test/api/${KEY}/data?key=other-secret-value&format=csv`, { fetch, secrets: [KEY] });
    assert.equal(res.url, 'https://provider.test/api/[REDACTED]/data?key=[REDACTED]&format=csv');
  });

  test('a path key that was not declared is not guessed at, which is why connectors must declare it', async () => {
    const { fetch } = mockFetch(() => text('ok'));
    const res = await httpRequest(`https://provider.test/api/${KEY}/data`, { fetch });
    assert.ok(res.url.includes(KEY));
  });

  test('a failure message names the host only, never the path', async () => {
    const { fetch } = mockFetch(() => new Error(`connect ECONNREFUSED https://provider.test/api/${KEY}/data`));
    await assert.rejects(httpRequest(`https://provider.test/api/${KEY}/data`, { fetch, secrets: [KEY], retries: 0 }), (e: unknown) => {
      assert.ok(e instanceof Error);
      assert.ok(!e.message.includes(KEY));
      return true;
    });
  });
});

describe('isCalendarDate', () => {
  test('accepts real dates, including 29 February in a leap year', () => {
    assert.ok(isCalendarDate('2026-10-29'));
    assert.ok(isCalendarDate('2028-02-29'));
    assert.ok(isCalendarDate('2026-12-31'));
  });
  test('rejects dates that Date would silently roll over, and anything not shaped like a date', () => {
    assert.ok(!isCalendarDate('2026-02-29'));
    assert.ok(!isCalendarDate('2026-02-30'));
    assert.ok(!isCalendarDate('2026-04-31'));
    assert.ok(!isCalendarDate('2026-13-01'));
    assert.ok(!isCalendarDate('2026-00-10'));
    assert.ok(!isCalendarDate('2026-10-00'));
    assert.ok(!isCalendarDate('2026-1-5'));
    assert.ok(!isCalendarDate('29/10/2026'));
    assert.ok(!isCalendarDate('2026-10-29T00:00:00Z'));
    assert.ok(!isCalendarDate(''));
  });
});
