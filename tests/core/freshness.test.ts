import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { FreshnessRule } from '../../src/core/freshness.ts';
import { restampFreshness } from '../../src/core/freshness.ts';
import type { FreshnessState } from '../../src/core/types.ts';

const NOW = Date.parse('2026-06-10T12:00:00Z');
const POLICY = { liveWithinSec: 15 * 60, staleAfterSec: 2 * 3600, expireAfterSec: 24 * 3600 };
const FEED: FreshnessRule = { basis: 'feed', policy: POLICY };
const OBSERVED: FreshnessRule = { basis: 'observed', policy: POLICY };

const ago = (sec: number): string => new Date(NOW - sec * 1000).toISOString();
const rec = (freshness: FreshnessState, observedSecAgo: number | null, fetchedSecAgo: number) => ({
  freshness,
  observedAt: observedSecAgo === null ? null : ago(observedSecAgo),
  fetchedAt: ago(fetchedSecAgo),
  title: 'a record',
});

describe('restampFreshness: a held copy only gets older', () => {
  test('an observed record is judged again by its own observation time', () => {
    assert.equal(restampFreshness(rec('live', 60, 30), OBSERVED, NOW).freshness, 'live');
    assert.equal(restampFreshness(rec('live', 3 * 3600, 30), OBSERVED, NOW).freshness, 'stale', 'observed three hours ago');
    assert.equal(restampFreshness(rec('live', 2 * 86400, 30), OBSERVED, NOW).freshness, 'expired');
    assert.equal(restampFreshness(rec('live', null, 30), OBSERVED, NOW).freshness, 'unknown', 'no observation time means unknown, never live');
  });

  test('a feed record is aged by when it was fetched: a copy from two days ago is not "live"', () => {
    // It was "live" when fetched (the feed was current), but that was two days ago.
    const old = restampFreshness(rec('live', 5 * 86400, 2 * 86400), FEED, NOW);
    assert.equal(old.freshness, 'expired');
    assert.equal(restampFreshness(rec('live', 5 * 86400, 3 * 3600), FEED, NOW).freshness, 'stale');
    assert.equal(restampFreshness(rec('live', 5 * 86400, 3600), FEED, NOW).freshness, 'recent');
  });

  test('a feed copy that is still recent keeps the state it had, and the event age does not count', () => {
    // The event is five days old, but the feed that listed it was fetched a minute ago.
    assert.equal(restampFreshness(rec('live', 5 * 86400, 60), FEED, NOW).freshness, 'live');
  });

  test('a copy is never reported as fresher than it was when fetched', () => {
    // Fetched a minute ago from a feed that was already stale: it stays stale.
    assert.equal(restampFreshness(rec('stale', 1, 60), FEED, NOW).freshness, 'stale');
    assert.equal(restampFreshness(rec('expired', 1, 60), FEED, NOW).freshness, 'expired');
  });

  test('"unknown" stays unknown, and a source without a rule is left exactly as it is', () => {
    assert.equal(restampFreshness(rec('unknown', null, 60), FEED, NOW).freshness, 'unknown');
    const reference = rec('unknown', null, 365 * 86400);
    assert.equal(restampFreshness(reference, null, NOW), reference, 'the same object comes back');
    assert.equal(restampFreshness(reference, undefined, NOW), reference);
  });

  test('the input record is never modified', () => {
    const original = rec('live', 5 * 86400, 2 * 86400);
    const before = JSON.stringify(original);
    restampFreshness(original, FEED, NOW);
    assert.equal(JSON.stringify(original), before);
  });
});
