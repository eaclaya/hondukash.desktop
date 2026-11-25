/**
 * Whole-cent money, computed exactly as App\Support\Pricing\Money does on the server.
 *
 * Every money figure on a sales document settles to cents where it is computed, so the
 * terminal, the receipt and the stored invoice carry the same number.
 */

/** How a tax rate is applied to a line, as the rate's own `calculation_type` spells it. */
export type TaxRateType = 'percentage' | 'fixed_amount' | null;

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
 *
 * Rounds the decimal the double reads as, half away from zero, which is what PHP's
 * `round($x, 4)` behind `Money::precise` does. Scaling by 10000 first is not the same
 * operation: a value a whisker under the tie can land exactly on it once multiplied, and
 * rounds a hundredth of a cent further than the server did.
 */
export function precise(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const magnitude = Math.abs(value);
  if (magnitude < 0.00005) return 0;
  if (magnitude >= 1e15) return value;
  const digits = magnitude.toString();
  const point = digits.indexOf('.');
  if (point < 0) return value;
  const fraction = digits.slice(point + 1);
  if (fraction.length <= 4) return value;
  const kept = BigInt(digits.slice(0, point) + fraction.slice(0, 4));
  const rounded = fraction.charCodeAt(4) - 48 >= 5 ? kept + 1n : kept;
  return (value < 0 ? -1 : 1) * Number(rounded) / 10000;
}

/**
 * The four-decimal net behind a gross price somebody typed: rounded **up**, never down, so the
 * net times the rate lands on or just above the gross the customer was quoted.
 *
 * Port of `Money::netFromGross`. The scaled figure is settled to six decimals before the ceiling
 * for the same reason `cents()` does it: 504.3479 × 10000 is 5043478.000000001 in binary, and
 * ceiling that raises the stored price by a hundredth of a cent the server never charged.
 */
export function netFromGross(gross: number, ratePercent: number): number {
  if (!Number.isFinite(gross) || !Number.isFinite(ratePercent)) return 0;
  const scaled = Number((Math.abs(gross) / (1 + ratePercent / 100) * 10000).toFixed(6));
  return (gross < 0 ? -1 : 1) * Math.ceil(scaled) / 10000;
}

/**
 * A stored net price with its tax on it, which is the figure an operator reads and types.
 *
 * Port of `LinePrice::grossUnitPrice` and the web form's `calculateUnitPriceWithTax`: a
 * percentage rate is proportional, a fixed-amount rate is added per unit, and a line with no
 * rate is already the figure on screen. Settled to four decimals like the price it comes from,
 * since 100.00 × 1.15 is 114.99999999999999 in binary and that is not a price anybody quoted.
 */
export function grossFromNet(net: number, rateType: TaxRateType, rateValue: number | null): number {
  if (!rateValue || rateValue <= 0 || !rateType) return precise(net);
  if (rateType === 'percentage') return precise(net * (1 + rateValue / 100));
  return precise(net + rateValue);
}

/**
 * The other direction: the net a gross figure is stored as, through the line's own rate.
 *
 * Port of `LinePrice::netFromRate`. A percentage divides the tax back out and rounds up
 * (`netFromGross`); a fixed amount is subtracted per unit and cannot take the price below zero;
 * no rate leaves the figure alone at four decimals.
 */
export function netFromRate(gross: number, rateType: TaxRateType, rateValue: number | null): number {
  if (rateValue === null || rateValue <= 0 || !rateType) return precise(gross);
  if (rateType === 'percentage') return netFromGross(gross, rateValue);
  return precise(Math.max(0, gross - rateValue));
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
