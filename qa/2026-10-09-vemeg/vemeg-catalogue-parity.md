# vemeg — whole-catalogue parity, before and after the discount fix

Every active product in `Inversiones VEMEG` priced at quantity 1 for
*Alan Jobel Escobar Vasquez*, through the server's own
`TenantInvoiceService::preview()` and through the till's own
`OfflinePricingCalculator`, compared to the cent.

NOVIEMBRE (`discount_percent 20`, 2026-10-05 → 2026-10-11 01:15) is the only
rule in force and applies to all 9,896 products — it carries no conditions, and
`ConditionEvaluator::matches()` returns true for an empty condition set.

| | agreed with the server |
|---|---|
| till before the fix | 8,885 / 9,896 |
| **till after the fix** | **9,896 / 9,896** |

1,011 products — 10.2% of the catalogue — were a cent out, 516 low and 495 high.

The pattern says why it mattered here. This catalogue is priced backwards from
round shelf prices, so the correct discounted total is round too, and the till
was the only thing breaking it:

| sku | base (net) | server | till before |
|---|---|---|---|
| `1000377` | 47.8261 | **44.00** | 43.99 |
| `7501206647295` | 52.1739 | **48.00** | 48.01 |
| `9956028028872` | 147.8261 | **136.00** | 135.99 |
| `7441105611648` | 252.1739 | **232.00** | 232.01 |
| `G4070500` | 1147.8261 | **1056.00** | 1055.99 |
| `154-10-0045` | 12.1739 | **11.20** | 11.21 |

`154-10-0045` and `158-12-0040` are the same price point as `156-10-0050`, the
SKU found by hand on the terminal. A multi-line cart diverged too — three of
those skus at quantities 1, 2 and 3 came to 1038.39 against the server's 1038.40
— so the error accumulates across a document rather than cancelling.

## Reproducing

```bash
QA_TENANT=8f5889a7-6e87-4a04-844e-c342a22f3e79 \
  QA_STORE=019effc0-6cc2-7341-b4a1-03e16b8408df php qa/dump_tenant.php > /tmp/vemeg.json

export QA_TENANT_FILE=/tmp/vemeg.json QA_TENANT=8f5889a7-6e87-4a04-844e-c342a22f3e79
npx tsx qa/catalogue_parity.ts --carts /tmp/carts.json
QA_BATCH=/tmp/carts.json QA_BATCH_OUT=/tmp/server.json php qa/preview_batch.php
npx tsx qa/catalogue_parity.ts --compare /tmp/carts.json /tmp/server.json
```

Two and a half minutes, no login, no register, no browser.

## What this does not cover

Only the arithmetic. It says nothing about whether the till *stores* what it
computes, what the receipt prints, or what survives a sync — which is where
findings 1 and 3 live, and what the terminal passes are still for.

Also: vemeg's other three rules are expired, so nothing here exercises
`discount_fixed`, rule stacking, or priority resolution against live data. Those
are covered only by the Tier 1 fixture. And NOVIEMBRE itself expires on
2026-10-11 01:15 — after that this sweep proves nothing until a new rule is in
force, and the timezone caveat in finding 2 applies to when the till thinks that
boundary falls.
