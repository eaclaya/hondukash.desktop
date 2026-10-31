/**
 * Whole-cent money, computed exactly as App\Support\Pricing\Money does on the server.
 *
 * Every money figure on a sales document settles to cents where it is computed, so the
 * terminal, the receipt and the stored invoice carry the same number.
 */

/**
 * Whole cents, half away from zero, on the decimal the arithmetic meant: float noise is stripped
 * first, since 91.30 × 1.15 is 104.99499999999999 in binary and must still settle to 105.00.
 */
export function cents(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const scaled = Number((Math.abs(value) * 100).toFixed(6));
  const rounded = Math.floor(scaled) + (scaled - Math.floor(scaled) >= 0.5 ? 1 : 0);
  return (value < 0 ? -1 : 1) * (rounded / 100);
}

/**
 * The precision a figure derived from a gross amount keeps: four decimals, the same as a unit
 * price. Settling a discount to cents on the net side moves the gross it produces, so a discount
 * stays here until the line it came off has settled.
 */
export function precise(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const scaled = Number((Math.abs(value) * 10000).toFixed(6));
  const rounded = Math.floor(scaled) + (scaled - Math.floor(scaled) >= 0.5 ? 1 : 0);
  return (value < 0 ? -1 : 1) * (rounded / 10000);
}

/**
 * Percentage tax on a line whose net amount is `net`. Under tax-inclusive pricing the gross line
 * settles first, so the customer pays the shelf price rather than a cent either side of it.
 */
export function percentageTax(net: number, ratePercent: number, taxInclusive: boolean): number {
  const safeNet = Math.max(net, 0);
  const subtotal = cents(safeNet);
  if (taxInclusive) return Math.max(cents(cents(safeNet * (1 + ratePercent / 100)) - subtotal), 0);
  return cents(subtotal * ratePercent / 100);
}

/**
 * A line's total: its subtotal after discount and its tax, each settled to cents. The discount
 * keeps its four decimals, since settling it to cents first moves the net it comes off.
 */
export const settledLineTotal = (price: number, quantity: number, discount: number, tax: number): number =>
  cents(cents(Math.max(price * quantity - precise(discount), 0)) + cents(tax));

/** The subtotal a document stores: after discount and before tax. */
export const settledSubtotal = (total: number, tax: number): number => cents(cents(total) - cents(tax));
