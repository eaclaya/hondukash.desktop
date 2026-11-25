import { describe, expect, it } from 'vitest';
import scenarios from './__fixtures__/parity_scenarios.json';
import {
  OfflinePricingCalculator,
  type CachedClient,
  type CachedPriceList,
  type CachedPricingRule,
  type CachedProduct,
  type CachedTaxRate,
  type LocalAccountingSettings,
} from './pricing_calculator';

/**
 * The desktop half of the desktop/web pricing parity suite.
 *
 * Each scenario carries a catalogue, a cart, and what the server's
 * TenantInvoiceService::preview() made of it. The sync endpoint never re-prices
 * a cart, so a difference here is the wrong number in the tenant database rather
 * than a display bug — which is why these compare to the cent and name both
 * figures when they disagree.
 *
 * Regenerate the fixture from the server repo with:
 *   php artisan test tests/Feature/Pricing/DesktopParityFixtureTest.php
 */

type Scenario = {
  id: string;
  title: string;
  settings: LocalAccountingSettings;
  catalogue: {
    products: CachedProduct[];
    clients: CachedClient[];
    priceLists: CachedPriceList[];
    rules: CachedPricingRule[];
    taxRates: CachedTaxRate[];
  };
  cart: Record<string, unknown>;
  server: {
    gross_subtotal: number;
    subtotal: number;
    discount: number;
    tax_amount: number;
    total: number;
    items: Array<{
      product_id: string | null;
      quantity: number;
      unit_price: number;
      discount_amount: number;
      tax_amount: number;
      total: number;
      list_price: number | null;
      cost_price: number | null;
      below_cost: boolean;
      applied_rules: Array<{ rule_id: string | null; discount_amount: number }>;
    }>;
  };
};

const cases = scenarios as unknown as Scenario[];

function calculatorFor(scenario: Scenario): OfflinePricingCalculator {
  const { products, clients, priceLists, rules, taxRates } = scenario.catalogue;

  return new OfflinePricingCalculator(
    new Map(products.map(product => [product.id, product])),
    new Map(clients.map(client => [client.id, client])),
    new Map(priceLists.map(list => [list.id, list])),
    rules,
    new Map(taxRates.map(rate => [rate.id, rate])),
    scenario.settings,
  );
}

const money = (value: unknown): number => Math.round(Number(value ?? 0) * 100) / 100;
const price = (value: unknown): number => Math.round(Number(value ?? 0) * 10000) / 10000;

describe('pricing parity with the server', () => {
  it('has a fixture to compare against', () => {
    expect(cases.length).toBeGreaterThan(0);
  });

  /**
   * A fixture regenerated from a tenant whose pricing rules have all expired passes every
   * comparison below without evaluating one: both sides attribute no rules, and the suite
   * agrees that nothing happened. The vemeg tenant was in exactly that state on 15 Oct, which
   * is how a 9,896-cart sweep came back green while saying nothing about the rule engine.
   */
  it('exercises the rule engine, rather than agreeing that no rule applied', () => {
    const attributed = new Set<string>();
    cases.forEach(scenario => scenario.server.items.forEach(item =>
      item.applied_rules.forEach(rule => { if (rule.rule_id) attributed.add(rule.rule_id); })));

    expect(attributed.size).toBeGreaterThan(0);
  });

  describe.each(cases.map(scenario => [scenario.id, scenario.title, scenario] as const))(
    '%s — %s',
    (_id, _title, scenario) => {
      const result = calculatorFor(scenario).preview(scenario.cart);

      it('agrees on the document totals', () => {
        expect({
          gross_subtotal: money(result.totals?.gross_subtotal),
          subtotal: money(result.totals?.subtotal),
          discount: money(result.totals?.discount),
          tax_amount: money(result.totals?.tax_amount),
          total: money(result.totals?.total),
        }).toEqual({
          gross_subtotal: money(scenario.server.gross_subtotal),
          subtotal: money(scenario.server.subtotal),
          discount: money(scenario.server.discount),
          tax_amount: money(scenario.server.tax_amount),
          total: money(scenario.server.total),
        });
      });

      it('prices every line the same way', () => {
        expect(result.items).toHaveLength(scenario.server.items.length);

        scenario.server.items.forEach((expected, index) => {
          const actual = result.items[index];

          expect({
            line: index,
            unit_price: price(actual?.unit_price),
            discount_amount: price(actual?.discount_amount),
            tax_amount: money(actual?.tax_amount),
            total: money(actual?.total),
            cost_price: actual?.cost_price == null ? null : price(actual.cost_price),
          }).toEqual({
            line: index,
            unit_price: price(expected.unit_price),
            discount_amount: price(expected.discount_amount),
            tax_amount: money(expected.tax_amount),
            total: money(expected.total),
            cost_price: expected.cost_price == null ? null : price(expected.cost_price),
          });
        });
      });

      it('agrees on whether a price list priced each line', () => {
        scenario.server.items.forEach((expected, index) => {
          const actual = result.items[index]?.list_price;
          expect(actual === null || actual === undefined ? null : price(actual))
            .toBe(expected.list_price === null ? null : price(expected.list_price));
        });
      });

      it('attributes the same rules to each line', () => {
        scenario.server.items.forEach((expected, index) => {
          const actual = (result.items[index]?.applied_rules ?? []) as Array<Record<string, unknown>>;

          expect(
            actual.map(rule => ({
              rule_id: (rule.rule_id ?? rule.id ?? null) as string | null,
              discount_amount: money(rule.discount_amount),
            })),
          ).toEqual(
            expected.applied_rules.map(rule => ({
              rule_id: rule.rule_id ?? null,
              discount_amount: money(rule.discount_amount),
            })),
          );
        });
      });

      it('flags a line below cost the same way', () => {
        scenario.server.items.forEach((expected, index) => {
          expect(Boolean(result.items[index]?.below_cost)).toBe(expected.below_cost);
        });
      });
    },
  );
});
