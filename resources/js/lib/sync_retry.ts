/**
 * When a queued document may be pushed to the server again.
 *
 * Kept apart from useSync so the policy can be tested without a Dexie or axios
 * instance, and so the two rules below are stated in one place rather than
 * implied by the shape of a query.
 */

/**
 * How long to wait after a failed push before trying again, indexed by the
 * number of attempts already made. The last entry repeats forever.
 *
 * There was no schedule at all: every unsynced document was re-posted on each
 * three-minute sweep regardless of how many times it had already been refused,
 * so a sale the server would never accept re-posted twenty times an hour
 * indefinitely. sync_attempts was counted and displayed but never consulted.
 */
export const RETRY_BACKOFF_MS = [0, 30_000, 120_000, 600_000, 1_800_000, 3_600_000];

export const backoffFor = (attempts: number): number =>
  RETRY_BACKOFF_MS[Math.min(Math.max(attempts, 0), RETRY_BACKOFF_MS.length - 1)];

export type SyncableDoc = {
  sync_status?: string;
  sync_attempts?: number;
  client_sync_attempts?: number;
  last_sync_attempt_at?: string | null;
};

/**
 * How many times a push on this document's behalf has failed, whether it carried the document
 * itself or the offline-created client it is billed to.
 *
 * The two are counted apart because only the first says the server may be holding the document:
 * a client push that fails leaves the invoice unsent, and still editable. Both delay the next try.
 */
export const attemptsSoFar = (doc: SyncableDoc): number =>
  (doc.sync_attempts || 0) + (doc.client_sync_attempts || 0);

/**
 * Whether an automatic sweep should pick this document up now.
 *
 * 'blocked' means the server read the document and refused it, so the identical
 * payload will be refused identically — only a person, or a change on the
 * server, can move it forward. Everything else waits out its backoff.
 *
 * An unreadable or future timestamp counts as due. A clock that jumped forward
 * would otherwise stall every queued sale on the terminal for as long as the
 * skew, which is a far worse failure than one early retry.
 */
export const isDueForRetry = (doc: SyncableDoc, now: number): boolean =>
  doc.sync_status !== 'blocked' && isDueForClientRetry(doc, now);

/**
 * Whether a document held back only by a client that has not reached the server may be
 * reconsidered now: the schedule above without the 'blocked' gate.
 *
 * Such a document is blocked on something that can change without anyone touching it — the
 * next push of that client — so the gate is lifted for it. The backoff is not: lifting both
 * re-posted the same sale on every sweep, seconds apart, for as long as the client kept failing.
 */
export const isDueForClientRetry = (doc: SyncableDoc, now: number): boolean => {
  if (!doc.last_sync_attempt_at) return true;
  const since = now - Date.parse(doc.last_sync_attempt_at);
  if (!Number.isFinite(since)) return true;
  if (since < 0) return true;
  return since >= backoffFor(attemptsSoFar(doc));
};

export type PushRejection = {
  code?: string;
  retryable?: boolean;
} | null | undefined;

/**
 * The queue state for a document the server answered about but did not write.
 *
 * Only a rejection the server marks retryable (no register open yet, a server
 * fault) waits out its backoff; anything else is refused identically next time.
 */
export const statusAfterRejection = (rejection: PushRejection): 'failed' | 'blocked' =>
  rejection?.retryable === true ? 'failed' : 'blocked';

/**
 * The queue state after a push request that failed as a whole.
 *
 * No response is a connection problem and stays pending. A timeout, rate limit,
 * expired login or server fault is retried; any other refusal of the request is blocked.
 */
export const statusAfterRequestFailure = (httpStatus: number | undefined): 'pending' | 'failed' | 'blocked' => {
  if (httpStatus === undefined) return 'pending';
  if (httpStatus >= 500 || [401, 408, 425, 429].includes(httpStatus)) return 'failed';
  return 'blocked';
};

/**
 * Whether a queued document may still be edited or deleted on the terminal alone.
 *
 * A document the terminal has sent may already exist on the server: a push whose
 * reply was lost is recorded as 'pending' — `statusAfterRequestFailure` cannot
 * tell a cable pulled out from a response that never arrived — and the server
 * will have written the sale in the second case. Deleting it then removes the
 * only local trace of an invoice that is on the books and paid, and no later
 * sync brings it back.
 *
 * So local edits are allowed only where the server cannot be holding the
 * document: before anything was sent, or after the server read it and refused
 * it. Anything whose outcome is unknown has to be settled by the server, which
 * the retry schedule above will do on its own.
 */
export const canModifyLocally = (doc: SyncableDoc): boolean => {
  if (doc.sync_status === 'synced') return false;
  if (doc.sync_status === 'blocked') return true;

  return (doc.sync_attempts || 0) === 0;
};
