/**
 * How store-specific catalogue data is read on a terminal that holds one store at a time.
 *
 * Stock and store prices live on the local product as single values, so they are only ever
 * right for the store they were pulled for; changing store has to re-pull the whole catalogue.
 */

/**
 * Stock of a catalogue row in the store it was pulled for. A product with no stock row in
 * that store has none there; keeping the previous value carried another store's stock over.
 */
export function storeQuantity(row: { stock?: { quantity?: unknown } | null }): number {
  const quantity = Number(row.stock?.quantity ?? 0);
  return Number.isFinite(quantity) ? quantity : 0;
}

/**
 * Whether the local catalogue was pulled for a different store, or for an unknown one, and so
 * cannot be refreshed incrementally.
 */
export const catalogBelongsToAnotherStore = (pulledForStoreId: string | null | undefined, storeId: string): boolean =>
  pulledForStoreId !== storeId;

/** Watermarks a store change must clear so every store-scoped entity is pulled in full. */
export const STORE_SCOPED_SYNC_KEYS = [
  'last_sync_timestamp',
  'last_sync_quotes',
  'last_sync_quote_items',
  'last_sync_invoice_items',
  'last_sync_product_stores',
  'last_sync_price_lists',
] as const;
