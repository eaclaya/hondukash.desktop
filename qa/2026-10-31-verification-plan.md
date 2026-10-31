# Verification plan — the checkout/sales gaps, 31 Oct 2026

Eight commits across two repos close the gaps found in the 15 Oct day run
(`qa/2026-10-15-day-run/findings-run.md`). Nothing is pushed. This is what to run,
what each check is supposed to prove, and what is still open.

| | repo | commit |
|---|---|---|
| R-1 discount precision, both channels | web | `693c97b5` |
| F-3 permissions resolved against a store | web | `be947662` |
| R-1 till half + corrected `CLAUDE.md` | desktop | `1681557` |
| R-2 client-push backoff | desktop | `fe48b04` |
| Day-run harness and record | desktop | `14fdd2c` |
| F-1/F-2 register dead ends | desktop | `d1cb066` |
| Billing client withdrawn notice | desktop | `043a924` |
| Accountless drawer + vacuous parity guard | desktop | `494e670` |

## 1. Automated gates

Both suites are green as committed. Run them first; if either is red, stop.

```bash
cd ~/Sites/hondukash.desktop && npx tsc --noEmit && npm run lint && npm test
```

```bash
cd ~/Herd/hondukash && ./vendor/bin/pint --test && npx tsc --noEmit && ./vendor/bin/paratest
```

Expect **1207 desktop tests** across 18 files, and **3825 web tests** (12 PHPUnit
deprecations and 1 incomplete are pre-existing). Playwright is unchanged by these
commits; `SKIP_E2E=1` is fine for a push that touches none of the frontend pages.

## 2. Prove each regression test still catches its bug

A test that passes both with and against the fix proves nothing — one of these
caught me out during the work, because a stale line number made the "revert" a
no-op. Each recipe below is a one-token edit, a run, and an undo. **Revert each
one before moving to the next.**

### R-1, push path — a pushed discounted line

In `app/Services/AppSyncService.php::settleDocumentMoney`, change
`$lineDiscount = Money::precise(min(` to `Money::cents(min(`, then:

```bash
cd ~/Herd/hondukash && ./vendor/bin/phpunit --filter test_a_discounted_line_stores_the_total_the_customer_paid tests/Feature/Sync/WhatAPushedSaleRemembersTest.php
```

Must fail with **`Failed asserting that 204.01 is identical to 204.0`** — the
figure from FA-2026-0090 in the day run.

### R-1, web channel — quoted versus stored

In `TenantInvoiceService::create()`, change
`$discount = Money::precise((float) Arr::get($item, 'discount_amount', 0));` to
`Money::cents(`, then:

```bash
cd ~/Herd/hondukash && ./vendor/bin/phpunit --filter test_the_stored_invoice_charges_what_the_preview_quoted tests/Feature/Pricing/AFixedDiscountCostsExactlyWhatItSaysTest.php
```

Must fail on **4 of the 5** shelf prices, with the figures from the field reports:
580.00 → 569.99, 180.00 → 169.99, 100.00 → 89.99, and 230.00/0.50 → 229.51. The
odd shelf price (349.99/25.00) is the one that happens to land on a clean cent.

### F-3 — permissions on the device

Remove `$this->actWithinDefaultStore($request);` from `AppSyncController::config()`
and `AppAuthController::profile()`, then:

```bash
cd ~/Herd/hondukash && ./vendor/bin/phpunit tests/Feature/Sync/AStoreScopedUserKeepsTheirPermissionsTest.php
```

All **3** must fail: two on a missing `invoices:add_payment`, and one on a foreign
`store_id` being answered with 200 instead of 403.

### F-1/F-2 and the accountless drawer

`registerSetupChoice` is new, so there is no "before" to run. What to check instead
is that `on_duty` no longer takes part in the decision at all:

```bash
cd ~/Sites/hondukash.desktop && grep -rn "on_duty" resources/js/components/desktop/RegisterSetup.tsx resources/js/lib/register.ts
```

Must return only the two lines in `register.ts` that *read* the field off the wire
(the interface and `readRegisterStatus`) — no third hit, and nothing in the
component.

### The vacuous parity guard

```bash
cd ~/Sites/hondukash.desktop && python3 -c "
import json
d=json.load(open('resources/js/lib/__fixtures__/parity_scenarios.json'))
print(len({r['rule_id'] for s in d for i in s['server']['items'] for r in i.get('applied_rules',[]) if r.get('rule_id')}))"
```

Must print **21**. If a future regeneration prints 0, the new test in
`parity_scenarios.test.ts` fails instead of 116 scenarios passing vacuously.

## 3. Tenant data to fix before any live run

These are configuration, not code, and two of them will make a live run lie to you.

1. **vemeg pricing rules are all expired** (F-4). All four `valid_to` are in the
   past, so neither side evaluates one and a parity sweep agrees about nothing.
   Extend them before re-running, or the live sweep is worthless regardless of
   what the suites say.
2. **Restore vemeg from `qa/2026-10-15-day-run/baseline.json`** before starting,
   as the last run did.
3. **CAJA PRINCIPAL at VEMEG #2** was given deposit account `1113 Efectivo`
   during the last run. Leave one *other* drawer without a deposit account on
   purpose — case 4 of the register matrix below needs it.
4. **Vendedor's duty row** was removed during the last run to unblock him. Put it
   back: it is case 1 of the matrix, and the whole point of `d1cb066`.

The tenant dump is no longer committed (`qa/.gitignore`) — it is 5.7 MB of real
client names and RTNs. Regenerate it with `qa/dump_tenant.php`.

## 4. Live checks on the till

### R-1 — the cent

Re-ring the two carts the day run caught, against a 15% tax-inclusive tenant:

| cart | till must show | stored invoice must show |
|---|---|---|
| Sticker ×12, fixed 36.00 off | 204.00 | 204.00 |
| Cable parlante ×13, fixed 48.75 off | 146.25 | 146.25 |

Then on the **web** channel, invoice a 580.00 shelf line with 10.00 off: the
preview quotes 570.00 and the saved invoice must store 570.00.

After the run, reconcile: **no new `paid`-with-balance rows.** Note that the
baseline already holds four such rows, two of them 0.01, from before the fix —
those are historical and need a separate data decision (see §6).

### F-3 — a store-scoped cashier

Sign the till in as **Vendedor at VEMEG #2** (the user who resolved zero
permissions). He must now get:

- a non-empty `permissions` array in `GET /api/v1/config`
- the discount control present in the cart
- **Cobrar enabled** — this is the one that mattered; without
  `invoices:add_payment` he could not tender at all
- the Open button, if he is on duty for a drawer with a deposit account

### F-1 / F-2 / accountless drawer — the register matrix

Four cases. **Every one must show a reason and still offer a way to sell** (share
an open register of the store, or sell without one). None may be a bare message.

| # | setup | expected reason shown |
|---|---|---|
| 1 | On duty, the only drawer already opened by another cashier | "No register is available to open" |
| 2 | Holds `cash_management:open_session`, no duty anywhere | "No register is available to open" |
| 3 | On duty, but without `cash_management:open_session` | "You do not have permission to open a register" |
| 4 | On duty for a drawer with no deposit account | "This register has no deposit account configured" |

Case 1 is the one that stranded a cashier on both tills. Case 4 is the one my own
first pass still left broken. With a store that has one usable drawer and one
without, the drawer list must offer **only** the usable one.

### The billing client notice

With a cart part-rung against a named client, have a sweep withdraw that client's
row (delete it server-side, then sync). The till must show *"The billing client no
longer exists on the server. Choose another one to continue."* rather than silently
blanking the field and disabling Cobrar.

### R-2 — the backoff

Use the dev harness rather than waiting out the 1h42m ladder:

```js
await window.__till.sweep();           // force a push
window.__till.advance(10 * 60 * 1000); // move the clock on
window.__till.clock();                 // confirm the offset
```

Ring a sale to a client created offline, with the client push failing. The sale
must stay **editable** (`sync_attempts` 0 — it never left the terminal) while
`client_sync_attempts` increments and the sale is **not** re-posted on every
sweep. That pair is the whole point of the commit: the old code got one of them
right at the cost of the other.

Note the harness itself was lying before `14fdd2c` — the flaky proxy returned its
500/422 short-circuits before draining the request body, so **every 500/422
measurement from the earlier runs is suspect**. Those two link states currently
rest on a single post-fix run and are worth re-measuring.

## 5. Not reproducible by the suites

- **Going online re-fires the 15-second mount timer**, so a queue does not wait
  the full three minutes after a reconnect. Worth confirming it still holds.
- **A waiver outliving the real session.** Verified correct end to end and *not*
  changed: a sale rung against a since-closed shared register is accepted and
  flagged `RegisterClaim::LATE`, and the drawer count is left alone
  (`SyncedCashLandsInTheRegisterItClaimedTest`). The poll re-points on reconnect.
  No fix was needed; confirm the LATE warning reaches someone who reviews it.

## 6. Still open

1. **The historical 0.01 balances.** The fix stops new ones; it does not settle
   the four `paid`-with-balance rows already in vemeg. Needs a remediation
   decision — write them off, or adjust.
2. **`priceListTouchedRef` latches for the whole sale.** Once a cashier touches
   the price list selector, no later client's own list is auto-applied until the
   cart resets. The docblock says this is deliberate — a manual choice outranks
   the client's — and the field note says it is a gap. That is a product call, so
   I left the behaviour alone rather than change pricing selection on a guess.
3. **"A price list chosen after a billing client clears the client"** is still
   unreduced. The price list does not clear it: `clients` is an unfiltered
   liveQuery and the reconcile effect is guarded against an empty list. A sweep
   withdrawing the client's row does, which `043a924` now reports. Whether the
   sweep should withdraw that row at all is the open question — suspect
   `restrict_clients_by_salesman` narrowing a full pull.
4. **Nothing prevents a drawer existing without a deposit account.** The till now
   handles it gracefully, but the admin side still lets one be created, so it
   ships unusable. A validation on the web form would close it properly.
5. **Three untracked files at the desktop repo root** —
   `qa-day-run-plan.html`, `qa-day-run-plan-rev2.html` and
   `Purchase_Order_Inventory_Audit_Plan.docx`. The first two are the day-run
   plans and belong in `qa/` if they are worth keeping; the third looks unrelated
   to this work. I left all three alone.
6. **Nothing is pushed**, on either repo.
