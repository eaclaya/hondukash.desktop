# Day run, 15 Oct 2026 — what the ledger found

Store **Inversiones VEMEG #2** (`019ee975`), tenant `vemeg`, branch `fix/till-web-parity`.
56 scheduled sales, **51 rang**, 5 refused for exhausted stock. Record in `results.tsv`,
slot resolution in `slots-rev3.json`, baseline in `baseline.json`.

## The §6 contract held, with one hole

| link | §6 expects | observed |
|---|---|---|
| offline-L | `pending`, attempts 0 | 12/12 |
| pass | `synced`, numbered | 23/23 |
| 500 | `failed`, attempts 1 | 2/2 |
| 422 | `blocked`, never retried | 1/1 |
| blackhole | pending here, committed there | 2/2 |
| offline-S | `pending`, attempts 1 — un-editable at once | **9 of 11** |

## R-1 — the push path stores a total one cent above what it was sent

`preview()` and the till agree exactly; the stored row does not.

| | till | `preview()` | stored |
|---|---|---|---|
| FA-2026-0090 (Sticker ×12, fixed 36.00) | 204.00 | 204.00 | **204.01** |
| FA-2026-0081 (Cable parlante ×13, fixed 48.75) | 146.25 | 146.25 | **146.26** |

`preview()` carries the line's net discount at four decimals (`31.3043`, `42.3913`); the
stored rows hold `31.3000` and `42.3900`. The subtotal is then re-derived from the rounded
figure — 208.70 − 31.30 = 177.40 rather than 177.39 — and the total lands a cent high. The
payment is for the till's (correct) amount, so the invoice is marked `paid` and carries a
0.01 balance for good. Two of the four pre-existing `paid`-with-balance rows in the baseline
are 0.01, which suggests this is not new.

By §10's four-source rule this is the **push path**, not the pricing port: `pricing_calculator.ts`
matched the oracle on both carts. Reachable by any discounted tax-inclusive line whose net
discount needs more than two decimals, which at 15% inclusive is most of them.

### Isolated, and larger than the push path

The till sends the discount at four decimals (`pricing_calculator.ts` settles it with `precise`),
and both `invoices.discount_amount` and `invoice_items.discount_amount` are `decimal(14,4)`. The
rounding is the server's: `AppSyncService::settleDocumentMoney` took `Money::cents` of the
discount it was handed, then re-derived the subtotal from the rounded figure.

The same shape sat at six more sites in `TenantInvoiceService` — create, the two update paths,
`calculateTotals`, `calculateBasePreviewTotals` and the document discount sum. `preview()` was
never affected, because it computes the discount itself and keeps it at four decimals. The web
form posts preview's figure back at `toFixed(4)`, so **the web channel billed the same cent
wrong**: a L100.00 line with L10.00 off was quoted 90.00 and stored 89.99. Four of the five
shelf prices in `AFixedDiscountCostsExactlyWhatItSaysTest` reproduce it.

Nothing caught it because every test compared `preview()` against `preview()`. The gap was
between what was quoted and what was stored.

**Fixed** — a discount is now subtracted at the precision it was given, on both channels:

| | |
|---|---|
| `AppSyncService::settleDocumentMoney` | `Money::precise` for the line and document discount |
| `TenantInvoiceService` | the same, at six sites |
| `money.ts settledLineTotal` | the same mistake in the till's fallback line total |
| `WhatAPushedSaleRemembersTest` | a pushed discounted line stores the total that was paid |
| `AFixedDiscountCostsExactlyWhatItSaysTest` | the stored invoice charges what the preview quoted |
| `money.test.ts` | a discount is subtracted at four decimals, not at cents |

Gates: web `./vendor/bin/paratest` 3,215 tests green, `pint` clean, `tsc` clean; till `tsc` clean,
`lint` exit 0, `npm test` 1,198 green.

## R-2 — a sale to an offline-created client stays editable when it should not

§6's sharpened claim is that an offline-S sale is un-editable the instant it is rung, because
`pushLocalInvoicesInternal` increments `sync_attempts` before issuing the request. That holds
for 9 of 11 — the two exceptions (sales 14 and 26) are exactly the two billed to a `c-local-`
client.

`prepareDocumentClients` (`client_sync.ts:71-75`) writes `sync_status` and
`last_sync_attempt_at` but never `sync_attempts`, so an invoice whose *client* push failed is
left at attempts 0. Two consequences:

- `canModifyLocally` keys off attempts, so the sale stays editable and deletable although it
  may already be on the server — the exact case that rule exists to prevent.
- `isDueForRetry` keys off the timestamp with `backoffFor(0) === 0`, so it is due on every
  sweep. Measured: retried on two consecutive sweeps seconds apart while attempts stayed 0.
  That is the unbounded re-posting `RETRY_BACKOFF_MS` was introduced to stop, reachable again
  through the client path.

### Half of this was correct behaviour

The editability half does not hold. For the sale to be on the server it must have been pushed,
and a failed client resolution means it never was — `prepareDocumentClients` returns before the
invoice is sent. Counting the failure against `sync_attempts` would have fixed the backoff by
taking away an edit the cashier is entitled to, which is what `canModifyLocally` documents.

So the two facts were separated. `client_sync_attempts` counts pushes made for a document's
client; `sync_attempts` still counts pushes of the document itself. `attemptsSoFar` adds both for
the backoff, and `canModifyLocally` reads only the second.

**Fixed**:

| | |
|---|---|
| `client_sync.ts` | a failed client push increments `client_sync_attempts` |
| `sync_retry.ts` | `attemptsSoFar` feeds the backoff; `isDueForClientRetry` lifts the blocked gate without lifting the schedule |
| `useSync.ts:688` | the local-client bypass now honours the backoff instead of skipping it |
| `db.ts` | `client_sync_attempts` on both row types — not indexed, so no schema version |

The bypass at `useSync.ts:688` was the second half of the defect: it was added to free an invoice
deadlocked behind a client the server had refused, and it skipped `isDueForRetry` entirely, so
even a counted attempt would not have slowed the re-posting down.

## R-3 — H8 fired correctly on both tills

Two tills sold one shelf while offline and the server refused the overdraft at sync, with a
non-retryable rejection, landing `blocked`:

- T1 — *"Stock insuficiente para ACEITE 7100 20W50 4T 1 LT MOTUL. Disponible: 0.00, solicitado: 12"* (and 11)
- T2 — *"Stock insuficiente para FUSIBLE PEQUEÑO PARA CARRO 10A. Disponible: 0.00, solicitado: 6"* (and 1)

P6 and P8 ended at exactly 0, never negative. No duplicate `sync_key` anywhere.

## R-4 — a blackholed sale heals, and does not double-write

T1's sale 20 was committed as `FA-2026-0072` while the till still showed `pending`. Advancing
the clock past the backoff and sweeping once reconciled it to `synced` with **no second
invoice** — the server deduplicates on `sync_key`. Confirmed across all 46 new invoices:
`duplicate_sync_keys` = 0, and every server invoice carries a sync_key.

## R-5 — the harness itself was lying about 500 and 422

`qa/flaky_proxy.py` returned its 500/422 short-circuits **before reading the request body**.
On a keep-alive connection the undrained body is parsed as the next request, breaking it, so
the till recorded a dropped connection (`pending`, `sync_error: null`) instead of the refusal
it was actually sent. Measured both ways: pre-fix a second POST on one connection returns
`501` (the server read `{"invoices":...}` as a method); post-fix three consecutive POSTs all
return 500. **Every 500/422 measurement taken through this proxy before the fix is suspect**,
including earlier runs. Fixed, and the mode now persists across restarts.

## What is still open

- **R-3, R-4** — correct behaviour, nothing to fix.
- **F-3, F-4, F-A..F-E** — tenant configuration and permission resolution, not till code.
- Two UI observations below are unreduced, so unfixed: a price list chosen after a billing client
  silently clears the client, and a client's own price list is not auto-applied.
- `AppSyncService::discountAuthorizationErrors` and the desktop `CLAUDE.md` both say the endpoint
  "stores whatever this client computes without recalculating it". `settleDocumentMoney` does
  recalculate, deliberately and by its own docblock. The claim is stale in two places; left alone
  rather than edited, since one of them is a project instruction.

## Confirmed from the setup pass

- **F-3** — the config payload the till receives for Vendedor carries `permissions: []`. The
  discount control is absent from his cart entirely; 16 scheduled discounts could not be applied.
- **F-4** — `pricing_rules: []` reaches the till. No rule is evaluated anywhere, so a green
  parity sweep says nothing about the rule engine.
- **H6** — the pre-existing `blocked` row was never retried: not by an explicit sweep, not
  under a clock advanced two hours, not across the whole run.

## Smaller observations

- A waiver holds a cached session that outlives the real one: T1 believed it was sharing an
  open drawer that had been closed, because the shared-register poll fails silently offline.
  Poking the poll re-pointed it at the live session in **191 ms**.
- Going online remounts the sync effect, whose 15-second mount timer fires a sweep. A queue
  does not wait the full three minutes after a reconnect.
- Both pollers unregister while the till is offline, so the trigger registry doubles as a
  cheap assertion about link state.
- Choosing a price list after a billing client silently clears the client; the Cobrar button
  then disables with *"Elija el cliente de facturación antes de cobrar."* Selecting the client
  after the list keeps both. Seen once, not yet reduced to a clean repro.
- The schedule asks for 80 units of P6 against a shelf of 11, so P6 lines were capped to what
  was available at ring time and 5 sales could not be rung at all. Every cap is recorded in
  `results.tsv`.

## Tenant

Restored to baseline before the run, and reconciled after: +46 invoices, +46 payments,
+8 clients, no duplicate sync_keys, no negative stock, two new `paid`-with-balance rows (R-1).

Five invoices committed accidentally mid-session when the proxy was restarted into `pass`
while a till was online; removed through the app's own void path, with full copies in
`revert-stray-sync.json`. Stock was restored to the baseline exactly and verified.
