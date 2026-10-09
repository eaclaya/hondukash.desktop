<?php
/**
 * Print the LocalAccountingSettings a tenant's till should be holding, as the
 * server itself resolves them, plus whether the given user waives the cost floor.
 *
 * These five values change what the calculator does to every line, and guessing
 * them from the database is unreliable — tax_inclusive_pricing is not a plain
 * column. Ask the server.
 *
 * Usage: QA_TENANT=<uuid> QA_STORE=<uuid> QA_USER=<email> php qa/tenant_settings.php
 */
$web = getenv('QA_WEB_ROOT') ?: getenv('HOME').'/Herd/hondukash';

require $web.'/vendor/autoload.php';
$app = require $web.'/bootstrap/app.php';
$app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap();

$tenant = App\Models\Tenant::findOrFail(getenv('QA_TENANT'));
tenancy()->initialize($tenant);

$store = App\Models\Tenant\Store::findOrFail(getenv('QA_STORE'));
$user = App\Models\User::where('email', getenv('QA_USER'))->firstOrFail();
$user->setCurrentStore($store);
auth()->setUser($user);

$config = App\Models\Tenant\AccountingConfiguration::current();
$module = $config->settings('module_settings');

echo json_encode([
    'tax_inclusive_pricing' => (bool) $config->tax_inclusive_pricing,
    'discount_enabled' => $module['invoices']['discount_enabled'] ?? true,
    'discount_applies_to' => $module['invoices']['discount_applies_to'] ?? 'listing_price',
    'current_store_id' => $store->id,
    'can_deep_discount' => (bool) $user->can('invoices:apply_deep_discount'),
], JSON_PRETTY_PRINT), "\n";
