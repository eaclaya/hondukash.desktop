# Checkout contract — gaps on this terminal

What the desktop till does today, measured against
[`docs/checkout-contract.md`](checkout-contract.md) (web repo
`fix/checkout-parity` on main `9bc836de`, 2026-11-23). Audited 2026-11-24
against branch `fix/till-web-parity`.

Section numbers in the **Contract** column are the part and section of that
document (`C §2.2` = Part C, section 2.2).

## How to read the severity

| | Meaning |
|---|---|
| **Closed** | Fixed on this branch, with the behaviour pinned by a named test. |
| **Wrong money** | The till stores a figure the web would not. The push takes `unit_price` and `discount_amount` as sent, so the wrong number persists to the tenant database and the payment settles against it. |
| **Refused at sync** | The sale is taken at the counter and the push answers `invalid`/`rejected`, neither of which is retryable. The cashier learns at sync; the money is already in the drawer. |
| **Missing capability** | The web can do it and the till cannot. Nothing breaks; the work cannot be done from a terminal. |
| **Divergence** | Behaviour differs with no money or refusal consequence yet. |

---

## 1. Pricing: the till decides the stored figure

Decision 2 of the contract: price rules are the device's job. The push performs
no re-pricing, no price-list reconciliation, no `invoices:edit_price` check and
no cost floor (`E §3.7`, "Trusted as sent"). Every item here therefore ends up
in the tenant database as the till computed it.

| # | Gap | Contract | Today | Severity |
|---|---|---|---|---|
| P1 | A typed **percentage** discount settled to cents instead of keeping 4 decimals. | `C §2.2`, decision 6, `F3` | Fixed: the typed percentage is `precise()`, as `TenantInvoiceService.php:2379` is `Money::precise`. Pinned by "keeps four decimals on a typed percentage, as a rule discount does"; `GT7-1087` and `GT125-1087` pass. | **Closed** |
| P2 | The cost cap was keyed on the wrong permission. | `C §2.3` step 2, `C §2.5`; `LineCostFloor::mayWaive` | Fixed: `LocalAccountingSettings.can_sell_below_cost` carries `invoices:sell_below_cost`, fed from `config.user.permissions` beside the deep-discount right, and the cap reads it. `below_cost` is still computed for everyone — the permission waives the cap, not the fact. Pinned by "waives the cap for the right to sell below cost" and "caps a deep discounter who holds no right to sell below cost"; `F5` and `floor-deep-discount` pass in all five profiles. | **Closed** |
| P3 | A `product_store.price` of zero was treated as a price. | `C §1.2` row 8; `AZeroStorePriceIsNotAPriceTest` | Fixed: `storeOrBasePrice()` requires the store price above zero, as `Product::getPriceForStore` and the service's own pivot fallback (`TenantInvoiceService.php:2278`) both do, and falls through to `products.base_price`. Pinned by "prices from the base price when the store price is zero". A **price-list** override of zero is left alone: `PriceList::resolvePriceForProduct` and `resolveEagerPriceListPrice` test it is non-null only, so a zero there is a price on both sides. | **Closed** |
| P4 | The parity suite could not fail on a discount's precision, because the comparator rounded it away. | `§0.6`, decision 6 | Fixed: `discount_amount` is compared with the 4-decimal `price()` comparator that `unit_price` and `cost_price` already used, in both suites and on `applied_rules`. Before that, the server's `0.2283` and the till's `0.23` both read as `0.23`, so the regenerated fixture (120 scenarios, `GT*` present, `can_sell_below_cost` emitted) still went green. Tightening it surfaced 18 failures across 12 scenarios, every one a row in this table. | **Closed** |
| P5 | A missing tax-rate row fell back to the tenant default rate. | `C §4.2`; `ProductLineTax::amount` | Fixed: the `is_default` fallback is gone, so a product whose `tax_rate_id` never arrived is taxed nothing, as `ProductLineTax::amount` taxes nothing on an empty relation. Pinned by "taxes nothing when the product rate never arrived, rather than borrowing the tenant default". No tax is a discrepancy a cashier can see; a plausible wrong rate is not. | **Closed** |
| P6 | No typed unit price. | `C §1.5` (decided 2026-11-23) | The till has no price field; the engine's price is final for everyone. The contract asks the app to offer price editing to holders of `invoices:edit_price`, convert the typed gross with `netFromGross` (ceiling, 4 dp), mark the line typed so rules and price lists stop replacing it, and block a typed price below net cost without `invoices:sell_below_cost`. | Missing capability |
| P7 | The approval threshold is measured on the typed value only. | `C §2.6`; `ISR:368`, `ASS:2345` | `lineDiscountCeiling()` (`POS.tsx:1320`) caps what the cashier types. Both servers measure the **whole** line discount, pricing rules included. A line already discounted 15% by a rule plus a typed 20% passes here and is refused `invalid` on push. | **Refused at sync** |
| P8 | `manual_discount_type` was written on the saved line without the `discount_enabled` gate the preview applies. | `C §2.4` | Fixed: one `manualDiscountTypeFor()` behind the preview payload and both saved rows — the invoice's and the quote's, which diverged the same way — so a line cannot be previewed with no manual discount and pushed claiming one. | **Closed** |
| P9 | `precise()` scaled before rounding, which turned a value just below a tie into the tie and then rounded it up. | `C §2.2`; `Money::precise` | Fixed: `precise()` rounds the decimal the double reads as, half away from zero, which is what PHP 8.4's `round($x, 4)` does. Measured on `G07-1087-q95` and `G10-1182609-q95`, both pinned by name. `cents()` does **not** carry the hazard, contrary to the first reading of this row: `Money::cents` scales by 100 in PHP too, so both languages meet the same tie, and the two agree on all 373,440 values of a differential sweep against the backend — including 60,000 half-cent ties and their neighbouring doubles. It is left alone. | **Closed** |

Deliberately **not** replicated, and no action needed: price-list
reconciliation on save (`C §1.4`, web only), and the frontend fallback totals in
`utils.ts` the contract explicitly says not to port (`F7`).

## 2. Credit: the till cannot sell on terms

| # | Gap | Contract | Today | Severity |
|---|---|---|---|---|
| C1 | `payment_type` is derived from the tender. | `D §1.2` | `useSync.ts:719`: `payment_method.toLowerCase() === 'credit' ? 'credit' : 'cash'`. `payment_type` is a term (pay now / pay later); the tender is the payment `method`, and the server's method list (`cash, bank_transfer, check, credit_card, debit_card, other`) has no `credit` in it. Every till sale is therefore `cash`, whatever the customer agreed. | Missing capability |
| C2 | `due_date` is always the issue date. | `D §2.5` | `useSync.ts:721`. The push counts credit days from `issue_date` to `due_date`; zero days is refused `credit_days_invalid` (`rejected`). Harmless while C1 keeps every sale cash, and the first thing that breaks when credit is added. | **Refused at sync** |
| C3 | None of the seven credit checks runs locally. | `B §6.2`, `B §10.4`, `D §2.5`, `E §3.7` | The till reads no part of `config.invoices.credit`. The server refuses, in order: no `invoices:set_payment_type`; a typed `client_name`; days missing/unparseable/< 1/not in `terms`; days ≠ `default` without `invoices:set_credit_days`; `credit_allowed` false while `requiresAuthorization`; client without phone or address; `total − availableCredit > 0.01`. Each is `rejected` and not retryable. | **Refused at sync** |
| C4 | `LocalClient` carries none of the credit standing the feed sends. | `B §9`, `E §3.3` | `/sync/clients` sends `credit_limit`, `credit_allowed`, `parent_id`, `phone`, `address`, `balance`, `is_walk_in`, `is_preselected`. The pull stores rows verbatim (`synced_rows.ts:18`), so the data is already in Dexie — but `LocalClient` (`db.ts:36`) declares none of it and nothing reads it. A contact's rules come from its parent (`parent_id`), which no code resolves. | Missing capability |
| C5 | No credit limit estimate at the counter. | `B §10.4.6` | Blocking `total > credit_limit − balance` (null, 0 or negative = unlimited) on the billing client is what lets the cashier hear "no" before the customer leaves. The server still re-checks against outstanding invoices at sync. | **Refused at sync** |

## 3. Counter sales and the walk-in client

| # | Gap | Contract | Today | Severity |
|---|---|---|---|---|
| W1 | No anchor / preselected client. | `B §2`, `E §3.3` | The feed marks them `is_walk_in` and `is_preselected`; the till ignores both and starts every sale with no client, so the cashier picks a named account by hand (`POS.tsx:219`). | Missing capability |
| W2 | No typed client name. | `B §2.3` | A counter sale with a name and RTN typed on the spot bills the anchor client and sends top-level `client_name` / `client_tax_id`. The till cannot do it. When it can: the top level is what the server's credit rule reads, and `meta.client_name` / `meta.client_tax_id` is what gets printed — the push stores only `meta`, so both must be sent. | Missing capability |
| W3 | Quick-create has no address, so the client it makes can never buy on credit. | `B §8.1.5`, `D §2.4` | `handleCreateClientSubmit` (`POS.tsx:1674`) collects name, phone, email and RTN. Credit needs `phone` **and** `address.street` or `address.city`. The device client push also sends no address (`client_sync.ts:27`). | Missing capability |
| W4 | `approval_statuses` from the client push is discarded. | `E §3.6` trap, `B §8.3` | With `client_approval_enabled` on and no `clients:approve`, the new client comes back `pending` / inactive. The invoice push then fails `client_not_found` as `invalid`, which is **not retryable**, even though approving the client would make the same push succeed. The response field exists so the till can hold those invoices. | **Refused at sync** |

## 4. Permissions the till must enforce itself

| # | Gap | Contract | Today | Severity |
|---|---|---|---|---|
| A1 | `invoices:create` is never checked. | `E §2`, `§0.2` | Nothing in `resources/js` reads it. A seller without it rings up a full day and every push answers `rejected`, not retryable. | **Refused at sync** |
| A2 | `invoices:add_payment` is not applied to the embedded payment. | `D §4.6` last row, `D §6.2`, decision 7 | `canCollect` (`POS.tsx:1089`) gates only the collect panel. Checkout always embeds a payment when an account is bound (`useSync.ts:734`), so a user without the right has every sale `rejected`. The contract's answer: hide the payment step and push the sale unpaid. | **Refused at sync** |
| A3 | `quotes:create` is never checked. | `E §2` | Same shape as A1 for `/sync/quotes`. | **Refused at sync** |
| A4 | A custom document type's `documents.<code>:create` is never checked. | `E §2` | Moot until document types are selectable (§6 D1). | Missing capability |

Already right, for the record: the discount right itself
(`hasDiscountPermission`, `POS.tsx:158` — deep discount implies the base right,
as the server has it), seller forcing when `can_change_salesman` is false
(`seller.ts:52`), and `cash_management:open_session` /
`close_other_session` (`register.ts`).

## 5. Stock

| # | Gap | Contract | Today | Severity |
|---|---|---|---|---|
| S1 | `reserved_quantity` is never pulled or counted. | `A §6`, `§0.2` #7 | The web sells `quantity − reserved_quantity` summed per product, under lock. The till counts `products.quantity` less its own unsynced sales (`POS.tsx:428`, `:1902`) and never stores `reserved_quantity` (`useSync.ts:349` keeps only the quantity). Units held by a proforma are sellable here and refused on the web. The push checks `quantity` only, so the oversell is accepted and drives stock negative. | Divergence |

## 6. Document types, dates, register

| # | Gap | Contract | Today | Severity |
|---|---|---|---|---|
| D1 | No `invoice_type_id`, so every sale is the system invoice type. | `A §3.1.1`, `E §1.2`, `E §3.2` | `config.invoices.types` carries each sellable type with `uses_sequences`, `stock_at_creation`, `account_at_creation` and `defaults`. Nothing in `resources/js` mentions `invoice_type_id`. The push does **not** apply a type's defaults (price list, payment type, credit days) — the device must. | Missing capability |
| D2 | The issue date comes from the terminal clock, not the tenant calendar. | `A §4.3`, `E §1.2` | `localIssueDate()` reads local date parts. `config.accounting.timezone` and `accounting.today` exist for exactly this. A terminal whose clock or zone drifts files sales on the wrong business day. | Divergence |
| D3 | A sale cannot be saved without a tender. | `D §7.1`, `D §3.5` | `handleCheckoutSubmit` returns early without a method and a valid account (`POS.tsx:1879`). That makes the intended flow — floor seller pushes a cash sale unpaid, the cashier collects it into their own register — unreachable, although the collect panel that consumes it is built (`CollectPendingPanel.tsx`). Same blocker as A2. | Missing capability |
| D4 | `payment.amount` is sent explicitly. | `D §6.1` | `useSync.ts:738` sends the till's total. The server settles its own total and refuses an over-payment beyond 0.01 (`D §3.3` rule 10) — refusing the whole sale. Omitting `amount` lets the server use its settled total and removes the entire class of rejection. | **Refused at sync** |
| D5 | `require_open_register` is read and never enforced. | `D §4.3` | Parsed in `register.ts:99`, used nowhere. The push never enforces it (it runs as "replaying"), so the till is the only place it can hold. Low exposure today, because cash is hidden when no register backs it. | Divergence |
| D6 | No store credit tender, and no partial payment. | `D §3.2`, `D §3.5` | The push forwards `store_credit_amount`; the till never sends it, and requires the tender to cover the total. | Missing capability |
| D7 | Invoice `tags` and `notes` are never sent. | `C §2.1` context fields | The preview payload always sends `tags: []` (`POS.tsx:1184`). Pricing rules can key on `invoice.tags`, so a tag-gated rule cannot fire at the till. | Divergence |

## 7. Out of scope — nothing to build

| Item | Why |
|---|---|
| Custom fields, invoice attributes | The push neither accepts nor validates them (`E §1.4`, `E §3.7`). There is nothing for a terminal to send. |
| Financed credits (prima, installments, approval) | Web-only workflow; no `/api/v1` route exists (`D §5.1`). A financed sale starts life as an ordinary `payment_type = credit` invoice, which is §2 above. |
| Two-step collection requests | Receivables page only (`D §7.2`). |
| Fiscal numbering | The server numbers; the till renders `sequence` as returned and must never number a document (`A §5`). Already correct. |
| Lines without a product | Not reachable from a cart. |
| `pricing_settings.round_totals`, `TaxRate.compound`, `customer_type` / `location` exemptions | Dead on the server (`F10`). |
