/**
 * How many units of a product this terminal may still sell.
 *
 * Three figures go into it, and the till only ever counted two.
 *
 * - `product_store.quantity` — what the store holds.
 * - `product_store.reserved_quantity` — units another document is already
 *   holding. The web sells `quantity − reserved_quantity`, summed per product
 *   and read under `lockForUpdate`
 *   (`TenantInvoiceService::availableQuantity`, `StoreAvailability::forProducts`,
 *   `StockGuard`), and refuses a line that exceeds it.
 * - what this terminal has rung and not yet pushed, which no server knows about
 *   yet.
 *
 * The till never stored the reservation at all, so a proforma's units were
 * sellable here and refused there — and `POST /api/v1/sync/invoices` validates
 * against `quantity` alone (`ASS:2269-2276`), so the oversell was accepted and
 * drove the store's stock negative.
 *
 * Subtracting it is the fix; refusing on it is not. The figure is as old as the
 * last sync, and a reservation is released on the server without anything
 * reaching this terminal — so a line short only because of a reservation is
 * **asked about** rather than refused, exactly as a line against a zero stock
 * figure already is. A line past what the store holds at all is still refused:
 * that is the figure the push itself checks.
 */

/** What is known about one product's stock in the store the catalogue was pulled for. */
export interface StockLevel {
  /** `product_store.quantity`. */
  onHand: number;
  /** `product_store.reserved_quantity`: units another document is holding. */
  reserved: number;
  /** Units this terminal has already sold and not yet pushed. */
  committed: number;
}

/** The two figures a line is measured against. */
export interface LineStock {
  /** `quantity − reserved − committed`: what the web would let this line have. */
  sellable: number;
  /** `quantity − committed`: what the store holds that nothing here has claimed. */
  unclaimed: number;
}

const atLeastZero = (value: number): number => (Number.isFinite(value) && value > 0 ? value : 0);

const figure = (value: unknown): number => {
  const parsed = Number(value ?? 0);

  return Number.isFinite(parsed) ? parsed : 0;
};

/** The reservation a catalogue row carries, read as the feed sends it (`stock.reserved_quantity`). */
export const productReserved = (product: { reserved_quantity?: number | null } | null | undefined): number =>
  atLeastZero(figure(product?.reserved_quantity));

export function lineStock(level: StockLevel): LineStock {
  const onHand = figure(level.onHand);
  const committed = figure(level.committed);

  return {
    sellable: atLeastZero(onHand - atLeastZero(figure(level.reserved)) - committed),
    unclaimed: atLeastZero(onHand - committed),
  };
}

export interface StockLine {
  product_id: string;
  name: string;
  quantity: number;
  /** A service tracks no inventory and is never short (`is_service` is skipped on both sides). */
  is_service?: boolean;
}

export interface StockShortfall {
  product_id: string;
  name: string;
  requested: number;
  available: number;
  /**
   * Whether the store holds the units and another document has them reserved.
   *
   * These are the ones to ask about: the push would take the sale, the web
   * would refuse it, and the figure may have been released since the last sync.
   * False means the store does not hold the units at all, which the push
   * refuses too.
   */
  heldInReserve: boolean;
}

/**
 * The lines a cart cannot cover, each saying whether a reservation is what makes it short.
 *
 * Quantities are summed per product, as the web sums them: two lines of the
 * same product draw on one pool, and measuring them apart sells the same units
 * twice.
 */
export function stockShortfalls(lines: StockLine[], levels: Map<string, StockLevel>): StockShortfall[] {
  const required = new Map<string, { name: string; quantity: number }>();

  for (const line of lines) {
    if (line.is_service) continue;

    const running = required.get(line.product_id);
    required.set(line.product_id, {
      name: running?.name ?? line.name,
      quantity: (running?.quantity ?? 0) + figure(line.quantity),
    });
  }

  const shortfalls: StockShortfall[] = [];

  for (const [productId, want] of required) {
    const level = levels.get(productId);
    if (!level) continue;

    const { sellable, unclaimed } = lineStock(level);
    if (want.quantity <= sellable) continue;

    shortfalls.push({
      product_id: productId,
      name: want.name,
      requested: want.quantity,
      available: sellable,
      heldInReserve: want.quantity <= unclaimed,
    });
  }

  return shortfalls;
}

/** The shortfalls that refuse a sale: the store does not hold the units. */
export const refusingShortfalls = (shortfalls: StockShortfall[]): StockShortfall[] =>
  shortfalls.filter(shortfall => !shortfall.heldInReserve);

/** The shortfalls worth asking about: the units exist and another document is holding them. */
export const reservedShortfalls = (shortfalls: StockShortfall[]): StockShortfall[] =>
  shortfalls.filter(shortfall => shortfall.heldInReserve);
