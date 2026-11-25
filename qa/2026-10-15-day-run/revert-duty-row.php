<?php
$web = getenv('HOME').'/Herd/hondukash';
require $web.'/vendor/autoload.php';
$app = require $web.'/bootstrap/app.php';
$app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap();

$tenant = App\Models\Tenant::findOrFail('8f5889a7-6e87-4a04-844e-c342a22f3e79');
tenancy()->initialize($tenant);

$drawerId = '019f04fb-956c-71e9-9625-f2900d31a46a';
$userId = '71fb05cc-0c62-4550-8f3f-19030f588abb';

$drawer = App\Models\Tenant\CashDrawer::withAllStores()->findOrFail($drawerId);
$before = $drawer->authorizedUsers()->pluck('users.id')->all();

if (getenv('QA_REVERT')) {
    $drawer->authorizedUsers()->detach($userId);
} elseif (! in_array($userId, $before, true)) {
    $drawer->authorizedUsers()->attach($userId);
}

$after = $drawer->fresh()->authorizedUsers()->pluck('users.id')->all();
echo json_encode([
    'action' => getenv('QA_REVERT') ? 'detach' : 'attach',
    'drawer' => $drawer->name, 'store' => $drawer->store_id,
    'user' => 'Ivonne (71fb05cc)',
    'authorized_before' => $before, 'authorized_after' => $after,
    'at' => date('c'),
], JSON_PRETTY_PRINT), "\n";
