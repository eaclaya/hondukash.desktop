<?php
/**
 * Price a cart through the server's own TenantInvoiceService::preview(), as the
 * same user and store the till is logged in as, and print the result as JSON.
 *
 * This is the parity oracle: it needs no login round-trip and compares line by
 * line against what the till computed for identical inputs. Running it as any
 * other user changes the below-cost discount floor and makes correct results
 * look like divergences.
 *
 * Usage: php artisan tinker qa/preview.php   (cart read from QA_CART env var)
 */
$cart = json_decode(getenv('QA_CART') ?: '{}', true);

$tenant = App\Models\Tenant::find($cart['tenant_id']);
tenancy()->initialize($tenant);

$user = App\Models\User::where('email', $cart['user_email'])->firstOrFail();
$store = App\Models\Tenant\Store::findOrFail($cart['store_id']);
$user->setCurrentStore($store);
auth()->setUser($user);

$service = app(App\Modules\Invoices\Services\TenantInvoiceService::class);

$payload = ['items' => $cart['items']];
if (array_key_exists('client_id', $cart)) {
    $payload['client_id'] = $cart['client_id'];
}
if (array_key_exists('price_list_id', $cart)) {
    $payload['price_list_id'] = $cart['price_list_id'];
}

$preview = $service->preview($payload);

echo "===QA_PREVIEW_START===\n";
echo json_encode([
    'user' => $user->email,
    'deep_discount' => $user->can('invoices:apply_deep_discount'),
    'store' => $store->name,
    'totals' => $preview['totals'] ?? null,
    'items' => collect($preview['items'] ?? [])->map(fn ($i) => [
        'sku' => $i['sku'] ?? null,
        'name' => $i['name'] ?? ($i['product_name'] ?? null),
        'quantity' => $i['quantity'] ?? null,
        'unit_price' => $i['unit_price'] ?? ($i['price'] ?? null),
        'list_price' => $i['list_price'] ?? null,
        'discount_amount' => $i['discount_amount'] ?? null,
        'tax_amount' => $i['tax_amount'] ?? null,
        'total' => $i['total'] ?? null,
        'applied_rules' => $i['applied_rules'] ?? null,
    ])->all(),
], JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE), "\n";
echo "===QA_PREVIEW_END===\n";
