<?php
/**
 * Price many carts through the server's own TenantInvoiceService::preview() in a
 * single boot, as the user and store the till is logged in as.
 *
 * Booting Laravel costs about six seconds and pricing a cart costs milliseconds,
 * so asking about one cart at a time spends all of the time on the wrong thing.
 * Reads {tenant_id, user_email, store_id, carts: [...]} from the file named in
 * QA_BATCH and writes the results to QA_BATCH_OUT.
 *
 * Boots the framework itself rather than running under `artisan tinker`, which
 * hangs here once its stdin is not a terminal.
 *
 * Usage: QA_BATCH=carts.json QA_BATCH_OUT=out.json php qa/preview_batch.php
 */
$web = getenv('QA_WEB_ROOT') ?: getenv('HOME').'/Herd/hondukash';

require $web.'/vendor/autoload.php';
$app = require $web.'/bootstrap/app.php';
$app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap();

$spec = json_decode(file_get_contents(getenv('QA_BATCH')), true);

$tenant = App\Models\Tenant::find($spec['tenant_id']);
tenancy()->initialize($tenant);

$user = App\Models\User::where('email', $spec['user_email'])->firstOrFail();
$store = App\Models\Tenant\Store::findOrFail($spec['store_id']);
$user->setCurrentStore($store);
auth()->setUser($user);

$service = app(App\Modules\Invoices\Services\TenantInvoiceService::class);

$results = [];
foreach ($spec['carts'] as $cart) {
    $payload = ['items' => $cart['items']];
    foreach (['client_id', 'price_list_id'] as $key) {
        if (array_key_exists($key, $cart)) {
            $payload[$key] = $cart[$key];
        }
    }

    try {
        $preview = $service->preview($payload);
    } catch (Throwable $e) {
        $results[] = ['label' => $cart['label'] ?? null, 'error' => $e->getMessage()];

        continue;
    }

    $results[] = [
        'label' => $cart['label'] ?? null,
        'totals' => $preview['totals'] ?? null,
        'items' => collect($preview['items'] ?? [])->map(fn ($i) => [
            'sku' => $i['sku'] ?? null,
            'quantity' => $i['quantity'] ?? null,
            'unit_price' => $i['unit_price'] ?? null,
            'discount_amount' => $i['discount_amount'] ?? null,
            'tax_amount' => $i['tax_amount'] ?? null,
            'total' => $i['total'] ?? null,
        ])->all(),
    ];
}

file_put_contents(getenv('QA_BATCH_OUT'), json_encode([
    'user' => $user->email,
    'deep_discount' => $user->can('invoices:apply_deep_discount'),
    'store' => $store->name,
    'results' => $results,
], JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE));

echo 'priced '.count($results)." carts\n";
