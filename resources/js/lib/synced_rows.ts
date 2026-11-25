/**
 * Translating a pulled row into the shape the terminal stores it in.
 *
 * The sync API and the local tables do not always use the same field name, and
 * a pull that stores the server's spelling leaves the row looking present while
 * every reader sees nothing.
 */

/**
 * A client row from the sync API, with its RTN under the name the terminal reads.
 *
 * The API's field is `tax_id` and `LocalClient`'s is `identification_number`.
 * The push already translated one way; the pull did not, so a pulled client
 * carried no RTN at all — it never printed on a receipt and never matched a
 * search, while a client created at the terminal did both until the next pull
 * replaced it.
 */
/**
 * A pulled row after the rename: no `tax_id`, and an RTN under the local name
 * whether the API sent one or not.
 */
export type NormalizedClientRow<T> = Omit<T, 'tax_id' | 'identification_number'> & {
  identification_number: string | null;
};

export function normalizeSyncedClient<T extends Record<string, unknown>>(row: T): NormalizedClientRow<T> {
  const { tax_id: taxId, ...rest } = row as Record<string, unknown>;

  return {
    ...rest,
    identification_number: (rest.identification_number ?? taxId ?? null) as string | null,
  } as NormalizedClientRow<T>;
}

/**
 * A pulled page split into the rows to store and the ids to withdraw.
 *
 * An incremental pull carries soft-deleted rows so the terminal can act on the
 * tombstone — `AppSyncService` selects `deleted_at` and includes deleted rows
 * whenever `since` is set. Putting them back reinstates what the server deleted.
 */
export function partitionWithdrawn<T extends { id: string; deleted_at?: string | null }>(
  rows: T[],
): { alive: T[]; withdrawn: string[] } {
  const alive: T[] = [];
  const withdrawn: string[] = [];

  for (const row of rows) {
    if (!row?.id) continue;
    if (row.deleted_at) withdrawn.push(row.id);
    else alive.push(row);
  }

  return { alive, withdrawn };
}

/**
 * The ids a full pull did not serve, which the server therefore no longer has.
 *
 * `protect` keeps rows the server was never told about. A client created at the
 * terminal is pushed only when a document referencing it syncs, so a customer
 * added offline and not yet billed is absent from every pull — withdrawing it
 * would delete the only copy.
 */
export function staleIds(
  held: Array<{ id: string }>,
  served: Set<string>,
  protect: (id: string) => boolean = () => false,
): string[] {
  return held
    .filter(row => row?.id && !served.has(row.id) && !protect(row.id))
    .map(row => row.id);
}

/**
 * Pulled rows minus the ones this terminal has edited and not yet sent.
 *
 * A pull writes the server's copy over the local row, so without this an edit
 * queued on the terminal disappears before it was ever sent — and the cashier
 * was told it saved.
 */
export function withoutUnsentEdits<T extends { id: string }>(
  incoming: T[],
  localById: Map<string, { sync_status?: string } | undefined>,
): T[] {
  return incoming.filter(row => localById.get(row.id)?.sync_status !== 'pending');
}
