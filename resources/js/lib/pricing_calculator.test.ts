import { describe, it, expect } from 'vitest';
import {
  OfflinePricingCalculator,
  type CachedProduct,
  type CachedClient,
  type CachedPriceList,
  type CachedPricingRule,
  type CachedTaxRate,
  type LocalAccountingSettings,
} from './pricing_calculator';

/**
 * The offline calculator has to agree with the Laravel implementation it was
 * ported from, because the sync endpoint stores whatever the client computes
 * without recalculating it (AppSyncService::createInvoice). Drift between the
 * two is a data problem, not a display one.
 *
 * Each test below pins a place where the two had actually diverged. The PHP
 * side of the same behaviour lives in the backend's ConditionEvaluatorTest and
 * PricingParityTest.
 */

const ISV15: CachedTaxRate = {
  id: 'tax-isv-15',
  name: 'ISV 15%',
  calculation_type: 'percentage',
  tax_rate: 15,
  compound: false,
  is_default: true,
  rules: null,
};

const FIXED_5: CachedTaxRate = {
  id: 'tax-fixed-5',
  name: 'Fixed 5',
  calculation_type: 'fixed_amount',
  tax_rate: 5,
  compound: false,
  is_default: false,
  rules: null,
};

function product(overrides: Partial<CachedProduct> = {}): CachedProduct {
  return {
    id: 'p1',
    sku: 'SKU-1',
    name: 'Widget',
    base_price: 100,
    base_cost: 40,
    tax_rate_id: ISV15.id,
    category: { id: 'c1', name: 'Hardware' },
    attributes: {},
    stores: [],
    ...overrides,
  };
}

function rule(overrides: Partial<CachedPricingRule> = {}): CachedPricingRule {
  return {
    id: 'r1',
    name: 'Rule',
    rule_type: 'discount_percent',
    value: 10,
    conditions: null,
    priority: 10,
    is_stackable: false,
    valid_from: null,
    valid_to: null,
    is_active: true,
    ...overrides,
  };
}

const SETTINGS: LocalAccountingSettings = {
  tax_inclusive_pricing: false,
  discount_enabled: true,
  discount_applies_to: 'listing_price',
  current_store_id: null,
  can_deep_discount: true,
};

function build(opts: {
  products?: CachedProduct[];
  clients?: CachedClient[];
  priceLists?: CachedPriceList[];
  rules?: CachedPricingRule[];
  taxRates?: CachedTaxRate[];
  settings?: Partial<LocalAccountingSettings>;
} = {}) {
  return new OfflinePricingCalculator(
    new Map((opts.products ?? [product()]).map(p => [p.id, p])),
    new Map((opts.clients ?? []).map(c => [c.id, c])),
    new Map((opts.priceLists ?? []).map(pl => [pl.id, pl])),
    opts.rules ?? [],
    new Map((opts.taxRates ?? [ISV15]).map(t => [t.id, t])),
    { ...SETTINGS, ...(opts.settings ?? {}) },
  );
}

function line(overrides: Record<string, unknown> = {}) {
  return { index: 0, product_id: 'p1', sku: 'SKU-1', quantity: 1, ...overrides };
}

describe('condition evaluation', () => {
  it('fails closed when an unlisted operator targets a tags field', () => {
    const calc = build({
      products: [product({ attributes: { tags: ['wholesale'] } })],
      rules: [rule({
        conditions: { all: [{ field: 'product.tags', operator: 'greater_than', value: 'vip' }] },
      })],
    });

    const result = calc.preview({ items: [line()] });

    expect(result.totals.discount).toBe(0);
    expect(result.items[0].applied_rules).toHaveLength(0);
  });

  it('still inverts for not_equals on a tags field', () => {
    const calc = build({
      products: [product({ attributes: { tags: ['wholesale'] } })],
      rules: [rule({
        conditions: { all: [{ field: 'product.tags', operator: 'not_equals', value: 'vip' }] },
      })],
    });

    expect(calc.preview({ items: [line()] }).totals.discount).toBe(10);
  });

  it('matches a tag regardless of surrounding whitespace', () => {
    const calc = build({
      products: [product({ attributes: { tags: ['  vip '] } })],
      rules: [rule({
        conditions: { all: [{ field: 'product.tags', operator: 'equals', value: 'vip' }] },
      })],
    });

    expect(calc.preview({ items: [line()] }).totals.discount).toBe(10);
  });

  it('compares in/not_in loosely, as in_array() does server-side', () => {
    const calc = build({
      rules: [rule({
        conditions: { all: [{ field: 'quantity', operator: 'in', value: ['2'] }] },
      })],
    });

    // Context quantity is the number 2; the rule value is the string "2".
    expect(calc.preview({ items: [line({ quantity: 2 })] }).totals.discount).toBe(20);
  });
});

describe('rule ordering and stacking', () => {
  it('breaks ties on id so the winner matches the backend ordering', () => {
    const calc = build({
      rules: [
        rule({ id: 'ffff', value: 50, priority: 10, is_stackable: false }),
        rule({ id: 'aaaa', value: 10, priority: 10, is_stackable: false }),
      ],
    });

    // Both match; the lower id wins, matching orderBy('priority','desc')->orderBy('id').
    expect(calc.preview({ items: [line()] }).totals.discount).toBe(10);
  });

  it('lets a non-stackable rule replace the rules credited before it', () => {
    const calc = build({
      rules: [
        rule({ id: 'a', value: 10, priority: 20, is_stackable: true }),
        rule({ id: 'b', value: 25, priority: 10, is_stackable: false }),
      ],
    });

    const result = calc.preview({ items: [line()] });

    expect(result.items[0].applied_rules).toHaveLength(1);
    expect(result.items[0].applied_rules[0].rule_id).toBe('b');

    const attributed = result.applied_rules.reduce(
      (sum: number, entry: any) => sum + entry.total_discount_amount, 0,
    );
    expect(attributed).toBeCloseTo(result.totals.discount, 4);
  });

  it('drops rules that are not valid right now', () => {
    const past = new Date(Date.now() - 86_400_000).toISOString();
    const calc = build({ rules: [rule({ valid_to: past })] });

    expect(calc.preview({ items: [line()] }).totals.discount).toBe(0);
  });
});

describe('discount summary', () => {
  it('reports manual discounts rather than omitting them', () => {
    const calc = build();

    const result = calc.preview({
      items: [line({ manual_discount_type: 'percentage', manual_discount_value: 10 })],
    });

    expect(result.totals.discount).toBe(10);
    expect(result.applied_rules).toHaveLength(1);
    expect(result.applied_rules[0].rule_type).toBe('manual_percentage');
    expect(result.applied_rules[0].total_discount_amount).toBe(10);
  });

  it('folds a discount already present on the incoming line into the total', () => {
    const calc = build();

    const result = calc.preview({ items: [line({ quantity: 2, discount_amount: 30 })] });

    expect(result.totals.discount).toBe(30);
    expect(result.totals.subtotal).toBe(170);
  });

  it('never lets the discount exceed the line', () => {
    const calc = build();

    const result = calc.preview({ items: [line({ discount_amount: 500 })] });

    expect(result.totals.discount).toBe(100);
    expect(result.totals.subtotal).toBe(0);
  });
});

describe('tax resolution', () => {
  it('applies exemptions to fixed-amount rates too', () => {
    const exempt: CachedTaxRate = {
      ...FIXED_5,
      rules: { exemptions: [{ type: 'product_category', value: 'Hardware' }] },
    };
    const calc = build({
      products: [product({ tax_rate_id: exempt.id })],
      taxRates: [exempt],
    });

    expect(calc.preview({ items: [line()] }).items[0].tax_amount).toBe(0);
  });

  it('charges a fixed-amount rate per unit when nothing exempts it', () => {
    const calc = build({
      products: [product({ tax_rate_id: FIXED_5.id })],
      taxRates: [FIXED_5],
    });

    expect(calc.preview({ items: [line({ quantity: 3 })] }).items[0].tax_amount).toBe(15);
  });

  it('exempts an uncategorised product when the exemption value is blank', () => {
    const exempt: CachedTaxRate = {
      ...ISV15,
      rules: { exemptions: [{ type: 'product_category', value: '' }] },
    };
    const calc = build({
      products: [product({ category: null, tax_rate_id: exempt.id })],
      taxRates: [exempt],
    });

    expect(calc.preview({ items: [line()] }).items[0].tax_amount).toBe(0);
  });

  it('normalises the item tax type instead of taking it raw', () => {
    const calc = build();

    const result = calc.preview({
      items: [line({ quantity: 2, tax_rate_type: 'FIXED_AMOUNT', tax_rate_value: 5 })],
    });

    // Uppercase used to miss the === 'fixed_amount' test and bill as a percentage.
    expect(result.items[0].tax_amount).toBe(10);
  });

  it('falls back to the default rate when the product rate is missing from the map', () => {
    // A sync gap must not silently produce an untaxed line.
    const calc = build({
      products: [product({ tax_rate_id: 'tax-not-synced' })],
      taxRates: [ISV15],
    });

    expect(calc.preview({ items: [line()] }).items[0].tax_amount).toBe(15);
  });

  it('leaves a product with no tax rate untaxed', () => {
    const calc = build({ products: [product({ tax_rate_id: null })] });

    expect(calc.preview({ items: [line()] }).items[0].tax_amount).toBe(0);
  });
});

describe('line output', () => {
  it('carries the resolved tax rate so callers can persist it', () => {
    const calc = build();

    const item = calc.preview({ items: [line()] }).items[0];

    expect(item.tax_rate_id).toBe(ISV15.id);
    expect(item.tax_rate_type).toBe('percentage');
    expect(item.tax_rate_value).toBe(15);
  });

  it('keeps unit_price gross and reports the discount separately', () => {
    const calc = build({ rules: [rule({ value: 10 })] });

    const item = calc.preview({ items: [line()] }).items[0];

    expect(item.unit_price).toBe(100);
    expect(item.discount_amount).toBe(10);
    expect(item.total).toBe(90 + 13.5);
  });
});

describe('cost floor', () => {
  it('clamps a discount that would push the line below cost', () => {
    const calc = build({
      rules: [rule({ value: 90 })],
      settings: { can_deep_discount: false },
    });

    const result = calc.preview({ items: [line()] });

    // base_cost is 40, so at most 60 of discount is allowed.
    expect(result.totals.discount).toBe(60);
    expect(result.items[0].below_cost).toBe(true);
  });

  it('allows the deep discount when the permission is present', () => {
    const calc = build({
      rules: [rule({ value: 90 })],
      settings: { can_deep_discount: true },
    });

    const result = calc.preview({ items: [line()] });

    expect(result.totals.discount).toBe(90);
    expect(result.items[0].below_cost).toBe(false);
  });
});

describe('rounding', () => {
  /**
   * PHP 8.4 rounds the shortest round-trip decimal representation of a value,
   * half away from zero. Scaling by a power of ten in JS does not: the
   * multiplication can invent a .5 boundary the value never sat on, and the two
   * sides then store different numbers for the same line.
   */
  it('rounds a tax tie the way the backend does rather than up', () => {
    const calc = build({ products: [product({ base_price: 33.333 })] });

    const item = calc.preview({ items: [line({ quantity: 3 })] }).items[0];

    expect(item.tax_amount).toBe(14.9998);
  });

  it('still rounds a genuine half away from zero', () => {
    const calc = build({ products: [product({ base_price: 0.615 })] });

    const item = calc.preview({ items: [line()] }).items[0];

    expect(item.tax_amount).toBe(0.0923);
  });
});
