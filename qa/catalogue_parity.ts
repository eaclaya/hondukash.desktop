/**
 * Price a tenant's whole live catalogue through the till's own calculator and
 * compare every line to what the server made of the same cart.
 *
 * The till's calculator is a pure module and the server prices a cart in
 * milliseconds once booted, so the entire catalogue settles in about two
 * minutes — against five minutes for one document through the terminal. A
 * single-cent divergence in a percentage rule showed up on 1,011 of vemeg's
 * 9,896 products and on none of the 56 hand-written fixture scenarios.
 *
 * Usage:
 *   QA_TENANT=<uuid> QA_STORE=<uuid> php qa/dump_tenant.php > /tmp/t.json
 *   QA_TENANT_FILE=/tmp/t.json npx tsx qa/catalogue_parity.ts --carts /tmp/carts.json
 *   QA_BATCH=/tmp/carts.json QA_BATCH_OUT=/tmp/server.json php qa/preview_batch.php
 *   QA_TENANT_FILE=/tmp/t.json npx tsx qa/catalogue_parity.ts --compare /tmp/carts.json /tmp/server.json
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { ITEM_PRICE_LIST_NONE, OfflinePricingCalculator } from '../resources/js/lib/pricing_calculator';

type Tenant = {
  store_id: string;
  settings: any;
  client: { id: string; name: string } | null;
  clients: any[];
  products: any[];
  priceLists: any[];
  rules: any[];
  taxRates: any[];
};

const tenant: Tenant = JSON.parse(readFileSync(process.env.QA_TENANT_FILE!, 'utf8'));

const calculator = new OfflinePricingCalculator(
  new Map(tenant.products.map((p) => [p.id, p])),
  new Map((tenant.clients ?? []).map((c) => [c.id, c])),
  new Map(tenant.priceLists.map((l) => [l.id, l])),
  tenant.rules,
  new Map(tenant.taxRates.map((t) => [t.id, t])),
  tenant.settings,
);

const cents = (n: number) => Math.round(n * 100) / 100;
const [mode, ...args] = process.argv.slice(2);

/**
 * One cart per product, or — with --matrix — one per product per way a price can
 * be chosen. A tenant whose clients carry their own lists exercises resolution
 * layers that a tenant with none cannot reach, and those layers are where the
 * till and the server each pick a price independently.
 */
function buildCarts(matrix: boolean) {
  const plain = tenant.clients.find((c) => !c.price_list_id) ?? tenant.client;
  const byList = new Map<string, any>();
  for (const c of tenant.clients) {
    if (c.price_list_id && !byList.has(c.price_list_id)) byList.set(c.price_list_id, c);
  }
  const listName = (id: string) => tenant.priceLists.find((l) => l.id === id)?.name ?? id;

  const carts: any[] = [];
  for (const p of tenant.products) {
    const line = (over: Record<string, unknown> = {}) => [{ index: 0, product_id: p.id, sku: p.sku, quantity: 1, ...over }];
    carts.push({ label: `plain|${p.sku}`, client_id: plain?.id, items: line() });
    if (!matrix) continue;

    for (const [listId, client] of byList) {
      carts.push({ label: `client:${listName(listId)}|${p.sku}`, client_id: client.id, items: line() });
    }
    for (const list of tenant.priceLists) {
      carts.push({ label: `doc:${list.name}|${p.sku}`, client_id: plain?.id, price_list_id: list.id, items: line() });
    }
    carts.push({ label: `detalle|${p.sku}`, client_id: byList.values().next().value?.id ?? plain?.id, items: line({ price_list_id: ITEM_PRICE_LIST_NONE }) });
    carts.push({ label: `qty13|${p.sku}`, client_id: plain?.id, items: line({ quantity: 13 }) });
  }
  return carts;
}

/**
 * Cart shapes rather than catalogue breadth, for a tenant small enough that one
 * line per product proves little: discounts typed by the seller, a unit price
 * typed under cost, and lines mixing taxed with untaxed products.
 *
 * These are the layers a sweep of single untouched lines never reaches — the
 * manual-discount branch converts its basis under tax-inclusive pricing and the
 * cost floor depends on the signed-in user's permission.
 */
function buildProbeCarts() {
  const plain = tenant.clients.find((c) => !c.price_list_id) ?? tenant.client;
  const carts: any[] = [];
  const line = (p: any, over: Record<string, unknown> = {}) =>
    ({ index: 0, product_id: p.id, sku: p.sku, quantity: 1, ...over });

  for (const p of tenant.products) {
    const push = (label: string, over: Record<string, unknown>) =>
      carts.push({ label: `${label}|${p.sku}`, client_id: plain?.id, items: [line(p, over)] });

    push('base-q1', {});
    push('base-q3', { quantity: 3 });
    push('base-q13', { quantity: 13 });
    for (const v of [10, 7.5, 33.333]) push(`mpct:${v}`, { manual_discount_type: 'percentage', manual_discount_value: v });
    for (const v of [5, 13.37, 99999]) push(`mfix:${v}`, { manual_discount_type: 'fixed', manual_discount_value: v });
    push('detalle', { price_list_id: ITEM_PRICE_LIST_NONE });
    if (p.base_cost > 0) {
      push('under-cost', { unit_price: Math.round(p.base_cost * 50) / 100 });
      push('under-cost-mpct:40', { manual_discount_type: 'percentage', manual_discount_value: 40 });
    }
  }

  const taxed = tenant.products.filter((p) => p.tax_rate_id);
  const untaxed = tenant.products.filter((p) => !p.tax_rate_id);
  const mix = (label: string, picks: any[], over: Record<string, unknown> = {}) =>
    carts.push({
      label,
      client_id: plain?.id,
      items: picks.map((p, i) => ({ ...line(p, over), index: i, quantity: i + 1 })),
    });

  for (let i = 0; i < Math.min(taxed.length, untaxed.length, 6); i++) {
    mix(`mixed:${taxed[i].sku}+${untaxed[i].sku}`, [taxed[i], untaxed[i]]);
    mix(`mixed-mpct:${taxed[i].sku}+${untaxed[i].sku}`, [taxed[i], untaxed[i]],
      { manual_discount_type: 'percentage', manual_discount_value: 12.5 });
  }
  mix('every-line', tenant.products);
  mix('every-line-mfix', tenant.products, { manual_discount_type: 'fixed', manual_discount_value: 3.33 });

  return carts;
}

if (mode === '--probe') {
  const carts = buildProbeCarts();
  writeFileSync(args[0], JSON.stringify({
    tenant_id: process.env.QA_TENANT,
    user_email: process.env.QA_USER ?? 'vendedor@hondukash.com',
    store_id: tenant.store_id,
    carts,
  }));
  console.log(`${carts.length} probe carts → ${args[0]}`);
} else if (mode === '--carts' || mode === '--matrix') {
  const carts = buildCarts(mode === '--matrix');
  writeFileSync(args[0], JSON.stringify({
    tenant_id: process.env.QA_TENANT,
    user_email: process.env.QA_USER ?? 'vendedor@hondukash.com',
    store_id: tenant.store_id,
    carts,
  }));
  console.log(`${carts.length} carts → ${args[0]}`);
} else if (mode === '--compare') {
  const spec = JSON.parse(readFileSync(args[0], 'utf8'));
  const server = JSON.parse(readFileSync(args[1], 'utf8'));
  const diverged: any[] = [];

  spec.carts.forEach((cart: any, i: number) => {
    const expected = server.results[i];
    if (expected?.error) {
      diverged.push({ cart: cart.label, error: expected.error });
      return;
    }
    const mine = calculator.preview(structuredClone(cart));
    if (cents(mine.totals.total) !== cents(expected.totals.total)) {
      diverged.push({
        cart: cart.label,
        server: cents(expected.totals.total),
        till: cents(mine.totals.total),
        server_discount: expected.items[0]?.discount_amount,
        till_discount: mine.items[0]?.discount_amount,
      });
    }
  });

  console.log(`${spec.carts.length} carts · ${spec.carts.length - diverged.length} agree · ${diverged.length} diverge`);
  for (const d of diverged.slice(0, 40)) {
    console.log('  ', JSON.stringify(d));
  }
  process.exitCode = diverged.length === 0 ? 0 : 1;
} else {
  console.error('pass --carts / --matrix / --probe <out.json>, or --compare <carts.json> <server.json>');
  process.exitCode = 2;
}
