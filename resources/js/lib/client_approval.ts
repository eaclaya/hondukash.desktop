/**
 * Whether a client may be billed yet.
 *
 * `POST /api/v1/sync/clients` answers with `approval_statuses` beside the id
 * mappings: with `module_settings.clients.client_approval_enabled` on and a
 * pusher without `clients:approve`, the client it just created comes back
 * `pending` and inactive (`ClientApprovalService::initialize`). An invoice for
 * it then fails `client_id: client_not_found` as `invalid`, which is **not
 * retryable** — although approving the client would make the identical push
 * succeed. The terminal therefore keeps the status it was told and holds those
 * documents instead of spending them.
 *
 * The client pull carries `is_active` and no status: a full pull serves active
 * clients only, while an incremental pull serves whatever changed, inactive
 * rows included. So the two fields answer the same question from either
 * direction, and a row that has neither (an older pull) is taken as billable.
 */

/** The only status the server treats as billable; `pending`, `rejected` and `inactive` are not. */
export const APPROVED = 'approved';

export interface ApprovableClient {
  approval_status?: string | null;
  is_active?: number | boolean | null;
}

export function readApprovalStatus(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

/**
 * The `approval_statuses` map a client push answered with, by local id.
 */
export function approvalStatusesFrom(responseData: unknown): Record<string, string> {
  const statuses = (responseData as { approval_statuses?: unknown } | null)?.approval_statuses;
  if (!statuses || typeof statuses !== 'object') return {};

  return Object.fromEntries(
    Object.entries(statuses as Record<string, unknown>)
      .map(([localId, status]) => [localId, readApprovalStatus(status)])
      .filter((entry): entry is [string, string] => entry[1] !== null),
  );
}

/** Whether the server would refuse a document billed to this client. */
export function awaitsApproval(client: ApprovableClient | null | undefined): boolean {
  if (!client) return false;
  const status = readApprovalStatus(client.approval_status);
  if (status !== null) return status !== APPROVED;

  return client.is_active === false || client.is_active === 0;
}
