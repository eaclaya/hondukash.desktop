import { afterEach, describe, expect, it } from 'vitest';
import { advanceClock, clockOffset, now, nowIso, resetClock } from './clock';
import { RETRY_BACKOFF_MS, isDueForRetry } from './sync_retry';

afterEach(resetClock);

describe('the terminal clock', () => {
  it('reads the wall clock until it is advanced', () => {
    expect(clockOffset()).toBe(0);
    expect(Math.abs(now() - Date.now())).toBeLessThan(1_000);
  });

  it('carries the offset into both the number and the timestamp', () => {
    advanceClock(60_000);
    expect(clockOffset()).toBe(60_000);
    expect(now() - Date.now()).toBeGreaterThan(59_000);
    expect(Date.parse(nowIso()) - Date.now()).toBeGreaterThan(59_000);
  });

  it('accumulates successive advances', () => {
    advanceClock(30_000);
    advanceClock(90_000);
    expect(clockOffset()).toBe(120_000);
  });

  it('goes back to the wall clock when reset', () => {
    advanceClock(3_600_000);
    resetClock();
    expect(clockOffset()).toBe(0);
    expect(Math.abs(now() - Date.now())).toBeLessThan(1_000);
  });
});

describe('a document stamped by this clock', () => {
  const stamped = (attempts: number) => ({
    sync_status: 'failed',
    sync_attempts: attempts,
    last_sync_attempt_at: nowIso(),
  });

  it('is not due the moment it was stamped', () => {
    const doc = stamped(1);
    expect(isDueForRetry(doc, now())).toBe(false);
  });

  it('is not reported due early by a clock that only moved part of the wait', () => {
    const doc = stamped(1);
    advanceClock(29_000);
    expect(isDueForRetry(doc, now())).toBe(false);
  });

  it('walks the whole ladder on an advanced clock rather than on elapsed time', () => {
    const started = Date.now();
    const due: number[] = [];

    RETRY_BACKOFF_MS.forEach((wait, attempts) => {
      if (attempts === 0) return;
      const doc = stamped(attempts);
      advanceClock(wait - 1_000);
      expect(isDueForRetry(doc, now())).toBe(false);
      advanceClock(1_000);
      expect(isDueForRetry(doc, now())).toBe(true);
      due.push(attempts);
    });

    expect(due).toEqual([1, 2, 3, 4, 5]);
    expect(clockOffset()).toBe(RETRY_BACKOFF_MS.reduce((a, b) => a + b, 0));
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});
