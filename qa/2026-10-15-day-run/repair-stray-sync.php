<?php
/**
 * Remove the five invoices a stray sweep committed, and put stock back.
 *
 * On 15 Oct the flaky proxy was restarted to pick up a fix and came back in its
 * default 'pass' mode while T1 still pointed at that port and was online. The
 * till's 3-minute sweep pushed a queue of aborted sales and the server took all
 * five. The local copies had already been removed, so nothing on the till knew.
 *
 * Unwinds through the app's own path: payments are removed, then InvoiceVoided
 * and InvoiceStockRestoring are dispatched so the accounting reversal, the
 * inventory restore and the AR adjustment all run, then the invoice is deleted.
 * Everything removed is written to the revert record named by QA_REVERT_OUT
 * before anything is touched.
 *
 * Dry run by default. Set QA_APPLY=1 to write.
 *
 * Usage: QA_TENANT=<uuid> QA_STORE=<uuid> QA_USER=<email> QA_KEYS=a,b,c \
 *        QA_REVERT_OUT=revert.json [QA_APPLY=1] php repair-stray-sync.php
 */
$web = getenv('QA_WEB_ROOT') ?: getenv('HOME').'/Herd/hondukash';
require $web.'/vendor/autoload.php';
$app = require $web.'/bootstrap/app.php';
$app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap();

use App\Events\Invoice\InvoiceStockRestoring;
use App\Events\Invoice\InvoiceVoided;
use App\Models\Tenant\Invoice;
use Illuminate\Support\Facades\DB;

$apply = getenv('QA_APPLY') === '1';
$numbers = array_filter(explode(',', (string) getenv('QA_KEYS')));
$clientName = getenv('QA_CLIENT');

$tenant = App\Models\Tenant::findOrFail(getenv('QA_TENANT'));
tenancy()->initialize($tenant);
$user = App\Models\User::where('email', getenv('QA_USER'))->firstOrFail();
$store = App\Models\Tenant\Store::findOrFail(getenv('QA_STORE'));
$user->setCurrentStore($store);
auth()->setUser($user);
$db = DB::connection('tenant');

$invoices = $db->table('invoices')->whereIn('invoice_number', $numbers)->whereNull('deleted_at')->get();
$ids = collect($invoices)->pluck('id')->all();
$items = $ids ? $db->table('invoice_items')->whereIn('invoice_id', $ids)->get() : collect();
$allocations = $ids ? $db->table('invoice_payments')->whereIn('invoice_id', $ids)->get() : collect();
$paymentIds = collect($allocations)->pluck('payment_id')
    ->merge($ids ? $db->table('payments')->whereIn('payable_id', $ids)->pluck('id') : collect())
    ->unique()->values()->all();
$payments = $paymentIds ? $db->table('payments')->whereIn('id', $paymentIds)->get() : collect();
$client = $clientName ? $db->table('clients')->where('name', $clientName)->first() : null;

$stockBefore = $db->table('product_store')->where('store_id', $store->id)
    ->whereIn('product_id', collect($items)->pluck('product_id')->unique()->all())
    ->pluck('quantity', 'product_id');

file_put_contents(getenv('QA_REVERT_OUT') ?: 'revert.json', json_encode([
    'written_at' => now()->toIso8601String(),
    'why' => 'rows a stray sweep committed on 15 Oct; removed by repair-stray-sync.php',
    'invoices' => $invoices, 'invoice_items' => $items, 'payments' => $payments,
    'invoice_payments' => $allocations,
    'client' => $client, 'stock_before_repair' => $stockBefore,
], JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE));

$report = ['apply' => $apply, 'matched_invoices' => count($invoices), 'payments' => count($payments),
           'items' => count($items), 'client' => $client->name ?? null, 'actions' => []];

if (! $apply) {
    $report['actions'][] = 'DRY RUN — nothing written. Set QA_APPLY=1 to apply.';
    echo json_encode($report, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES), "\n";
    exit(0);
}

DB::transaction(function () use ($db, $invoices, $client, $ids, $paymentIds, &$report) {
    if ($ids) { $db->table('invoice_payments')->whereIn('invoice_id', $ids)->delete(); }
    if ($paymentIds) { $db->table('payments')->whereIn('id', $paymentIds)->delete(); }
    $report['actions'][] = count($paymentIds).' payment row(s) and their allocations removed';
    foreach ($invoices as $row) {
        $invoice = Invoice::query()->with('invoiceType')->find($row->id);
        if (! $invoice) { continue; }
        InvoiceStockRestoring::dispatch($invoice);
        InvoiceVoided::dispatch($invoice, 'QA repair: stray sweep on 15 Oct', auth()->id());
        $invoice->delete();
        $report['actions'][] = "voided and deleted {$row->invoice_number} ({$row->total})";
    }
    if ($client) {
        $db->table('clients')->where('id', $client->id)->delete();
        $report['actions'][] = "deleted client {$client->name}";
    }
});

$report['stock_after'] = $db->table('product_store')->where('store_id', getenv('QA_STORE'))
    ->whereIn('product_id', array_keys($stockBefore->all()))
    ->pluck('quantity', 'product_id');
$report['stock_change'] = collect($report['stock_after'])
    ->map(fn ($q, $id) => ['before' => (float) ($stockBefore[$id] ?? 0), 'after' => (float) $q])
    ->filter(fn ($r) => $r['before'] !== $r['after']);

echo json_encode($report, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES), "\n";
