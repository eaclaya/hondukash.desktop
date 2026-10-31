<?php
$web = getenv('HOME').'/Herd/hondukash';
require $web.'/vendor/autoload.php';
$app = require $web.'/bootstrap/app.php';
$app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap();
$tenant = App\Models\Tenant::findOrFail('8f5889a7-6e87-4a04-844e-c342a22f3e79');
tenancy()->initialize($tenant);

$drawerId = '019f04fb-956c-71e9-9625-f2900d31a46a';
$vendedor = '63640075-ad60-42e6-8aaf-63363a0b2ba4';

$drawer = App\Models\Tenant\CashDrawer::withAllStores()->findOrFail($drawerId);
$before = $drawer->authorizedUsers()->pluck('users.id')->all();
if (getenv('QA_REVERT')) { $drawer->authorizedUsers()->syncWithoutDetaching([$vendedor]); }
else { $drawer->authorizedUsers()->detach($vendedor); }
echo json_encode([
    'action' => getenv('QA_REVERT') ? 'attach (revert)' : 'detach',
    'drawer' => $drawer->name, 'user' => 'Vendedor (63640075)',
    'authorized_before' => $before,
    'authorized_after' => $drawer->fresh()->authorizedUsers()->pluck('users.id')->all(),
    'note' => 'The duty row was added 2026-10-09 by the previous QA run; removing it restores the prior state.',
    'at' => date('c'),
], JSON_PRETTY_PRINT), "\n";
