<?php
/**
 * The tenant's state immediately before a run, so the end-of-day delta is exact.
 *
 * Counts, the last numbered invoices, open sessions, drawers, the stock behind
 * each product slot, and the two invariants §10 checks at close: no duplicate
 * sync_key, and no paid invoice carrying a balance beyond the ones already
 * carrying one before the run started.
 *
 * Usage: QA_TENANT=<uuid> QA_STORE=<uuid> QA_SLOTS=slots.json php qa/baseline.php > baseline.json
 */
$web = getenv('QA_WEB_ROOT') ?: getenv('HOME').'/Herd/hondukash';
require $web.'/vendor/autoload.php';
$app = require $web.'/bootstrap/app.php';
$app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap();

use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;

$tenantId = getenv('QA_TENANT');
$storeId = getenv('QA_STORE');
$slotsPath = getenv('QA_SLOTS');

$tenant = App\Models\Tenant::findOrFail($tenantId);
tenancy()->initialize($tenant);
$db = DB::connection('tenant');

$live = function (string $table) use ($db) {
    $query = $db->table($table);
    return Schema::connection('tenant')->hasColumn($table, 'deleted_at') ? $query->whereNull('deleted_at') : $query;
};

$slots = $slotsPath ? json_decode(file_get_contents($slotsPath), true) : ['products' => []];
$skus = array_map(fn ($p) => $p['sku'], $slots['products'] ?? []);

$slotStock = [];
foreach ($slots['products'] ?? [] as $slot => $meta) {
    $row = $db->table('products')
        ->leftJoin('product_store', function ($join) use ($storeId) {
            $join->on('product_store.product_id', '=', 'products.id')->where('product_store.store_id', $storeId);
        })
        ->where('products.sku', $meta['sku'])
        ->whereNull('products.deleted_at')
        ->selectRaw('products.id, products.sku, products.name, product_store.quantity as store_quantity, product_store.reserved_quantity')
        ->first();
    $slotStock[] = [
        'slot' => $slot,
        'sku' => $meta['sku'],
        'product_id' => $row->id ?? null,
        'name' => $row->name ?? null,
        'store_quantity' => $row->store_quantity ?? null,
        'reserved_quantity' => $row->reserved_quantity ?? null,
        'slots_json_said' => $meta['stock'] ?? null,
    ];
}

$paidWithBalance = $live('invoices')
    ->where('status', 'paid')
    ->whereRaw('COALESCE(balance, 0) <> 0')
    ->selectRaw('id, invoice_number, total, balance, store_id, created_at')
    ->orderBy('created_at')
    ->get();

$duplicateSyncKeys = $live('invoices')
    ->whereNotNull('sync_key')
    ->selectRaw('sync_key, COUNT(*) as n')
    ->groupBy('sync_key')
    ->havingRaw('COUNT(*) > 1')
    ->get();

echo json_encode([
    'taken_at' => now()->toIso8601String(),
    'tenant' => ['id' => $tenant->id, 'name' => $tenant->name],
    'store' => ['id' => $storeId, 'name' => $db->table('stores')->where('id', $storeId)->value('name')],
    'counts' => [
        'invoices' => $live('invoices')->count(),
        'invoices_this_store' => $live('invoices')->where('store_id', $storeId)->count(),
        'payments' => $live('payments')->count(),
        'quotes' => $live('quotes')->count(),
        'clients' => $live('clients')->count(),
    ],
    'last_invoice_numbers' => $live('invoices')->where('store_id', $storeId)
        ->selectRaw('invoice_number, total, status, created_at')->orderByDesc('created_at')->limit(5)->get(),
    'open_cash_sessions' => $db->table('cash_sessions')->whereNull('closed_at')->get(),
    'drawers' => $db->table('cash_drawers')->where('store_id', $storeId)->get(),
    'slot_stock' => $slotStock,
    'paid_with_balance' => $paidWithBalance,
    'duplicate_sync_keys' => $duplicateSyncKeys,
], JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE), "\n";
