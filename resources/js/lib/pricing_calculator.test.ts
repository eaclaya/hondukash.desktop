import { describe, it, expect } from 'vitest';
import {
  ITEM_PRICE_LIST_NONE,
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
  can_sell_below_cost: true,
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

  /**
   * A typed percentage keeps four decimals, the precision a rule discount and a
   * fixed one already keep (contract decision 6). The server computes it with
   * `Money::precise`; settling it to cents here instead moved the net the gross
   * comes off, and the push stores the figure the till sent.
   */
  it('keeps four decimals on a typed percentage, as a rule discount does', () => {
    const calc = build({ products: [product({ base_price: 1.087, base_cost: 0.0087 })] });

    const item = calc.preview({
      items: [line({ quantity: 3, manual_discount_type: 'percentage', manual_discount_value: 7 })],
    }).items[0];

    expect(item.discount_amount).toBe(0.2283);
  });

  it('keeps four decimals on a typed fractional percentage too', () => {
    const calc = build({ products: [product({ base_price: 1.087, base_cost: 0.0087 })] });

    const item = calc.preview({
      items: [line({ quantity: 3, manual_discount_type: 'percentage', manual_discount_value: 12.5 })],
    }).items[0];

    expect(item.discount_amount).toBe(0.4076);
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

  it('taxes nothing when the product rate never arrived, rather than borrowing the tenant default', () => {
    const calc = build({
      products: [product({ tax_rate_id: 'tax-not-synced' })],
      taxRates: [ISV15],
    });

    const item = calc.preview({ items: [line()] }).items[0];

    expect(item.tax_amount).toBe(0);
    expect(item.tax_rate_id).toBe(null);
  });

  it('keeps the tenant default rate out of a line the default rate does not own', () => {
    const calc = build({
      products: [product({ tax_rate_id: 'tax-not-synced' })],
      taxRates: [ISV15, FIXED_5],
    });

    expect(calc.preview({ items: [line({ quantity: 4 })] }).items[0].tax_amount).toBe(0);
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
  it('clamps a discount at a cost net of the line tax, as the server does', () => {
    const calc = build({
      rules: [rule({ value: 90 })],
      settings: { can_sell_below_cost: false },
    });

    const result = calc.preview({ items: [line()] });

    expect(result.totals.discount).toBe(65.22);
  });

  it('floors at this store cost rather than the product-wide one', () => {
    const calc = build({
      products: [product({ stores: [{ id: 's1', price: null, cost: 70 }] })],
      rules: [rule({ value: 90 })],
      settings: { can_sell_below_cost: false, current_store_id: 's1' },
    });

    const result = calc.preview({ items: [line()] });

    expect(result.totals.discount).toBe(39.13);
  });

  it('waives the cap for the right to sell below cost', () => {
    const calc = build({
      rules: [rule({ value: 90 })],
      settings: { can_deep_discount: false, can_sell_below_cost: true },
    });

    const result = calc.preview({ items: [line()] });

    expect(result.totals.discount).toBe(90);
  });

  it('caps a deep discounter who holds no right to sell below cost', () => {
    const calc = build({
      rules: [rule({ value: 90 })],
      settings: { can_deep_discount: true, can_sell_below_cost: false },
    });

    const result = calc.preview({ items: [line()] });

    expect(result.totals.discount).toBe(65.22);
  });

  it('still says a line is below cost when the permission waived the cap', () => {
    const calc = build({
      rules: [rule({ value: 90 })],
      settings: { can_sell_below_cost: true },
    });

    expect(calc.preview({ items: [line()] }).items[0].below_cost).toBe(true);
  });

  it('flags a line below cost for a user who may sell there anyway', () => {
    const calc = build({
      products: [product({ base_cost: 200 })],
      settings: { can_deep_discount: false, can_sell_below_cost: true },
    });

    const item = calc.preview({ items: [line()] }).items[0];

    expect(item.discount_amount).toBe(0);
    expect(item.below_cost).toBe(true);
  });

  it('flags a line below cost even though no discount was capped', () => {
    const calc = build({
      products: [product({ base_cost: 200 })],
      settings: { can_sell_below_cost: false },
    });

    const item = calc.preview({ items: [line()] }).items[0];

    expect(item.discount_amount).toBe(0);
    expect(item.below_cost).toBe(true);
  });
});

describe('rounding', () => {
  /**
   * Every money figure on a line settles to cents, and PHP 8.4 rounds the shortest round-trip
   * decimal half away from zero. Scaling by a power of ten in JS does not, so a naive round
   * would store a cent the backend never computed.
   */
  it('settles a line subtotal to cents the way the backend does', () => {
    const calc = build({ products: [product({ base_price: 1.005 })] });

    const item = calc.preview({ items: [line()] }).items[0];

    expect(item.total).toBe(1.16);
    expect(item.tax_amount).toBe(0.15);
  });

  /**
   * A discount whose double sits a whisker below the four-decimal tie stays
   * below it. `Money::precise` is PHP's `round($x, 4)` on the value itself,
   * while scaling by 10000 first lands 7.2285499999999993 exactly on 72285.5
   * and rounds a hundredth of a cent the server never charged. Measured on the
   * fixture's `G07-1087-q95` and `G10-1182609-q95`.
   */
  it('does not promote a discount just below the tie by scaling it first', () => {
    const calc = build({
      products: [product({ base_price: 1.087, base_cost: 0.0087 })],
      rules: [rule({ value: 7 })],
    });

    expect(calc.preview({ items: [line({ quantity: 95 })] }).items[0].discount_amount).toBe(7.2285);
  });

  it('does not promote a four-figure discount just below the tie either', () => {
    const calc = build({
      products: [product({ base_price: 118.2609, base_cost: 0.0087 })],
      rules: [rule({ value: 10 })],
    });

    expect(calc.preview({ items: [line({ quantity: 95 })] }).items[0].discount_amount).toBe(1123.4785);
  });

  it('rounds a genuine half away from zero, not down', () => {
    const calc = build({ products: [product({ base_price: 0.615 })] });

    const item = calc.preview({ items: [line()] }).items[0];

    expect(item.tax_amount).toBe(0.09);
    expect(item.total).toBe(0.71);
  });

  it('computes tax on the settled subtotal rather than the raw product of price and quantity', () => {
    const calc = build({ products: [product({ base_price: 33.333 })] });

    const item = calc.preview({ items: [line({ quantity: 3 })] }).items[0];

    expect(item.tax_amount).toBe(15);
    expect(item.total).toBe(115);
  });

  it('under tax-inclusive pricing charges the shelf price for any quantity, as the backend does', () => {
    const calc = build({ products: [product({ base_price: 304.3478 })], settings: { tax_inclusive_pricing: true } });

    const result = calc.preview({ items: [line({ quantity: 7 })] });

    expect(result.totals.total).toBe(2450);
    expect(result.totals.subtotal).toBe(2130.43);
    expect(result.totals.tax_amount).toBe(319.57);
  });

  it('adds document totals from settled lines, so the lines on the receipt add up to the total', () => {
    const calc = build({ products: [product({ base_price: 304.3478 })] });

    const result = calc.preview({
      items: [line({ index: 0 }), line({ index: 1 }), line({ index: 2 })],
    });

    expect(result.items.map((item: any) => item.total)).toEqual([350, 350, 350]);
    expect(result.totals.subtotal).toBe(913.05);
    expect(result.totals.gross_subtotal).toBe(913.05);
    expect(result.totals.tax_amount).toBe(136.95);
    expect(result.totals.total).toBe(1050);
  });
});

describe('price list overrides', () => {
  function list(id: string, overrides: Array<{ product_id: string; store_id: string | null; price: number }>): CachedPriceList {
    return { id, name: `List ${id}`, is_active: true, is_default: false, overrides };
  }

  it('prefers the override for the current store over the global one', () => {
    const pl = list('pl1', [
      { product_id: 'p1', store_id: null, price: 90 },
      { product_id: 'p1', store_id: 's1', price: 80 },
    ]);
    const calc = build({ priceLists: [pl], settings: { current_store_id: 's1' } });

    const item = calc.preview({ items: [line()], price_list_id: 'pl1' }).items[0];

    expect(item.unit_price).toBe(80);
  });

  it('falls back to the global override when the store has none', () => {
    const pl = list('pl2', [
      { product_id: 'p1', store_id: null, price: 90 },
      { product_id: 'p1', store_id: 'other-store', price: 70 },
    ]);
    const calc = build({ priceLists: [pl], settings: { current_store_id: 's1' } });

    const item = calc.preview({ items: [line()], price_list_id: 'pl2' }).items[0];

    expect(item.unit_price).toBe(90);
  });

  it('leaves a product the list does not cover at its base price', () => {
    const pl = list('pl3', [{ product_id: 'other-product', store_id: null, price: 5 }]);
    const calc = build({ priceLists: [pl] });

    const item = calc.preview({ items: [line()], price_list_id: 'pl3' }).items[0];

    expect(item.unit_price).toBe(100);
  });

  /**
   * The override index is keyed on the price-list object and shared across
   * calculator instances, so a leak between two lists would price a product
   * from whichever list happened to be indexed first.
   */
  it('keeps each price list on its own overrides', () => {
    const cheap = list('cheap', [{ product_id: 'p1', store_id: null, price: 10 }]);
    const dear = list('dear', [{ product_id: 'p1', store_id: null, price: 900 }]);
    const calc = build({ priceLists: [cheap, dear] });

    const first = calc.preview({ items: [line()], price_list_id: 'cheap' }).items[0];
    const second = calc.preview({ items: [line()], price_list_id: 'dear' }).items[0];

    expect(first.unit_price).toBe(10);
    expect(second.unit_price).toBe(900);
  });

  it('reuses the index across separate calculators built on the same list', () => {
    const pl = list('shared', [{ product_id: 'p1', store_id: null, price: 42 }]);

    const a = build({ priceLists: [pl] }).preview({ items: [line()], price_list_id: 'shared' }).items[0];
    const b = build({ priceLists: [pl] }).preview({ items: [line()], price_list_id: 'shared' }).items[0];

    expect(a.unit_price).toBe(42);
    expect(b.unit_price).toBe(42);
  });
});

describe('line-item price list (layer 3)', () => {
  function list(id: string, price: number): CachedPriceList {
    return { id, name: `List ${id}`, is_active: true, is_default: false,
      overrides: [{ product_id: 'p1', store_id: null, price }] };
  }

  it('lets the line override the invoice price list', () => {
    const calc = build({ priceLists: [list('inv', 70), list('line', 55)] });

    const item = calc.preview({
      items: [line({ price_list_id: 'line' })],
      price_list_id: 'inv',
    }).items[0];

    expect(item.unit_price).toBe(55);
  });

  it('falls back to the invoice list when the line names none', () => {
    const calc = build({ priceLists: [list('inv', 70)] });

    const item = calc.preview({ items: [line()], price_list_id: 'inv' }).items[0];

    expect(item.unit_price).toBe(70);
  });

  it('keeps the invoice price when the line list does not cover the product', () => {
    const bare: CachedPriceList = { id: 'bare', name: 'Bare', is_active: true, is_default: false, overrides: [] };
    const calc = build({ priceLists: [list('inv', 70), bare] });

    const item = calc.preview({
      items: [line({ price_list_id: 'bare' })],
      price_list_id: 'inv',
    }).items[0];

    expect(item.unit_price).toBe(70);
  });

  /**
   * "Detalle" on a line means the product's own price, not the next list down.
   * Treating the sentinel as an unknown id would silently fall through to the
   * invoice list, and the sync endpoint stores that difference verbatim.
   */
  it('prices a line marked Detalle from the product, not the invoice list', () => {
    const calc = build({ priceLists: [list('inv', 70)] });

    const item = calc.preview({
      items: [line({ price_list_id: ITEM_PRICE_LIST_NONE })],
      price_list_id: 'inv',
    }).items[0];

    expect(item.unit_price).toBe(100);
  });

  it('ignores the client price list on a line marked Detalle', () => {
    const clientList = list('client-pl', 60);
    const calc = build({
      priceLists: [clientList],
      clients: [{ id: 'c1', name: 'Wholesale Co', type: null, tags: [], price_list_id: 'client-pl' }],
    });

    const item = calc.preview({
      items: [line({ price_list_id: ITEM_PRICE_LIST_NONE })],
      client_id: 'c1',
    }).items[0];

    expect(item.unit_price).toBe(100);
  });

  it('uses the store price for a Detalle line when the store sets one', () => {
    const calc = build({
      products: [product({ stores: [{ id: 's1', price: 88 }] })],
      priceLists: [list('inv', 70)],
      settings: { current_store_id: 's1' },
    });

    const item = calc.preview({
      items: [line({ price_list_id: ITEM_PRICE_LIST_NONE })],
      price_list_id: 'inv',
    }).items[0];

    expect(item.unit_price).toBe(88);
  });

  /**
   * `Product::getPriceForStore` and the service's own `product_store` fallback
   * both test that the figure is above zero, so goods a seed or an import left
   * at zero price from their base price instead of selling for nothing.
   */
  it('prices from the base price when the store price is zero', () => {
    const calc = build({
      products: [product({ stores: [{ id: 's1', price: 0, cost: 40 }] })],
      settings: { current_store_id: 's1' },
    });

    const item = calc.preview({ items: [line()] }).items[0];

    expect(item.unit_price).toBe(100);
  });

  it('still prefers a store price above zero over the base price', () => {
    const calc = build({
      products: [product({ stores: [{ id: 's1', price: 90, cost: 40 }] })],
      settings: { current_store_id: 's1' },
    });

    expect(calc.preview({ items: [line()] }).items[0].unit_price).toBe(90);
  });

  it('reports the line price list back to the caller so it can be stored', () => {
    const calc = build({ priceLists: [list('line', 55)] });

    const item = calc.preview({ items: [line({ price_list_id: 'line' })] }).items[0];

    expect(item.price_list_id).toBe('line');
  });
});

/**
 * The product grid and the cart line caption price a product through
 * resolveProductPrice, while the totals come from preview(). When the two were
 * asked different questions the card advertised one price and the invoice
 * charged another, so these pin the flag that keeps them the same question.
 */
describe('resolveProductPrice agrees with preview', () => {
  const WHOLESALE: CachedPriceList = {
    id: 'pl-wholesale',
    name: 'Mayoreo',
    is_active: true,
    is_default: false,
    overrides: [{ product_id: 'p1', store_id: null, price: 92 }],
  };

  const PUBLIC_LIST: CachedPriceList = {
    id: 'pl-public',
    name: 'Público',
    is_active: true,
    is_default: true,
    overrides: [],
  };

  const CLIENT: CachedClient = {
    id: 'cl1',
    name: 'Ferretería',
    type: null,
    tags: [],
    price_list_id: WHOLESALE.id,
  };

  const setup = () => build({ clients: [CLIENT], priceLists: [PUBLIC_LIST, WHOLESALE] });

  it('charges the base price when no list is chosen, and says so on the card', () => {
    const calc = setup();
    const preview = calc.preview({ client_id: CLIENT.id, price_list_id: null, items: [line()] });
    const card = calc.resolveProductPrice(product(), CLIENT, null, true);

    expect(preview.items[0].unit_price).toBe(100);
    expect(card.unit_price).toBe(preview.items[0].unit_price);
  });

  it('falls through to the client list when one is chosen that has no override', () => {
    const calc = setup();
    const preview = calc.preview({ client_id: CLIENT.id, price_list_id: PUBLIC_LIST.id, items: [line()] });
    const card = calc.resolveProductPrice(product(), CLIENT, PUBLIC_LIST, false);

    expect(preview.items[0].unit_price).toBe(92);
    expect(card.unit_price).toBe(preview.items[0].unit_price);
  });

  it('uses the chosen list when it does override the product', () => {
    const calc = setup();
    const preview = calc.preview({ client_id: CLIENT.id, price_list_id: WHOLESALE.id, items: [line()] });
    const card = calc.resolveProductPrice(product(), CLIENT, WHOLESALE, false);

    expect(preview.items[0].unit_price).toBe(92);
    expect(card.unit_price).toBe(preview.items[0].unit_price);
  });
});

/**
 * A rule conditioned on tags is the case the parity fixtures could not reach:
 * both implementations agreed on the arithmetic, and the till still charged a
 * different total, because sync sent no tags and the rule matched nothing here
 * while matching on the server. Pinning the reads so the field cannot be
 * dropped again without a failure.
 */
describe('tags reach the rule evaluator', () => {
  const contractorRule = rule({
    id: 'r-contractor',
    name: 'Contratista por volumen',
    rule_type: 'discount_percent',
    value: 5,
    is_stackable: true,
    conditions: {
      all: [
        { field: 'client.tags', operator: 'contains', value: 'Contratista' },
        { field: 'quantity', operator: 'greater_than_or_equal', value: 10 },
      ],
    },
  });

  const contractor: CachedClient = {
    id: 'cl-1',
    name: 'Constructora Bográn',
    type: 'company',
    tags: ['Contratista'],
    price_list_id: null,
  };

  it('applies a client-tag rule the server would apply', () => {
    const result = build({ clients: [contractor], rules: [contractorRule] })
      .preview({ client_id: contractor.id, items: [line({ quantity: 10 })] });

    expect(result.totals.gross_subtotal).toBe(1000);
    expect(result.totals.discount).toBe(50);
    expect(result.totals.total).toBe(1092.5);
  });

  it('leaves the line alone when the client carries no such tag', () => {
    const plain: CachedClient = { ...contractor, id: 'cl-2', tags: ['Ferretería'] };
    const result = build({ clients: [plain], rules: [contractorRule] })
      .preview({ client_id: plain.id, items: [line({ quantity: 10 })] });

    expect(result.totals.discount).toBe(0);
  });

  /** The server reads the product's own tags column, so this must too. */
  it('reads a product tag from the column sync now sends', () => {
    const clearance = rule({
      id: 'r-clearance',
      value: 10,
      conditions: { all: [{ field: 'product.tags', operator: 'contains', value: 'Liquidación' }] },
    });
    const tagged = product({ tags: ['Liquidación'] });

    const result = build({ products: [tagged], rules: [clearance] })
      .preview({ items: [line()] });

    expect(result.totals.discount).toBe(10);
  });

  /** Rows cached before the column was sent kept their tags under attributes. */
  it('still reads a product tag left behind under attributes', () => {
    const clearance = rule({
      id: 'r-clearance',
      value: 10,
      conditions: { all: [{ field: 'product.tags', operator: 'contains', value: 'Liquidación' }] },
    });
    const legacy = product({ attributes: { tags: ['Liquidación'] } });

    const result = build({ products: [legacy], rules: [clearance] })
      .preview({ items: [line()] });

    expect(result.totals.discount).toBe(10);
  });
});

/**
 * A special price sets what the line sells for; it is not money off.
 *
 * Both sides evaluated it as `base * (1 - value/100)`, an exact duplicate of a
 * percentage discount under a name that says the opposite, so a rule reading
 * "special price 99.00" charged 1.50 on a 150.00 product. The backend pins the
 * same five cases in ASpecialPriceIsThePriceTest.
 */
/**
 * `special_price` is a percentage off the price, not a price. The settings screen
 * labels it "Sale price adjustment (% off)" and PricingRule::applyToPrice clamps the
 * value to 0..100, so a rule naming 10 takes 10% off rather than selling at 10.00.
 */
describe('a sale price adjustment lowers the price', () => {
  const adjust = (value: number, opts: Partial<CachedPricingRule> = {}) =>
    rule({ id: 'r-override', rule_type: 'special_price', value, ...opts });

  it('takes its value off the price as a percentage', () => {
    const result = build({ products: [product({ base_price: 150 })], rules: [adjust(10)] })
      .preview({ items: [line()] });

    expect(result.items[0].unit_price).toBe(135);
  });

  it('records a price rather than money off', () => {
    const result = build({ products: [product({ base_price: 150 })], rules: [adjust(10)] })
      .preview({ items: [line({ quantity: 2 })] });

    expect(result.totals.discount).toBe(0);
    expect(result.totals.subtotal).toBe(270);
  });

  it('leaves the line alone at zero percent and records no rule', () => {
    const result = build({ products: [product({ base_price: 150 })], rules: [adjust(0)] })
      .preview({ items: [line()] });

    expect(result.items[0].unit_price).toBe(150);
    expect(result.items[0].applied_rules).toEqual([]);
  });

  it('clamps a value above a hundred rather than inverting the line', () => {
    const result = build({ products: [product({ base_price: 150 })], rules: [adjust(120)] })
      .preview({ items: [line()] });

    expect(result.items[0].unit_price).toBe(0);
  });

  it('lets a later stackable discount come off the adjusted price', () => {
    const rules = [
      adjust(20, { priority: 100, is_stackable: true }),
      rule({ id: 'r-pct', rule_type: 'discount_percent', value: 10, priority: 50, is_stackable: true }),
    ];
    const result = build({ products: [product({ base_price: 100 })], rules })
      .preview({ items: [line()] });

    expect(result.totals.discount).toBe(8);
    expect(result.totals.subtotal).toBe(72);
  });

  /** A percentage needs no basis conversion, unlike a fixed amount off. */
  it('is not re-based under tax-inclusive pricing', () => {
    const result = build({
      products: [product({ base_price: 200 })],
      rules: [adjust(15)],
      settings: { tax_inclusive_pricing: true },
    }).preview({ items: [line()] });

    expect(result.items[0].unit_price).toBe(170);
  });
});

describe('a price the cashier typed', () => {
  /**
   * `TIS:432-439` converts the typed gross with `TypedPrices::netFromTyped` and stores that net.
   * The push keeps it as sent, so the figure here is the one in the tenant database: 580.00
   * typed on a 15% line is 504.3479, four decimals, rounded up.
   */
  it('is stored as the net behind the gross, to four decimals', () => {
    const calc = build({ settings: { tax_inclusive_pricing: true } });

    const result = calc.preview({ items: [line({ price_overridden: true, unit_price_with_tax: 580 })] });

    expect(result.items[0].unit_price).toBe(504.3479);
    expect(result.items[0].price_overridden).toBe(true);
    expect(result.items[0].unit_price_with_tax).toBe(580);
    expect(result.totals.total).toBe(580);
  });

  it('is stored as typed when the prices on screen exclude tax', () => {
    const calc = build();

    const result = calc.preview({ items: [line({ price_overridden: true, unit_price_with_tax: 80 })] });

    expect(result.items[0].unit_price).toBe(80);
    expect(result.totals.total).toBe(92);
  });

  /**
   * `TIS:475` hands a typed line an empty rule collection. A sale negotiated at the counter that
   * a rule then discounts again is money nobody agreed to, and the push applies no rule of its
   * own, so the line has to arrive already settled.
   */
  it('is not discounted again by a pricing rule', () => {
    const calc = build({ rules: [rule({ value: 10 })] });

    const typed = calc.preview({ items: [line({ price_overridden: true, unit_price_with_tax: 80 })] });

    expect(typed.items[0].unit_price).toBe(80);
    expect(typed.items[0].discount_amount).toBe(0);
    expect(typed.items[0].applied_rules).toHaveLength(0);
    expect(calc.preview({ items: [line()] }).items[0].discount_amount).toBe(10);
  });

  /** `TIS:437` drops the pre-resolved price, so no price list — line, document, client or default — replaces it. */
  it('is not replaced by a price list, the line’s own or the document’s', () => {
    const list: CachedPriceList = {
      id: 'pl-wholesale',
      name: 'Wholesale',
      is_active: true,
      is_default: true,
      overrides: [{ product_id: 'p1', store_id: null, price: 60 }],
    };
    const calc = build({ priceLists: [list] });

    const document = calc.preview({
      price_list_id: list.id,
      items: [line({ price_overridden: true, unit_price_with_tax: 80 })],
    });
    const perLine = calc.preview({
      items: [line({ price_overridden: true, unit_price_with_tax: 80, price_list_id: list.id })],
    });
    const detail = calc.preview({
      items: [line({ price_overridden: true, unit_price_with_tax: 80, price_list_id: ITEM_PRICE_LIST_NONE })],
    });

    expect(document.items[0].unit_price).toBe(80);
    expect(perLine.items[0].unit_price).toBe(80);
    expect(detail.items[0].unit_price).toBe(80);
    expect(calc.preview({ items: [line()] }).items[0].unit_price).toBe(60);
  });

  it('holds its price when the quantity changes, and multiplies by it', () => {
    const calc = build();

    const result = calc.preview({ items: [line({ quantity: 7, price_overridden: true, unit_price_with_tax: 80 })] });

    expect(result.items[0].unit_price).toBe(80);
    expect(result.items[0].total).toBe(644);
  });

  /**
   * The cap and the warning are two different things (`TIS:2406-2430`): the permission waives
   * the cap, not the fact, so `below_cost` is reported for a typed price under cost whoever
   * typed it. The device refuses the line on that flag — see `linesUnderCostFloor`.
   */
  it('is reported below cost when it undercuts what the goods cost this store', () => {
    const calc = build({
      products: [product({ base_cost: 46 })],
      settings: { tax_inclusive_pricing: true, can_sell_below_cost: false },
    });

    const under = calc.preview({ items: [line({ price_overridden: true, unit_price_with_tax: 39 })] });
    const over = calc.preview({ items: [line({ price_overridden: true, unit_price_with_tax: 50 })] });

    expect(under.items[0].cost_price).toBe(40);
    expect(under.items[0].below_cost).toBe(true);
    expect(over.items[0].below_cost).toBe(false);
  });

  it('is reported below cost to a holder of the cost right too, who is simply not stopped', () => {
    const calc = build({
      products: [product({ base_cost: 46 })],
      settings: { tax_inclusive_pricing: true, can_sell_below_cost: true },
    });

    expect(calc.preview({ items: [line({ price_overridden: true, unit_price_with_tax: 39 })] }).items[0].below_cost).toBe(true);
  });

  it('carries a line that was never typed as the engine priced it, with no mark on it', () => {
    const result = build().preview({ items: [line()] });

    expect(result.items[0].price_overridden).toBe(false);
    expect(result.items[0].unit_price_with_tax).toBeNull();
  });

  /** A fixed-amount rate is an amount per unit, which no percentage can express (`LinePrice::netFromRate`). */
  it('takes a fixed-amount tax off a typed gross rather than a proportion of it', () => {
    const calc = build({
      products: [product({ tax_rate_id: FIXED_5.id })],
      taxRates: [FIXED_5],
      settings: { tax_inclusive_pricing: true },
    });

    expect(calc.preview({ items: [line({ price_overridden: true, unit_price_with_tax: 85 })] }).items[0].unit_price).toBe(80);
  });
});
