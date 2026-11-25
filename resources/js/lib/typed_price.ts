import { grossFromNet, netFromRate, type TaxRateType } from './money';

/**
 * A price the cashier types instead of the one the engine resolved.
 *
 * Port of `App\Support\Pricing\TypedPrices`, less the halves that belong to the web's own save
 * path: the permission lives in `permissions.ts` (`mayTypePrice`) and the arithmetic in
 * `money.ts` (`netFromRate`). What is left here is the pair of conversions between the figure on
 * screen and the figure that is stored, and the floor a typed price may not cross.
 *
 * Two things about the stored figure matter more here than on the web. `POST /api/v1/sync/invoices`
 * keeps `unit_price` as it is sent — it re-prices nothing, checks no cost floor and has no
 * `price_overridden` column — so a typed price is money in the tenant database the moment it is
 * pushed. And the customer's balance settles against it, so a hundredth of a cent of divergence
 * from `Money::netFromGross` is a balance nobody can clear.
 */

/** A line's own tax rate, as the preview resolves it: the line's where it carries one, else its product's. */
export interface LineTaxRate {
  type: TaxRateType;
  value: number | null;
}

/**
 * The net price stored behind a figure the cashier typed.
 *
 * Which figure that is follows the screen, not the server. Under tax-inclusive pricing every
 * price this terminal shows is gross — the shelf price, the card, the cart row — so the typed
 * one is gross too and the tax divides back out, rounding **up** as `Money::netFromGross` does.
 * With tax-exclusive pricing the terminal shows the net, so the typed figure already is the net
 * and only settles to four decimals. The web form types gross either way because its price
 * column is always gross (`invoice-form.tsx:1688`); copying that here would store a price 15%
 * under the one the cashier read back to the customer.
 */
export const netFromTypedPrice = (typed: number, rate: LineTaxRate, taxInclusive: boolean): number =>
  taxInclusive ? netFromRate(typed, rate.type, rate.value) : netFromRate(typed, null, null);

/**
 * What the price field shows for a line nobody has typed on: the engine's price, in the same
 * convention a typed one is read in, so the field answers with the figure it would accept.
 */
export const typedPriceShown = (net: number, rate: LineTaxRate, taxInclusive: boolean): number =>
  taxInclusive ? grossFromNet(net, rate.type, rate.value) : net;

/**
 * The price a field commits, or null when the field was left as it stood.
 *
 * Mirrors the web's own input (`line-price-input.tsx`): a figure within half a cent of the one
 * on screen is not a typed price, so tabbing through the field — or re-typing the price that
 * was already there — leaves the line with the engine's price and the rules still applying to
 * it. Half a cent is the same tolerance `TypedPrices::TOLERANCE` judges a departure by.
 * Separators are read either way round, since a keypad may send a comma.
 */
export function committedTypedPrice(raw: string, shown: number): number | null {
  const cleaned = raw.replace(',', '.').replace(/[^0-9.]/g, '');
  const parsed = Number.parseFloat(cleaned);

  if (!Number.isFinite(parsed) || parsed < 0) return null;

  return Math.abs(parsed - shown) >= 0.005 ? parsed : null;
}

/** The parts of a priced line the floor is measured on. */
export interface PricedLine {
  product_id?: string | null;
  price_overridden?: boolean;
  below_cost?: boolean;
}

/**
 * The typed lines this terminal must refuse: priced under what the goods cost, by a user who
 * does not hold `invoices:sell_below_cost`.
 *
 * The two rights are deliberately independent on the server — `LineCostFloor::mayWaive` answers
 * for this one alone, and `SellingBelowCostIsItsOwnPermissionTest` exists to say that holding
 * the deep-discount right waives nothing here — so the floor is read off the cost right and
 * nothing else. `below_cost` is computed for every line whether or not the floor applies
 * (the permission waives the cap, not the fact), which is why the typed mark is part of the
 * test: an engine price that already sits under cost is the tenant's own pricing, not this
 * cashier's doing, and the till has never refused it.
 */
export const linesUnderCostFloor = <T extends PricedLine>(lines: readonly T[], maySellBelowCost: boolean): T[] =>
  maySellBelowCost ? [] : lines.filter(line => line.price_overridden === true && line.below_cost === true);

/**
 * The pinned lines this terminal must refuse: a price somebody typed, on a sale nobody here may
 * price by hand.
 *
 * `mayTypePrice` keeps the field off the screen, which stops a price being typed and does
 * nothing about one already on the line. A pinned line is restored as pinned from all four
 * places a cart comes back from — the active cart, a sale reopened for editing, a quote taken up
 * and a held cart resumed — and the calculator keeps its price against every rule and price
 * list, so a cashier who may not price by hand can ring a price they cannot see, let alone
 * change, and `/sync/invoices` stores whatever `unit_price` it is sent.
 *
 * The sale is refused rather than re-priced. Releasing the line to the engine would change the
 * figure the customer was quoted a moment ago, under a cashier who was given no say in it;
 * stopping is the answer that keeps both the price and the rule.
 */
export const linesPinnedWithoutRight = <T extends PricedLine>(lines: readonly T[], mayTypePrice: boolean): T[] =>
  mayTypePrice ? [] : lines.filter(line => line.price_overridden === true);
