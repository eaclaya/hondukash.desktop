/**
 * The clock every queue decision reads.
 *
 * `RETRY_BACKOFF_MS` spans 1h42m30s from the first refusal to the last rung, so
 * a QA run that waits the ladder out in real time cannot be observed in one
 * sitting. Routing both ends of the comparison through here — the timestamps
 * written to `last_sync_attempt_at` and the `now` handed to `isDueForRetry` —
 * lets a dev build advance time instead of spending it.
 *
 * Both ends must read this. `isDueForRetry` counts a timestamp in the future as
 * due, so a build that writes wall-clock timestamps and compares them against
 * an advanced clock reports every queued document due and walks the whole
 * ladder without evaluating it: a green run that proves nothing, which is the
 * failure this exists to avoid.
 *
 * The offset is process-wide and never persisted. A reload is a real clock.
 */
let offsetMs = 0;

export const now = (): number => Date.now() + offsetMs;

export const nowIso = (): string => new Date(now()).toISOString();

/** Move the clock forward by `ms`, returning the offset now in force. */
export const advanceClock = (ms: number): number => {
  offsetMs += ms;
  return offsetMs;
};

export const resetClock = (): void => {
  offsetMs = 0;
};

export const clockOffset = (): number => offsetMs;
