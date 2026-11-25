import { describe, expect, it } from 'vitest';
import { approvalStatusesFrom, awaitsApproval } from './client_approval';

describe('the approval status a client push answers with', () => {
  it('reads the status of each client the push created', () => {
    expect(approvalStatusesFrom({
      id_mappings: { 'c-local-7': 'uuid-7', 'c-local-8': 'uuid-8' },
      approval_statuses: { 'c-local-7': 'pending', 'c-local-8': 'approved' },
    })).toEqual({ 'c-local-7': 'pending', 'c-local-8': 'approved' });
  });

  it('reads nothing from a server old enough not to report approvals', () => {
    expect(approvalStatusesFrom({ id_mappings: { 'c-local-7': 'uuid-7' } })).toEqual({});
    expect(approvalStatusesFrom(null)).toEqual({});
  });

  it('discards an entry that is not a status', () => {
    expect(approvalStatusesFrom({ approval_statuses: { a: null, b: 7, c: '', d: 'pending' } }))
      .toEqual({ d: 'pending' });
  });
});

describe('whether a client may be billed yet', () => {
  /**
   * With `client_approval_enabled` on and a pusher without `clients:approve`,
   * the client comes back `pending` and inactive. An invoice for it fails
   * `client_not_found` as `invalid`, which is not retryable, although approving
   * the client would make the identical push succeed.
   */
  it('holds a client the push reported as pending', () => {
    expect(awaitsApproval({ approval_status: 'pending' })).toBe(true);
  });

  it('holds a client whose approval was refused', () => {
    expect(awaitsApproval({ approval_status: 'rejected' })).toBe(true);
    expect(awaitsApproval({ approval_status: 'inactive' })).toBe(true);
  });

  it('bills a client the push reported as approved', () => {
    expect(awaitsApproval({ approval_status: 'approved' })).toBe(false);
  });

  /**
   * A full pull serves active clients only, so the status is dropped by the
   * next pull and `is_active` answers the same question — including for a
   * client deactivated on the web, which the push would refuse the same way.
   */
  it('holds a client an incremental pull reported as inactive', () => {
    expect(awaitsApproval({ is_active: false })).toBe(true);
    expect(awaitsApproval({ is_active: 0 })).toBe(true);
  });

  it('bills a client the pull reported as active', () => {
    expect(awaitsApproval({ is_active: true })).toBe(false);
    expect(awaitsApproval({ is_active: 1 })).toBe(false);
  });

  it('prefers the pushed status over a stale active flag, so a new client is not sold on', () => {
    expect(awaitsApproval({ approval_status: 'pending', is_active: true })).toBe(true);
  });

  it('bills a row from a pull that carried neither field', () => {
    expect(awaitsApproval({})).toBe(false);
    expect(awaitsApproval(null)).toBe(false);
    expect(awaitsApproval(undefined)).toBe(false);
  });
});
