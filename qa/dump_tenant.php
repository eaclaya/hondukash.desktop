<?php
/**
 * Dump one tenant's live catalogue in the shape OfflinePricingCalculator caches it.
 *
 * The calculator is a pure module, so with this file on disk the whole pricing
 * surface can be replayed in Node against the tenant's real products, rules,
 * price lists and tax rates — no login, no register, no browser. See qa/README.md.
 *
 * Pass QA_SETTINGS, the output of qa/tenant_settings.php, rather than trusting the
 * defaults here: all five values change what the calculator does to every line.
 *
 * Soft-deleted rows are excluded. A deleted row can still be is_active, and the
 * server's SoftDeletes scope drops it where a query on is_active alone keeps it —
 * which shows up as the server pricing a line at zero, or ignoring a client's
 * price list, and reads exactly like a till bug.
 *
 * Usage: QA_TENANT=<uuid> QA_STORE=<uuid> QA_SETTINGS=settings.json php qa/dump_tenant.php > tenant.json
 */
$env = [];
foreach (file('/Users/eaclaya/Herd/hondukash/.env') as $line) {
    if (preg_match('/^([A-Z0-9_]+)=(.*)$/', trim($line), $m)) { $env[$m[1]] = trim($m[2], "\"'"); }
}
$pdo = new PDO("pgsql:host={$env['DB_HOST']};port={$env['DB_PORT']};dbname={$env['DB_DATABASE']}", $env['DB_USERNAME'], $env['DB_PASSWORD'], [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION]);
$s = 'tenant'.(getenv('QA_TENANT') ?: '8f5889a7-6e87-4a04-844e-c342a22f3e79');
$q = fn (string $sql) => $pdo->query($sql)->fetchAll(PDO::FETCH_ASSOC);

$storeId = getenv("QA_STORE") ?: $q("SELECT id FROM \"{$s}\".stores ORDER BY created_at LIMIT 1")[0]["id"];

$stores = [];
foreach ($q("SELECT product_id, store_id, price, cost FROM \"{$s}\".product_store") as $r) {
    $stores[$r['product_id']][] = ['id' => $r['store_id'], 'price' => $r['price'] === null ? null : (float) $r['price'], 'cost' => $r['cost'] === null ? null : (float) $r['cost']];
}
$cats = [];
foreach ($q("SELECT id, name FROM \"{$s}\".categories") as $r) { $cats[$r['id']] = ['id' => $r['id'], 'name' => $r['name']]; }

$products = array_map(function ($p) use ($stores, $cats) {
    return [
        'id' => $p['id'], 'sku' => $p['sku'], 'name' => $p['name'],
        'base_price' => (float) $p['base_price'], 'base_cost' => (float) $p['base_cost'],
        'tax_rate_id' => $p['tax_rate_id'],
        'category' => $p['category_id'] && isset($cats[$p['category_id']]) ? $cats[$p['category_id']] : null,
        'attributes' => $p['meta'] ? json_decode($p['meta'], true) : null,
        'tags' => $p['tags'] ? json_decode($p['tags'], true) : null,
        'stores' => $stores[$p['id']] ?? [],
    ];
}, $q("SELECT id, sku, name, base_price, base_cost, tax_rate_id, category_id, meta, tags FROM \"{$s}\".products WHERE is_active AND deleted_at IS NULL"));

$overrides = [];
foreach ($q("SELECT price_list_id, product_id, store_id, price FROM \"{$s}\".price_list_products") as $r) {
    $overrides[$r['price_list_id']][] = ['product_id' => $r['product_id'], 'store_id' => $r['store_id'], 'price' => (float) $r['price']];
}
$priceLists = array_map(fn ($l) => [
    'id' => $l['id'], 'name' => $l['name'], 'is_active' => (bool) $l['is_active'],
    'is_default' => (bool) $l['is_default'], 'overrides' => $overrides[$l['id']] ?? [],
], $q("SELECT id, name, is_active, is_default FROM \"{$s}\".price_lists WHERE deleted_at IS NULL"));

$rules = array_map(fn ($r) => [
    'id' => $r['id'], 'name' => $r['name'], 'rule_type' => $r['rule_type'], 'value' => (float) $r['value'],
    'conditions' => $r['conditions'] ? json_decode($r['conditions'], true) : null,
    'priority' => (int) $r['priority'], 'is_stackable' => (bool) $r['is_stackable'],
    'valid_from' => $r['valid_from'], 'valid_to' => $r['valid_to'], 'is_active' => (bool) $r['is_active'],
], $q("SELECT * FROM \"{$s}\".pricing_rules"));

$taxRates = array_map(fn ($t) => [
    'id' => $t['id'], 'name' => $t['name'], 'calculation_type' => $t['calculation_type'],
    'tax_rate' => (float) $t['tax_rate'], 'compound' => (bool) $t['compound'],
    'is_default' => (bool) $t['is_default'], 'rules' => $t['rules'] ? json_decode($t['rules'], true) : null,
], $q("SELECT * FROM \"{$s}\".tax_rates"));

$clients = array_map(fn ($c) => [
    'id' => $c['id'], 'name' => $c['name'], 'type' => $c['type'],
    'tags' => $c['tags'] ? (json_decode($c['tags'], true) ?: []) : [],
    'price_list_id' => $c['price_list_id'],
], $q("SELECT id, name, type, tags, price_list_id FROM \"{$s}\".clients WHERE is_active AND deleted_at IS NULL"));

$named = getenv('QA_CLIENT');
$client = null;
foreach ($clients as $c) {
    if ($named === false || $named === '' ? false : stripos($c['name'], $named) !== false) { $client = $c; break; }
}
$client ??= $clients[0] ?? null;

echo json_encode([
    'store_id' => $storeId,
    'settings' => array_merge([
        'tax_inclusive_pricing' => true,
        'discount_enabled' => true,
        'discount_applies_to' => 'listing_price',
        'current_store_id' => $storeId,
        'can_deep_discount' => false,
    ], getenv('QA_SETTINGS') ? json_decode(file_get_contents(getenv('QA_SETTINGS')), true) : []),
    'client' => $client,
    'clients' => $clients,
    'products' => $products, 'priceLists' => $priceLists, 'rules' => $rules, 'taxRates' => $taxRates,
], JSON_UNESCAPED_UNICODE);
