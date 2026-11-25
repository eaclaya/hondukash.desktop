import { describe, expect, it } from 'vitest';
import {
  exceedsDiscountThreshold, linesOverDiscountThreshold, ruleDiscountOf, typedDiscountCeiling,
} from './line_discounts';

const THRESHOLD = 15;

/** One line of 100.00, discounted the way the calculator reports it. */
const line = (discounts: Array<{ rule_type: string; discount_amount: number }>) => ({
  product_id: 'p-1',
  quantity: 1,
  unit_price: 100,
  discount_amount: discounts.reduce((sum, rule) => sum + rule.discount_amount, 0),
  applied_rules: discounts,
});

const rule = (amount: number) => ({ rule_type: 'discount_percent', discount_amount: amount });
const typed = (amount: number) => ({ rule_type: 'manual_percentage', discount_amount: amount });

describe('the approval threshold at the counter', () => {
  it('lets a rule discount under the threshold through, with no permission from the seller', () => {
    expect(linesOverDiscountThreshold([line([rule(5)])], THRESHOLD, false)).toEqual([]);
  });

  /**
   * `APushedDiscountNeedsThePermissionToGrantItTest::test_a_rule_discount_past_the_threshold_is_refused`.
   * Nothing the cashier types can bring this line back, so the cart has to
   * refuse it rather than the sync.
   */
  it('refuses a line a pricing rule alone discounted past the threshold', () => {
    expect(linesOverDiscountThreshold([line([rule(40)])], THRESHOLD, false)).toHaveLength(1);
  });

  /**
   * `::test_a_typed_discount_is_measured_together_with_the_rules_on_its_line`.
   * A typed 10% under the 15% threshold, on top of a rule's 10%: the line is
   * 20% off, and that is the figure both servers measure.
   */
  it('measures a typed discount together with the rules on its line', () => {
    expect(linesOverDiscountThreshold([line([rule(10), typed(10)])], THRESHOLD, false)).toHaveLength(1);
  });

  it('allows a typed discount that the rules leave room for', () => {
    expect(linesOverDiscountThreshold([line([rule(10), typed(5)])], THRESHOLD, false)).toEqual([]);
  });

  /** `::test_deep_discount_carries_past_the_threshold_as_it_always_did`. */
  it('measures nothing for a seller who may discount deeply', () => {
    expect(linesOverDiscountThreshold([line([rule(40)])], THRESHOLD, true)).toEqual([]);
  });

  it('measures nothing when the tenant has set no threshold', () => {
    expect(linesOverDiscountThreshold([line([rule(90)])], null, false)).toEqual([]);
  });

  /** The server's own slack, so a discount of exactly the threshold is not refused by a rounding tail. */
  it('accepts a discount of exactly the threshold', () => {
    expect(exceedsDiscountThreshold(line([rule(15)]), THRESHOLD)).toBe(false);
    expect(exceedsDiscountThreshold({ ...line([rule(15)]), discount_amount: 15.0001 }, THRESHOLD)).toBe(false);
    expect(exceedsDiscountThreshold({ ...line([rule(15)]), discount_amount: 15.02 }, THRESHOLD)).toBe(true);
  });

  it('measures a line of several units on quantity times unit price', () => {
    const threeUnits = { product_id: 'p-1', quantity: 3, unit_price: 100, discount_amount: 46, applied_rules: [rule(46)] };

    expect(exceedsDiscountThreshold(threeUnits, THRESHOLD)).toBe(true);
    expect(exceedsDiscountThreshold({ ...threeUnits, discount_amount: 44 }, THRESHOLD)).toBe(false);
  });

  it('measures nothing on a line that is worth nothing, as the server skips it', () => {
    expect(exceedsDiscountThreshold({ product_id: 'p-1', quantity: 1, unit_price: 0, discount_amount: 5 }, THRESHOLD)).toBe(false);
  });
});

describe('what the cashier may still type on a line', () => {
  it('leaves room only for the part the rules have not already taken', () => {
    expect(typedDiscountCeiling(line([rule(10)]), THRESHOLD, 'percentage', false)).toBeCloseTo(5, 10);
    expect(typedDiscountCeiling(line([rule(10)]), THRESHOLD, 'fixed', false)).toBeCloseTo(5, 10);
  });

  it('offers the whole threshold on a line no rule discounted', () => {
    expect(typedDiscountCeiling(line([]), THRESHOLD, 'percentage', false)).toBeCloseTo(THRESHOLD, 10);
    expect(typedDiscountCeiling(line([]), THRESHOLD, 'fixed', false)).toBeCloseTo(15, 10);
  });

  it('offers nothing once the rules have reached the threshold on their own', () => {
    expect(typedDiscountCeiling(line([rule(40)]), THRESHOLD, 'percentage', false)).toBe(0);
    expect(typedDiscountCeiling(line([rule(40)]), THRESHOLD, 'fixed', false)).toBe(0);
  });

  it('caps nothing for a deep discounter or a tenant with no threshold', () => {
    expect(typedDiscountCeiling(line([rule(10)]), THRESHOLD, 'percentage', true)).toBeNull();
    expect(typedDiscountCeiling(line([rule(10)]), null, 'percentage', false)).toBeNull();
  });

  it('caps the threshold itself on a line the preview has not priced yet', () => {
    expect(typedDiscountCeiling(undefined, THRESHOLD, 'percentage', false)).toBe(THRESHOLD);
    expect(typedDiscountCeiling(undefined, THRESHOLD, 'fixed', false)).toBeNull();
  });
});

describe('the rule part of a line discount', () => {
  /**
   * Taken from `applied_rules` rather than by subtracting the typed value: the
   * line's own `discount_amount` is clamped to the gross and may have been cut
   * by the cost floor, and a subtraction would then overstate what is left to
   * type.
   */
  it('counts the rules and not the discount the cashier typed', () => {
    expect(ruleDiscountOf(line([rule(10), typed(5)]))).toBeCloseTo(10, 10);
    expect(ruleDiscountOf(line([typed(5), { rule_type: 'manual_fixed', discount_amount: 3 }]))).toBe(0);
  });

  it('counts a special price as the zero discount the calculator records for it', () => {
    expect(ruleDiscountOf(line([{ rule_type: 'special_price', discount_amount: 0 }, rule(4)]))).toBeCloseTo(4, 10);
  });

  it('never reports more than the line is worth', () => {
    expect(ruleDiscountOf({ product_id: 'p-1', quantity: 1, unit_price: 100, applied_rules: [rule(250)] })).toBe(100);
  });

  it('reports nothing for a line the preview attached no rules to', () => {
    expect(ruleDiscountOf({ product_id: 'p-1', quantity: 2, unit_price: 50 })).toBe(0);
  });
});
