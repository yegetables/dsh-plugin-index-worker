import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BACKOFF_CAP_MS, ENRICH_BATCH, LEASE_MS, REVALIDATE_MS, TTL_MS,
  backoffDelayMs, defaultRefreshState, entryRetryDelayMs, isLeaseActive, isStale,
  shouldTriggerRefresh, stateAfterFailure, stateAfterSuccess, syntheticRetryDelayMs, type RefreshState,
} from "../src/policy.ts";

const T0 = 1_800_000_000_000;

test("TTL is 12h and defaults are consistent", () => {
  assert.equal(TTL_MS, 12 * 60 * 60 * 1000);
  assert.equal(LEASE_MS, 5 * 60 * 1000);
  assert.equal(REVALIDATE_MS, 7 * 24 * 60 * 60 * 1000);
  assert.equal(ENRICH_BATCH, 10);
  const state = defaultRefreshState();
  assert.equal(state.consecutiveFailures, 0);
  assert.equal(isLeaseActive(state, T0), false);
});

test("seed (builtAt=0) is stale; fresh cache is not; boundary is stale", () => {
  assert.equal(isStale(0, T0), true);
  assert.equal(isStale(T0, T0 + TTL_MS - 1), false);
  assert.equal(isStale(T0, T0 + TTL_MS), true);
  assert.equal(isStale(T0, T0 + TTL_MS + 1), true);
});

test("only access-triggered stale cache with no lease/backoff triggers refresh", () => {
  const state = defaultRefreshState();
  // fresh cache: never refresh
  assert.equal(shouldTriggerRefresh({ builtAt: T0, state, now: T0 + TTL_MS - 1 }), false);
  // stale + idle: refresh
  assert.equal(shouldTriggerRefresh({ builtAt: T0, state, now: T0 + TTL_MS }), true);
  // seed: refresh on first access
  assert.equal(shouldTriggerRefresh({ builtAt: 0, state, now: T0 }), true);
  // in-progress lease blocks concurrent triggers (single-flight)
  const active: RefreshState = { ...state, refreshStartedAt: T0 + TTL_MS };
  assert.equal(shouldTriggerRefresh({ builtAt: T0, state: active, now: T0 + TTL_MS + 1 }), false);
  // lease expires -> a crashed refresh can be taken over
  assert.equal(shouldTriggerRefresh({ builtAt: T0, state: active, now: T0 + TTL_MS + LEASE_MS }), true);
  // failure backoff blocks until nextAttemptAt
  const backoff: RefreshState = { ...state, consecutiveFailures: 1, nextAttemptAt: T0 + TTL_MS + 30_000 };
  assert.equal(shouldTriggerRefresh({ builtAt: T0, state: backoff, now: T0 + TTL_MS + 29_999 }), false);
  assert.equal(shouldTriggerRefresh({ builtAt: T0, state: backoff, now: T0 + TTL_MS + 30_000 }), true);
});

test("failure backoff grows exponentially with equal jitter and is capped", () => {
  assert.equal(backoffDelayMs(1, () => 0), 30_000);
  assert.equal(backoffDelayMs(1, () => 1), 60_000);
  assert.equal(backoffDelayMs(2, () => 0), 60_000);
  assert.equal(backoffDelayMs(2, () => 1), 120_000);
  assert.equal(backoffDelayMs(3, () => 1), 240_000);
  assert.equal(backoffDelayMs(20, () => 0), BACKOFF_CAP_MS / 2);
  assert.equal(backoffDelayMs(20, () => 1), BACKOFF_CAP_MS);
  // monotonic non-decreasing for non-zero random
  let prev = 0;
  for (let f = 1; f <= 20; f++) {
    const d = backoffDelayMs(f, () => 0.5);
    assert.ok(d >= prev, `delay for ${f} should not shrink`);
    prev = d;
  }
});

test("entry and synthetic retry delays grow and stay bounded", () => {
  assert.equal(entryRetryDelayMs(1, () => 0), 7.5 * 60 * 1000);
  assert.equal(entryRetryDelayMs(1, () => 1), 12.5 * 60 * 1000);
  assert.equal(entryRetryDelayMs(30, () => 1), 24 * 60 * 60 * 1000);
  assert.equal(syntheticRetryDelayMs(1, () => 0), 0.75 * 24 * 60 * 60 * 1000);
  assert.equal(syntheticRetryDelayMs(30, () => 1), 7 * 24 * 60 * 60 * 1000);
});

test("success clears lease/failures/backoff; failure sets nextAttemptAt and clears lease", () => {
  const running: RefreshState = { version: 1, consecutiveFailures: 2, totalRefreshes: 3, refreshStartedAt: T0, lastAttemptStartedAt: T0 - 100, lastAttemptAt: T0 };
  const ok = stateAfterSuccess(running, T0 + 500, { checked: 10, updated: 4, failed: 1 });
  assert.equal(ok.consecutiveFailures, 0);
  assert.equal(ok.refreshStartedAt, undefined);
  assert.equal(ok.nextAttemptAt, 0);
  assert.equal(ok.lastError, undefined);
  assert.equal(ok.lastSuccessAt, T0 + 500);
  assert.equal(ok.lastDurationMs, 600);
  assert.deepEqual(ok.lastEnrichment, { checked: 10, updated: 4, failed: 1 });
  // state is immutable (pure helper)
  assert.equal(running.refreshStartedAt, T0);

  const failed = stateAfterFailure(running, T0 + 250, "boom", () => 0);
  assert.equal(failed.consecutiveFailures, 3);
  assert.equal(failed.refreshStartedAt, undefined);
  assert.equal(failed.lastError, "boom");
  assert.equal(failed.nextAttemptAt, T0 + 250 + backoffDelayMs(3, () => 0));
  assert.equal(failed.lastDurationMs, 350);
  // failures keep the old lastSuccessAt untouched
  assert.equal(failed.lastSuccessAt, running.lastSuccessAt);
});
