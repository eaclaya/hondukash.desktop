import { describe, expect, it } from 'vitest';
import { normalizeSyncedClient, partitionWithdrawn, staleIds, withoutUnsentEdits } from './synced_rows';

describe('a pulled client keeps its RTN', () => {
  it('stores the API tax_id under the name the terminal reads', () => {
    const row = normalizeSyncedClient({ id: 'c-1', name: 'Alan', tax_id: '08019995123456' });

    expect(row.identification_number).toBe('08019995123456');
  });

  it('does not leave the API spelling behind to be read instead', () => {
    const row = normalizeSyncedClient({ id: 'c-1', name: 'Alan', tax_id: '0801' });

    expect(row).not.toHaveProperty('tax_id');
  });

  it('records no RTN as null rather than undefined', () => {
    const row = normalizeSyncedClient({ id: 'c-1', name: 'Walk-in' });

    expect(row.identification_number).toBeNull();
  });

  it('prefers a value already under the local name', () => {
    const row = normalizeSyncedClient({ id: 'c-1', identification_number: '0801', tax_id: '0501' });

    expect(row.identification_number).toBe('0801');
  });

  it('leaves every other field alone', () => {
    const row = normalizeSyncedClient({ id: 'c-1', name: 'Alan', price_list_id: 'pl-1', tax_id: '0801' });

    expect(row).toMatchObject({ id: 'c-1', name: 'Alan', price_list_id: 'pl-1' });
  });
});

describe('a soft-deleted row is withdrawn rather than stored', () => {
  it('separates the deleted ids from the rows to keep', () => {
    const { alive, withdrawn } = partitionWithdrawn([
      { id: 'a', deleted_at: null },
      { id: 'b', deleted_at: '2026-09-16T19:29:31Z' },
      { id: 'c' },
    ]);

    expect(alive.map(r => r.id)).toEqual(['a', 'c']);
    expect(withdrawn).toEqual(['b']);
  });

  it('keeps everything when the page carries no tombstone', () => {
    const { alive, withdrawn } = partitionWithdrawn([{ id: 'a' }, { id: 'b' }]);

    expect(alive).toHaveLength(2);
    expect(withdrawn).toEqual([]);
  });

  it('ignores a row with no id rather than withdrawing an undefined one', () => {
    const { alive, withdrawn } = partitionWithdrawn([
      { id: '', deleted_at: '2026-09-16T19:29:31Z' },
      { id: 'b', deleted_at: '2026-09-16T19:29:31Z' },
    ] as Array<{ id: string; deleted_at?: string | null }>);

    expect(alive).toEqual([]);
    expect(withdrawn).toEqual(['b']);
  });
});

describe('a full pull withdraws what the server no longer has', () => {
  const isLocal = (id: string) => id.startsWith('c-local-');

  it('names the rows the pull did not serve', () => {
    const stale = staleIds([{ id: 'a' }, { id: 'b' }, { id: 'c' }], new Set(['a', 'c']));

    expect(stale).toEqual(['b']);
  });

  it('keeps a client created at the terminal that no pull can mention', () => {
    const stale = staleIds(
      [{ id: 'a' }, { id: 'c-local-7' }, { id: 'b' }],
      new Set(['a']),
      isLocal,
    );

    expect(stale).toEqual(['b']);
  });

  it('withdraws nothing when the pull served everything held', () => {
    expect(staleIds([{ id: 'a' }, { id: 'b' }], new Set(['a', 'b']))).toEqual([]);
  });

  it('protects nothing by default, so products are not mistaken for clients', () => {
    expect(staleIds([{ id: 'c-local-7' }], new Set())).toEqual(['c-local-7']);
  });
});

describe('a pull does not overwrite an edit that has not been sent', () => {
  const held = (rows: Record<string, { sync_status?: string } | undefined>) =>
    new Map(Object.entries(rows));

  it('drops the server copy of a client the terminal has edited', () => {
    const kept = withoutUnsentEdits(
      [{ id: 'a' }, { id: 'b' }],
      held({ a: { sync_status: 'pending' }, b: { sync_status: 'synced' } }),
    );

    expect(kept.map(r => r.id)).toEqual(['b']);
  });

  it('stores rows the terminal has never touched', () => {
    const kept = withoutUnsentEdits([{ id: 'a' }, { id: 'b' }], held({}));

    expect(kept).toHaveLength(2);
  });

  it('stores a row whose edit has already been acknowledged', () => {
    const kept = withoutUnsentEdits([{ id: 'a' }], held({ a: { sync_status: 'synced' } }));

    expect(kept.map(r => r.id)).toEqual(['a']);
  });
});
