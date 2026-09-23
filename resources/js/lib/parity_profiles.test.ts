import { describe, expect, it } from 'vitest';
import fixture from './__fixtures__/parity_profiles.json';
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
 * The same arithmetic battery replayed offline under every shape of tenant.
 *
 * Parity under one configuration proves very little. A shop with no price lists
 * and discounts switched off never reaches the code a shop with three lists,
 * rules and tax-inclusive pricing lives in, and a port drifts in exactly the
 * branch nobody had configured the day it was written. So the fixture carries a
 * profile per plausible tenant and this replays all of them through the
 * calculator with no server and no network — the path the till runs offline.
 *
 * Regenerate from the server repo with:
 *   php artisan test tests/Feature/Pricing/DesktopParityProfilesTest.php
 */

type Catalogue = {
  products: CachedProduct[];
  clients: CachedClient[];
  priceLists: CachedPriceList[];
  rules: CachedPricingRule[];
  taxRates: CachedTaxRate[];
};

type ServerLine = {
  quantity: number;
  unit_price: number;
  discount_amount: number;
  tax_amount: number;
  total: number;
  list_price: number | null;
  cost_price: number | null;
  below_cost: boolean;
  applied_rules: Array<{ rule_id: string | null; discount_amount: number }>;
};

type Scenario = {
  id: string;
  title: string;
  settings: LocalAccountingSettings;
  catalogue: string;
  cart: Record<string, unknown>;
  server: {
    gross_subtotal: number;
    subtotal: number;
    discount: number;
    tax_amount: number;
    total: number;
    items: ServerLine[];
  };
};

const data = fixture as unknown as {
  profiles: Record<string, { label: string }>;
  catalogues: Record<string, Catalogue>;
  scenarios: Scenario[];
};

const money = (value: unknown): number => Math.round(Number(value ?? 0) * 100) / 100;
const price = (value: unknown): number => Math.round(Number(value ?? 0) * 10000) / 10000;

function priceOffline(scenario: Scenario) {
  const catalogue = data.catalogues[scenario.catalogue];

  const calculator = new OfflinePricingCalculator(
    new Map(catalogue.products.map(product => [product.id, product])),
    new Map(catalogue.clients.map(client => [client.id, client])),
    new Map(catalogue.priceLists.map(list => [list.id, list])),
    catalogue.rules,
    new Map(catalogue.taxRates.map(rate => [rate.id, rate])),
    scenario.settings,
  );

  return calculator.preview(scenario.cart);
}

const profileOf = (scenario: Scenario): string => scenario.id.split('/')[0];

describe('pricing parity across tenant configurations', () => {
  it('covers every profile the fixture declares', () => {
    const covered = new Set(data.scenarios.map(profileOf));

    expect([...covered].sort()).toEqual(Object.keys(data.profiles).sort());
  });

  for (const [key, profile] of Object.entries(data.profiles)) {
    const scenarios = data.scenarios.filter(scenario => profileOf(scenario) === key);

    describe(`${key} — ${profile.label}`, () => {
      it('has scenarios', () => {
        expect(scenarios.length).toBeGreaterThan(0);
      });

      describe.each(scenarios.map(s => [s.id, s.title, s] as const))('%s — %s', (_id, _title, scenario) => {
        const result = priceOffline(scenario);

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
              discount_amount: money(actual?.discount_amount),
              tax_amount: money(actual?.tax_amount),
              total: money(actual?.total),
              cost_price: actual?.cost_price == null ? null : price(actual.cost_price),
              below_cost: Boolean(actual?.below_cost),
            }).toEqual({
              line: index,
              unit_price: price(expected.unit_price),
              discount_amount: money(expected.discount_amount),
              tax_amount: money(expected.tax_amount),
              total: money(expected.total),
              cost_price: expected.cost_price == null ? null : price(expected.cost_price),
              below_cost: expected.below_cost,
            });
          });
        });

        it('attributes the same rules and price list to each line', () => {
          scenario.server.items.forEach((expected, index) => {
            const actual = result.items[index];
            const rules = (actual?.applied_rules ?? []) as Array<Record<string, unknown>>;

            expect({
              list_price: actual?.list_price == null ? null : price(actual.list_price),
              rules: rules.map(rule => ({
                rule_id: (rule.rule_id ?? rule.id ?? null) as string | null,
                discount_amount: money(rule.discount_amount),
              })),
            }).toEqual({
              list_price: expected.list_price == null ? null : price(expected.list_price),
              rules: expected.applied_rules.map(rule => ({
                rule_id: rule.rule_id ?? null,
                discount_amount: money(rule.discount_amount),
              })),
            });
          });
        });
      });
    });
  }
});
