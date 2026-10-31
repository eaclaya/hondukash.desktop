import { describe, expect, it } from 'vitest';
import { RETRY_BACKOFF_MS, attemptsSoFar, backoffFor, canModifyLocally, isDueForClientRetry, isDueForRetry, statusAfterRejection, statusAfterRequestFailure } from './sync_retry';

const NOW = Date.parse('2026-09-03T12:00:00.000Z');
const agoMs = (ms: number) => new Date(NOW - ms).toISOString();

describe('backoffFor', () => {
  it('lets the first attempt go immediately', () => {
    expect(backoffFor(0)).toBe(0);
  });

  it('grows with each attempt', () => {
    const waits = RETRY_BACKOFF_MS.map((_, i) => backoffFor(i));
    expect(waits).toEqual([...waits].sort((a, b) => a - b));
    expect(new Set(waits).size).toBe(waits.length);
  });

  it('settles at one hour rather than growing without bound', () => {
    expect(backoffFor(6)).toBe(3_600_000);
    expect(backoffFor(500)).toBe(3_600_000);
  });

  it('treats a nonsensical attempt count as a first attempt', () => {
    expect(backoffFor(-1)).toBe(0);
  });
});

describe('attemptsSoFar', () => {
  it('adds the pushes made for a document and for the client it is billed to', () => {
    expect(attemptsSoFar({})).toBe(0);
    expect(attemptsSoFar({ sync_attempts: 2 })).toBe(2);
    expect(attemptsSoFar({ client_sync_attempts: 2 })).toBe(2);
    expect(attemptsSoFar({ sync_attempts: 2, client_sync_attempts: 3 })).toBe(5);
  });

  /**
   * A sale held back by its offline-created client was due on every sweep, because the only
   * counter the schedule read was the one that path never touched.
   */
  it('delays a document whose client is the only thing that has failed', () => {
    const doc = { sync_status: 'pending', client_sync_attempts: 1, last_sync_attempt_at: agoMs(1_000) };
    expect(isDueForRetry(doc, NOW)).toBe(false);
    expect(isDueForRetry({ ...doc, client_sync_attempts: 0 }, NOW)).toBe(true);
  });

  it('leaves such a document editable, since nothing of it reached the server', () => {
    expect(canModifyLocally({ sync_status: 'pending', client_sync_attempts: 4 })).toBe(true);
  });
});

describe('isDueForClientRetry', () => {
  it('reconsiders a document the server refused, which isDueForRetry will not', () => {
    const doc = { sync_status: 'blocked', sync_attempts: 1, last_sync_attempt_at: agoMs(30_000) };
    expect(isDueForRetry(doc, NOW)).toBe(false);
    expect(isDueForClientRetry(doc, NOW)).toBe(true);
  });

  /**
   * Lifting the blocked gate and the backoff together re-posted an offline-created client's
   * sale on every sweep, seconds apart, while its attempt count stayed at zero.
   */
  it('still waits out the backoff of the attempts already made', () => {
    expect(isDueForClientRetry(
      { sync_status: 'blocked', sync_attempts: 2, last_sync_attempt_at: agoMs(60_000) }, NOW,
    )).toBe(false);
    expect(isDueForClientRetry(
      { sync_status: 'blocked', sync_attempts: 2, last_sync_attempt_at: agoMs(120_000) }, NOW,
    )).toBe(true);
  });

  it('lets a document that has never been attempted through', () => {
    expect(isDueForClientRetry({ sync_status: 'blocked' }, NOW)).toBe(true);
  });
});

describe('isDueForRetry', () => {
  it('picks up a document that has never been attempted', () => {
    expect(isDueForRetry({ sync_status: 'pending' }, NOW)).toBe(true);
  });

  it('holds a document back until its backoff has elapsed', () => {
    const doc = { sync_status: 'failed', sync_attempts: 2, last_sync_attempt_at: agoMs(60_000) };
    expect(backoffFor(2)).toBe(120_000);
    expect(isDueForRetry(doc, NOW)).toBe(false);
  });

  it('releases it once the backoff has elapsed', () => {
    const doc = { sync_status: 'failed', sync_attempts: 2, last_sync_attempt_at: agoMs(120_000) };
    expect(isDueForRetry(doc, NOW)).toBe(true);
  });

  /**
   * The bug this policy exists for: a sale naming a deleted product was
   * re-posted every three minutes forever, and would be refused identically
   * every time.
   */
  it('never picks up a document the server has already refused', () => {
    const blocked = { sync_status: 'blocked', sync_attempts: 1, last_sync_attempt_at: agoMs(86_400_000) };
    expect(isDueForRetry(blocked, NOW)).toBe(false);
  });

  it('keeps a blocked document blocked no matter how long it waits', () => {
    for (const attempts of [0, 1, 5, 100]) {
      expect(isDueForRetry(
        { sync_status: 'blocked', sync_attempts: attempts, last_sync_attempt_at: agoMs(86_400_000 * 365) },
        NOW,
      )).toBe(false);
    }
  });

  it('retries rather than stalls when the timestamp cannot be read', () => {
    const doc = { sync_status: 'failed', sync_attempts: 1, last_sync_attempt_at: 'not a date' };
    expect(isDueForRetry(doc, NOW)).toBe(true);
  });

  it('does not stall a document whose clock ran backwards', () => {
    const doc = { sync_status: 'failed', sync_attempts: 0, last_sync_attempt_at: new Date(NOW + 60_000).toISOString() };
    expect(isDueForRetry(doc, NOW)).toBe(true);
  });
});

describe('statusAfterRejection', () => {
  it('retries a sale refused only because no register was open yet', () => {
    expect(statusAfterRejection({ code: 'register_required', retryable: true })).toBe('failed');
  });

  it('blocks a sale the server will refuse identically', () => {
    expect(statusAfterRejection({ code: 'invalid', retryable: false })).toBe('blocked');
    expect(statusAfterRejection({ code: 'rejected', retryable: false })).toBe('blocked');
  });

  it('blocks a rejection from a server too old to say whether it is retryable', () => {
    expect(statusAfterRejection({})).toBe('blocked');
    expect(statusAfterRejection(undefined)).toBe('blocked');
  });
});

describe('statusAfterRequestFailure', () => {
  it('keeps a sale pending when the server was never reached', () => {
    expect(statusAfterRequestFailure(undefined)).toBe('pending');
  });

  it('retries server faults, rate limits, timeouts and an expired login', () => {
    for (const status of [500, 502, 503, 401, 408, 425, 429]) {
      expect(statusAfterRequestFailure(status)).toBe('failed');
    }
  });

  it('blocks a request the server refused outright instead of re-posting it forever', () => {
    for (const status of [400, 403, 404, 409, 422]) {
      expect(statusAfterRequestFailure(status)).toBe('blocked');
    }
  });
});

describe('a document the server may already hold is not the terminal to delete', () => {
  it('allows a sale that has never been sent', () => {
    expect(canModifyLocally({ sync_status: 'pending', sync_attempts: 0 })).toBe(true);
  });

  it('refuses a sale whose push was never answered', () => {
    expect(canModifyLocally({ sync_status: 'pending', sync_attempts: 1 })).toBe(false);
  });

  it('refuses a sale the server faulted on, which may still have written it', () => {
    expect(canModifyLocally({ sync_status: 'failed', sync_attempts: 2 })).toBe(false);
  });

  it('allows a sale the server read and refused', () => {
    expect(canModifyLocally({ sync_status: 'blocked', sync_attempts: 1 })).toBe(true);
  });

  it('refuses one that is already synced', () => {
    expect(canModifyLocally({ sync_status: 'synced', sync_attempts: 1 })).toBe(false);
  });

  it('treats a missing attempt count as never sent', () => {
    expect(canModifyLocally({ sync_status: 'pending' })).toBe(true);
  });
});
