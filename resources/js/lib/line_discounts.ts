/**
 * The tenant's discount approval threshold, measured the way the server
 * measures it.
 *
 * `ASS::discountAuthorizationErrors` (`:2316-2353`) and the web's
 * `InvoiceStoreRequest` (`ISR:367-376`) both test the **whole** line discount —
 * pricing rules included — against `quantity × unit_price`, and refuse the
 * document when it is over the threshold. The terminal used to cap only the
 * value the cashier typed, so a line a rule had already discounted passed here
 * and the push answered `invalid`, which is not retryable: the receipt had
 * printed and the money was in the drawer.
 */

/** The slack the server allows before refusing (`ASS:2347`, `ISR:372`). */
export const THRESHOLD_TOLERANCE = 0.0001;

export interface DiscountedRule {
  rule_type?: string | null;
  discount_amount?: number | null;
}

export interface DiscountedLine {
  product_id: string;
  quantity: number;
  unit_price: number;
  discount_amount?: number | null;
  applied_rules?: DiscountedRule[] | null;
}

export const lineGross = (line: DiscountedLine): number =>
  Number(line.quantity ?? 0) * Number(line.unit_price ?? 0);

/** The manual part of a line's discount, as the calculator labels it on `applied_rules`. */
const isManual = (ruleType: string | null | undefined): boolean =>
  ruleType === 'manual_percentage' || ruleType === 'manual_fixed';

/**
 * The money a pricing rule took off this line, as opposed to the part the
 * cashier typed.
 *
 * Read from `applied_rules` rather than by subtraction: the line's
 * `discount_amount` is clamped to the gross and may have been cut further by
 * the cost floor, and either would make a subtraction understate the rules and
 * so overstate what the cashier may still type.
 */
export function ruleDiscountOf(line: DiscountedLine): number {
  const rules = Array.isArray(line.applied_rules) ? line.applied_rules : [];
  const applied = rules
    .filter(rule => !isManual(rule?.rule_type))
    .reduce((sum, rule) => sum + Math.max(Number(rule?.discount_amount ?? 0), 0), 0);

  return Math.min(applied, Math.max(lineGross(line), 0));
}

/**
 * Whether the server would refuse this line's discount.
 *
 * The figure tested is the line's own `discount_amount`, which is what the push
 * sends and therefore what the push measures.
 */
export function exceedsDiscountThreshold(line: DiscountedLine, threshold: number | null): boolean {
  if (threshold === null || threshold === undefined) return false;
  const gross = lineGross(line);
  if (gross <= 0) return false;
  const whole = Math.min(Math.max(Number(line.discount_amount ?? 0), 0), gross);

  return (whole / gross) * 100 > threshold + THRESHOLD_TOLERANCE;
}

/**
 * The lines a sale cannot be completed with, because their discount is over the
 * threshold and this user cannot lift it.
 *
 * A rule's own discount can put a line here with nothing typed, which no cap on
 * the input can prevent — the cashier has to be told the line cannot be sold.
 */
export function linesOverDiscountThreshold(
  lines: DiscountedLine[],
  threshold: number | null,
  mayDeepDiscount: boolean,
): DiscountedLine[] {
  if (mayDeepDiscount) return [];

  return lines.filter(line => exceedsDiscountThreshold(line, threshold));
}

/**
 * The largest discount this user may type on a line, in whichever unit the
 * tenant bills discounts, with the rules already on that line counted.
 *
 * Null means unlimited. The rule discount is taken at its pre-cost-floor value,
 * so the ceiling can only ever be stricter than the server's own test — the
 * cost floor reduces the stored discount, which can only help the threshold.
 */
export function typedDiscountCeiling(
  line: DiscountedLine | undefined,
  threshold: number | null,
  discountType: 'percentage' | 'fixed',
  mayDeepDiscount: boolean,
): number | null {
  if (mayDeepDiscount || threshold === null || threshold === undefined) return null;
  if (!line) return discountType === 'percentage' ? threshold : null;

  const gross = lineGross(line);
  if (gross <= 0) return discountType === 'percentage' ? threshold : null;

  const allowance = Math.max((gross * threshold) / 100 - ruleDiscountOf(line), 0);

  return discountType === 'percentage' ? (allowance / gross) * 100 : allowance;
}
