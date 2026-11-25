import { describe, expect, it } from 'vitest';
import {
  committedTypedPrice, linesPinnedWithoutRight, linesUnderCostFloor, netFromTypedPrice, typedPriceShown,
} from './typed_price';

const percentage = { type: 'percentage' as const, value: 15 };
const fixed = { type: 'fixed_amount' as const, value: 15 };
const untaxed = { type: null, value: null };

describe('the net stored behind a typed price', () => {
  /**
   * The contract's worked example (C §1.1): typing 580.00 on a 15% line under tax-inclusive
   * pricing stores 504.3479. The ceiling matters — 504.3478 × 1.15 is a cent under the 580.00
   * the customer was quoted, and the push keeps whatever net it is sent.
   */
  it('divides the tax back out of a gross price, rounding up, when prices include tax', () => {
    expect(netFromTypedPrice(580, percentage, true)).toBe(504.3479);
    expect(netFromTypedPrice(115, percentage, true)).toBe(100);
  });

  /**
   * The till shows net prices when the tenant prices tax-exclusive, so the typed figure is
   * already the net. The web form types gross either way because its own price column always
   * shows gross; copying that here would store 86.96 for a cashier who typed 100.00.
   */
  it('keeps a typed price as it was typed when the prices on screen exclude tax', () => {
    expect(netFromTypedPrice(100, percentage, false)).toBe(100);
    expect(netFromTypedPrice(123.456789, percentage, false)).toBe(123.4568);
  });

  it('takes a fixed-amount tax off per unit rather than as a proportion', () => {
    expect(netFromTypedPrice(115, fixed, true)).toBe(100);
  });

  it('stores a line that carries no tax rate at the figure typed, to four decimals', () => {
    expect(netFromTypedPrice(99.999999, untaxed, true)).toBe(100);
    expect(netFromTypedPrice(0, percentage, true)).toBe(0);
  });

  it('shows the engine price in the convention a typed one is read in', () => {
    expect(typedPriceShown(504.3478, percentage, true)).toBe(580);
    expect(typedPriceShown(504.3478, percentage, false)).toBe(504.3478);
    expect(typedPriceShown(100, fixed, true)).toBe(115);
  });
});

describe('what a price field commits', () => {
  it('ignores a field left at the price it already showed, so tabbing through pins nothing', () => {
    expect(committedTypedPrice('115.00', 115)).toBeNull();
    expect(committedTypedPrice('115.004', 115)).toBeNull();
  });

  it('commits a figure more than half a cent from the one on screen', () => {
    expect(committedTypedPrice('115.006', 115)).toBe(115.006);
    expect(committedTypedPrice('99', 115)).toBe(99);
  });

  it('reads a comma as a decimal separator, since a keypad may send one', () => {
    expect(committedTypedPrice('99,50', 115)).toBe(99.5);
  });

  it('commits nothing from an empty, part-typed or negative field', () => {
    expect(committedTypedPrice('', 115)).toBeNull();
    expect(committedTypedPrice('.', 115)).toBeNull();
    expect(committedTypedPrice('-20', 115)).toBe(20);
  });

  it('accepts a price of zero, which is a decision and not an empty field', () => {
    expect(committedTypedPrice('0', 115)).toBe(0);
  });
});

describe('the floor a typed price may not cross', () => {
  const lines = [
    { product_id: 'typed-under', price_overridden: true, below_cost: true },
    { product_id: 'typed-over', price_overridden: true, below_cost: false },
    { product_id: 'engine-under', price_overridden: false, below_cost: true },
  ];

  it('blocks a line the cashier priced under what the goods cost', () => {
    expect(linesUnderCostFloor(lines, false).map(line => line.product_id)).toEqual(['typed-under']);
  });

  /**
   * `invoices:sell_below_cost` is its own right on the server
   * (`SellingBelowCostIsItsOwnPermissionTest`), and the push applies no floor at all, so the
   * cost right alone decides and holding the deep-discount right waives nothing here.
   */
  it('allows it to the holder of the right that waives the floor', () => {
    expect(linesUnderCostFloor(lines, true)).toEqual([]);
  });

  /**
   * A store price or a sale-price rule below cost is the tenant's own pricing, not this
   * cashier's doing, and the till has never refused to sell it. `below_cost` is computed for
   * every line because the permission waives the cap, not the fact.
   */
  it('leaves an engine price that already sits under cost alone', () => {
    expect(linesUnderCostFloor([lines[2]], false)).toEqual([]);
  });
});

describe('a typed price on a terminal where nobody may type one', () => {
  const lines = [
    { product_id: 'typed', price_overridden: true, below_cost: false },
    { product_id: 'typed-under', price_overridden: true, below_cost: true },
    { product_id: 'engine', price_overridden: false, below_cost: false },
  ];

  /**
   * `mayTypePrice` keeps the field off the screen, which stops a price being typed and does
   * nothing about one a restore brought back pinned. Held carts live under one global key, so
   * the supervisor's negotiated line is resumed by whoever is on the till next; the push keeps
   * the `unit_price` it is sent, with no floor and no `price_overridden` column of its own.
   */
  it('refuses the lines somebody else priced by hand', () => {
    expect(linesPinnedWithoutRight(lines, false).map(line => line.product_id))
      .toEqual(['typed', 'typed-under']);
  });

  it('refuses nothing to a cashier who may price by hand', () => {
    expect(linesPinnedWithoutRight(lines, true)).toEqual([]);
  });

  /** The engine's own price is nobody's doing and has never needed the right. */
  it('leaves the engine priced lines alone', () => {
    expect(linesPinnedWithoutRight([lines[2]], false)).toEqual([]);
  });
});
