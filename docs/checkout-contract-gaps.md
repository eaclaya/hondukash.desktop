# Checkout contract — gaps on this terminal

What the desktop till does today, measured against
[`docs/checkout-contract.md`](checkout-contract.md) (web repo
`fix/checkout-parity` on main `9bc836de`, 2026-11-23). Audited 2026-11-24
against branch `fix/till-web-parity`. Phase 3 (A1, A2, A3, D3, D4, P7, W4)
closed 2026-11-25; A5 was found while closing A3. Phase 4 (C1–C5) closed
2026-11-25; C6 was found while closing them. Phase 5 (W1–W3) closed 2026-11-25;
W5 was found while closing W2. Phase 6 (P6, A7) closed 2026-11-25; P10, P11
and A6 were found while closing it.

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
| P6 | No typed unit price. | `C §1.5` (decided 2026-11-23) | Fixed: a cart line carries a price field for a holder of `invoices:edit_price` in the store the rights were read for, and for nobody else — no disabled field, no hint. The typed figure is converted by `netFromTypedPrice` and pinned in `preview()`, the one place a line's price is decided, so no pricing rule, price list (line, document, client or default) or quantity change replaces it; `TIS:432-439, 475` does the same. A typed price under the line's net cost is refused on the device without `invoices:sell_below_cost` (`linesUnderCostFloor`), which is the only place that rule exists. `netFromGross` agrees with `Money::netFromGross` on all 48,080 values of a differential sweep against PHP. | **Closed** |
| P10 | A typed price is read in the convention the screen shows, where the web always types gross. | `C §1.1`, `C §1.5` step 2 | Deliberate. Under tax-inclusive pricing both type gross and store `netFromGross`. Under tax-**exclusive** pricing the till shows net prices (`cartLineFigures`) while the web's price column is gross either way (`invoice-form.tsx:1688` → `TypedPrices::netFromTyped`), so the same keystrokes store a different net: the till keeps 100.00 as 100.0000, the web stores 86.9566. Following the web here would store a price 15% under the one the cashier read to the customer. Recorded so it is not "fixed" in the wrong direction; the contract's own wording ("types the price **with tax** under tax-inclusive pricing") is what the till implements. | Divergence |
| P11 | An **engine** price below net cost is sold at the till and refused on the web. | `C §1.5`, `B §6.2`; `ISR:305-407` | `validateDiscountsRespectCost` runs on every line of a web save, with or without a discount, and refuses one whose effective net unit price is under this store's net cost unless the user holds `invoices:sell_below_cost`. The till caps the *discount* at the floor (P2) and refuses a *typed* price under it (P6), but a store price, price-list price or `special_price` rule that already sits under cost is sold — the line shows the below-cost badge and nothing stops it. The push checks no floor, so nothing refuses it later either. Out of Phase 6, which covers the typed price: blocking it would refuse sales this till has always taken, and whether a shop wants that is a decision, not a defect. | Divergence |
| P7 | The approval threshold was measured on the typed value only. | `C §2.6`; `ISR:368`, `ASS:2345` | Fixed: `line_discounts.ts` measures the **whole** line discount as `ASS::discountAuthorizationErrors` does — `min(max(discount_amount, 0), gross) / gross × 100 > threshold + 0.0001` — and the cart refuses those lines rather than the sync. The typed ceiling now subtracts the rule discount already on the line, so a 10% rule plus a chosen 20% caps the typed part at 5% and the line lands on the threshold. A rule can carry a line past it on its own, which no cap on the input can prevent, so the block is what closes the gap and the ceiling only keeps the cashier off it. Pinned by the till-side mirrors of `APushedDiscountNeedsThePermissionToGrantItTest::test_a_rule_discount_past_the_threshold_is_refused` and `::test_a_typed_discount_is_measured_together_with_the_rules_on_its_line`. | **Closed** |
| P8 | `manual_discount_type` was written on the saved line without the `discount_enabled` gate the preview applies. | `C §2.4` | Fixed: one `manualDiscountTypeFor()` behind the preview payload and both saved rows — the invoice's and the quote's, which diverged the same way — so a line cannot be previewed with no manual discount and pushed claiming one. | **Closed** |
| P9 | `precise()` scaled before rounding, which turned a value just below a tie into the tie and then rounded it up. | `C §2.2`; `Money::precise` | Fixed: `precise()` rounds the decimal the double reads as, half away from zero, which is what PHP 8.4's `round($x, 4)` does. Measured on `G07-1087-q95` and `G10-1182609-q95`, both pinned by name. `cents()` does **not** carry the hazard, contrary to the first reading of this row: `Money::cents` scales by 100 in PHP too, so both languages meet the same tie, and the two agree on all 373,440 values of a differential sweep against the backend — including 60,000 half-cent ties and their neighbouring doubles. It is left alone. | **Closed** |

Deliberately **not** replicated, and no action needed: price-list
reconciliation on save (`C §1.4`, web only), and the frontend fallback totals in
`utils.ts` the contract explicitly says not to port (`F7`).

## 2. Credit: selling on terms

| # | Gap | Contract | Today | Severity |
|---|---|---|---|---|
| C1 | `payment_type` was derived from the tender. | `D §1.2` | Fixed: the term is its own choice on the sale (`credit.ts`, `POS.tsx`) and the tender stays the payment method, as the contract separates them. A sale stores `payment_type` and `credit_days`; `invoice_push.ts` sends the term and derives the due date from it. A sale queued by an older build carries no term and is pushed as the cash sale it was rung as. | **Closed** |
| C2 | `due_date` was always the issue date. | `D §2.5` | Fixed: `dueDateFor()` is the only source of both dates — cash is due on the issue date, credit on issue + days — so the term and the date cannot disagree. Pinned by the round trip through `creditDaysBetween()`, which is the arithmetic `AppSyncService::pushedCreditDays` does to read the term back. | **Closed** |
| C3 | None of the seven credit checks ran locally. | `B §6.2`, `B §10.4`, `D §2.5`, `E §3.7` | Fixed: `creditSaleRefusal()` runs all seven in the server's own order, so the cashier reads the message a sync would have given; each refusal is named after its `APushedSaleFollowsTheWebsRulesTest` case. Two of them are conditional on `$postsNow` — the authorisation and the limit are left to a later step when the invoice type defers the account posting, read from `account_at_creation` in `config.invoices.types` (one place, `postsToAccountNow()`, for D1 to pass a chosen type to). `CreditSettings::accepts(0)` returning true is mirrored, with the `$days < 1` guard ahead of it doing the refusing. | **Closed** |
| C4 | `LocalClient` carried none of the credit standing the feed sends. | `B §9`, `E §3.3` | Fixed: `credit_limit`, `credit_allowed`, `parent_id`, `balance`, `address`, `is_walk_in` and `is_preselected` are declared, and `billingClientFor()` resolves a contact's credit through its parent as `Client::getBillingClient()` does, while the phone and address checked stay the contact's own. The feed reads `address` straight off the column with no cast, so it arrives as the stored JSON string and is parsed as either shape. | **Closed** |
| C5 | No credit limit estimate at the counter. | `B §10.4.6` | Fixed: `availableCreditEstimate()` blocks `total − (credit_limit − balance) > 0.01` on the billing client, with null, zero or negative read as no limit. The screen says the figure is an estimate, because `Client::availableCredit()` recomputes it from unpaid credit invoices at sync and can still refuse. | **Closed** |
| C6 | A credit receipt does not say when the balance is due. | `D §7.1` | The receipt prints the paid/balance pair for any sale the till took no money for (`receipt.ts:257`), so a credit sale's balance is on the paper, but the due date the customer agreed to is not. The document is correct on the server either way; this is what the customer goes home with. | Divergence |

Financed credits — prima, installments, approval — stay **out of scope**: a
web-only workflow with no `/api/v1` route (`D §5.1`). A financed sale begins as
the ordinary `payment_type = credit` invoice this section now builds, and the
schedule is attached later on the web.

## 3. Counter sales and the walk-in client

| # | Gap | Contract | Today | Severity |
|---|---|---|---|---|
| W1 | No anchor / preselected client. | `B §2`, `E §3.3` | Fixed: `counter_sale.ts` reads both flags. A fresh sale starts on the preselected client (`TenantClientService::getPreselectedClient()`), once per sale and never over a client already chosen — resetCart keeps the client, so a repeat customer's next cart cannot fall back to the counter account. The anchor (`DocumentClient::anchorClient()`: walk-in first, preselected as fallback) is offered as a "counter sale" entry in the picker, and withheld when the tenant has neither, as the web withholds the typed-name option. Two deliberate narrowings: the feed collapses the three `meta.source` values into one boolean, so among several walk-ins the lowest id wins rather than the server's order; and an inactive anchor is not offered at all, because `validateDocumentData` refuses any document whose client is not `is_active`. | **Closed** |
| W2 | No typed client name. | `B §2.3` | Fixed: choosing the counter sale reveals a name and an RTN, stored on the queued sale and sent both at the top level and in `meta` (`pushedInvoicePayload`). Verified against the live server on a rolled-back push: the cash sale is accepted and numbered, billed to the anchor, with `meta.client_name` / `meta.client_tax_id` stored; the same sale on credit is `rejected`, not retryable. The counter makes that refusal itself (`creditSaleRefusal` now receives `clientName`), and a queued row that somehow carries both is pushed as cash. The receipt follows `DocumentClient`: the typed name over the account's, and the typed RTN or **none** — never the anchor's. Numbering still follows the anchor's `tax_id` (`AppSyncService:1391`), which stays the server's to decide. | **Closed** |
| W3 | Quick-create has no address, so the client it makes can never buy on credit. | `B §8.1.5`, `D §2.4` | Fixed: quick-create takes a street and a city — the two keys `CreditSettings::missingContactFields` reads — and both client pushes send the address. A pulled address arrives as the stored JSON string (the feed applies no cast) and is parsed back to an object before it is sent, because the column is `array`-cast and a string would be stored double-encoded. A client created at the counter with a phone and a street can buy on terms in the same sale. The edit form still cannot change an address. | **Closed** |
| W5 | A quote cannot carry a typed client name. | `B §2.3` | New, found closing W2. The web applies one to a quote exactly as it does to a sale (`TenantQuoteService.php:535`, `DocumentClient::apply`), and `/sync/quotes` merges `meta` the same way the invoice push does (`AppSyncService.php:1776`), so the field would be stored. The till sends neither, so a counter sale quoted first loses the customer's name and prints the anchor account instead. Nothing is refused and no money is wrong, which is why it was left out of Phase 5: the quote payload is the one place it belongs, and nothing in this phase touched it. | Divergence |
| W4 | `approval_statuses` from the client push was discarded. | `E §3.6` trap, `B §8.3` | Fixed: the status is kept on the client row (`LocalClient.approval_status`), `prepareDocumentClients` holds a document billed to a client that is not `approved` as **'failed'** rather than 'blocked' — the approval changes on the server without anyone touching the terminal, so the sweep has to come back to it — and the checkout refuses the client outright. A pulled row carries `is_active` instead of a status, which answers the same question and also catches a client deactivated on the web. A full pull serves active clients only, so a client awaiting approval is kept out of the stale sweep that would otherwise withdraw the row the held sales point at. | **Closed** |

## 4. Permissions the till must enforce itself

| # | Gap | Contract | Today | Severity |
|---|---|---|---|---|
| A1 | `invoices:create` was never checked. | `E §2`, `§0.2` | Fixed: `permissions.ts` reads it and the checkout refuses before a cart is rung — a seller holding neither this nor `quotes:create` gets the tab replaced by the reason, and one who may still quote gets a standing banner and a dead charge button. | **Closed** |
| A2 | `invoices:add_payment` was not applied to the embedded payment. | `D §4.6` last row, `D §6.2`, decision 7 | Fixed: without the right no tender is offered at all (`availablePaymentMethods` is empty), the sale is stored with no account, and the push omits the `payment` object entirely rather than sending a zero — `ASS:1966-1970` refuses a half-filled one. The receipt prints the `ABONADO 0.00 / SALDO` pair the renderer already carried. | **Closed** |
| A3 | `quotes:create` was never checked. | `E §2` | Fixed: the quote action is disabled and says why, and `handleCreateQuote` refuses. | **Closed** |
| A4 | A custom document type's `documents.<code>:create` is never checked. | `E §2` | Moot until document types are selectable (§6 D1). | Missing capability |
| A5 | A quote's lines are pushed without `manual_discount_type`, so a rule's discount is read as one the seller typed. | `C §2.6`, `E §3.5` | Found closing A3. `/sync/quotes` runs the same `discountAuthorizationErrors` as a sale (`validateDocumentData`), and `manualDiscountAmount` reads a line that carries no `manual_discount_type` key as wholly typed (`ASS:2365-2381`). The quote payload (`useSync.ts`) sends neither that field nor `applied_rules`, although the saved quote row holds both — so every rule-discounted quote from a seller without `invoices:apply_discount` is refused `invalid`. The contract is explicit: **always send `manual_discount_type` and `manual_discount_value`**. | **Refused at sync** |

| A7 | `GET /api/v1/config` was pulled without a store, so every right was read for the wrong one. | `E §2`, `E §3.1` | Fixed while closing P6, and it applies to every right the till reads. Rights are held per store (Spatie's team id is the store id); a `/config` request naming no store resolves the array within the user's **first active** store (`ActsWithinAStore::actWithinDefaultStore`), which is also the store `/auth/login` computes its snapshot for. A cashier selling in their second store was therefore gated by the first store's rights — including the cost floor and the discount threshold, which the push does not check. The pull now names the store (`pullAllData`) and records it as `config_store_id`, and `rightsBelongToStore` holds the typed-price field to that store, withholding it while the recorded store is unknown or stale. | **Closed** |
| A6 | One price field serves both the sale and the quote, gated on the invoice right. | `C §1.5` | Found closing P6. The server reads `quotes:edit_price` for a quote and `invoices:edit_price` for a sale (`TypedPrices::INVOICES/QUOTES`), and the till's cart becomes either document, so a holder of only the invoice right can save a quote carrying a price they may not have typed on it. `/sync/quotes` stores `unit_price` as sent and checks neither right, so nothing refuses it. The cost floor is applied to both (a quote with a typed price under cost is refused at the counter). | Divergence |

Already right, for the record: the discount right itself
(`hasDiscountPermission`, `POS.tsx:158` — deep discount implies the base right,
as the server has it), seller forcing when `can_change_salesman` is false
(`seller.ts:52`), and `cash_management:open_session` /
`close_other_session` (`register.ts`).

## 5. Stock

| # | Gap | Contract | Today | Severity |
|---|---|---|---|---|
| S1 | `reserved_quantity` is never pulled or counted. | `A §6`, `§0.2` #7 | Fixed: both feeds already sent the column (`stock.reserved_quantity` on the catalogue, `reserved_quantity` on product-stores) and neither was kept; it is stored on the product now and `stock.ts` is the only place the arithmetic lives — `quantity − reserved − this terminal's unpushed sales`, summed per product as `TenantInvoiceService` sums it, with services skipped on both sides. A line past the store's own quantity is still **refused**, which is the figure `ASS:2269-2276` checks too. A line short only because another document holds the units is **asked about** at the charge rather than refused: the reservation is as old as the last sync and is released on the server without this terminal hearing, so a terminal that has not synced recently must not start refusing sales it has no reason to refuse. The cart says which kind it has, and one function serves the live figure and the charge's own re-read. Pinned by "is short of the units a proforma is holding, and says a reservation is why", "refuses a line past what the store holds at all, which is the figure the push checks" and "sums the same product across lines, so one pool is not sold twice". | **Closed** |

## 6. Document types, dates, register

| # | Gap | Contract | Today | Severity |
|---|---|---|---|---|
| D1 | No `invoice_type_id`, so every sale is the system invoice type. | `A §3.1.1`, `E §1.2`, `E §3.2` | `config.invoices.types` carries each sellable type with `uses_sequences`, `stock_at_creation`, `account_at_creation` and `defaults`. Nothing in `resources/js` mentions `invoice_type_id`. The push does **not** apply a type's defaults (price list, payment type, credit days) — the device must. | Missing capability |
| D2 | The issue date comes from the terminal clock, not the tenant calendar. | `A §4.3`, `E §1.2` | `localIssueDate()` reads local date parts. `config.accounting.timezone` and `accounting.today` exist for exactly this. A terminal whose clock or zone drifts files sales on the wrong business day. | Divergence |
| D3 | A sale could not be saved without a tender. | `D §7.1`, `D §3.5` | Fixed: the tender guard now applies only to a user who is taking payment. One who is not — no `invoices:add_payment`, or no method with a bound account — completes the sale unpaid, which `/sync/pending-collections` lists for the cashier to collect (`ATillCollectsASaleStillOwedTest::test_the_till_lists_cash_sales_still_owed_and_nothing_settled_or_on_credit` pushes exactly this payload and asserts it is listed). The screen says the sale will be recorded unpaid before the button is pressed. | **Closed** |
| D4 | `payment.amount` was sent explicitly. | `D §6.1` | Fixed: the field is gone, so the server pays the total it settled (`ASS:1545`). The payload now has one home, `invoice_push.ts`, where the omission is pinned by a test instead of waiting to be re-added as an oversight. | **Closed** |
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
