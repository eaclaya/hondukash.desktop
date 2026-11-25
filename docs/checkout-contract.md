<!--
Vendored reference. Source of truth: the `hondukash` web repo,
`docs/checkout-contract.md` (branch `fix/checkout-parity` on top of main
`9bc836de`, 2026-11-23). Copied here on 2026-11-24 so this repo can be read,
reviewed and tested without the web checkout alongside it.

Precedence, unchanged from the original: the web code wins over this document.
This copy wins over nothing — when it disagrees with the web repo's copy, the
web repo's copy is right and this one is stale. Re-copy it rather than editing
it here; desktop-side findings belong in checkout-contract-gaps.md.
-->

# Checkout Contract — how the web app sells, for the desktop and mobile apps

**Audience:** engineers and LLM agents building the Hondukash desktop and mobile apps, who must
reproduce what the web app does when it writes a sales invoice: client, salesman, lines, prices,
discounts, tax, totals, payment, cash register, credit terms, fiscal numbering and stock.

**Verified against:** `hondukash` web repo, branch `fix/checkout-parity` on top of `main` `9bc836de`
(2026-11-23). The branch makes the device push follow the web's rules; once it merges, `main` is the
reference. Every rule cites the file and line, Form Request or test that enforces it. Line numbers
drift as the code changes: when one is off, search for the named method.

**Change log**
- **2026-11-23, parity fixes built.** The bugs this document found and the eight decisions on its
  open questions are built on `fix/checkout-parity` (§0.3, §0.4). The push now re-taxes lines, runs
  the credit rules, numbers and files a sale under its own type, places it on the type's first
  document step, and needs `invoices:add_payment` for an embedded payment. `GET /config` and
  `/sync/clients` carry the data an offline check needs (Part E §3).
- **2026-11-23, decisions.** The eight open questions were answered (§0.4).
- **2026-11-23, rebased on `main`.** The flow engine is replaced by document steps (#127, #128).
  The salesman is always a user (#126). Limited sellers see the invoices and quotes they work on.
- **2026-11-19, first written** against `feat/document-flow-graph` at `1d68f314`.

**Precedence:** the web code wins over this document, and this document wins over older notes
(`desktop-web-parity-test-plan.html`, `app-cash-session-flow-proposal.md`, `credit-down-payment-and-approval.md`
where they disagree; Part E §4 lists what is stale). **UNVERIFIED** marks a statement nobody could
confirm in code or a test: do not build on it without checking.

---

## How to read this document

| Part | Covers | Read it when you build |
|---|---|---|
| **0 (this page)** | The two server paths, who enforces which rule, open items | First, always |
| **A. Core flow** | Validation, order of operations, fiscal numbering (CAI), stock, document steps, edit/delete | The sale screen and the save step |
| **B. Clients and salesman** | Client fields, walk-in client, seller portfolio, salesman defaulting, credit limit, client quick-create | The client picker and the salesman picker |
| **C. Pricing and tax** | Unit price resolution, price lists, pricing rules, manual discounts, cost floor, tax, rounding, totals, worked examples | The line editor and the totals panel |
| **D. Payments** | Payment terms vs tenders, change, store credit, cash register duty, financed credits, collecting later | The payment screen and register open/close |
| **E. Configuration and sync API** | Every setting, feature flag and permission; `/api/v1` auth, `GET /config`, pulls, pushes, error codes | Sync, offline cache, settings gating |

Section numbers (`§3.2`) refer to the part they appear in. Cross-references to another part read
like **[→ Pricing]**, **[-> Clients]** or "the payments section"; map them with the table above.

Abbreviations used across parts:

| Short | File |
|---|---|
| `TIS` | `app/Modules/Invoices/Services/TenantInvoiceService.php` |
| `ISR` | `app/Modules/Invoices/Http/Requests/InvoiceStoreRequest.php` |
| `SEQ` | `app/Modules/InvoiceSequences/Services/TenantInvoiceSequenceService.php` |
| `ASS` / `SYNC` | `app/Services/AppSyncService.php` |
| `ASC` | `app/Http/Controllers/Api/AppSyncController.php` |

---

# Part 0 — Read this first

### 0.1 There are two checkouts

The web and the apps do **not** share a server code path.

| | Web | App |
|---|---|---|
| Endpoint | `POST /invoices` (then `POST /invoices/{id}/payments`) | `POST /api/v1/sync/invoices` (payment embedded) |
| Code | `InvoiceStoreRequest` → `TenantInvoiceService::create()` | `AppSyncService::pushInvoices()` → `createInvoice()` |
| Prices and discounts | Server prices every line (`POST /invoices/preview`), re-derives the price on save | **Device's** `unit_price` and `discount_amount` stored as sent (discount clamped to the line, 4 decimals) |
| Tax | From the product's tax rate | From the product's tax rate; device tax fields are ignored (`ProductLineTax`) |
| Credit rules | ISR + `TIS`; permission gaps are silently corrected (credit → cash, days → default term) | Run at push against current balances; any failure refuses the sale as `rejected` |
| Document type | Chosen in the form; numbered and stepped by it | `invoice_type_id` (default: system invoice type); numbered and stepped by it |
| Replays | n/a | Idempotent on `client_uuid` → `sync_key` |
| Cash register | Refuses without the right open register | Never refuses; places or flags the cash (`RegisterClaim`) |

The rule of thumb (decision 2, §0.4): **rules about the price are the device's job while it sells;
rules about credit are the server's job at push**, because a client's balance moves between syncs.
The server is authoritative either way: whatever the device decided, a push the server refuses is
not a sale.

### 0.2 Who enforces what

**The app must check these itself.** The push does not, and the web does.

| # | Rule | Web enforcement | Part |
|---|---|---|---|
| 1 | Unit price must be what the pricing engine gives unless the user holds `invoices:edit_price`; with it, the app lets them type the price | `TIS` price reconciliation, `TypedPrices` | C §1.5 |
| 2 | Pricing rules, price lists, manual-discount rules computed exactly as `preview()` | `TIS::preview()` | C §1–2, §6 |
| 3 | No sale below cost without `invoices:sell_below_cost`. Stored costs include recoverable tax (`GET /config` → `accounting.recoverable_purchase_tax`): divide by `1 + rate/100` first | `TIS` / ISR cost floor | C §3 |
| 4 | Salesman forced to self without `invoices:change_salesman` | web form only (not on the server either) | B §5 |
| 5 | Seller portfolio / `salesman_restrict_invoicing`; price-list visibility | `ClientAssignable` | B §3–4 |
| 6 | Own register open for on-duty users; an open register for cash | `RegisterDuty` | D §4 |
| 7 | No overselling under lock: available = `quantity − reserved_quantity`, summed per product. The push only checks `quantity` per line, unlocked | `TIS` / `DocumentStockService` | A §6 |
| 8 | Merge lines of the same product (first line's price wins) | `TIS::create()` | A §4 |
| 9 | Custom fields and invoice attributes | ISR | A §8 |
| 10 | Apply the type's defaults (price list, payment type, credit days) when the seller picks a type: the push does not fill them in | ISR `mergeTypeDefaults` | A §3, E §3 |

**The push enforces these** (refusal codes in Part E §3; nothing is written on a refusal):

| Rule | Code | Test |
|---|---|---|
| `invoices:create`, and `documents.<code>:create` for a custom type | `rejected` | `TheDeviceGetsWhatItNeedsToSellOfflineTest` |
| Embedded payment needs `invoices:add_payment`, and both `method` and `account_id` | `rejected` / `invalid` | `APushedSaleFollowsTheWebsRulesTest`, `APushedSaleIsWrittenOnceWithItsPaymentTest` |
| Credit: `invoices:set_payment_type`; a term the company offers; the default term without `invoices:set_credit_days`; `credit_allowed` when `credit_requires_authorization`; client phone and address; no typed name; the credit limit (`null` or `0` = unlimited) | `rejected` | `APushedSaleFollowsTheWebsRulesTest` |
| Typed discount needs `invoices:apply_discount`; the whole line discount within `discount_approval_threshold` unless `invoices:apply_deep_discount` | `invalid` | `APushedDiscountNeedsThePermissionToGrantItTest` |
| The type exists and is a sale (`affects_account`) | `invalid` | `APushedSaleIsFiledUnderItsTypeTest` |
| A payment only on a step that allows payment | `rejected` | `APushedSaleIsFiledUnderItsTypeTest` |
| Stock per line, when the type takes stock at creation | `invalid` | `WhatAPushedSaleRemembersTest` |
| Tax, line and document totals recomputed | n/a | `APushedSaleFollowsTheWebsRulesTest`, `QuoteSyncTest` |

An app should still run the credit checks before it sells, so the cashier learns at the counter
rather than at sync. `/sync/clients` and `GET /config` now carry what that needs: `credit_limit`,
`credit_allowed`, `parent_id`, phone, address, balance; the credit terms, the tenant's timezone and
business date, and the sale types the user may create (Part E §3).

### 0.3 Bugs found while writing this, now fixed

Each has a test that fails on the old code. Apps must not copy the old behaviour.

| # | Was | Now |
|---|---|---|
| 1 | `credit_limit = 0` blocked every credit sale on the web | `null`, 0 or negative is unlimited (`Client::hasCreditLimit()`); receivables shows "Sin límite" |
| 2 | A pushed cash sale lowered the client's other debt; a down payment could be lost to the clamp at 0 | The sale reaches the client's balance before the embedded payment, for every pushed sale |
| 3 | The cost floor on save compared a net price with a gross cost | Net with net (`CostingPolicy::costBasisFromRate`) |
| 4 | The web offered "take payment" on `payments:create` / `invoices:pay`, the route enforced `invoices:add_payment` | Both read `invoices:add_payment` |
| 5 | The CAI limit date was read on the UTC calendar, refusing from 18:00 Tegucigalpa time on the limit date | Read on the tenant's calendar; the limit date itself still issues, which is SAR's rule (confirmed by the owner) |
| 6 | A pushed payment without `method` or `account_id` was dropped, the sale stored unpaid | The sale is refused as `invalid` |
| 7 | A non-fiscal custom type pushed from a device spent a CAI number | The push numbers by the sale's own type |
| 8 | Pushed invoices were never placed on a document step | Placed on the type's first step, with the web's stock and account deferral |

### 0.4 Decisions (taken 2026-11-23)

| # | Question | Decision | State |
|---|---|---|---|
| 1 | Tax on pushed sales | **The server recomputes tax** from the product's tax rate. Device tax is not stored. | Built |
| 2 | Who enforces business rules on push | **Split by rule.** Price rules on the device; credit rules on the server at push, refused as `rejected`. | Built |
| 3 | Discount without `invoices:apply_discount` | **Leave as is for now.** The web zeroes the discount and saves; the push refuses the sale. Apps hide discount controls without the permission. The intent is that tenant discount settings decide, with no per-user permission; that may come later. | Unchanged |
| 4 | What counts toward `discount_approval_threshold` | **The whole line discount**, pricing rules included. | Built |
| 5 | `app_invoices_enabled` / `app_quotes_enabled` | **Removed.** Selling from an app is `invoices:create` / `quotes:create` plus the type's own create permission. | Built |
| 6 | Percentage manual discount rounding | **4 decimals**, like rules and fixed discounts. | Built; `DesktopParityFixtureTest` scenarios `GT*` |
| 7 | Payment embedded in a pushed sale | **Requires `invoices:add_payment`.** Without it the app hides the payment step and pushes the sale unpaid. | Built |
| 8 | Client created by a portfolio-limited seller | **The creator becomes its salesman**, on the web and from a device. Other users' creations stay unassigned. | Built (`ClientPortfolio::claimForCreator`) |

### 0.5 Still open

1. **A pushed line with no product is taxed 0** and accepted. The web refuses product-less lines.
2. **The push still trusts the device's unit price and discount.** It does not re-price, reconcile
   price lists, check `invoices:edit_price` or the cost floor (decision 2).

**Known limitation, not planned:** a CAI range whose end is all 9s (`…99999999`) cannot issue its
last number; `SEQ::incrementSequence` refuses with `range_exhausted`. Apps need do nothing about it.

### 0.6 Acceptance test for an app

`tests/Feature/Pricing/DesktopParityFixtureTest.php` writes `parity_scenarios.json`; the desktop repo
replays it in `parity_scenarios.test.ts`. An app's pricing is correct when every scenario matches to
the cent. Extend the fixture rather than writing a second source of expected values.

---


# Part A — Core flow: from blank form to issued invoice


Scope: what happens between "cashier opens a new sale" and "an issued invoice with a number exists". Pricing/tax/discount math, client/salesman/credit-limit rules, payments/cash register, and settings/sync transport are owned by other sections and are only cross-referenced here as **[-> Pricing]**, **[-> Clients]**, **[-> Payments]**, **[-> Config/Sync]**.

Paths are relative to the repo root. `TIS` = `app/Modules/Invoices/Services/TenantInvoiceService.php`. `ISR` = `app/Modules/Invoices/Http/Requests/InvoiceStoreRequest.php`. `SEQ` = `app/Modules/InvoiceSequences/Services/TenantInvoiceSequenceService.php`. `SYNC` = `app/Services/AppSyncService.php`.

---

### 1. Entry points

| Entry point | Route / middleware | Validation | Service path |
|---|---|---|---|
| Web form submit | `POST /invoices` (`routes/tenant.php:950-953`), middleware `register` + `permission:invoices:create` | `ISR` | `InvoiceController::store` -> `TIS::create` |
| Web JSON | `POST /api/invoices` (`routes/tenant.php:390`), inside `auth:web,sanctum` group, **no** `permission:` and **no** `register` middleware | `ISR` | same controller/service. Permission is still enforced by `DocumentTypeGate::authorize(..., 'create')` in the controller (`InvoiceController.php:172`), and the register duty is still enforced inside the service (`TIS::ensureCashSessionIfRequired`, see 4). Send `return_json=1` to get `{ "invoice_id": "<uuid>" }` instead of a redirect (`InvoiceController.php:189-193`). |
| Device push | `POST /api/v1/sync/invoices` (`routes/api.php:131`) | permission gates in `SYNC::pushInvoices` (`SYNC:1091-1115`), then hand-written checks in `SYNC::validateInvoiceData` / `validateDocumentData` (`SYNC:1946`, `SYNC:2234`), then credit rules inside the transaction (`SYNC::assertPushedCreditIsAllowed`, `SYNC:1578`) | `SYNC::pushInvoices` -> `SYNC::createInvoice` (`SYNC:1063`, `SYNC:1362`). **Does not call `TIS::create`.** See section 9 for every behavioural difference. |
| Conversion (quote/proforma/invoice -> invoice) | `POST /quotes/{quote}/convert` (`routes/tenant.php:838-840`), `POST /invoices/{invoice}/convert` (`routes/tenant.php:957-959`) (both `register`, no permission middleware) | inline `Validator` in the controller; **`ISR` is not run** | `TenantQuoteService::convertToInvoice` / `TIS::convert` -> `TIS::create` |

Important for a client app: a sanctum-authenticated app can use `POST /api/invoices` and get exactly the web behaviour, **but** the store comes from `User::currentStoreId()` (`app/Models/User.php:202-211`), which reads `resolvedStore` or the session `store_id`. A token request without a resolved store has no store, so `TIS::create` would receive `store_id = null`. **UNVERIFIED** whether any middleware sets `resolvedStore` for sanctum requests on `/api/invoices`.

### 2. The web create page (what the form loads and sends)

`InvoiceController::create` (`InvoiceController.php:132-166`) authorizes `create` on the type (`DocumentTypeGate::authorize`, system invoice type when none is given) and passes to `resources/js/pages/invoices/create.tsx`:

| Prop | Meaning for an app |
|---|---|
| `registerDuty` | whether the user must have an open register [-> Payments] |
| `activeSequence` | the store's active fiscal sequence `{id, identifier (CAI), start_sequence, end_sequence, current_sequence, limit_date}` or null (`InvoiceController.php:581-603`). `current_sequence` is the **next number to be issued** (see 5.3). Display only; the server allocates. |
| `currentDate` | tenant's business date (`TenantTime::today()`) |
| `defaultClient` | the walk-in/anchor client (`DocumentClient::anchorClient()`) [-> Clients] |
| `salesmanConfig`, `discountSettings`, `priceListConfig`, `creditSettings`, `dueDayOptions` | [-> Clients], [-> Pricing], [-> Config] |
| `selectableInvoiceTypes` | every active custom type with `affects_account`, `affects_stock`, `validity_days`, `defaults` |

Front-end behaviour:
- The type selector decides the module: a type with `affects_account === false` (or the plain quote) is posted to `/quotes`, everything else to `/invoices` (`create.tsx:126-129`, `create.tsx:191-210`).
- When the type affects stock, out-of-stock products are disabled in the product typeahead (`requireAvailableStock`, `resources/js/components/invoices/product-typeahead.tsx:405`, `:841`). The server re-checks under lock regardless (section 6).
- Payload is built by `formatInvoicePayload` (`resources/js/pages/invoices/utils.ts:535-607`). It sends some keys that `ISR` then **drops** (see 3.3).
- Default form: `status: 'sent'`, `payment_type: 'cash'`, `due_in_days: 0` (`defaultInvoiceForm`, `utils.ts:489-514`).

### 3. Validation (`InvoiceStoreRequest`)

#### 3.1 Order of processing

1. `authorize()` returns `true` (`ISR:29-32`). Authorization is the route middleware plus `DocumentTypeGate` in the controller.
2. `prepareForValidation()` (`ISR:75-99`):
   1. `mergeTypeDefaults()` (POST only): fills `price_list_id`, `payment_type`, `due_in_days` from the selected type's defaults **only for keys absent from the request**. A key present as `null` counts as the caller's answer (`ISR:63-73`, `TypeDefaults::fill`).
   2. `payment_type` is lower-cased; anything other than `cash`/`credit` becomes `cash` (`ISR:278-285`).
   3. `due_in_days` is forced to `0` for cash; for credit it is sanitized through `CreditSettings::sanitize` (default 30) (`ISR:80-82`, `ISR:273-276`).
   4. `CreditTermsPolicy::apply` (`app/Support/Invoices/CreditTermsPolicy.php:24-41`, called at `ISR:83`): without `invoices:set_payment_type` the payment type is forced to `cash`; on credit, without `invoices:set_credit_days` the days are forced to the company default term. Silent override, not an error. Test: `tests/Feature/Invoices/PaymentTermsNeedTheirPermissionTest.php`. (The device push refuses instead of overriding; see section 9.)
   5. `status` defaults to `sent`; `notes`, `client_name`, `client_tax_id`, `tags` (trimmed, deduped, blanks removed), `meta` (non-array -> `[]`) sanitized; `salesman_type` defaults to `SalesmanResolver::defaultType()`.
   6. `items` are rebuilt by `sanitizeItems` (`ISR:181-213`): **without `invoices:apply_discount` every line's `discount_amount`, `manual_discount_type`, `manual_discount_value` are zeroed silently** (`ISR:187-200`).
3. `rules()` (`ISR:101-161`), then `withValidator` after-hooks (`ISR:34-44`).

#### 3.2 Rules table

| Field | Rule | What a client app must do |
|---|---|---|
| `client_id` | required uuid, exists in `clients` with `is_active = true` and not soft-deleted, `ClientAssignable` | Always send a real client id; for walk-ins send the anchor client and optionally `client_name`. [-> Clients] |
| `invoice_type_id` | nullable uuid, exists in `invoice_types` | Null = system invoice type. A non-financial type is refused later in the service (`validation.invoice_type_not_financial`, `TIS:619-623`). |
| `status` | required, in `draft,sent,partial,paid,overdue,cancelled` | **Ignored by the service**: every new invoice is stored `sent` (`TIS:821`). Do not offer a "save as draft" checkout. |
| `payment_type` | required, `cash` or `credit` | Subject to the silent override in 3.1.4. |
| `due_in_days` | required int, in `CreditSettings::acceptedDays(null)`, and not 0 when credit | Send 0 for cash. [-> Clients/credit] |
| `client_name` | nullable string max 255 | Typed walk-in name stored in `meta`; **forbids credit** (`validation.typed_client_cannot_use_credit` on `payment_type`, `ISR:441-451`). |
| `client_tax_id` | nullable string max 20 | Typed RTN, stored with `client_name` in meta. Note: fiscal sequence choice uses the **client record's** `tax_id`, not this field (`TIS:633-638`). |
| `notes`, `notes.*.id`, `notes.*.body` | array; body required max 5000 | |
| `tags`, `tags.*` | array of strings max 100 | |
| `meta` | nullable array | Holds `custom_fields`, validated by `CustomFieldsHelper::validate` against the document type (`ISR:41`). |
| `attributes` | nullable array | Invoice attributes; see section 8. |
| `salesman_type` / `salesman_id` | `user` or `employee`; uuid that must resolve via `SalesmanResolver::exists` | [-> Clients] |
| `price_list_id` | nullable uuid, `PriceListSelection(allowNone: false)` | [-> Pricing] |
| `items` | required array, min 1 | |
| `items.*.product_id` | required uuid, exists in `products` | Every line must be a product; there are no free-text lines. |
| `items.*.quantity` | required numeric min 0.01 | Fractional quantities are allowed. |
| `items.*.unit_price` | required numeric min 0 | Re-derived server-side unless `price_overridden` (section 4). |
| `items.*.discount_amount`, `manual_discount_type` (`none,percentage,fixed`), `manual_discount_value` | numeric min 0 | Zeroed without `invoices:apply_discount`. |
| `items.*.price_overridden` | boolean | A typed price; needs edit-price permission (`TypedPrices::validate`, `ISR:38`). [-> Pricing] |
| `items.*.tax_amount` | numeric min 0 | Accepted but **not used**; tax is recomputed (section 4). |
| `items.*.applied_rules.*` | rule snapshot fields | Stored as JSON on the line. [-> Pricing] |
| `items.*.price_list_id` | `PriceListSelection` (allows `__none__`) | [-> Pricing] |
| `items.*.sku`, `items.*.description` | nullable string 100 / 255 | Fall back to the product's own when blank (`TIS::resolveItemSku`, `resolveItemDescription`). |

After-hooks (all add field errors, HTTP 422 / Inertia errors):
- `validateDiscountsRespectCost` (`ISR:305-407`): skipped entirely when the user holds both `invoices:apply_deep_discount` and the cost-floor waiver (`LineCostFloor::mayWaive`, permission `invoices:sell_below_cost`). Otherwise per line: discount percent above `module_settings.invoices.discount_approval_threshold` -> `items.N.discount_amount: validation.discount_exceeds_threshold` (unless deep discount); effective net unit price below the store's net unit cost -> `validation.discount_below_cost` (unless waiver). Runs even with zero discount (a typed price below cost). [-> Pricing]
- `TypedPrices::validate` (`ISR:38`) -> `items.N.unit_price: validation.price_edit_not_permitted`. [-> Pricing]
- `validateClientContactInfoForCredit` (`ISR:408-435`): credit requires client `phone` and an address with `street` or `city`, else `client_id: validation.client_contact_required_for_credit`. The missing fields come from `CreditSettings::missingContactFields($client)`, the same helper the device push uses. [-> Clients]
- `validateTypedClientIsNotOnCredit` (`ISR:441-451`).
- `CustomFieldsHelper::validate` and `TenantInvoiceAttributeService::validateInto` (`ISR:41-42`).

#### 3.3 Keys the web form sends that never reach the service

`sanitizeItems` (`ISR:181-213`) rebuilds each line from a fixed list of keys, and `$request->validated()` (`InvoiceController.php:170`) keeps only keys that have rules. Therefore on the web path these are **dropped**:
- `items.*.id` (no rule), and `items.*.tax_rate_id`, `items.*.tax_rate_type`, `items.*.tax_rate_value`, `items.*.tax_rate_compound` (sent by `utils.ts:582-588`, not copied by `sanitizeItems`). Consequence: tax always comes from the product's own `taxRate` (section 4).
- `store_id`, `user_id`, `numbering_source`, `issue_date`, `due_date`. Consequence: on the web create the store is always the session store, the issue date is always today, and the number source is always automatic. `attachment_batch_id` is read separately from the raw request (`InvoiceController.php:176-181`).

### 4. `TIS::create` order of operations

Everything below runs inside **one** `DB::transaction` (`TIS:556`). Any exception rolls back the stock deduction, the sequence increment and the invoice together.

1. Resolve `store_id` = payload `store_id` ?? `auth()->user()->currentStoreId()` (`TIS:563`); `user_id` = payload ?? `auth()->id()` (`TIS:569`).
2. Normalise `payment_type` again (anything else -> `cash`) (`TIS:573-576`).
3. `issue_date` = tenant's today (`TenantTime::now()->startOfDay()`, `TIS:580`), never the device's or UTC date. Test: `tests/Feature/Invoices/InvoiceIsDatedByTheBusinessDayTest.php::test_a_sale_rung_up_in_the_evening_is_dated_that_evening`. `due_date` = issue date + `due_in_days` (0 for cash) (`TIS:581-584`).
4. Register duty (`TIS:585` -> `TIS::ensureCashSessionIfRequired`, `TIS:2929-2947`): `RegisterDuty::assertOperatorHasOpenRegister($storeId)` always; and for cash, if `module_settings.invoices.require_open_register` is true, `RegisterDuty::assertCashHasARegister($storeId)`. [-> Payments]
5. **Consolidate lines** (`TIS::consolidateLineItems`, `TIS:2761-2801`, called at `TIS:588`): lines with the same `product_id` are merged into the first one: quantities, `discount_amount`, `tax_amount` and `applied_rules` are summed/concatenated, but **the first line's `unit_price`, `price_list_id` and `price_overridden` win**. An app must not rely on two lines of the same product surviving; one invoice item per product is stored.
6. Refuse empty items (`items: At least one item is required.`) and any line without a product (`items: Each invoice item must reference a product.`) (`TIS:590-600`), and an empty `client_id` (`TIS:602-607`).
7. Lock the client row (`Client::query()->lockForUpdate()->findOrFail`, `TIS:609-611`).
8. Resolve the type (`invoice_type_id` or `InvoiceType::systemDefault()`, code `invoice`); refuse a type with `affects_account = false` (`TIS:613-623`).
9. Decide stock and account timing (`TIS:627-630`):
   - `affectsStock = type.affects_stock && !DocumentStockService::defersToStep(type)`: the type's steps include one with `deducts_stock` (a step that only reserves no longer defers).
   - `accountDeferred = InvoiceAccountPosting::defersToStep(type)`: the type is financial and one of its steps has `allows_payment`. See section 7.
10. **Allocate the document number** (`SEQ::generateInvoiceNumber`, `TIS:632-638`), passing whether the locked client has a `tax_id`, `numbering_source` and the type. See section 5. The sequence row stays locked until commit, so concurrent checkouts in the same store serialize here.
11. If `affectsStock`: lock and validate stock (`TIS::lockAndValidateStock`, `TIS:641`, section 6).
12. Per line (`TIS:660-759`):
    - Resolve effective price list (line -> document -> client) and, unless `price_overridden`, **replace `unit_price` with the price-list price** (`reconcileUnitPriceWithPriceList`, `TIS:674`). [-> Pricing]
    - `lineNet = max(qty * unit_price - discount, 0)`; tax from `resolveItemTax` (`TIS:684`, `TIS:2088-2140`). Because the web request drops `tax_rate_*`, tax comes from the product's `taxRate` through `App\Support\Pricing\ProductLineTax::amount` (the same helper the quote save and the device push use); a product without one is taxed 0. [-> Pricing]
    - `cost_price` = the store's `product_store.cost` from the locked row, else `products.base_cost` (`TIS:695-699`).
    - Service-side cost floor (`TIS::validateDiscountAboveCost`, called at `TIS:703`, defined `TIS:2496-2522`): unless `LineCostFloor::mayWaive`, the effective net unit price is compared with the **net** cost, `CostingPolicy::costBasisFromRate(cost_price, LineCostFloor::taxRatePercent([], product))` (stored costs include recoverable purchase tax, which is divided out for a percentage rate). Below that net cost minus 0.01 throws `items: The discount on "<name>" would drop the price below cost (<net cost>).` or `The price for "<name>" is below cost (<net cost>).` This runs also for conversions, which skip `ISR`. Tests: `tests/Feature/Pricing/LineCostFloorBasisTest.php`.
    - Snapshot `tax_rate`, `tax_label` (`ISV <rate>%`), `base_unit_price`, `meta` historic data (`TIS:705-715`).
13. Totals: `subtotal`, `tax_amount`, `total = subtotal + tax` (all rounded to cents via `Money::cents`) (`TIS:761-763`).
14. Credit check (only `payment_type = credit` and not `accountDeferred`): `CreditSettings::assertClientMayBuyOnCredit($client)` then `total - availableCredit > 0.01` -> `payment_type: validation.credit_limit_exceeded` (`TIS:765-777`). A billing client whose `credit_limit` is null, 0 or negative has no limit: `Client::hasCreditLimit()` is false and `availableCredit()` returns null, so the limit check is skipped. Tests: `tests/Feature/Invoices/InvoiceClientAndConcurrencyTest.php` (zero limit). [-> Clients]
15. Dispatch `InvoiceStockDeducting` (activity snapshot) and **apply stock changes in one batch UPDATE** before the invoice exists (`TIS:780-786`; `applyBatchStockChanges`, `TIS:1626-1691`), with a second negative-quantity guard.
16. `discount_amount` = sum of per-line discounts, each clamped to its line gross (`TIS:795-799`).
17. `meta.sales_channel` defaults to `web` (`TIS:804`); typed client and notes merged into meta (`TIS:807-810`).
18. `Invoice::create` (`TIS:813-839`): `status = sent`, `stock_moved_at = now()` when `affectsStock`, `balance = total` (or 0 with `account_pending = true` when deferred), `currency_code = base currency`, `exchange_rate = 1`, `total_cost`.
19. `linkSequence` (an `invoice_links` row with `identifier` and `generated_at`), `setSalesman`, invoice attributes `syncFromPayload(creating: true)`, `has_list_price` meta flag, batch insert of `invoice_items` (`TIS:841-871`).
20. `DocumentStepService::placeAtStart($invoice)` (`TIS:876`) puts the invoice on its type's first step that is not `cancelled`/`exception`, assigns that step's default assignees and settles its stock/account effects (`app/Services/DocumentSteps/DocumentStepService.php:69`). A type with no steps leaves `step_id` null (spec 7b).
21. If not deferred: `InvoiceFinalized` event (journal, cardex rows with `stock_balances`) (`TIS:878-880`).
22. Pending-review notification inside a savepoint; failure is logged and never undoes the sale (`TIS:887-893`).
23. If not deferred: `ProcessInvoicePostCreation` queued **after commit** with `shouldUpdateClientBalance: true` (client balance increase) (`TIS:899-905`).

Controller after the service (`InvoiceController.php:176-203`): links pending attachments, then redirects to `invoices.show`; when cash and the user has `invoices:add_payment` (`PendingActionResolver::COLLECT_PERMISSION`), with `?open_payment=1` and flash `messages.invoices.created_with_cash_note`. `payments:create` and the old `invoices:pay` no longer open it. The invoice's `payment` action (`Invoice::getAvailableActionsAttribute`, `Invoice.php:562-567`) uses the same permission. Test: `tests/Feature/Invoices/TakingAPaymentNeedsAddPaymentTest.php`. **The payment is a separate request** (`POST /invoices/{invoice}/payments`); on the web the sale and its payment are not atomic. [-> Payments]

### 5. Fiscal numbering (SAR Honduras)

#### 5.1 Model
`invoice_sequences`: `store_id`, `identifier` (the CAI), `start_sequence`, `end_sequence`, `current_sequence`, `limit_date` (the authorisation's deadline), `vat_clients_only`, `is_active`, `activated_at` (`docs: claudedocs/system-specs.md` section 8). Values contain only digits and hyphens; start and end share length and hyphen layout (`SEQ::assertValidSequencePattern`, `SEQ:410-436`). Ranges under the same CAI cannot overlap (`SEQ::assertRangeDoesNotOverlap`, `SEQ:389-408`). **One active sequence per store**: activating one deactivates the others in that store (`SEQ::activate`, `SEQ:103-134`). Requires tenant feature `InvoiceSequence` (`app/Enums/TenantFeature.php:14`).

#### 5.2 Decision table: which number a new invoice gets (`SEQ::generateInvoiceNumber`, `SEQ:177-261`)

Evaluated top to bottom; first match wins.

| # | Condition | Result |
|---|---|---|
| 1 | type `uses_sequences = false` | fallback number (5.4) |
| 2 | `numbering_source = 'default'` | fallback number |
| 3 | tenant lacks feature `InvoiceSequence` | fallback number |
| 4 | no active sequence for the store **and** `numbering_source = 'sequence'` | error `invoice: messages.invoice_sequences.no_active_sequence` |
| 5 | no active sequence for the store | fallback number |
| 6 | active sequence has `vat_clients_only` and the client record has no `tax_id` | fallback number (tests: `tests/Feature/Sync/InvoiceSequenceSyncTest.php::test_a_client_without_a_tax_id_gets_no_sequence_from_a_vat_only_range`, `::test_a_vat_client_still_gets_the_sequence_from_a_vat_only_range`) |
| 7 | `limit_date` set and the tenant's today (`TenantTime::today()`) is **after** `limit_date` (`SEQ:235`) | error `invoice: messages.invoice_sequences.limit_date_reached`. The limit date itself still issues, on the tenant's calendar. Tests: `tests/Feature/ACaiRangeIssuesThroughItsLimitDateTest.php` (`test_the_range_still_issues_on_its_limit_date`, `test_an_evening_sale_on_the_limit_date_is_not_refused_by_utc_being_a_day_ahead`, `test_the_range_is_refused_the_day_after_its_limit_date`) |
| 8 | next number > `end_sequence` | error `invoice: messages.invoice_sequences.max_value_reached` |
| 9 | otherwise | issue `current_sequence ?? start_sequence`, store the incremented value in `current_sequence`; increment that overflows the width throws `sequence: messages.invoice_sequences.range_exhausted` (`SEQ::incrementSequence`, `SEQ:486-498`) |

`numbering_source` is not settable on the web create (stripped by `ISR`); it is only passed by invoice -> invoice conversion (`InvoiceController::convert` accepts `default|sequence`, `InvoiceController.php:400-406`; `TIS:1294`). Quote -> invoice conversion does not pass it. The device push passes `null` with the pushed type (`SYNC:1389-1394`), so it follows rules 1-9 for that type.

#### 5.3 When the number is allocated
- Inside the creation transaction, **after** client/type checks and **before** stock validation, pricing, cost-floor and credit checks (`TIS:632-638`). A later refusal rolls back the increment (nested transaction = savepoint), so a refused sale consumes no correlative. The gapless guarantee depends on that single transaction. The push also numbers before its credit rules (`SYNC:1389-1404`) inside the per-sale `DB::transaction` (`SYNC:1125`), so a refused pushed sale consumes no number either.
- `current_sequence` semantics: it is the **next number to issue**, not the last issued (`SEQ:241-257`). Apps displaying "next invoice number" should show `current_sequence ?? start_sequence`.
- Number edits from settings may only move forward and must match width/hyphen layout (`SEQ:438-484`; tests in `tests/Feature/InvoiceSequenceEditTest.php`).

#### 5.4 Fallback (non-fiscal) numbers
- Prefix `FA` (the system invoice type): tenant-wide counter `numbering_settings.next_invoice_number` formatted with `invoice_numbering_pattern`, row-locked (`AccountingConfiguration::getNextInvoiceNumber`, `app/Models/Tenant/AccountingConfiguration.php:931-948`; chosen in `SEQ::generateFallbackInvoiceNumber`, `SEQ:565-576`). Not per store.
- Custom types: `<PREFIX>-<tenant year>-<7-digit seq>` per store, advisory-locked on Postgres (`Invoice::generateInvoiceNumber`, `app/Models/Tenant/Invoice.php:777-786`; `app/Support/Numbering/DocumentNumber.php:29-45`).
- `invoices.invoice_number` has a plain index, **no unique constraint** (`database/migrations/tenant/2025_10_25_114620_create_invoices_table.php:43`).

#### 5.5 What blocks issuing (summary)
Expired CAI (rule 7: the day after `limit_date`), exhausted range (rules 8-9), explicit `numbering_source=sequence` with no active sequence (rule 4). Nothing else in numbering blocks; a missing sequence silently falls back to a non-fiscal number.

### 6. Stock at checkout

Decision table per line (web path, `TIS::lockAndValidateStock`, `TIS:1471-1557`):

| Type `affects_stock` | A step of the type has `deducts_stock` | Product `is_service` | Behaviour |
|---|---|---|---|
| false | - | - | no check, no deduction, `stock_moved_at` null |
| true | yes | - | no deduction at creation; the step that deducts takes the stock when the invoice reaches it (spec 7b) |
| true | no | true | no check, no deduction |
| true | no | false | lock `product_store` rows for (store, product) in sorted product-id order; required = **sum of quantities per product**; available = `quantity - reserved_quantity`; no row = available 0 |

- Shortage -> `ValidationException` with `inventory: [validation.inventory.insufficient_with_numbers ...]` plus `items.N.product_id: validation.inventory.insufficient_available` for each offending line (`TIS:1527-1554`).
- Negative stock is **never allowed** on the web path; there is no tenant setting to permit it (no `allow_negative`/`negative_stock` setting exists in `app/` or `config/`). Second guard in `applyBatchStockChanges` (`TIS:1643-1675`).
- Deduction happens before the invoice row is inserted, same transaction (`TIS:786`). Invoices never create reservations; reservation (`reserved_quantity`, `document_stock_reservations`) exists only for quote-table documents and document steps with `reserves_stock` (`app/Services/DocumentStockService.php`, spec 7b/7c). Reserved units held by proformas reduce what an invoice may sell.
- Stock is per store: only the invoice's `store_id` row is read or changed.
- Delete returns the stock (`TIS:1379-1428`; tests `tests/Feature/Invoices/InvoiceDeleteTest.php::test_deleting_a_draft_invoice_returns_its_stock`).

### 7. Status and lifecycle relevant to an app

| Status | Set by | Notes |
|---|---|---|
| `draft` | never by creation | constant exists (`Invoice.php:131`); `TIS::create` always writes `sent`. Conversions pass `status: draft` but it is ignored. |
| `sent` | creation | the issued state. Editable/deletable while `can_edit`. |
| `partial`, `paid`, `overdue` | payments/overdue logic | [-> Payments] |
| `cancelled` | invoice -> invoice conversion voids the source (`TIS::voidOnConversion`, `TIS:1257-1279`) | |
| `refunded` | refunds | [-> Payments] |

- `can_edit` (`Invoice::getCanEditAttribute`, `Invoice.php:434-449`): false when the client is deleted, status is not `draft`/`sent`, the invoice has financed credit terms (`has_credit_terms`), or it sits on a closed step (kind `closed`/`cancelled`, or a step with an `outcome`; `StepPosition::isClosed`). Edit also requires `invoices:update` (or `edit_own` on own work) via `DocumentTypeGate::authorizeDocument` (`InvoiceController.php:346`), and the same store as the user's current store (`TIS:928-932`, message `You cannot modify invoices from another store.`). Updates are optimistic-locked on `updated_at` (`TIS::assertNotStale`, `TIS:917`, from `app/Traits/ChecksOptimisticLock.php:11`).
- Delete = **soft delete** (Invoice uses `SoftDeletes`), allowed only when `can_edit`, same store, permission `invoices:delete` (`TIS:1379-1428`). It releases holds, decreases the client balance by the remaining balance, restores stock, and dispatches `InvoiceVoided` (journal reversal). Error text says "Only draft invoices can be deleted." but `sent` invoices pass. The web UI must confirm before deleting (project rule). There is no separate "void/cancel" endpoint for invoices.
- Account pending (types with steps only): when a financial type has a step with `allows_payment`, the invoice is created with `balance = 0`, `account_pending = true`, no `InvoiceFinalized`, no credit-limit check, and no payments until it reaches a paying step (spec 7b; `app/Services/InvoiceAccountPosting.php`, `DocumentStepService::allowsPayment`). The device push now does the same (section 9).

### 8. Invoice attributes

- Invoice attributes (tenant-defined header fields, `app/Modules/InvoiceAttributes`): posted as `attributes: { <code>: value }`. Validation (`TenantInvoiceAttributeService::validateDocumentAttributes`): every visible required attribute must be non-blank (unless the request omits `attributes` entirely and the attribute has a default); select/multi-select values must be among the options; number type must be numeric. Errors are `attributes.<code>`. On create, if `attributes` is absent, defaults are stored (`syncFromPayload(creating: true)`). Test: `tests/Feature/Invoices/InvoiceAttributesWorkLikeProductAttributesTest.php`.
- Custom fields live in `meta.custom_fields`, validated by `CustomFieldsHelper::validate` keyed by document type.

### 9. Web path vs `/api/v1/sync/invoices` (behavioural differences)

The sync path re-implements creation in `SYNC::createInvoice` (`SYNC:1362-1569`). Idempotency, error codes and cash placement are in spec 10c [-> Config/Sync, -> Payments]. Push error codes: `invalid` (fails the hand-written checks; do not retry), `rejected` (a permission gate or a `ValidationException` thrown while writing, such as a credit rule or a numbering error; do not retry), `register_required` and `server` (the only two retryable). Every refusal writes nothing. Differences in the core flow:

| Aspect | Web (`TIS::create`) | Sync (`SYNC::createInvoice`) |
|---|---|---|
| Permission | `invoices:create` or `documents.<code>:create` for the chosen type | `invoices:create` for every sale (`SYNC:1075`, `SYNC:1091-1097`); a custom type (`is_system` false) also needs `DocumentTypePermissions::crud($type, 'create')` = `documents.<code>:create` (`SYNC:1099-1107`). Either missing -> code `rejected`, `errors.permission = messages.app_sync.permission_denied`. There is no separate app on/off switch: `app_invoices_enabled` / `app_invoices_roles` no longer exist. |
| Embedded payment permission | payment is a separate request; `?open_payment=1` only with `invoices:add_payment` | a `payment` without `invoices:add_payment` -> code `rejected`, `errors.payment = messages.app_sync.payment_not_permitted` (`SYNC:1109-1115`). A `payment` missing `method` or `account_id` -> code `invalid`, `errors.payment = messages.app_sync.payment_incomplete` (`SYNC:1966-1970`). |
| Store | session store | `store_id` in body, checked by `verifyStoreAccess` (`app/Http/Controllers/Api/Concerns/ActsWithinAStore.php:16`) |
| Issue/due date | tenant today; due = today + days | device `issue_date`/`due_date`, default the tenant's today (`TenantTime::today()`, `SYNC:1413-1414`; test `APushedSaleFollowsTheWebsRulesTest::test_a_sale_without_an_issue_date_is_dated_by_the_tenants_day`) |
| Type | validated, must be financial | `invoice_type_id` (null/absent = `InvoiceType::systemDefault()`) resolved by `SYNC::pushedInvoiceType` (`SYNC:1622-1633`). A type that does not exist or has `affects_account = false` -> code `invalid`, `errors.invoice_type_id = messages.app_sync.invoice_type_not_found` (`SYNC:1948-1957`). The push does **not** apply the type's defaults; the device applies them (from `GET /config` `invoices.types`) [-> Config/Sync]. |
| Numbering | `generateInvoiceNumber(store, hasTaxId, numbering_source, type)` | `generateInvoiceNumber(store, hasTaxId, null, type)` (`SYNC:1389-1394`): the pushed type's rules, so a `uses_sequences = false` type gets its prefix number and never spends a CAI number; no `numbering_source`. Response includes `invoice_number` and `sequence {identifier, start_sequence, end_sequence, limit_date}`. Test: `tests/Feature/Sync/APushedSaleIsFiledUnderItsTypeTest.php::test_a_non_fiscal_type_is_numbered_by_its_prefix_and_leaves_the_cai_range_alone` |
| Line consolidation | same product merged | not merged; one item per pushed line |
| Lines without a product | refused | accepted; taxed 0 (`SYNC::settleDocumentMoney`) |
| Prices | re-derived from price lists unless overridden; typed-price permission checked | device `unit_price` and `discount_amount` stored as sent (no repricing, no price-list reconciliation, no `TypedPrices`) |
| Tax | recomputed from product tax rate | recomputed from the product's tax rate with `ProductLineTax::amount/percentage/label`, as on the web. Device `tax_amount`, `tax_rate`, `tax_rate_id`, `tax_label` are ignored. Line net = `max(qty * unit_price - discount, 0)` (discount `Money::precise`, clamped to gross); subtotal = cents(net); total = cents(subtotal + tax) (`SYNC::settleDocumentMoney`, `SYNC:2011-2055`). Test: `tests/Feature/Sync/APushedSaleFollowsTheWebsRulesTest.php::test_the_server_taxes_a_line_from_its_product_whatever_the_device_sent` |
| Discount permission | zeroed silently without `invoices:apply_discount`; threshold checked on the whole line discount | code `invalid`, `item_errors.N.discount_amount`: a typed discount (`manual_discount_*`; an old build with no manual fields counts the whole discount as typed) without `invoices:apply_discount` -> `validation.discount_not_permitted`; the **whole** line discount (`discount_amount`, rules included) over the threshold -> `validation.discount_exceeds_threshold`. `invoices:apply_deep_discount` lifts both (`SYNC::discountAuthorizationErrors`, `SYNC:2316-2353`) |
| Cost floor | enforced (`ISR` + `TIS::validateDiscountAboveCost`) | **not enforced** |
| Credit rules | payment type / credit days silently overridden (3.1.4); contact info, typed client, authorization and credit limit enforced | enforced inside the transaction with the client row locked (`SYNC:1376`, `SYNC::assertPushedCreditIsAllowed`, `SYNC:1578-1616`); each refusal is code `rejected`: no `invoices:set_payment_type` -> `payment_type: messages.app_sync.credit_not_permitted`; `client_name` filled -> `payment_type: validation.typed_client_cannot_use_credit`; days from `issue_date` (default today) to `due_date` missing, unparseable, < 1 or not accepted by `CreditSettings::accepts` -> `due_date: messages.app_sync.credit_days_invalid`; days other than `CreditSettings::defaultTerm()` without `invoices:set_credit_days` -> `due_date: messages.app_sync.credit_days_not_permitted`; `CreditSettings::assertClientMayBuyOnCredit` -> `payment_type: validation.credit_not_authorized`; `CreditSettings::missingContactFields` -> `client_id: validation.client_contact_required_for_credit`; `total - availableCredit > 0.01` -> `payment_type: validation.credit_limit_exceeded` (skipped when the account is deferred; null/0/negative limit = unlimited). `payment_type` itself is still stored as sent and not checked to be `cash`/`credit`; credit rules run only for `credit`. Tests: `tests/Feature/Sync/APushedSaleFollowsTheWebsRulesTest.php` |
| Stock check | locked, summed per product, `quantity - reserved_quantity`, missing row = 0 | only when the type takes stock at creation (`SYNC:1949`). Unlocked pre-check per line on `quantity` only, missing `product_store` row passes (`SYNC:2269-2282`); deduction is a bare `decrement` that can go negative (`SYNC:1501-1506`) |
| Type `affects_stock` / step deferral | honoured | honoured: stock taken at creation only when `type.affects_stock && !DocumentStockService::defersToStep(type)` (`SYNC::takesStockAtCreation`, `SYNC:1638-1641`) |
| `stock_moved_at` | set | set when stock is taken at creation (`SYNC:1426`) |
| Document step | `DocumentStepService::placeAtStart` | `DocumentStepService::placeAtStart` (`SYNC:1517`). Pushed quotes are placed too (`SYNC:1833`). An embedded payment on a first step that does not allow payment is refused by the payment gate -> code `rejected`, nothing written [-> Payments]. Test: `APushedSaleIsFiledUnderItsTypeTest::test_a_payment_on_a_step_that_may_not_collect_refuses_the_sale` |
| Account deferral | `account_pending`, balance 0 | same: when `InvoiceAccountPosting::defersToStep(type)`, `balance = 0`, `account_pending = true`, no `InvoiceFinalized`, no client balance job, no credit-limit check (`SYNC:1387`, `SYNC:1431-1432`) |
| Client balance job | `ProcessInvoicePostCreation(shouldUpdateClientBalance: true)` queued after commit | `ProcessInvoicePostCreation::dispatchSync(shouldUpdateClientBalance: true)` for **every** sale not deferred (cash and credit), synchronously and **before** the embedded payment (`SYNC:1519-1528`), so the payment never lowers the client's other debt. Tests: `tests/Feature/Sync/APushedSaleIsWrittenOnceWithItsPaymentTest.php` |
| Invoice attributes / custom fields | validated and stored | not handled |
| Register duty at write time | `assertOperatorHasOpenRegister` (+ optional cash rule) | not asked; cash is placed by `RegisterClaim` [-> Payments] |
| Sale + payment | separate requests | same transaction; a refused payment refuses the sale (spec 10c) |
| `meta` | `sales_channel=web` default | `source=app`, `sales_channel` from token abilities, `local_draft_number`, `synced_at`, `field_visit_ref` |

### 10. Store scoping, permissions, features

- `Invoice` uses `HasStore` (`app/Traits/HasStore.php`): global `CurrentStoreScope` filters by session `store_id`; on create `store_id` is filled from `currentStoreId()` when not set.
- Permissions involved at checkout (seeded in `database/seeders/TenantPermissionSeeder.php:529-534`): `invoices:create`, `invoices:apply_discount`, `invoices:apply_deep_discount`, `invoices:sell_below_cost`, `invoices:edit_price`, `invoices:set_payment_type`, `invoices:set_credit_days`, `invoices:change_salesman`, `invoices:add_payment`, `invoices:update`, `invoices:delete`, `invoices:convert`. A custom financial type answers to `documents.<code>:create` etc. (`DocumentTypePermissions::crud`, spec 7a).
- Features: `InvoiceSequence` (fiscal numbering), `Proforma` (typed create routes `invoices/t/{code}/create`, `routes/tenant.php:942-949`), `Attachment` (attachments), `Credit` (financed credits) [-> Config].

### 11. Conversion (what an app must know)

- Quote/proforma -> invoice goes through `TIS::create` with a synthetic payload (`TenantQuoteService::convertToInvoiceDocument`, `TenantQuoteService.php:966-1011`); `ISR` is skipped, but the service-side stock check, cost floor and credit check still run. A partial conversion is possible from quote-table sources (spec 7c). The source's reservation is released before the invoice validates stock (`TenantQuoteService.php:911`).
- Invoice -> invoice (e.g. to fiscal type): refused when the source is cancelled or has any payment or refund (`TIS::assertConvertible`, `TIS:1239-1255`); the source is voided (`cancelled`, balance 0, stock restored, journal reversed) **before** the target is created, inside one transaction (`TIS::convert`, `TIS:1186-1232`; void at `TIS:1213`, target at `TIS:1217-1219`).
- Every conversion edge must exist in the type graph (`canConvertTo`). Edges carry no gate or condition any more: a document converts from any step that is not a dead end (spec 7, `Quote::isOnDeadEndStep`).

### 12. Open questions / inconsistencies

1. **SAR reading of the CAI limit date**: the range issues through its limit date on the tenant's calendar and is refused from the next day (`SEQ:235`, rule 7). SAR's "fecha límite de emisión" is the last day the range may still issue (confirmed by the owner, 2026-11-23). (The old code compared the UTC date with `>=`, which in practice refused from 18:00 local time on the limit date.)
2. **Last number of a range is unissuable when the range ends in all 9s**: issuing `...99999999` triggers `incrementSequence` overflow -> `range_exhausted` before it is stored (`SEQ:486-498`). Ranges not ending in all 9s are unaffected. Accepted as a known edge case; it will not be fixed.
3. Sync path still skips the cost floor and the typed-price check, and its stock check is unlocked and per line, so it can drive stock negative (section 9). Pushed invoices now get `stock_moved_at`, so `TIS::update` (which reads `stock_moved_at`, `TIS:915`) sees their stock as moved. **UNVERIFIED** how edits behave on invoices pushed before this change, which have a null `stock_moved_at`.
4. ~~Sync `due_date`/`issue_date` default to the UTC date~~ — fixed: they default to the tenant's today. A device should still send the sale's own date; `GET /config` sends `accounting.timezone` and `accounting.today` [-> Config/Sync].
5. `ISR` accepts `status` values but the service ignores them; the error/UX for "draft" is invisible.
6. Consolidation keeps the first line's price when the same product appears twice at different prices; the second line's price is silently lost.
7. `POST /api/invoices` with a sanctum token: store resolution depends on `resolvedStore`/session (**UNVERIFIED**).
8. `invoices.invoice_number` is not unique in the schema; uniqueness relies on locks.
9. Discount permission differs by design: the web zeroes a discount silently without `invoices:apply_discount`; the push refuses a typed discount (`invalid`).

---


# Part B — Clients, salesman and credit standing


Scope: what the checkout (creating a sales invoice) must know and enforce about the **client**, the **salesman** and the **client's credit standing**. Pricing by client price list / tags, numbering, stock, payments and financed credits (`CreditInvoice`) are covered by other sections and are only cross-referenced here.

Line numbers refer to the working tree of branch `fix/checkout-parity` (on top of main `9bc836de`). **UNVERIFIED** marks anything not confirmed in code or a test.

Two server paths create a sale:

- **Web**: `POST /invoices` → `InvoiceStoreRequest` → `TenantInvoiceService::create()`.
- **Device push**: `POST /api/v1/sync/invoices` → `AppSyncController::pushInvoices()` → `AppSyncService::pushInvoices()` / `createInvoice()`.

They now run the same credit rules. Where the web silently corrects a sale (forces cash, forces the default term), the push refuses it instead. Some client rules (portfolio by `salesman_restrict_invoicing`, price-list visibility, the salesman rules) are still web-only. Section 9 lists every difference. A device should run the web's checks **itself, before it pushes**, so a sale made offline is not refused at sync.

---

### 1. Client fields that matter at checkout

Model: `app/Models/Tenant/Client.php` (fillable list `:43-64`, casts `:69-78`). Table: `database/migrations/tenant/2025_10_25_114617_create_clients_table.php`.

| Field | Type / default | Effect at checkout | Enforced at |
|---|---|---|---|
| `id` | uuid | Sent as `client_id`. Required. | `InvoiceStoreRequest.php:104-109` |
| `is_active` | bool, default true | Must be `true` or the sale is refused. Pending-approval clients are `false`. | `InvoiceStoreRequest.php:107` (`Rule::exists(...)->where('is_active', true)->whereNull('deleted_at')`); sync `AppSyncService.php:2247`, `:1375` |
| `deleted_at` | soft delete | A soft-deleted (or rejected) client cannot be invoiced. | same as above |
| `type` | `individual` / `company` / `contact` (DB check constraint) | A `contact` bills through its parent (`parent_id`) for credit authorization, credit limit and balance. | `Client::getBillingClient()` `:239-242` |
| `parent_id` | uuid nullable | See `contact`. Sent on the device feed (section 9). | |
| `tax_id` (RTN) | string(50) nullable | `! empty($client->tax_id)` is passed to `generateInvoiceNumber()`. A sequence flagged `vat_clients_only` is used only when the client has a tax id; otherwise a fallback number is issued. **Cross-ref: numbering section.** | `TenantInvoiceService.php:633-638`; sync `AppSyncService.php:1389-1394`; `TenantInvoiceSequenceService.php:228` |
| `phone`, `address.street` / `address.city` | nullable | **Credit sale only**: the selected client must have a `phone` AND (`address.street` OR `address.city`). | `CreditSettings::missingContactFields()` `CreditSettings.php:123-138`, called by `InvoiceStoreRequest.php:408-435` (web) and `AppSyncService.php:1602-1606` (push) |
| `price_list_id` | uuid nullable | Client-layer price list (**cross-ref: pricing section**). A client whose price list the user may not see cannot be put on a new web document. | `ClientAssignable.php:33-37` (web only) |
| `tags`, `category_id` | json / uuid | Input to pricing rules (`client.tags`) and commission eligibility (`CommissionEligibilityFields.php:53`). Nothing else at checkout. **Cross-ref: pricing section.** | |
| `credit_limit` | decimal(14,4) **nullable** | NULL, 0 or negative = unlimited (`Client::hasCreditLimit()` `:635-640`). See section 6. | `TenantInvoiceService.php:766-777`, `:1146`; sync `AppSyncService.php:1608-1615` |
| `credit_allowed` | bool, **default false** | See section 7. Read on the billing client. | `CreditSettings.php:95-116` |
| `balance` | decimal, default 0 | Running A/R cache on the billing client. `ProcessInvoicePostCreation` adds the total of **every** sale that posts to the account at creation (cash or credit, `shouldUpdateClientBalance: true`); payments lower it. Web: queued after commit. Push: run synchronously, before the embedded payment. Not what the credit-limit check reads (section 6). | `TenantInvoiceService.php:899-905`, `AppSyncService.php:1519-1529`, `ProcessInvoicePostCreation.php:67-116`, `Client::increaseBalance()` `:568-581` |
| `store_credit_balance` | decimal | A payment tender. **Cross-ref: payments section.** | |
| `meta.preselect_invoice` | bool | The web create page preselects this client. Also a "shared" client for the seller portfolio. The device feed sends it as `is_preselected`. | `InvoiceController.php:153`, `TenantClientService::getPreselectedClient()` `:628-654` |
| `meta.source` | `walk_in` / `lael_default` / `shopify_default` (`DocumentClient::ANCHOR_SOURCES`) | A walk-in or default anchor client. Shared in the portfolio, and the anchor for a typed client name. The device feed sends it as `is_walk_in`. | `DocumentClient::anchorClient()` `:85-99`, `ClientPortfolio::sharedIds()` `:425-433` |
| `meta.client_approval.status` | `pending` / `approved` / `rejected` | Pending ⇒ `is_active=false` ⇒ cannot be invoiced. | `ClientApprovalService::initialize()` `:47-85` |
| `store_id` | uuid nullable | **The web does not scope clients by store.** `Client` has no `HasStore` trait. Web-created clients get `store_id = null`. Device-created clients get the pushing store's id, and the device feed filters on it (section 9). | `Client.php:27` (traits), `AppSyncService.php:393-395`, `:989` |

**Tax exemption / exoneration of the client: none exists.** No client field marks a client as exempt or exonerated. Invoice resources hard-code `subtotal_exonerated => 0.00` (`InvoiceShowResource.php:249`, `InvoiceResource.php:205`). Tax comes only from products and tax rates (**cross-ref: pricing/tax section**).

**Credit hold flag: none exists.** No column blocks a client from buying. The only "blocked" states are `is_active=false`, soft-deleted, `credit_allowed=false` (credit only, when the setting is on) and the credit limit.

**Overdue invoices do not block a sale.** No checkout code reads overdue invoices. `Client::getOverdueInvoices()` (`:525-534`) and `scopeWithOverdueInvoices` (`:420-425`) have no caller in `app/`. Nothing else in the sale path reads credit standing: the flow-engine conditions that could block a move on it were removed with the flow engine (section 6.4).

---

### 2. Default / walk-in client ("consumidor final") and typed names

The repo has no hard-coded "Consumidor Final" client. The default client is set up in data:

1. **Preselected invoice client.** A client with `meta.preselect_invoice = true`, `is_active = true`, not deleted. The web create page receives it as the `selectedClient` prop (`InvoiceController.php:153` → `TenantClientService::getPreselectedClient()` `:628-654`, cached under `preselected_client`). It is hidden when the user may not see its price list (`:636`, `:653`). Only one is expected. The query takes `->first()` (`:640-643`).
   - Only a holder of `clients:update` can set the flag at create time. `TenantClientService::create()` `:332-338` strips `meta.preselect_invoice`, `credit_limit`, `store_credit_balance` and `tags` for anyone else.
2. **Anchor client for a typed name.** `DocumentClient::anchorClient()` (`:85-99`) returns the first client with `meta.source` in the order `walk_in`, `lael_default`, `shopify_default` (`DocumentClient::ANCHOR_SOURCES`). If none exists, it returns the active preselected client. This lookup does **not** check `is_active` for the `meta.source` clients. The web page gets it as `defaultClient` (`InvoiceController.php:154`). If it is null, the typed-name option is not offered (`invoice-form.tsx:1316` `allowTypedName={Boolean(defaultClient)}`).
3. **Typed client name ("counter sale").** The cashier types a name, and optionally a tax id, instead of picking a record:
   - The form sets `client_id` to the anchor client and sends `client_name` (max 255) and `client_tax_id` (max 20) (`invoice-form.tsx:1317-1325`, `InvoiceStoreRequest.php:122-123`).
   - Stored in `invoices.meta.client_name` / `meta.client_tax_id` via `DocumentClient::apply()` (`TenantInvoiceService.php:807-809`).
   - **A typed-name sale must be cash.** `payment_type=credit` with a `client_name` fails with `payment_type: validation.typed_client_cannot_use_credit` (`InvoiceStoreRequest.php:441-450`).
   - The printed tax id is the typed one, never the anchor's (`DocumentClient::taxId()` `:36-45`). Numbering still uses the **anchor client's** `tax_id` (`TenantInvoiceService.php:635`). **Cross-ref: numbering section.**
   - Sync push: a top-level `client_name` is read only by the credit rules. A credit sale with it filled is refused, code `rejected`, `payment_type: validation.typed_client_cannot_use_credit` (`AppSyncService.php:1584-1586`; test `APushedSaleFollowsTheWebsRulesTest::test_a_typed_client_name_cannot_buy_on_credit`). The push does not store the top-level field. Anything the device puts in `meta` is merged as-is (`AppSyncService.php:1417-1423`), so a device that wants the typed name printed must send `meta.client_name` / `meta.client_tax_id` itself. The credit rule does **not** read `meta.client_name` (see Open questions).
   - The client feed marks the anchor clients with `is_walk_in` and the preselected client with `is_preselected`, so a device can find both from the feed (section 9).

---

### 3. Choosing the client: what the picker may offer

#### 3.1 Search endpoint (web)
`GET /api/clients/search?query=…&limit=…&salesman_id=…&active_only=…` → `ClientController::search()` `:559-576` → `TenantClientService::search()` `:571-616`.

- Matches `name`, `email`, `phone` or `tax_id` with `LIKE %term%`.
- Active only by default (`active_only` defaults to true).
- Leaves out clients whose `price_list_id` is hidden from the user (`PriceListVisibility::hiddenIds()`).
- Portfolio-limited by the `ClientPortfolioScope` global scope (section 4).
- With `salesman_id`, keeps only clients whose salesman link `linkable_id` equals it, or who have an active `visit_assignments` row for it. The web passes `salesman_id = currentUserId` only when `salesmanConfig.restrictClientsBySalesman` is true (`invoice-form.tsx:1326`).
- Returns `id, name, email, phone, type, tax_id, position, parent_id, parent_name, is_contact, price_list_id, credit_allowed (billing client's), salesman_id, salesman_type`.

Quick view: `GET /api/clients/{id}/quick-view` (`TenantClientService::quickView()` `:134-172`).
- Returns `credit_allowed` only when `credit_requires_authorization` is on (otherwise `null`).
- Returns `credit_limit`, `available_credit`, `outstanding_balance` and `store_credit_balance` only to holders of `clients:view_credit_limit`.

#### 3.2 Contacts
A search result can be a contact (`is_contact`). If one is selected:
- `client_id` on the invoice is the **contact's id**.
- Credit authorization, credit limit and balance go to the **parent** (`getBillingClient()`).
- The credit contact-info check (phone + address) runs on the **contact itself**, not the parent, on both paths (`InvoiceStoreRequest.php:420-425` uses `Client::find($clientId)`; the push passes the pushed client to `CreditSettings::missingContactFields()` at `AppSyncService.php:1602`). Contacts created with a company (`TenantClientService::createContacts()` `:386-411`) have no address, so they **fail a credit sale** until someone adds one. Test: `InvoiceClientAndConcurrencyTest::test_the_limit_of_the_billing_client_applies_to_a_contacts_invoice`; `TheCompanyConfiguresItsCreditTermsTest::test_a_contact_buys_on_the_credit_of_its_parent`.

#### 3.3 Server-side refusal for a client the user may not use
`App\Rules\ClientAssignable` (`app/Rules/ClientAssignable.php`) runs on `client_id` in the invoice, quote and recurring-invoice requests. On update it skips the client the document already has (`:23`). The push does not run it (section 9).

| Condition | Error on `client_id` |
|---|---|
| `ClientPortfolio::mayInvoice()` false (section 4) | `validation.client_outside_portfolio` ("You can only work with the clients assigned to you.") |
| Client's `price_list_id` not visible to user | `'The selected :attribute is invalid.'` (hard-coded English, `:36`) |
| Client inactive / pending / deleted / missing | Laravel `exists` message (`InvoiceStoreRequest.php:107`) |

Tests: `InvoiceClientAndConcurrencyTest::test_cannot_create_invoice_to_inactive_client`, `test_cannot_update_invoice_to_inactive_client`, `test_can_update_invoice_retaining_existing_inactive_client`.

---

### 4. Seller portfolio (spec §27)

Single source: `App\Support\Clients\ClientPortfolio` (`app/Support/Clients/ClientPortfolio.php`).

#### 4.1 Who is limited
| User holds | Sees | Limited? (`restricts()` `:45-55`) |
|---|---|---|
| `clients:view` (with or without `view_assigned`) | every client | no |
| `clients:view_assigned` only | portfolio + shared clients | **yes** |
| neither | (no client grant; works as before) | no |
| no signed-in user (jobs, console, queue) | everything | no |

Both grants are checked with `OwnWorkPermissions::holdsFully()`. Tests: `ClientPortfolioTest::test_a_holder_of_the_narrow_grant_alone_is_limited_and_the_full_grant_is_not`, `test_work_with_no_signed_in_user_is_never_limited`.

#### 4.2 What the portfolio is
`clientIdsOf()` (`:404-419`) returns clients that have either:
- a `client_links` row with `role='salesman'` pointing at one of the user's identities (`linkedTo()` `:463-474`), or
- an active `visit_assignments` row (`is_active=true`, `salesman_type`/`salesman_id`) for one of the user's identities (`visitedBy()` `:479-490`),

**plus the children** (`parent_id`) of those clients.

Identities: the login, plus any active employee linked to it (`FieldRep::of($user)->identities`, `identities()` `:62-65`).

**Shared clients** (`sharedIds()` `:425-433`): `meta.source` in (`walk_in`, `lael_default`, `shopify_default`) or `meta.preselect_invoice = 'true'`. A limited seller can see and pick them (`visibleIds()`).

**Documents a limited seller sees are decided by the work, not the client.** For invoices and quotes, `ClientPortfolio::whereWorksOn()` admits a document when any of these holds, whoever the client is:
- it is credited to the seller (an invoice `salesman` link to one of their identities; a quote's `salesman_id`),
- it is assigned to them on a document step (`DocumentAssignmentService::assignedTo`, spec 7b),
- they raised it (`user_id`) and it is credited to nobody.

Other client documents still follow the client's portfolio; a shared client's documents show only the ones the seller raised (`allowsDocument()`). The device pulls of invoices and quotes apply the same filter (`ClientPortfolio::limitDocuments`, `AppSyncService.php:107-122`, `:520`, `:607`).

Clients nobody answers for are hidden from a limited seller. Test: `ClientPortfolioTest::test_a_client_nobody_answers_for_is_hidden_from_a_limited_seller`.

**A client a limited seller creates is theirs.** `ClientPortfolio::claimForCreator()` (`:121-134`) makes the creator the client's salesman (`TYPE_USER`) when the creator is limited (`restricts()` or `restrictsInvoicing()`) and the client has no salesman link yet. It runs on web create (`TenantClientService.php:365`, after any salesman the form named) and on device create (`AppSyncService.php:994`). Section 8.

#### 4.3 Who may put a client on a new sale
`ClientPortfolio::mayInvoice($clientId)` (`:106-115`) is true unless the user is limited by **either**:
- `restricts()` (only `view_assigned`), or
- `restrictsInvoicing()` (`:83-100`). All of these must hold:
  - `module_settings.clients.invoice_salesman_enabled` (falling back to `accounting_configurations.invoice_salesman_enabled`), and
  - `module_settings.clients.salesman_assignment_enabled`, and
  - `module_settings.clients.salesman_restrict_invoicing`, and
  - `user.role` is in `invoice_salesman_roles`.

If limited, the client must be in `visibleIds()` (portfolio + shared).

**How the app must filter:** show only `visibleIds` in the picker (the device feed is already filtered, section 9). Still expect the server to refuse a client outside the portfolio.

#### 4.4 Global scopes
- `ClientPortfolioScope` on `Client` (`Client.php:35-38`, `app/Scopes/ClientPortfolioScope.php`): any Eloquent `Client::query()` made with a signed-in limited user is narrowed. A hidden client's page returns **404**.
- `Client::withoutPortfolio()` (`:407-410`) bypasses the scope.
- Raw `DB::table` queries must call `ClientPortfolio::limitClients()`/`limitInvoices()`/… themselves. The device feeds do (`AppSyncService.php:102`, `:391`).

#### 4.5 Duplicates do not reveal hidden clients
On the web create path, duplicate detection runs over **every** client (`Client::withoutPortfolio()`, `TenantClientService.php:848`). A match the user cannot see comes back as `{id: "hidden-N", name: messages.clients.portfolio.hidden_duplicate, hidden: true}` (`:891-914`). With `skip_duplicate_check=true` ("create anyway"), a hidden match is still refused (`refuseHiddenDuplicates()` `:939-972`). Test: `ASellerOnlySeesTheirClientsTest::test_a_duplicate_of_a_hidden_client_is_reported_without_showing_it_and_cannot_be_created_anyway`.

---

### 5. Salesman on the invoice

#### 5.1 Storage
- `invoice_links` row with `role='salesman'`, `linkable_type`, `linkable_id`. **New credits always name a `App\Models\User`.** Links to `App\Models\Tenant\Employee` exist only on records written before the change and are still read (`SalesmanResolver` docblock); an employee's commission follows the user it is linked to.
- `invoices.salesman_id` mirrors a user salesman. It is a foreign key to `users`, so an employee id there fails the insert.
- Always write through `Invoice::setSalesman(?string $type, ?string $id)` (`Invoice.php:866-885`). It deletes the existing salesman link, creates the new one, sets `salesman_id` (user only, else null), then `saveQuietly()`. If `$type` or `$id` is null, no link is written and `salesman_id = null`.
- The web create path calls it right after insert (`TenantInvoiceService.php:846-849`). Sync does the same (`AppSyncService.php:1439-1442`).

A client's **default salesman** is a separate `client_links` row (`role='salesman'`), written by `Client::setSalesman()` (`Client.php:325-341`). It is exposed as `salesman_id` / `salesman_type` on search results and on the device feed.

#### 5.2 `salesman_type`: always `user` for new sales
`SalesmanResolver::defaultType()` returns `user` regardless of the `Payroll` feature (`app/Support/Salesman/SalesmanResolver.php:28-31`). An app should send `salesman_type: "user"` and a user id.

Candidates (`SalesmanResolver::candidates($roles)`): **active** `User`s whose `role` is in `invoice_salesman_roles`, or all active users when no roles are configured. Web and device config share this one list.

#### 5.3 Settings that turn the salesman picker on
`SalesmanFormConfig::forCurrentUser()` (`app/Support/Salesman/SalesmanFormConfig.php`) builds the web prop for invoices and quotes. `AppSyncController::config()` builds `config.salesman` for devices from the same settings (`AppSyncController.php:56-70`, `:107-117`).

| Key | Source | Meaning |
|---|---|---|
| `enabled` | `module_settings.clients.invoice_salesman_enabled` ?? `accounting_configurations.invoice_salesman_enabled` | Show the salesman field. If false, web sends no salesman. |
| `salesmen` / `salesmen[]` | candidates | Picker options `{id, name, type}` |
| `currentUserIsSalesman` / `current_user_is_salesman` | `user.role ∈ invoice_salesman_roles` | |
| `canChangeSalesman` / `can_change_salesman` | `invoices:change_salesman` OR `role === 'Superadmin'` OR `role === 'Admin'` | |
| `restrictClientsBySalesman` / `restrict_clients_by_salesman` | `salesman_assignment_enabled && salesman_restrict_invoicing && currentUserIsSalesman` (web also requires `type==='user'`) | Picker shows only own clients |
| `default_for_current_user` (**device only**) | self (`type: user`) if `currentUserIsSalesman`, else null (`AppSyncController::defaultSalesmanFor` `:167-172`) | The web has no equivalent (see 5.4). |

#### 5.4 Defaulting rules (web form, `resources/js/components/invoices/invoice-form.tsx`)
1. If `enabled` is false: no salesman is sent.
2. **Forced to self**: if `currentUserIsSalesman && !canChangeSalesman`, the form keeps `salesman_id = currentUserId`, `salesman_type = 'user'` and disables the select (`:331-339`, `:1507`).
3. Otherwise, when a client is selected (the preselected client on load counts), take the client's default salesman if **all** of these hold (`:593-609`):
   - the client has `salesman_id`, and
   - that id is in `salesmen[]`, and
   - the current value is empty or was itself auto-filled.

   Type is `client.salesman_type ?? config.type ?? 'user'`.
4. When the client is cleared, an auto-filled salesman is cleared. A salesman the user picked by hand is kept (`:616-623`).
5. A manual pick sets `salesman_type = config.type` (`:1504-1505`).
6. In all other cases the salesman stays **empty**. The web does **not** default to the current user unless rule 2 applies.

#### 5.5 Server validation and defaults
| Rule | Web (`InvoiceStoreRequest`) | Sync push |
|---|---|---|
| Missing `salesman_type` | Defaults to `SalesmanResolver::defaultType()` (`:96-97`) | Untyped id: `user` if a User with that id exists, else `employee` (`AppSyncService::salesmanType()` `:1977-1992`) |
| Allowed types | `user`, `employee` (`:131`; `employee` is still accepted, for older clients) | an unknown type resolves to null; an untyped id that is not a user still falls back to `employee` (`AppSyncService.php:2000`) |
| `salesman_id` existence | must exist as the given type (`SalesmanResolver::exists()`, `:132-139`) → error "The selected salesman is invalid." (hard-coded English) | must be uuid and exist → `messages.app_sync.salesman_not_found`, code `invalid` (`AppSyncService.php:1959-1964`). Test: `APushedSaleIsWrittenOnceWithItsPaymentTest::test_a_seller_that_does_not_exist_is_an_invalid_sale` |
| Active salesman required? | **No.** `exists()` does not check `is_active` (`SalesmanResolver.php:60-68`) | No |
| Salesman in candidate roles? | **No server check** | No |
| "Forced to self" (`invoices:change_salesman`) | **Not enforced server-side.** Only the form enforces it. | Not enforced |
| Server-side default when empty | **None.** No link is written. | None |
| Field visit | — | `fieldVisits->linkPushed($invoice)` (`AppSyncService.php:1444`) can override the salesman with the visit's (`TenantFieldVisitService::linkDocument()` `:381-396`). **Cross-ref: spec §16.** |

Tests: `APushedSaleIsWrittenOnceWithItsPaymentTest::test_an_employee_seller_is_linked_without_touching_the_user_column`, `test_an_untyped_user_seller_from_an_older_client_is_still_linked_as_a_user`.

#### 5.6 What commissions and reports need from checkout
- Commissions (`TenantCommissionService::gatherAttributedInvoices()` `:538-587`) attribute an invoice to an Employee only through the invoice's `role='salesman'` link. That is either the employee itself, or (legacy) a User link whose id is the employee's `user_account_id`. Explicit `invoice_commission_splits` also count, but they are not set at checkout (`setInvoiceSplits()` `:816`).
- **An invoice with no salesman link earns no commission.**
- Sales-by-seller reports credit the issuer instead: `SalesmanResolver::creditPerInvoice()` (`:75-87`) falls back to `invoices.user_id`.
- So the checkout only has to record the right `salesman_type` + `salesman_id`. Nothing else about commissions is written at sale time.

---

### 6. Client credit standing

#### 6.1 Which sales are checked
Only `payment_type = credit`, and only when the invoice type posts to the account at creation (`! $accountDeferred`; web `TenantInvoiceService.php:630`, `:766`; push `AppSyncService.php:1387`, `:1401-1403`, where a deferred account skips both, as on the web; the posting step then checks authorization and limit, `InvoiceAccountPosting::post`). Cash sales are never limit-checked (`InvoiceClientAndConcurrencyTest::test_a_cash_invoice_is_not_subject_to_the_credit_limit`).

A user without `invoices:set_payment_type`: on the web is forced to cash (`CreditTermsPolicy::apply()` `:24-41`, called at `InvoiceStoreRequest.php:83`); on push the credit sale is refused (section 6.2). **Cross-ref: payments/terms section.**

#### 6.2 Order of checks on a credit sale

**Web:**
1. Form Request (`InvoiceStoreRequest`):
   1. `client_id` active / assignable (section 3.3).
   2. `due_in_days` ∈ `CreditSettings::acceptedDays()` and ≠ 0 (`:113-121`).
   3. Contact info: client has `phone`, and `address.street` or `address.city` → else `client_id: validation.client_contact_required_for_credit` (`:408-435`, via `CreditSettings::missingContactFields()`).
   4. Typed name ⇒ refuse credit (`:441-450`).
2. Service, inside the transaction, **before** stock moves (`TenantInvoiceService.php:765-777`):
   1. `CreditSettings::assertClientMayBuyOnCredit($client)` → `payment_type: validation.credit_not_authorized` (section 7).
   2. `$available = $client->availableCredit()`. If `$available !== null && $invoiceTotal - $available > 0.01` → `payment_type: validation.credit_limit_exceeded` with `:available` and `:total`.

**Push** (`AppSyncService::assertPushedCreditIsAllowed()` `:1576-1612`, called at `:1401-1403` inside the transaction, with the client row locked at `:1375`, before the invoice is written). Every refusal is a `ValidationException`, reported as code `rejected` (not retryable), and nothing is written. In order:
1. No `invoices:set_payment_type` → `payment_type: messages.app_sync.credit_not_permitted` (`:1578-1580`).
2. Top-level `client_name` filled → `payment_type: validation.typed_client_cannot_use_credit` (`:1582-1584`).
3. Days = `issue_date` (optional, default today) to `due_date`. Missing or unparseable `due_date`, days < 1, or days not accepted by `CreditSettings::accepts()` → `due_date: messages.app_sync.credit_days_invalid` (`:1586-1590`, `pushedCreditDays()` `:1642-1652`).
4. Days ≠ `CreditSettings::defaultTerm()` without `invoices:set_credit_days` → `due_date: messages.app_sync.credit_days_not_permitted` (`:1592-1594`).
5. `CreditSettings::assertClientMayBuyOnCredit($client)` → `payment_type: validation.credit_not_authorized` (`:1596`).
6. Contact info (`CreditSettings::missingContactFields($client)`) → `client_id: validation.client_contact_required_for_credit` (`:1598-1602`).
7. Credit limit, skipped when the type defers the account to a step: `total - availableCredit() > 0.01` → `payment_type: validation.credit_limit_exceeded` (`:1604-1611`).

Tests: `APushedSaleFollowsTheWebsRulesTest::test_a_credit_sale_within_the_rules_goes_through`, `test_a_seller_who_may_not_choose_credit_is_refused`, `test_a_term_the_company_does_not_offer_is_refused`, `test_a_seller_who_may_not_choose_the_days_is_held_to_the_default_term`, `test_a_client_not_authorised_for_credit_is_refused_when_the_company_requires_it`, `test_a_client_without_contact_details_is_refused_credit`, `test_a_typed_client_name_cannot_buy_on_credit`, `test_a_sale_past_the_credit_limit_is_refused_and_moves_nothing`.

The push checks against balances as they stand **at sync**, not when the sale was made offline.

#### 6.3 How available credit is computed
`Client::availableCredit()` (`Client.php:645-654`), the same on web and push:
- On the billing client.
- `null` (unlimited) when `Client::hasCreditLimit()` (`:635-640`) is false: `credit_limit` is NULL, 0 or negative.
- Otherwise `max(0, credit_limit − getOutstandingBalance())`.

`Client::getOutstandingBalance(?excludingInvoiceId)` (`:664-678`) = `SUM(invoices.balance)` where all of:
- `client_id = billing client id` (**invoices raised on its contacts are not included**),
- `status ∈ {sent, partial, overdue}`,
- `balance > 0`,
- through `Invoice::query()`, which carries the `CurrentStoreScope` (`HasStore`) and portfolio scopes. **On the web, outstanding therefore counts only invoices of the session's current store** (`app/Scopes/CurrentStoreScope.php` reads `session('store_id')`). On push the scope applies only if the token request has a session `store_id`; **UNVERIFIED** whether it does, so the push may count every store.
- It reads `invoice.balance`, not the credit schedule, so interest on financed credits is not counted. The receivables page uses `getCollectibleBalance()` (`TenantClientService::calculateInvoiceBalance()` `:816-819`). **Cross-ref: financed credits section.**

Web update path (`TenantInvoiceService.php:1133-1154`): exposure = `getOutstandingBalance($invoice->id) + new balance`. It is only checked when the billing client `hasCreditLimit()` and exposure grows: the client changed, or the sale changed to credit, or the balance rose by more than 0.01. A client already over the limit can still lower an invoice (`InvoiceClientAndConcurrencyTest::test_a_client_already_over_the_limit_can_still_lower_an_invoice`, `test_re_saving_a_credit_invoice_does_not_count_it_twice_against_the_limit`, `test_raising_a_credit_invoice_above_the_limit_is_rejected`).

#### 6.4 Decision table: credit sale vs limit

| `credit_limit` (billing client) | Outcome on web create and push | Notes |
|---|---|---|
| NULL | allowed, any amount | `InvoiceClientAndConcurrencyTest::test_a_client_with_no_credit_limit_accepts_any_invoice` |
| 0 or negative | allowed, any amount (unlimited) | `InvoiceClientAndConcurrencyTest::test_a_credit_limit_of_zero_means_unlimited_on_a_new_sale`, `test_a_credit_limit_of_zero_means_unlimited_when_switching_clients`; push `APushedSaleFollowsTheWebsRulesTest::test_a_zero_credit_limit_is_no_limit_on_a_push`. `isOverCreditLimit()` (`:477-486`) and the receivables page ("Sin límite", from `available_credit === null`) agree. The client form sends a typed `0` as `0` (`resources/js/pages/clients/utils.ts:194-200`), and `normalisePayload()` keeps it (`TenantClientService.php:704-709`). |
| > 0, `total ≤ available + 0.01` | allowed | |
| > 0, `total > available + 0.01` | **blocked**, `payment_type: validation.credit_limit_exceeded` (push: code `rejected`) | No warning-only mode and no override permission. |

- **No override.** No permission lets someone exceed the limit at checkout. The `clients:*` and `invoices:*` lists in `AuthorizationServiceProvider.php:130-143` contain none. `clients:update_credit_limit` exists but nothing in PHP enforces it. Changing `credit_limit` is gated on `clients:update` at create (`TenantClientService.php:332-333`) and by the `clients.update` route on edit.
- **No approval step, at sale time or later.** The flow-engine conditions `over_credit_limit` / `credit_would_exceed` were removed with the flow engine (#128). Document steps (spec 7b) carry no credit condition. The only credit approval left is the financed-credit workflow (section 6.5).
- **After the sale**, `ProcessInvoicePostCreation` (`:67-116`) adds the total to the billing client's `balance` (web: queued after commit; push: synchronous, before the embedded payment). If the client crosses the limit at that point, it dispatches `CreditLimitReached` (notification `credit_limit_reached`). It does not block: the job only logs when the limit was exceeded (`:85-93`).

#### 6.5 Financed credits (prima, approval, `credits:approve`)
These are a separate lifecycle on top of an issued credit invoice or a quote. See spec §10 and `claudedocs/credit-down-payment-and-approval.md`. They do not change the checkout checks above. **Cross-ref: payments/financed credits section.**

---

### 7. Credit authorization (spec §28)

Settings in `module_settings.invoices`, read only through `App\Support\Invoices\CreditSettings`. Devices get them from `GET /config` → `invoices.credit` = `CreditSettings::forFrontend()` (`CreditSettings.php:143-152`): `{terms, default, maxTerm, exactDueDate, requiresAuthorization}`.

| Setting | Default | Effect | Code |
|---|---|---|---|
| `credit_requires_authorization` | false | When true, a credit sale needs `credit_allowed = true` on the billing client | `CreditSettings.php:50-53`, `:95-116` |
| `credit_terms` | `[15,30,45,60,90]` | Accepted due-in days | `:24-31` |
| `credit_default_term` | 30 | Preselected | `:33-38` |
| `credit_exact_due_date` | false | Any day 1..max, for `invoices:set_credit_days` holders | `:45-48` |

Terms are covered by the payments/terms section. Rules for the client side:

1. If `credit_requires_authorization` is off: every client may buy on credit (still subject to sections 6.2 and 6.4).
2. If it is on and the billing client has `credit_allowed = false`, the server refuses with `payment_type: validation.credit_not_authorized` (`:107-116`). This applies on web and push (push: code `rejected`).
   - On the web, the form also disables the "credit" option and switches to cash when the selected search result has `credit_allowed === false` (`invoice-form.tsx:375-378`, `:1213-1217`, `:1378-1387`, hint `modules.invoices.form.hints.creditNotAuthorized`).
   - The device feed sends `credit_allowed` per record. For a contact, read the parent's row (`parent_id`).
3. Editing an existing credit invoice re-checks only when the client or the payment type changes (`TenantInvoiceService.php:1134-1136`).
4. Only `clients:authorize_credit` (`CreditSettings::AUTHORIZE_PERMISSION`) may change `credit_allowed`. For anyone else the client service drops the key (`TenantClientService.php:684-686`). Tests: `OnlyWhoAuthorizesCreditCanChangeItTest`.
5. Turning the setting on sets `credit_allowed = true` on every top-level client that has `credit_limit > 0` or any non-deleted credit invoice (`ModuleSettingsController.php:630-632` → `CreditAuthorizationService::authoriseTrustedClients()` `:30-57`). Test: `TheCompanyConfiguresItsCreditTermsTest::test_turning_authorization_on_authorizes_the_clients_that_already_had_credit`.
6. `credit_allowed` defaults to **false** (migration `2026_11_18_110000_add_credit_authorization.php:19`). Any client created at checkout (web quick-create or device push) is therefore **not** authorized for credit while the setting is on.

Tests: `TheCompanyConfiguresItsCreditTermsTest::test_any_client_may_buy_on_credit_until_the_company_asks_for_authorization`, `test_an_unauthorized_client_cannot_buy_on_credit_once_authorization_is_required`, `test_an_authorized_client_still_buys_on_credit`, `test_an_unauthorized_client_still_buys_for_cash`; push `APushedSaleFollowsTheWebsRulesTest::test_a_client_not_authorised_for_credit_is_refused_when_the_company_requires_it`.

---

### 8. Creating a client from checkout

#### 8.1 Web quick-create (`resources/js/components/invoices/client-search.tsx`)
1. The "+" button is always shown (`allowCreate` is hard-coded, `invoice-form.tsx:1314`). The server requires `clients:create` (`routes/tenant.php:459-461`); without it the POST is refused by the permission middleware.
2. Form fields: `name`, `email`, `phone`, `tax_id`, `type` (`individual` | `company`) (`client-quick-form.tsx:13-27`). Payload (`:29-40`): those fields, plus `is_active: true`, `tags: []`, `credit_limit: null`, `address: null`, `meta: {}`. **No address and no salesman.**
3. Pre-check `POST /api/clients/search-duplicates {name, phone, email}` (`client-search.tsx:282-294`). If matches come back, show a modal: pick existing, or "create anyway". The pre-check never sends `tax_id`, even when `duplicate_detection_fields` includes it.
4. `POST /clients` with `skip_duplicate_check` (`:296-312`) → `ClientStoreRequest` → `TenantClientService::create()` (`:330`):
   - Validation (`ClientStoreRequest.php:94-147`): `name` required, max 255; `email` email; `phone` max 50; `tax_id` max 50; `type` defaults to `individual` (or `contact` with `parent_id`); `credit_limit` numeric ≥ 0; `salesman_type` defaults to `defaultType()` (`:40`).
   - Server duplicate check (`validateNoDuplicates()` `:985-1021`), if `module_settings.clients.duplicate_detection_enabled` (default true) is on:
     - fields from `duplicate_detection_fields` (default `name, phone, email`; allowed also `tax_id`);
     - a match is **any one** field: exact case-insensitive name, OR phone digits (≥ 4 digits), OR case-insensitive email, OR tax id with spaces and dashes removed;
     - matches against active or pending clients, across all of them.

     On a match: `422 {message, errors.duplicate: [validation.duplicate_client], duplicates: [...]}` (`DuplicateClientException::render()`). With `skip_duplicate_check`, only hidden matches are refused (section 4.5).
   - Approval (`ClientApprovalService::initialize()` `:47-85`): if `module_settings.clients.client_approval_enabled` is on and the creator lacks `clients:approve`, the client is created **pending** with `is_active=false`. **A pending client cannot be invoiced** (`client_id` exists rule), so a quick-created pending client fails at submit.
   - Salesman: any salesman the payload names is written first (`TenantClientService.php:361-363`). Then `ClientPortfolio::claimForCreator()` (`:365`) makes a limited creator the salesman if the client still has none (section 4.2).
   - Not idempotent: no client-side key. A retried POST after a timeout is caught only by duplicate detection.
   - Client attributes (company-defined fields, `app/Modules/ClientAttributes`, #126): checked only when the payload carries `attributes`. Quick-create leaves them out, so a **required** attribute does not block it and the client gets the attribute defaults (`TenantClientAttributeService::validateInto` `:292`). The full client form posts `attributes` and must satisfy every required one.
5. The created client is selected. If it lacks an address, it **cannot be used for a credit sale** (section 6.2). A seller limited by `view_assigned` or `salesman_restrict_invoicing` becomes the client's salesman, so they **can invoice the client they just created**. An unlimited creator leaves the client unassigned. Tests: `ALimitedSellerOwnsTheClientTheyCreateTest::test_a_client_a_limited_seller_creates_on_the_web_is_theirs`, `test_a_salesman_the_web_form_named_is_kept`, `test_a_client_someone_unlimited_creates_stays_unassigned`.

#### 8.2 Device push `POST /api/v1/sync/clients` (`AppSyncService::pushClients()` `:930-1057`)
Request: `{store_id, changes: {created: [...], updated: [...]}}`. Response: `{ok, id_mappings: {local_id: server_id}, approval_statuses: {local_id: status}, errors: [{local_id, index, action, errors}]}`, HTTP 200, or 207 if any error (`AppSyncController.php:346-370`).

**Created**, per record:
1. Validate (`validateClientData()` `:1913-1939`): `name` non-blank → else `messages.app_sync.client_name_required`; `email` (if present) valid → else `messages.app_sync.invalid_email`. Nothing else is validated: no lengths, no `type` whitelist, no tax-id format.
2. **Idempotency**: if `client_uuid` is present, lock the pushing user's row, then look for `clients.user_id = pusher AND meta.app_sync_uuid = client_uuid`. If found, return that id and its approval status (`:953-964`). Test: `OfflineClientSyncTest::test_retrying_a_name_only_offline_client_returns_the_original_id`.
3. **Dedupe** (`findDuplicateClient()` `:2374-2409`): case-insensitive name **AND** (phone digits equal OR email equal). Name alone never matches; tax id is not compared. The query goes through `Client::query()`, so for a limited seller it **only sees their portfolio**. A match is **merged**: the push returns the existing client's id and flags it `meta.possible_duplicate = true`, `meta.app_duplicate_at` (`:965-976`). Nothing is created and nothing is refused.
4. Create with `name`, `type` (default `individual`), `tax_id`, `email`, `phone`, `address`, `balance 0`, `is_active true`, `store_id` = pushed store, `user_id` = pusher, `meta.app_sync_uuid` (`:978-991`). The record then passes through `ClientApprovalService::initialize(..., source: 'app')`, so it can come back `pending` / inactive (`approval_statuses`).
5. `ClientPortfolio::claimForCreator($client, $creator)` (`:993`): a limited pusher becomes the new client's salesman. Not run on an idempotent replay or a duplicate match. Tests: `ALimitedSellerOwnsTheClientTheyCreateTest::test_a_client_a_limited_seller_pushes_from_a_device_is_theirs`, `test_a_client_someone_unlimited_pushes_stays_unassigned`.
6. Any exception → `errors: {server: message}`, with no `code`/`retryable` fields (unlike invoices, spec §10c) (`:1000-1008`).

**Updated**: `server_id` (or `id`) must exist. If the server's `updated_at` is newer than the pushed `updated_at`, the change is ignored silently. Only non-null `name, type, tax_id, email, phone, address` are written (`:1011-1054`, write at `:1036-1043`).

**Missing on this endpoint compared with the web:**
- no `clients:create` / `clients:update` permission check (`AppSyncController.php:346-360` only checks store access, `:354`);
- no `credit_limit`, `credit_allowed`, `price_list_id`, `salesman` field, `parent_id`, contacts or client attributes (no defaults are written either; **UNVERIFIED** whether anything reads a missing attribute as a problem). The only salesman written is the creator claim in step 5;
- no hidden-duplicate refusal;
- no service-region check on lat/lng;
- the update path has no optimistic-lock error.

#### 8.3 Using a just-created client in an invoice push
The invoice push accepts `client_id` = the device's local id together with `client_id_mappings` (from the client push), or `client_server_id` (`AppSyncService.php:2238-2249`, `:1369-1378`). The client must be `is_active = true`. A **pending** client therefore fails with `client_id: messages.app_sync.client_not_found`, code `invalid`, which is **not retryable**. The device must wait for approval and push again. **UNVERIFIED**: no test covers a pending client's invoice push.

---

### 9. Web vs device-push differences (checkout-relevant)

| Rule | Web `POST /invoices` | Push `/api/v1/sync/invoices` |
|---|---|---|
| Client active, not deleted | yes | yes (`:2238`, `:1375`), code `invalid` |
| Portfolio (`view_assigned`) | `ClientAssignable` | Implicit only: `Client::where(...)` runs under `ClientPortfolioScope` for the token user, so a hidden client returns `client_not_found` (`invalid`). **UNVERIFIED by test.** |
| `salesman_restrict_invoicing` (user mode) | `ClientAssignable` → `mayInvoice()` | **not enforced** (no `mayInvoice` call in `AppSyncService`) |
| Client price list visible | `ClientAssignable` | **not enforced** |
| `invoices:set_payment_type` | `CreditTermsPolicy` silently forces cash | credit sale refused, `rejected`, `payment_type: messages.app_sync.credit_not_permitted` |
| Typed name ⇒ cash only | yes (`client_name` field) | yes, on the top-level `client_name` only, `rejected` |
| Credit days | `due_in_days` ∈ accepted days; without `set_credit_days` silently forced to the default | days from `issue_date` to `due_date`; invalid → `rejected`, `due_date: messages.app_sync.credit_days_invalid`; non-default without `set_credit_days` → `rejected`, `due_date: messages.app_sync.credit_days_not_permitted` |
| `credit_requires_authorization` / `credit_allowed` | yes | yes, `rejected` |
| Credit contact info (phone + address) | yes | yes, `rejected` |
| Credit limit (NULL/0/negative = unlimited) | blocks (section 6.4) | blocks, `rejected`; skipped when the type defers the account |
| Salesman type of untyped id | `defaultType()` | user if such a User exists, else employee |
| Salesman default / forced-self | form only | none (device should use `config.salesman.default_for_current_user` and `can_change_salesman`) |
| Client balance update | `ProcessInvoicePostCreation`, queued after commit, every sale that posts at creation (**cross-ref: core flow section**) | same job, synchronous, every sale that posts at creation, before the embedded payment (`:1518-1528`). Tests: `APushedSaleIsWrittenOnceWithItsPaymentTest::test_a_paid_cash_sale_leaves_the_clients_other_debt_alone`, `test_a_credit_sale_with_a_down_payment_owes_the_rest` |
| Numbering by client `tax_id` | yes | yes, under the pushed `invoice_type_id` (**cross-ref: numbering section**) |

**Client feed (`GET /api/v1/sync/clients`, `getClientPage()` `:387-462`):**
- Sends `id, server_id, name, type, tax_id, email, phone, address, balance, is_active, price_list_id, parent_id, credit_limit (float|null), credit_allowed (bool), is_walk_in, is_preselected, salesman_id, salesman_type, field_rep_ids, tags, created_at, updated_at` (`:438-461`).
  - `is_walk_in` = `meta.source` in `DocumentClient::ANCHOR_SOURCES`; `is_preselected` = `meta.preselect_invoice = true`.
  - `credit_limit` and `credit_allowed` are the record's own values. For a contact, the rules use the parent's: look it up by `parent_id`.
  - `balance` is the `clients.balance` cache, not the outstanding sum the server checks against (section 6.3).
  - Test: `TheDeviceGetsWhatItNeedsToSellOfflineTest::test_the_client_feed_carries_credit_standing_parent_and_counter_sale_flags`.
- Does **not** send raw `meta`, `store_credit_balance` or `category_id`.
- Filtered to `store_id = pushed store OR store_id IS NULL`, plus the portfolio. A limited seller's incremental feed lists clients that left the portfolio as `deleted` (`ADeviceOnlyCarriesThePortfolioOfItsSellerTest`).

With this feed and `GET /config` (`invoices.credit`, `user.permissions`), a device can run every credit rule offline. The limit check is an estimate (`credit_limit − balance` on the billing client), because the server re-checks against outstanding invoices at sync.

---

### 10. Implementation checklist for a device checkout

To match the web as closely as the API allows:

1. Show only clients from the feed. When `config.salesman.restrict_clients_by_salesman` is true, also keep only clients whose `salesman_id` (or `field_rep_ids`) contains the current identity. Use `is_walk_in` / `is_preselected` to find the default and counter-sale client.
2. Refuse a client with `is_active=false`. Treat a client whose `approval_statuses` entry is `pending` as unusable until a later pull shows it active.
3. Salesman:
   1. If `config.salesman.enabled` is false, send none.
   2. If `current_user_is_salesman && !can_change_salesman`, force self (`type 'user'`) and lock the field.
   3. Otherwise, preselect the client's `salesman_id`/`salesman_type` if it is in `salesmen[]` and the user has not picked one by hand.
   4. Else use `default_for_current_user`. This step is **device-only**; the web leaves the field empty.
   5. Always send `salesman_type` explicitly.
4. Credit sale. The server refuses each of these at push (`rejected`, not retryable, nothing written), so the device should check them first:
   1. the user holds `invoices:set_payment_type` (`config.user.permissions`); else offer cash only;
   2. refuse a typed name, and send a typed name as the top-level `client_name` so the server can check it;
   3. send `due_date`, and `issue_date` if it is not today; days must be in `config.invoices.credit.terms` (or 1..`maxTerm` when `exactDueDate`), and must equal `default` unless the user holds `invoices:set_credit_days`;
   4. require `credit_allowed` on the billing client when `config.invoices.credit.requiresAuthorization` is true;
   5. require `phone` and (`address.street` or `address.city`) on the selected record (a contact's own, not the parent's);
   6. when the billing client's `credit_limit` is > 0, block `total > credit_limit − balance`. Treat NULL, 0 or negative as unlimited. Expect the server to refuse a sale that passes this estimate if other sales were booked meanwhile.
5. Quick-create while offline:
   1. send `client_uuid` (idempotency key);
   2. expect the server to merge into an existing client on name + phone/email and remap your local id;
   3. expect `credit_allowed=false`, and possibly `pending`;
   4. expect a limited seller to become the new client's salesman (not on a merge into an existing client).

---

### Open questions / inconsistencies found

Resolved since main `9bc836de`: a zero credit limit now means unlimited everywhere (section 6.4); the push now runs the credit rules and the feed carries `credit_limit`, `credit_allowed`, `parent_id` and the walk-in / preselect flags (sections 6.2, 9); a limited seller now owns a client they create (section 8).

1. **The push's typed-name rule reads only the top-level `client_name`.** The push stores only `meta`, so a device that sends the typed name only as `meta.client_name` gets it printed but passes the credit rule. Should the rule also read `meta.client_name`?
2. **Credit exposure is per store on the web.** `getOutstandingBalance()` goes through `Invoice::query()`, so the session `CurrentStoreScope` applies. On push it is **UNVERIFIED** whether a session store exists, so the push may count every store. It also excludes invoices raised on a company's contacts, and reads `invoice.balance` rather than the collectible balance (interest is left out). The device feed sends the `clients.balance` cache instead. These are different definitions of exposure.
3. **`invoices:change_salesman` is enforced only in the React form.** A crafted web POST or any device push can name any existing salesman, including inactive users and employees, or users outside `invoice_salesman_roles`.
4. **Contacts fail the credit contact-info check** on web and push. It reads the contact's own phone and address; contacts created with a company have no address. Should it read the billing client?
5. **`clients:update_credit_limit` is seeded but never enforced.** `credit_limit` changes are gated by `clients:update`.
6. **`/api/v1/sync/clients` has no `clients:create`/`clients:update` permission check.** Device dedupe also differs from the web: it needs name AND phone/email, merges instead of asking, and runs under the portfolio scope, so a limited seller can create a duplicate of a hidden client.
7. **Store scoping of clients differs.** Web clients have `store_id = null` (visible everywhere). Device-created clients carry the pushing store, so a device in another store never receives them.
8. **The push skips `ClientAssignable`.** `salesman_restrict_invoicing` and client price-list visibility are enforced on the web only.
9. Hard-coded English messages: `ClientAssignable.php:36`, and "The selected salesman is invalid." in `InvoiceStoreRequest.php:136` and `ClientStoreRequest.php:128`.

---

# Part C — Pricing, discounts, tax and totals


Scope: how one sales-invoice line gets its unit price, discount and tax, and how the document totals are built from the lines. Verified against the working tree of branch `fix/checkout-parity` (on top of main `9bc836de`), 2026-11-23.

Cross-references (other sections own these): invoice create flow, numbering, invoice types and stock (**core invoice flow**); client selection, `ClientAssignable`, salesman, credit limit and the credit rules a push now runs (**clients/salesman/credit**); payments, cash register, credits (**payments**); `/api/v1/sync/config` and the other pull endpoints (**config/settings/sync API**).

Abbreviations: `TIS` = `app/Modules/Invoices/Services/TenantInvoiceService.php`, `ISR` = `app/Modules/Invoices/Http/Requests/InvoiceStoreRequest.php`, `ASS` = `app/Services/AppSyncService.php`, `ASC` = `app/Http/Controllers/Api/AppSyncController.php`.

---

### 0. Architecture you must replicate

1. **The web form does not price lines itself.** Every change to the cart is posted (debounced 150 ms) to `POST /invoices/preview`. The server runs the whole pricing engine (`TIS::preview()`, `TIS:343`) and returns per-line `unit_price`, `discount_amount`, `tax_amount`, `total`, `applied_rules`, plus document `totals`. The form copies those values into its lines (`resources/js/components/invoices/invoice-form.tsx:664-940`).
2. **On save (`POST /invoices`), the server trusts the line's `unit_price` and `discount_amount`, but recomputes tax and every total.** It does not re-run pricing rules or recompute manual discounts (`TIS::create()`, `TIS:554-910`). It does three things to the price: (a) reconciles it with the price list (§1.4), (b) checks the edit-price permission against the engine (§1.5), (c) checks the cost floor (§3).
3. **`POST /api/v1/sync/invoices` (app push) trusts `unit_price` and `discount_amount`, and recomputes tax and every total.** Per line it clamps the discount to the line, rounds it to 4 decimals, then taxes the net from the **product's** tax rate with the same helper the web save uses (`App\Support\Pricing\ProductLineTax`, called from `ASS::settleDocumentMoney()`, `ASS:2011-2055`). The device's `tax_amount`, `tax_rate`, `tax_rate_id` and `tax_label` are ignored, on invoices and on quotes. The push does not re-price, reconcile price lists, check edit-price, or check the cost floor (`ASS::validateDocumentData()`, `ASS:2234-2306`). The pricing checks on push are the discount permission and the approval threshold (§2.6). It also runs the credit rules on a credit sale (see **clients/salesman/credit**). **So on the app path, your local calculator decides the stored `unit_price` and `discount_amount`.** They have to match `preview()` to 4 decimals, or the stored subtotal, tax and total will differ from what the device printed. The desktop repo has a parity suite for this: `tests/Feature/Pricing/DesktopParityFixtureTest.php` writes `parity_scenarios.json`, and `parity_scenarios.test.ts` in `hondukash.desktop` replays it. Use that fixture as your acceptance test.
4. The spec names `lib/money.ts` (desktop) and `shared/utils/calculations.ts` (mobile) as ports of `Money` (`claudedocs/system-specs.md:267-268`). **Neither file is in this repo**, so they are UNVERIFIED here.

---

### 1. Unit price

#### 1.1 What prices are stored as
- `products.base_price`, `product_store.price` and `price_list_products.price` are stored **net of tax, with 4 decimals** (`app/Support/Pricing/LinePrice.php:7-11, 60-76`; test `AGrossPriceSurvivesBeingStoredNetTest`).
- Under `tax_inclusive_pricing = true`, a gross shelf price typed by an operator is converted with `Money::netFromGross()`: `ceil(gross / (1 + r/100) × 10000) / 10000`. It always rounds **up** (`app/Support/Pricing/Money.php:42-47`). Example: L580.00 at 15% is stored as `504.3479`.
- `invoice_items.unit_price` is net, 4 decimals.

#### 1.2 Resolution order (preview / engine), per line
Source: `TIS::preview()` (`TIS:420-487`) and `TIS::preResolvePrices()` (`TIS:2599-2661`). Take the first rule that matches:

| # | Condition | `unit_price` | `list_price` returned |
|---|---|---|---|
| 1 | `price_overridden = true` (typed price) | `TypedPrices::netFromTyped(unit_price_with_tax)` if `unit_price_with_tax` was sent, else the sent `unit_price`. Pricing rules are **not** applied (`TIS:432-439, 475`) | null |
| 2 | `preserve_unit_price = true` and the line has a saved `id` | sent `unit_price`; rules are taken from the saved line (`SavedLineRules`) | null |
| 3 | Line `price_list_id = "__none__"` ("Detalle") | `product_store.price` for the current store if > 0, else `products.base_price` (`TIS:440-452`) | null |
| 4 | Line `price_list_id = <uuid>` (active) **and** that list has an entry for the product | the list entry: store-specific row first, then the row with `store_id IS NULL` (`TIS::resolveEagerPriceListPrice`, `TIS:2732-2754`) | that price, if it differs from base by > 0.001 |
| 5 | Document `price_list_id` (active) has an entry | entry price | same |
| 6 | Document `price_list_id` key was **absent** from the payload, and the client's `price_list_id` (active) has an entry. If the key was present with value `null`, this layer is skipped ("Detalle") (`TIS:366-378`) | entry price | same |
| 7 | The default price list (`is_default = true`, active, `PriceList::cachedDefault()`) has an entry | entry price | same |
| 8 | `product_store.price > 0` for the current store (a zero is **not** a price; test `AZeroStorePriceIsNotAPriceTest`) | store price | null |
| 9 | otherwise | `products.base_price` | null |

Notes:
- If a line names a price list (row 4) that has no entry for the product, the line falls through to rows 5-9.
- The current store is `auth()->user()->currentStoreId()`.
- `price_lists.restricted` lists are hidden from users without `price_lists.<id>:view`. Ask `PriceListVisibility`. Sync pulls already exclude hidden lists (`ASS:252, 840, 899`). Validation rejects a hidden id: `app/Rules/PriceListSelection.php:30-49`. The document-level `price_list_id` rejects `"__none__"` (`allowNone: false`, `ISR:140`). See spec §5a.
- The UI shows the selectors only when `pricing_settings.price_list_invoice_layer_enabled` / `price_list_line_item_layer_enabled` are on. The app receives them as `pricing.invoice_layer_enabled` / `pricing.line_item_layer_enabled` from `/sync/config` (`ASC:470-513`). The server does **not** enforce these flags.

#### 1.3 Pricing rules that change the price (`special_price`)
A `special_price` rule ("sale price adjustment") changes `unit_price` itself: `unit_price × (1 − clamp(value,0,100)/100)`. It records `discount_amount = 0` in `applied_rules` (`app/Models/Tenant/PricingRule.php:198-206`, `TIS:2327-2341`; test `ASalePriceAdjustmentChangesThePriceNotTheDiscountTest`). The preview line also returns `price_before_adjustments`.

#### 1.4 Price-list reconciliation on save (web only)
`TIS:667-680` + `TIS::reconcileUnitPriceWithPriceList()` (`TIS:2709-2730`). This applies to lines without `price_overridden`:
- The effective list is resolved by `resolveEffectivePriceList()` (`TIS:2672-2700`): line `"__none__"` gives none; a line uuid gives that list; otherwise the document list, then the client's list. The default list and the store price are **not** consulted here.
- If that list has an entry for the product **and** the submitted `unit_price` equals `products.base_price` (±0.0001), the price is replaced by the list price. Any other submitted price is kept as is.
- The push path has no equivalent.

#### 1.5 Who may set the price
- Permission `invoices:edit_price` (`TypedPrices::INVOICES`, `app/Support/Pricing/TypedPrices.php:18`). For quotes it is `quotes:edit_price` (`TypedPrices.php:20`).
- The UI enables the typed-price control only for `can(invoices:edit_price)` (`invoice-form.tsx:258`). The typed value is **gross** (`typed_price_with_tax`) and is sent as `unit_price_with_tax` with `price_overridden: true`.
- Server enforcement is `TypedPrices::validate()` (`TypedPrices.php:54-94`), called from `ISR:38`:
  - A line with `price_overridden`, or one that was overridden before, whose price or pin changed: refused unless the user has `invoices:edit_price`.
  - A line without `price_overridden`, from a user who lacks `invoices:edit_price`: its `unit_price` must equal what `preview()` gives for that line (tolerance 0.005), or equal the saved line's price (`TypedPrices.php:65-72, 125-138`).
  - A typed price below net cost is refused unless the user has `invoices:sell_below_cost` (`TypedPrices.php:90, 143-150`).
- Error keys: `validation.price_edit_not_permitted`, `validation.price_below_cost` on `items.N.unit_price`.
- **The push path enforces none of this.** The app must gate it itself, using the user's synced permission list (`/sync/config` → `user.permissions`).

**On the app (decided 2026-11-23):** the app **offers price editing to any user who holds `invoices:edit_price`** (`quotes:edit_price` on a quote) for the pushed store, and never to anyone else. Copy the web's behaviour:
1. Read the permission from `GET /api/v1/config?store_id=…` → `user.permissions` (store-scoped; re-read after switching stores, Part E §3.1).
2. With the permission, the line's price field is editable. The cashier types the price **with tax** under tax-inclusive pricing; convert it to net rounding up (`Money::netFromGross`, Part C §1.1) and mark the line as typed so pricing rules and price-list changes no longer replace it.
3. A typed price below the line's net cost is allowed only with `invoices:sell_below_cost` (§3); otherwise block the line on the device.
4. Without the permission, the price shown is the engine's and is read-only.

The push stores the typed `unit_price` as sent and has no `price_overridden` field, so the device is the only place this rule holds (decision 2: price rules are enforced on the device, credit rules at push).

#### 1.6 Locked prices: removed
Price locking was a flow-stage option and went with the flow engine (#128): `LockedPrices` is deleted and no document step freezes prices. An editable invoice (`can_edit`) may change prices on update under the same permissions as on create.

#### 1.7 Units of measure
No unit conversion or pack pricing exists. Products have a display-only `unit_measure` (`InvoiceItemResource.php:35`); no column or code converts between units. **Quantity on the web form is an integer**: `parseIntegerString`, and the preview validator has `items.*.quantity => integer` (`InvoiceController.php:467`). `POST /invoices` accepts `numeric|min:0.01` (`ISR:145`), and push accepts any quantity > 0 (`ASS:2287-2290`).

---

### 2. Discounts

There is **no document-level discount input**. `invoices.discount_amount` is the sum of the line discounts (§4). Every discount is a line discount, and it comes from up to two sources that are added together: pricing rules and the manual discount.

#### 2.1 Pricing rules (global configuration, no per-line opt-out)
- Model: `app/Models/Tenant/PricingRule.php`. Fields: `rule_type` (`discount_percent` | `discount_fixed` | `special_price`), `value`, `conditions`, `priority`, `is_stackable`, `store_ids`, `payment_types`, `valid_from`, `valid_to`, `is_active`.
- Rules are loaded by `PricingRule::cachedActiveRules()`: active ones that are valid now, ordered by **`priority` DESC, then `id` ASC** (`PricingRule.php:56-66, 121-124`).
- A rule applies when all of these hold (`TIS::ruleApplies`, `TIS:2185-2188`):
  - `isValidAt()`: `valid_from <= now <= valid_to` and `is_active`.
  - `appliesToDocument()`: the store is in `store_ids` (null or `[]` means all stores), and the payment type is in `payment_types` (an empty list, or a null payment type, means allowed) (`PricingRule.php:158-178`).
  - `ConditionEvaluator::matches(conditions, context)`: an `all`/`any` tree of `{field, operator, value}` leaves (`app/Support/Conditions/ConditionEvaluator.php`).
- Context fields available to conditions (`TIS:383-396, 2214-2226`; `app/Support/Pricing/RuleDocumentContext.php`):
  - `client.{id,name,type,tags,tag}`
  - `product.{id,sku,category,tags,tag}`
  - `quantity`
  - `sku_total_quantity`: the sum of quantities of the same SKU across the cart
  - `invoice.{subtotal,total,tags,tag}`: computed from the **submitted** lines before rules run (`calculateBasePreviewTotals`, `TIS:2159-2180`)
  - `store.id`
  - `time.{weekday,hour,month}` on the **tenant clock**
  - `payment.type`
- Rule loop (`TIS:2286-2355`). `effectivePrice` starts at the resolved `unit_price`:
  1. Compute the rule value. For `discount_fixed`, under tax-inclusive pricing the typed (gross) value is converted to net: `value / (1 + r/100)` (`FixedDiscountBasis::toTaxExclusive`, `app/Support/Pricing/FixedDiscountBasis.php:29-40`).
  2. Compute `candidate = max(applyToPrice(effectivePrice, value), 0)`. For `discount_percent` this is `p × (1 − v/100)`; for `discount_fixed`, `max(0, p − v)` **per unit**.
  3. `perUnit = effectivePrice − candidate`. If ≤ 0, skip the rule.
  4. `lineDiscount = Money::precise(perUnit × quantity)`, 4 decimals.
  5. `special_price`: set `unit_price = effectivePrice = candidate` and record discount 0. If stackable, continue. If not, **replace every previously applied rule with this one, reset the rules discount to 0, and stop**.
  6. Stackable discount: add it, set `effectivePrice = candidate` (stacked rules compound), continue.
  7. Non-stackable discount: **replace all earlier rules with this one** (`rulesDiscount = lineDiscount`) and stop.
- Rules are skipped on typed-price lines. On kept lines they are replaced by the saved rules.
- Sync payloads: `GET /sync/pricing-rules` (`ASS:784-835`) returns `id, server_id, name, rule_type, value, conditions, priority, is_stackable, store_ids, payment_types, valid_from, valid_to, is_active, created_at, updated_at`. `/sync/config.pricing.pricing_rules` returns the currently valid active rules with `id, name, rule_type, value, conditions, priority, is_stackable, store_ids, payment_types, valid_from, valid_to` (no `server_id`, `is_active` or timestamps) (`ASC:491-505`).
  - A full pull returns only active rules.
  - A delta pull returns every row with `updated_at > since`, including deactivated ones (`is_active: false`), so filter them yourself.
  - `deleted` is always `[]`, so a hard-deleted rule is never reported.

#### 2.2 Manual line discount
Inputs: `manual_discount_type` (`none` | `percentage` | `fixed`) and `manual_discount_value` (`TIS:2357-2398`):
- `percentage`: `Money::precise(unit_price × quantity × v/100)`, **4 decimals**, the same precision as rules and fixed discounts (`TIS:2376`; test `DesktopParityFixtureTest::test_g_a_typed_percentage_on_prices_that_do_not_divide`: 7% of 3 × 12.1739 = 2.5565). It is taken off the price after `special_price` rules, not off the rule-discounted price.
- `fixed`: a **per-line total** (not per unit), typed in the basis on screen. Under tax-inclusive pricing it is converted to net: `Money::precise(v / (1 + r/100))`.
- Setting `module_settings.invoices.discount_applies_to = base_price`: if the price came from a price list that differs from base, or **any** rule applied (including `special_price`), the manual discount is dropped (`TIS:2366-2374`). The UI resets the manual fields only when the preview returned a `list_price` (`invoice-form.tsx:802-805, 836-839`); when only a rule applied, the server drops the discount but the form keeps its manual fields. With `listing_price` (the default), the manual discount always applies.
- A manual discount is appended to `applied_rules` with `rule_id: null`, `rule_type: manual_percentage | manual_fixed` (`TIS:2384-2397`).
- Quotes use the same formula (`TenantQuoteService::applyPricingRulesToItem`).

#### 2.3 Combining and capping (preview)
1. `totalDiscount = Money::precise(min(rulesDiscount + manualDiscount, quantity × unit_price))` (`TIS:2400`).
2. Cost cap, for users **without** `invoices:sell_below_cost` and a net cost > 0 (`TIS:2406-2417`): `maxAllowed = max((unit_price − netCost) × qty, 0)`. If `totalDiscount > maxAllowed + 0.001`, then `totalDiscount = Money::cents(maxAllowed)` and the line returns `discount_capped: true`.
3. `below_cost` is computed for everyone (`TIS:2423-2427`): `(qty × unit_price − totalDiscount)/qty < netCost − 0.001`.
4. `netCost = stored gross cost / (1 + r/100)` for a percentage rate, where the stored cost is the store's `product_store.cost` if not null, else `products.base_cost` (`app/Support/Pricing/LineCostFloor.php:35-67`; `CostingPolicy::costBasisFromRate`, `app/Support/CostingPolicy.php:97-108`). A fixed-amount or missing rate leaves the cost as stored. The rate is the line's `tax_rate_type`/`tax_rate_value` if it sends a percentage, else the product's (`LineCostFloor::taxRatePercent`, `LineCostFloor.php:98-109`). The app syncs both costs: catalog `stock.cost` and `base_cost` (`ASS:330, 342`), and `GET /config` → `accounting.recoverable_purchase_tax: true` (`CostingPolicy::ISV_RECOVERABLE`, `ASC:80`) tells it that stored costs include tax and must be divided out before the floor.

#### 2.4 Discount settings (`module_settings.invoices`, delivered by `/sync/config.invoices`, `ASC:89-99`)

| key | default | enforced where |
|---|---|---|
| `discount_enabled` | false | **UI only**: shows the discount controls (`invoice-form.tsx:259`) |
| `discount_type` | `percentage` | UI only (which input is shown) |
| `predefined_discount_rates` | [5,10,15,20,25] | UI only, filtered to ≤ threshold unless the user has deep discount (`invoice-form.tsx:318-329`) |
| `discount_display_mode` | `column` | UI only |
| `discount_applies_to` | `listing_price` | server preview (§2.2) |
| `discount_approval_threshold` | null | server: `ISR:367-376` (web), `ASS:2341-2349` (push) |

#### 2.5 Discount permissions (web `POST /invoices`)
- `invoices:apply_discount`. Without it, `ISR::sanitizeItems()` **sets `discount_amount = 0` and `manual_discount_type = none` on every line** (`ISR:181-214`, line 198). The UI also hides the controls (`invoice-form.tsx:259`).
- `invoices:apply_deep_discount` lifts the percentage cap. Without it: `discount_amount / (qty × unit_price) × 100 > threshold + 0.0001` is refused with `validation.discount_exceeds_threshold` on `items.N.discount_amount` (`ISR:367-376`). The figure tested is the **whole** line discount, rules included.
- `invoices:sell_below_cost` lifts the cost floor (§3). Holding one of these two rights never grants the other (spec §5b; test `SellingBelowCostIsItsOwnPermissionTest`).

#### 2.6 Discount permissions (push `POST /api/v1/sync/invoices`)
`ASS::discountAuthorizationErrors()` (`ASS:2316-2353`):
- `invoices:apply_deep_discount` lets everything through.
- **Typed-discount permission.** Only the **manual** part needs `invoices:apply_discount` (`manualDiscountAmount`, `ASS:2365-2381`):
  - percentage: `lineGross × v/100`
  - fixed: `v`
  - a line with **no** `manual_discount_type` key: the whole `discount_amount` (older builds)
  - the figure is clamped to `lineGross`
  - If that amount is > 0 and the user lacks `invoices:apply_discount`, the error is `validation.discount_not_permitted`. Rule discounts need no permission.
- **Approval threshold.** The **whole** line `discount_amount` (rules included, clamped to 0…`lineGross`) is measured against `qty × unit_price`, as on the web. Above `threshold + 0.0001` % the error is `validation.discount_exceeds_threshold` (`ASS:2345-2349`; tests `APushedDiscountNeedsThePermissionToGrantItTest::test_a_rule_discount_past_the_threshold_is_refused`, `::test_a_typed_discount_is_measured_together_with_the_rules_on_its_line`).
- Both errors land on `errors.item_errors.N.discount_amount` with code `invalid` (not retryable), and nothing is written (`ASS:2297-2302`, `ASS:1117-1119`).
- **Always send `manual_discount_type` and `manual_discount_value`.**

---

### 3. Cost floor / minimum price

There is **no minimum-price field**. The floor is the line's net unit cost (§2.3). For a user without `invoices:sell_below_cost`:

| Where | Check | Tolerance | Cost basis |
|---|---|---|---|
| preview | discount capped to the cost (does not refuse) | 0.001 | net (`LineCostFloor::netUnitCost`) |
| `ISR::validateDiscountsRespectCost` (`ISR:305-406`) | `(qty×price − discount)/qty + 0.0001 < netCost` refuses with `validation.discount_below_cost` on `items.N.discount_amount`; applies to typed price and discount alike | 0.0001 | net |
| `TypedPrices::belowCost` | typed `unit_price + 0.0001 < netCost` refuses | 0.0001 | net |
| `TIS::validateDiscountAboveCost` (`TIS:2496-2522`, called at `TIS:703` on create, `TIS:1853` and `TIS:1899` on update) | `price − discount/qty < netCost − 0.01` throws a `ValidationException` on key `items` with a hard-coded English message, not a translation key | 0.01 | **net**: `CostingPolicy::costBasisFromRate(stored cost, LineCostFloor::taxRatePercent([], product))`, so the product's percentage rate only. Stored cost on create is `product_store.cost` else `base_cost` (`TIS:695-699`); on update it is the same store cost, `LineCostFloor::storedUnitCost` (`TIS:1852, 1898`; test `LineCostFloorBasisTest::test_editing_a_line_measures_it_against_the_stores_own_cost`). See F1 |
| push | **none** | – | – |

---

### 4. Tax

#### 4.1 Tax rates
- Model: `app/Models/Tenant/TaxRate.php`. Fields: `tax_rate` (decimal:4), `calculation_type` (`percentage` | `fixed_amount`), `compound`, `rules.exemptions[]`, `is_default`.
- A product points at one rate (`products.tax_rate_id`). There is **one tax per line**. `compound` is stored and synced but **no code path uses it** in the tax computation.
- ISV 15% and 18% are simply two `percentage` rates. An exempt product has no rate, or a 0% rate.
- Sync: `GET /sync/tax-rates` (`ASS:727-776`) returns `id, server_id, name, tax_rate, calculation_type, compound, rules, is_default, created_at, updated_at`. Deletions are always `[]`.
- `/sync/config.accounting.tax_inclusive_pricing` gives the pricing basis (`ASC:79`). `accounting.tax_rate` is a tenant default that the line engine does not use.

#### 4.2 Which rate a line uses
`TIS::resolveItemTax()` (`TIS:2088-2140`), used by preview and web create:
1. If the line carries `tax_rate_type` ∈ {percentage, fixed_amount} **and** `tax_rate_value`, that rate is used (`calculateTaxFromRate`, `TIS:2142-2153`). **Exemptions are not checked.**
2. Else the product's `taxRate` is used, through `calculateProductTax()` (`TIS:2756-2759`), which delegates to `ProductLineTax::amount()` (`app/Support/Pricing/ProductLineTax.php:13-44`). Exemptions **are** checked there.
3. Else the tax is 0.

On web `POST /invoices`, the line `tax_rate_*` keys are not in the rules and `ISR::sanitizeItems()` does not keep them, so they never reach the service. **Save therefore always taxes from the product's rate**, and the payload's `tax_amount` is ignored. Preview accepts `tax_rate_*` (`InvoiceController.php:471-474`), and the form sends them on every line (`invoice-form.tsx:712-721`). See F4.

On push (invoices and quotes), `settleDocumentMoney()` always calls `ProductLineTax::amount()` with the product the line names (`product_server_id`, else `product_id`, which must be a UUID) (`ASS:2013-2026, 2057-2062`). The device's tax fields are not read. A line with no product, or an unknown one, is taxed 0. Tests: `APushedSaleFollowsTheWebsRulesTest::test_the_server_taxes_a_line_from_its_product_whatever_the_device_sent`, `QuoteSyncTest::test_the_products_tax_rate_wins_over_the_one_the_terminal_sent`.

#### 4.3 Exemptions
`TaxRate::hasExemptions()` (`TaxRate.php:103-136`). Rule types:
- `customer_type`
- `product_category`
- `amount_threshold`: line net amount ≥ value
- `location`

The context `ProductLineTax::amount()` passes contains only `quantity`, `amount` (the unrounded net line amount) and `product_category` (`ProductLineTax.php:25-29`). **Only `product_category` and `amount_threshold` can ever match.** This applies to web save, quote save and push alike.

There is **no exempt or exonerated client concept**: no client column and no client-based branch. `subtotal_exonerated` is hard-coded to `0.00` (`InvoiceShowResource.php:249`, `InvoiceResource.php:205`). An "exempt client" can only be modelled by giving its lines exempt products. UNVERIFIED whether any other module offers exoneration; nothing in `app/` does.

#### 4.4 Tax amount per line
`Money::percentageTax(net, r)` (`Money.php:55-65`), reached through `ProductLineTax::amount()` (`ProductLineTax.php:35-43`) or `TIS::calculateTaxFromRate()` (`TIS:2142-2153`). Here `net = max(qty × unit_price − discount, 0)` is unrounded and `subtotal = cents(net)`.
- `percentage`, tax-exclusive: `tax = cents(subtotal × r/100)`.
- `percentage`, tax-inclusive: `tax = max(cents(cents(net × (1 + r/100)) − subtotal), 0)`. The gross line settles first, so the customer pays exactly the shelf price.
- `fixed_amount`: `tax = cents(max(rate × max(qty, 1), 0))`, independent of price. Note that `qty` < 1 still counts as 1.
- `net ≤ 0` with a non-fixed rate gives 0.

#### 4.5 Rounding primitives (`app/Support/Pricing/Money.php`)
- `cents(x)`: strip float noise with `round(|x|×100, 6)`, then round half away from zero. Example: `91.30 × 1.15` gives 105.00, not 104.99 (test `MoneySettlesToCentsTest::test_cents_round_half_away_from_zero_on_the_decimal_the_arithmetic_meant`).
- `precise(x)`: `round(x, 4)`. Used for every discount: rule, manual percentage and manual fixed.
- `netFromGross(g, r)`: ceiling to 4 decimals (§1.1).
- Precision: `unit_price`, cost and `discount_amount` keep 4 decimals. A line's subtotal, `tax_amount` and `total` are whole cents. Document `subtotal`, `tax_amount` and `total` are whole cents, and the document `discount_amount` keeps 4 decimals.

---

### 5. Line and document totals

#### 5.1 Per line (identical in preview, create and push)

```
net        = max(qty × unit_price − discount_amount, 0)        // unrounded
subtotal   = cents(net)
tax        = §4.4(net)                                         // already cents
line.total = cents(subtotal + tax)
```

Sources: `TIS:2429-2433` (preview), `TIS:682-686` (create), `TIS:1844-1848` and `TIS:1890-1894` (update), `ASS:2021-2034` (push).

#### 5.2 Document (create, `TIS:743-799, 830-838`)

```
invoice.subtotal        = cents(Σ line.subtotal)
invoice.tax_amount      = cents(Σ line.tax)
invoice.total           = cents(subtotal + tax_amount)
invoice.discount_amount = precise(Σ min(precise(line.discount), max(qty×unit_price, 0)))
invoice.balance         = total   (0 when the account posting is deferred to a step)
invoice.total_cost      = Σ qty × stored gross cost
```

Before create runs, duplicate lines of the **same product_id are merged** (`consolidateLineItems`, `TIS:2761-2801`, called at `TIS:588`):
- quantities, `discount_amount` and `tax_amount` are added together
- `applied_rules` are concatenated
- the **first line's `unit_price` wins**

The app should not send two lines of the same product with different prices. UNVERIFIED whether the push merges lines; `settleDocumentMoney()` settles each pushed line on its own and no merge call appears in `ASS::createInvoice()`.

#### 5.3 What `preview()` returns (`TIS:541-552`)
- `items[]`: `index, product_id, sku, quantity, unit_price, discount_amount, tax_amount, total, applied_rules, price_before_adjustments, list_price, cost_price (net), cost_price_with_tax (gross), below_cost, discount_capped, price_overridden, unit_price_with_tax`
- `applied_rules[]`: a summary per rule, with `total_discount_amount` in cents and `items_affected`
- `totals`:
  - `gross_subtotal` = cents(Σ cents(qty×unit_price)). This is **net of tax, before discount**: "gross" means before the discount, not tax-inclusive.
  - `subtotal`
  - `discount` = cents(Σ discount)
  - `tax_amount`
  - `total`

#### 5.4 What the show resource returns (`InvoiceShowResource::calculateTotals`, `InvoiceShowResource.php:206-251`)
- `gross_subtotal`, `subtotal`, `discount`, `tax_amount`, `total`. The `total` is the stored invoice total.
- Fiscal buckets by the line's **snapshotted `invoice_items.tax_rate`**:
  - `rate >= 17` goes to `subtotal_18`
  - `rate >= 14` goes to `subtotal_15`
  - anything else (including 0 or null) goes to `subtotal_exempt`
  - `subtotal_exonerated` is always 0
- Each bucket line uses `cents(max(cents(qty×price) − discount, 0))`, which is not the formula in §5.1 (F6).
- There is no per-rate tax breakdown, only a bucket subtotal per rate. Line snapshots on create: `tax_rate` (percentage value, else 0) and `tax_label = "ISV {rate}%"` (empty when the rate is 0) (`TIS:705-711`).
- Per-line display fields: `unit_price_with_tax = round(net × (1+r/100), 4)` and `discount_amount_with_tax = cents(discount × (1+r/100))` (`app/Support/Pricing/LinePrice.php:19-40`, `InvoiceItemResource.php:40-52`).

#### 5.5 Push path (`ASS::settleDocumentMoney`, `ASS:2011-2055`)
Per line:

```
discount = precise(min(discount_amount, max(qty×unit_price, 0)))
net      = max(qty×unit_price − discount, 0)
subtotal = cents(net)
tax      = ProductLineTax::amount(product, net, qty)   // §4.4, from the product's rate
total    = cents(subtotal + tax)
```

The document fields are sums with the same rounding as §5.2. Device-sent `subtotal`, `tax_amount` and `total` are ignored, at line and document level (test `MoneySettlesToCentsTest::test_a_pushed_sale_with_four_decimal_figures_is_stored_in_cents_and_left_fully_paid`).

The line snapshot also comes from the product, never from the pushed item: `tax_rate_id = product.tax_rate_id`, `tax_rate = ProductLineTax::percentage()` (the rate for a percentage rate, else 0), `tax_label = "ISV {rate}%"` or `''` (`ASS:2035-2037`, written at `ASS:1487-1489` for invoices and `ASS:1818-1820` for quotes). A product with a 15% or 18% rate therefore lands in the right fiscal bucket whatever the device sends.

---

### 6. Worked examples (computed with the code's formulas, verified by script)

Line formula: `net = qty×p − d`, `sub = cents(net)`, then tax per §4.4.

#### Example 1: tax-inclusive (`tax_inclusive_pricing = true`), ISV 15%, shelf L580.00, fixed manual discount L10 (test `AFixedDiscountCostsExactlyWhatItSaysTest`)
1. Stored price: `netFromGross(580, 15)` = ceil(504.347826…×10⁴)/10⁴ = **504.3479**
2. Fixed L10 converted to net: 10/1.15 = 8.695652… → `precise` → **8.6957**
3. net = 504.3479 − 8.6957 = 495.6522 → subtotal **495.65**
4. gross = cents(495.6522 × 1.15 = 570.00003) = 570.00 → tax = 570.00 − 495.65 = **74.35**
5. line total **570.00**. The customer pays exactly 580 − 10.

#### Example 1b: same product, qty 3, percentage 10%
- **Manual 10%:**
  - d = precise(504.3479×3×0.10 = 151.30437) = **151.3044**
  - net = 1513.0437 − 151.3044 = 1361.7393 → sub **1361.74**
  - gross = cents(1566.000195) = 1566.00 → tax **204.26**
  - total **1566.00**
- **Rule `discount_percent` 10:**
  - d = precise(50.43479×3) = **151.3044**
  - net = 1361.7393 → sub 1361.74
  - gross = cents(1566.0002) = 1566.00 → tax **204.26**
  - total **1566.00**

The two variants now give the same figures, because a manual percentage keeps 4 decimals like a rule (F3).

#### Example 2: exempt product (no tax rate), the only way to sell to an "exempt client"
Base L100.00, qty 2, non-stackable `discount_percent` rule value 5:
1. candidate = 95, perUnit = 5, d = precise(5×2) = **10.0000**
2. net = 190 → sub **190.00**, tax **0.00**, total **190.00**
3. Show resource: `tax_rate = 0`, so the line goes in `subtotal_exempt` = 190.00

The result is the same under either pricing basis, because a rate of 0 skips every conversion.

#### Example 3: mixed rates, tax-exclusive (`tax_inclusive_pricing = false`)

| line | qty × net price | net | subtotal | tax | line total | bucket |
|---|---|---|---|---|---|---|
| A, 15% | 1 × 91.30 | 91.30 | 91.30 | cents(91.30×0.15=13.695) = 13.70 | 105.00 | subtotal_15 |
| B, 18% | 3 × 45.555 | 136.665 | 136.67 (half away from zero) | cents(136.67×0.18=24.6006) = 24.60 | 161.27 | subtotal_18 |
| C, exempt | 1 × 20.00 | 20.00 | 20.00 | 0.00 | 20.00 | subtotal_exempt |

Document: subtotal = **247.97**, tax_amount = **38.30**, total = **286.27**, discount = 0, `subtotal_15` 91.30, `subtotal_18` 136.67, `subtotal_exempt` 20.00. Under tax-exclusive pricing, tax is taken on the **settled** subtotal (136.67), not on the raw 136.665.

#### Example 4: tax-inclusive, quantity (test `MoneySettlesToCentsTest::test_under_tax_inclusive_pricing_the_customer_pays_the_shelf_price_for_any_quantity`)
Shelf L350 at 15%, stored 304.3478, qty 7:
1. net = 2130.4346 → sub **2130.43**
2. gross = cents(2449.9998) = 2450.00 → tax **319.57**
3. total **2450.00**

---

### 7. Divergences, inconsistencies, open questions

- **F1. The service-level cost check now compares net with net, but still differs in detail.** `TIS::validateDiscountAboveCost()` converts the stored cost with `CostingPolicy::costBasisFromRate(cost, LineCostFloor::taxRatePercent([], product))` (`TIS:2511`), so a price between the net and the gross cost is accepted on save (test `LineCostFloorBasisTest::test_saving_a_price_between_the_net_and_the_gross_cost_is_accepted`; `::test_saving_a_price_below_the_net_cost_is_still_refused`). Remaining differences from the request and preview checks: tolerance 0.01 instead of 0.0001/0.001; it reads only the product's rate, not a line override; and its message is a hard-coded English string on key `items`.
- **F2. A seller without `invoices:apply_discount` loses rule discounts on web save.** `ISR:198` zeroes the whole `discount_amount`, including `discount_percent` / `discount_fixed` rule discounts that preview showed. The push keeps rule discounts and refuses only a typed one (`ASS:2335-2339`). This is decision 3: left as is. Both paths now measure the **whole** line discount against the approval threshold (`ISR:367`, `ASS:2345`). `special_price` rules survive either way, because they change the price.
- **F3. Resolved: a manual percentage discount keeps 4 decimals.** `TIS:2376` uses `Money::precise`, like rules and fixed discounts and like spec §9 (decision 6). Quotes do the same. The old one-cent gap in Example 1b is gone. Desktop and mobile calculators must use 4 decimals here too; parity scenarios `GT7-*` and `GT125-*` in `DesktopParityFixtureTest` pin it.
- **F4. Exemptions apply on save but not in preview.** A product rate with `rules.exemptions` is honoured by web save, quote save and push (all go through `ProductLineTax::amount()`), but preview skips exemptions whenever the line sends `tax_rate_type` / `tax_rate_value` (`TIS:2110-2118`), which the form does for every line (`invoice-form.tsx:712-721`). So preview can show tax that save then stores as 0. UNVERIFIED in a running tenant.
- **F5. Document "Detalle" vs the client's price list.** In preview, a document `price_list_id: null` (key present) skips the client's list. On save, `resolveEffectivePriceList()` with a null document list falls back to the client's list (`TIS:2699`), and reconciliation (§1.4) swaps a base-priced line back to the client's list price. UNVERIFIED (no test covers this combination).
- **F6. The show-resource subtotal formula differs from create.** It uses `cents(cents(q×p) − d)` instead of `cents(q×p − d)` (`InvoiceShowResource.php:223-224`), which can differ by a cent in edge cases. The show `total` is the stored one, so the buckets can disagree with `total − tax` by a cent.
- **F7. Totals in the frontend fallback.** `calculateInvoiceSummary` (`resources/js/pages/invoices/utils.ts:705-735`) and `calculateTaxAmount` (`invoice-form.tsx:523-549`) apply no cents rounding and ignore `tax_inclusive_pricing`. They are shown only while a preview is stale or failed; the server totals replace them. Do not port them as the reference.
- **F8. Preview vs stored discount precision.** Preview returns `totals.discount` in cents; the stored `invoices.discount_amount` keeps 4 decimals.
- **F9. What the push still takes from the device.** Push recomputes tax and every total from the product's rate (§5.5). It still stores the device's `unit_price` and `discount_amount` as sent (after clamping and rounding), and checks no cost floor, no `edit_price`, and no price-list reconciliation. The app is the only line of defence for those rules on that path.
- **F10. Dead or partial settings.**
  - `pricing_settings.round_totals` is saved and exposed (`HandleInertiaRequests.php:124`), but nothing in the invoice computation reads it.
  - `TaxRate.compound` is unused in the tax computation.
  - The `customer_type` and `location` exemption types can never match.
  - `discount_enabled`, `discount_type` and `predefined_discount_rates` are not enforced by the server.
- **F11. Sync deletions.** Sync deletions are never reported for pricing rules or tax rates (`deleted: []`). A rule deleted on the server stays in the app's local store until a full re-pull.
- **Resolved question (decision 1).** The spec (§9, `claudedocs/system-specs.md:238`) says "the backend stores what it is given". That holds for `unit_price`, `discount_amount` and `applied_rules` on both paths. It does **not** hold for tax and totals: the web save and the push both recompute them from the product's rate. The server's tax is canonical; the device's tax figures are for display only. The spec text has not been updated to say this.

---


# Part D — Payments, cash register and financed credits


Scope: what happens to money when a sales invoice is written. Verified against the working tree of
branch `fix/checkout-parity` on top of main `9bc836de` (2026-11-23). Where docs and code disagree, the
code is stated and the doc is flagged. Cross-references: invoice creation, numbering and stock
(**Core flow** section); prices, tax and discounts (**Pricing** section); client selection, salesman and
credit limits (**Clients** section); `/api/v1/config` and settings (**Config/Sync API** section).

All paths are relative to the repo root. Abbreviations: `TIS` = `app/Modules/Invoices/Services/TenantInvoiceService.php`,
`ISR` = `app/Modules/Invoices/Http/Requests/InvoiceStoreRequest.php`, `ASS` = `app/Services/AppSyncService.php`,
`ASC` = `app/Http/Controllers/Api/AppSyncController.php`, `TPS` = `app/Modules/Payments/Services/TenantPaymentService.php`.

---

### 1. Mental model (read this first)

1. **An invoice and its payment are two separate things.** On the web, `POST /invoices` creates the
   invoice with *no money*; payment is a second request, `POST /invoices/{id}/payments`. On the sync
   push (`POST /api/v1/sync/invoices`) one document may carry an optional `payment` object, and the
   invoice and the payment are written in one transaction.
2. **`payment_type` is a term, not a tender.** `payment_type` on the invoice is `cash` (pay now,
   due today) or `credit` (pay later, `due_in_days`). The tender (cash, card, transfer...) is the
   `method` on each payment row.
3. **One payment request = one tender (+ optional store credit).** There is no split-tender array
   on the invoice payment endpoint. Splits are made by posting several payments; only the restaurant
   checkout takes a `tenders[]` array and loops over it (section 3.6).
4. **Financed credits (installments) are not created at checkout.** They are a separate post-sale
   (or pre-sale, from a quote) web workflow in `app/Modules/Credits`. Apps have no API for it.
5. **"Client advances" do not exist as a module.** `app/Modules/Advances` is *employee* salary
   advances (payroll). The client-side equivalent is **store credit** (`clients.store_credit_balance`,
   liability account `2140`), which is both spendable at checkout and created from over-payment.
6. **Cash management (registers) is a tenant feature** (`CashManagement`). When it is off, every
   register rule in this section is skipped (`RegisterDuty::enabled()`,
   `app/Support/CashFlow/RegisterDuty.php:225-230`).
7. **Taking money needs `invoices:add_payment` everywhere**: the web payment route, the web
   "take payment" action and post-save dialog, the till collect, and a payment embedded in a push
   (section 8).

---

### 2. Invoice payment terms (`payment_type`, `due_in_days`)

#### 2.1 Fields

| Field | Values | Web enforcement |
|---|---|---|
| `payment_type` | `cash` \| `credit` | `Rule::in` at `ISR:112`; unknown values are sanitized to `cash` first (`ISR:278-285`) |
| `due_in_days` | `0` for cash; for credit one of `CreditSettings::acceptedDays()` and never `0` | `ISR:113-121`; forced to `0` when not credit (`ISR:80-82`) |
| `status` | defaults to `sent` when empty | `ISR:87` |

When the client sends nothing, the invoice type's defaults fill `payment_type`/`due_in_days`
(`mergeTypeDefaults`, `ISR:63-73`). The due date is computed server-side:
`due_date = tenant-today + due_in_days` (`TIS:580-584`).

#### 2.2 Who may choose (permission override, applied silently on the web)

`App\Support\Invoices\CreditTermsPolicy::apply()` (`app/Support/Invoices/CreditTermsPolicy.php:24`), called
from `ISR:83`:

| User holds | Effect |
|---|---|
| no `invoices:set_payment_type` | `payment_type` forced to `cash` on a new invoice (existing invoice keeps its own) |
| `invoices:set_payment_type`, chose `credit`, no `invoices:set_credit_days` | `due_in_days` forced to `CreditSettings::defaultTerm()` (or the existing invoice's term) |
| both | values as sent (still validated against the accepted list) |

On the web this is an override, not a validation error: the server replaces the values without
telling the client. The sync push does **not** override; it refuses the sale (section 2.5). Either
way the app should hide the controls the user cannot use.

#### 2.3 Accepted credit days

`App\Support\Invoices\CreditSettings` (`app/Support/Invoices/CreditSettings.php`), settings under
`module_settings.invoices`:

- `credit_terms` (default `[15,30,45,60,90]`, `:17`), `credit_default_term` (default 30; when it is not
  in the list the first listed term is used, `:33-38`).
- `credit_exact_due_date` on: any day `1..max(credit_terms)` is accepted (`:59-70`, `:77-86`).
- `sanitize()` replaces an unacceptable value with the default term before validation (`:88-93`).
- The same settings reach apps in `GET /api/v1/config` → `invoices.credit` =
  `CreditSettings::forFrontend()` `{terms, default, maxTerm, exactDueDate, requiresAuthorization}`
  (`ASC:97`, `CreditSettings.php:143-152`). See **Config/Sync API**.

#### 2.4 Extra rules for a credit sale (web and push)

| Rule | Error key | Web | Push |
|---|---|---|---|
| Client must have a phone and an address (`street` or `city`), via `CreditSettings::missingContactFields()` (`CreditSettings.php:123-138`) | `client_id` (`validation.client_contact_required_for_credit`) | `ISR:408-435` | `ASS:1602-1606` |
| A typed walk-in client name (`client_name`) cannot buy on credit | `payment_type` (`validation.typed_client_cannot_use_credit`) | `ISR:441-451` | `ASS:1584-1586` |
| `credit_requires_authorization` on: billing client needs `credit_allowed` | `payment_type` (`validation.credit_not_authorized`) | `CreditSettings.php:95-118`, called at `TIS:767` | `ASS:1598` |
| Credit limit (see **Clients** section; a `credit_limit` of null, 0 or less is unlimited, `Client::hasCreditLimit()`, `app/Models/Tenant/Client.php:635-640`) | `payment_type` (`validation.credit_limit_exceeded`) | `TIS:765-777` | `ASS:1608-1615` |

When the invoice type has a document step with `allows_payment`, `InvoiceAccountPosting::defersToStep`
is true (`app/Services/InvoiceAccountPosting.php:26-34`): the invoice is created `account_pending` with
balance 0, and the credit limit is checked when the account is posted on arrival at a paying step
(`InvoiceAccountPosting::post`, `:43-74`, called from `app/Services/DocumentSteps/StepArrivalEffects.php:49-51`).
On the web the `credit_allowed` check is also skipped at creation for such a type (`TIS:766`); the
contact and typed-client rules (Form Request) are not. On the push only the limit check is skipped
(`checkLimit: ! $accountDeferred`, `ASS:1402-1404`); `credit_allowed`, contact and typed-client still
run. See **Core flow**.

#### 2.5 Sync push difference

`AppSyncService::createInvoice()` (`ASS:1362-1569`) takes `payment_type` as sent (`ASS:1382`, default
`cash`). Any value other than `cash` or `credit` refuses the sale as `invalid`, with
`errors.payment_type` = `messages.app_sync.payment_type_invalid` (the web silently turns it into `cash`; test
`APushedSaleIsFiledUnderItsTypeTest::test_a_payment_type_other_than_cash_or_credit_is_invalid`). `due_date` and `issue_date` are stored as sent (`ASS:1413-1414`). When `issue_date` is
absent it defaults to the tenant's calendar date (`TenantTime::today()`), as on the web. Send the date
the sale was made: a sale synced the next morning keeps the day it was rung up.

For `payment_type = credit` the push runs `assertPushedCreditIsAllowed()` (`ASS:1578-1616`) inside the
transaction, after the totals are settled and with the client row locked (`lockForUpdate`, `ASS:1376`).
Each refusal is a `ValidationException`, reported as code `rejected`, and nothing is written:

| Check (in order) | Error key | Message |
|---|---|---|
| user lacks `invoices:set_payment_type` | `payment_type` | `messages.app_sync.credit_not_permitted` |
| `client_name` filled | `payment_type` | `validation.typed_client_cannot_use_credit` |
| days from `issue_date` (default today, see above) to `due_date` are missing, unparseable, `< 1`, or not accepted by `CreditSettings::accepts()` | `due_date` | `messages.app_sync.credit_days_invalid` |
| days `!= CreditSettings::defaultTerm()` and user lacks `invoices:set_credit_days` | `due_date` | `messages.app_sync.credit_days_not_permitted` (`:days` = default term) |
| `credit_requires_authorization` on and billing client not `credit_allowed` | `payment_type` | `validation.credit_not_authorized` |
| client lacks phone or address (`street`/`city`) | `client_id` | `validation.client_contact_required_for_credit` |
| `total - availableCredit > 0.01` (skipped when the type defers the account) | `payment_type` | `validation.credit_limit_exceeded` |

Days are computed by `pushedCreditDays()` (`ASS:1646-1656`) as whole days between the two dates. The
push sends `due_date`, not `due_in_days`. Where the web silently forces cash or the default term
(2.2), the push refuses instead. Pinned by `tests/Feature/Sync/APushedSaleFollowsTheWebsRulesTest.php`.

---

### 3. Taking payment (tenders)

#### 3.1 Endpoints

| Path | Route / guard | Body validated by | Service |
|---|---|---|---|
| Web: `POST /invoices/{invoice}/payments` | middleware `register`, `permission:invoices:add_payment`, `once` (`routes/tenant.php:973-975`) | `InvoicePaymentStoreRequest` | `TenantPaymentService::createInvoicePayment()` |
| Sync push: `payment` inside each `POST /api/v1/sync/invoices` document | `auth:sanctum`; push needs `invoices:create` (`ASS:1075`, `:1090-1096`); a non-empty `payment` also needs `invoices:add_payment` (`ASS:1076`, `:1108-1114`) | `validateInvoiceData` checks only that `method` and `account_id` are present (`ASS:1966-1970`); the rest is the service | same service, inside `RegisterDuty::replaying()` (`ASS:1535-1557`) |
| Till collect: `POST /api/v1/sync/invoice-payments` | `invoices:add_payment` (`ASC:419-428`) | `CollectInvoicePaymentFromDeviceRequest` | same service, **not** replaying (`ASS:1279-1317`) |
| Credit down payment / installment payment | web only, section 5 | none (`$request->all()`) | same service |
| Restaurant check | web only, section 3.6 | `PayCheckRequest` | same service, once per tender |

Every path ends in `TenantPaymentService::createInvoicePayment()` (`TPS:169-375`), so its rules are
the contract.

#### 3.2 Payment payload

| Field | Meaning | Rule |
|---|---|---|
| `amount` | money applied to the invoice in this tender (excludes store credit) | `numeric min:0` (`InvoicePaymentStoreRequest.php:19`) |
| `store_credit_amount` | client store credit applied in the same request | `numeric min:0` (`:20`) |
| `method` | `cash`, `bank_transfer`, `check`, `credit_card`, `debit_card`, `store_credit`, `other` | required when `amount > 0` (`:26-31`; list `app/Support/Payments/PaymentMethods.php:15-23`) |
| `account_id` | deposit account (cash or bank account, from `GET /api/v1/config` → `payments.accounts`) | required when `amount > 0`, must exist (`:32-37`) |
| `cash_tendered` | notes handed over, cash only | see 3.3 |
| `amount_received` | what was handed over for a non-cash tender (only used for excess, 3.4) | `numeric min:0` |
| `excess_to_store_credit` | keep the excess as store credit instead of change | boolean |
| `change_amount` | accepted but **ignored**: the server computes change (`TPS:300`) | — |
| `cash_session_id` | the register the cash goes into | `uuid` (`:38`), checked in 4.2 |
| `payment_date` | defaults to tenant today (`TPS:771-778`) | `date` |
| `reference_number`, `notes`, `attachment_batch_id` | free text / attachments | `max:100` for reference |

#### 3.3 Validation rules (in order)

| # | Rule | Error key | Where |
|---|---|---|---|
| 1 | `amount + store_credit_amount > 0` | `amount` | `InvoicePaymentStoreRequest.php:52-54`, `TPS:211-217` |
| 2 | Cash: `cash_tendered > 0` when `amount > 0` | `cash_tendered` | `InvoicePaymentStoreRequest.php:60-62` (web only) |
| 3 | Cash: `cash_tendered + 0.01 >= amount` (no short tender) | `cash_tendered` | `:64-66` (web only) |
| 4 | Cash with `amount = 0` (store credit covers it): `cash_tendered` must be 0 | `cash_tendered` | `:68-70` (web only) |
| 5 | Non-cash: `cash_tendered` must be 0 | `cash_tendered` | `:71-73` (web only) |
| 6 | Credit-type invoice in `draft` cannot be paid (a cash draft can) | `invoice` | `TPS:185-191` |
| 7 | Cancelled invoice cannot be paid | `invoice` | `TPS:193-197` |
| 8 | Already fully paid (`Invoice::isFullyPaid()`, schedule-aware) | `invoice` | `TPS:199-203`, `app/Models/Tenant/Invoice.php:996-1007` |
| 9 | Document step must allow payment: a type with paying steps takes money only while the invoice is on one of them (`DocumentPaymentGate` → `DocumentStepService::allowsPayment`) | `invoice` (`messages.errors.document_stage_no_payment`) | `TPS:205-209`, `app/Support/Documents/DocumentPaymentGate.php:22-25`, `app/Services/DocumentSteps/DocumentStepService.php:375-380` |
| 10 | **No overpayment of the invoice:** `amount + store_credit_amount - getCollectibleBalance() <= 0.01` | `amount` (`validation.payment_exceeds_balance`) | `TPS:224-232`; collectible = credit schedule's outstanding installments when a schedule exists, else invoice balance (`Invoice.php:975-986`) |
| 11 | `account_id` exists | `account_id` (`validation.account_not_found`) | `TPS:239-253` |
| 12 | `method` in `PaymentMethods::ALL` | `method` (`validation.payment_method_invalid`) | `TPS:255-259` |
| 13 | Account type fits the method: `cash`/`store_credit` → `is_cash_account`; `bank_transfer`/`check`/`credit_card`/`debit_card` → `is_bank_account`; `other` → either | `account_id` | `TPS:780-796` |
| 14 | Register rules (section 4) | `cash_session` / `cash_session_id` | `TPS:264-274` |
| 15 | Store credit needs a linked client and enough balance (`store_credit_balance + 0.01 >= store_credit_amount`) | `store_credit_amount` | `TPS:283-295` |
| 16 | Store-credit liability account `2140` must exist | `store_credit_amount` | `TPS:724-735` |

Rules 2-5 live only in the web Form Request. The sync push and the till collect bypass it, so a
short cash tender is not refused there; change is simply `max(tendered - amount - excess, 0)`.

Duplicate protection on the web: `once` middleware refuses the same user + path + body within 12 s
with key `duplicate` (`app/Http/Middleware/RefuseRepeatedMoneyRequest.php`). Device paths use
`client_uuid` idempotency instead (sections 6, 7).

#### 3.4 Change, over-payment and store credit

Server computation (`TPS:298-307`, `:743-754`):

```
excess   = excess_to_store_credit && client ? max(round(received - amount, 2), 0) : 0
           where received = cash_tendered (cash) or amount_received (non-cash)
change   = cash ? max(cash_tendered - amount - excess, 0) : 0
payment_details = { cash_tendered, change_given: change }   (cash only)
```

- The invoice can never be over-paid (rule 10). Over-payment exists only as **tendered beyond the
  applied amount**: cash beyond it is change, unless the cashier keeps it as store credit.
- Kept excess is posted by `StoreCreditDeposit::deposit()`
  (`app/Modules/AccountReceivables/Services/StoreCreditDeposit.php:22-38`): Dr deposit account /
  Cr `2140` (when `Accounting` is on), a `DEPOSIT` cash movement into the same register (when
  `CashManagement` is on), and `client.store_credit_balance += excess` (billing client for a contact).
- Web UI defaults (`resources/js/pages/invoices/show.tsx:529-553`): applied amount for cash is
  `min(cash_tendered, balance - store_credit)`; excess is kept as store credit by default for
  **non-cash** tenders and given as change by default for **cash**; the toggle is shown only when the
  invoice has a client and excess > 0.009. The submit button is disabled while the allocation exceeds
  the balance or a deposit account is missing (`:561-579`).
- The sync push forwards neither `excess_to_store_credit` nor `amount_received`
  (`ASS:1541-1556`), so a pushed sale cannot bank excess as store credit; the till
  collect does not either (`ASS:1300-1310`).

#### 3.5 Partial payment, balance, status

After each payment row, `Invoice::updatePaymentStatus()` (`app/Models/Tenant/Invoice.php:1073-1106`):

| Condition | `status` |
|---|---|
| paid ≥ total − 0.01 and no credit schedule still owes | `paid` |
| paid > 0 | `partial` |
| nothing paid and `due_date` past | `overdue` |
| otherwise | `sent` (or stays `draft`) |

`balance = max(0, total − payments − refund write-offs)`. A `cash` invoice may be left with a balance
(nothing forces full payment at checkout); it then shows up in the till's pending collections
(section 7). Web: after creating a `cash` invoice a user holding `invoices:add_payment`
(`PendingActionResolver::COLLECT_PERMISSION`) is redirected to `/invoices/{id}?open_payment=1`, which
opens the payment dialog prefilled with the full balance
(`app/Modules/Invoices/Http/Controllers/InvoiceController.php:183-199`). A receipt auto-prints only
when a `cash` invoice is fully paid (`app/Modules/Payments/Http/Controllers/InvoicePaymentController.php:53-57`).

#### 3.6 Split tenders

- Invoice payment endpoint: one tender plus optional store credit per request. A two-tender sale is
  two requests (each subject to rule 10 against the remaining balance).
- Sync push: one `payment` object per invoice (`ASS:1531-1535`). **A pushed sale cannot
  carry two tenders.** A second tender would have to be a later `/sync/invoice-payments` call.
- Restaurant checkout only: `tenders[]` (1-6 entries, `PayCheckRequest`), the sum must match the
  invoice total within `TENDER_TOLERANCE` (0.05), the last tender absorbs the rounding, and each tender
  is its own `createInvoicePayment()` call (`app/Modules/Restaurant/Services/TenantCheckoutService.php:114-148`).

#### 3.7 What a payment writes (side effects an app must expect)

Per tender (`persistInvoicePayment`, `TPS:665-722`): a `payments` row
(`type = invoice_payment`, `processed_by`/`user_id` = the operator, `sync_key`), an `invoice_payments`
allocation row, then event `ReceivablePaymentRecorded`, whose listeners do:

| Listener | Effect |
|---|---|
| `CreateReceivablePaymentJournalEntry` (feature `Accounting`) | Dr deposit account; Cr `1130` A/R for principal; Cr `4210` interest and `4230` (fallback `4210`) late fees when the payment settles credit installments (`app/Listeners/Accounting/CreateReceivablePaymentJournalEntry.php:30-113`). A store-credit leg debits `2140`. |
| `RecordReceivablePaymentCashMovement` (feature `CashManagement`) | `INVOICE_PAYMENT` IN movement for every non-store-credit tender (section 4.4) |
| `AllocatePaymentToInstallments` (feature `Credit` granted, `payment_type = credit`, live credit) | spreads the payment over installments oldest-first (section 5.4) |
| notifications | seller/payment-received triggers |

Then `client.balance -= amount + store_credit_amount` (clamped at 0, billing client) and
`client.store_credit_balance -= store_credit_amount` (`TPS:332`, `:358`;
`app/Models/Tenant/Client.php:584-631`). The invoice gets meta flag `has_payments` (`TPS:365`).

---

### 4. Cash register duty

Two rules, both in `App\Support\CashFlow\RegisterDuty` (`app/Support/CashFlow/RegisterDuty.php`).
"Open" means `cash_sessions.status = 'open'` (`CashLedger::POSTABLE_STATUSES`,
`app/Support/CashFlow/CashLedger.php:29`); a session that has submitted its count no longer takes money.

#### 4.1 Rule 1: an on-duty person must have their own register open

- **On duty** = the user is on the `authorizedUsers` list of an active `CashDrawer` in that store
  (`RegisterDuty::isOnDuty`, `:79-90`). Everyone else (supervisor, accountant) is exempt from rule 1.
- **Applies to every tender and to writing the document**, credit sales included.
- Enforced:
  - at the door by middleware alias `register` (`app/Http/Middleware/RequireOpenRegister.php`) on
    `POST /invoices` (`routes/tenant.php:950-953`), `POST /invoices/{id}/convert` (`:957-959`),
    `POST /invoices/{id}/payments` (`:973-975`), credit down payment and credit payments, and other
    money routes; the list is pinned by `EveryMoneyRouteAsksForARegisterTest`;
  - again in the services: `TenantInvoiceService::ensureCashSessionIfRequired()` (`TIS:2929-2947`)
    and `TPS:270`.
- Error: key `cash_session`, message `messages.cash_management.own_register_required`
  (`RegisterDuty.php:112-116`).
- Web pages for invoice create/edit receive a `registerDuty` prompt payload (drawers the user can open,
  or who holds the register) when one is owed and the user holds `cash_management:open_session`
  (`app/Support/CashFlow/RegisterDutyPrompt.php`, `InvoiceController.php:146`, `:275`).

#### 4.2 Rule 2: physical cash needs an open register

Applies to **anyone**, but only to `method = cash` with `amount > 0` (`TPS:272-274`).
Card, transfer, check, other and store credit need no register.

`RegisterDuty::assertCashHasARegister($storeId, $cashSessionId)` (`RegisterDuty.php:161-207`):

| Situation | Result |
|---|---|
| `cash_session_id` sent and it is an open session in the invoice's store (anyone's) | posts there |
| `cash_session_id` sent, not open / not in the store | `cash_session_id` error (`named_register_not_open`) |
| nothing sent, no open register in the store | `cash_session` error (`messages.payments.cash_session_required`) |
| nothing sent, exactly one open register | posts to it (supervisor sells into the cashier's till) |
| nothing sent, several open, one is the caller's | posts to the caller's |
| nothing sent, several open, none the caller's | `cash_session_id` error (`which_register`, with `:count`) |

The store is the invoice's `store_id` (`TPS:264`). The web invoice payment
dialog does not send `cash_session_id` today (no occurrence in `resources/js/pages/invoices/show.tsx`),
so the web relies on the table's fallbacks; the doc notes the two-register chooser is not built
(`claudedocs/app-cash-session-flow-proposal.md` §5.2, B3).

#### 4.3 Setting `require_open_register` (document, not payment)

`module_settings.invoices.require_open_register` (default false). When on, writing a **cash**
invoice also requires rule 2 to be satisfiable in the store (any open register), even if no payment
is taken (`TIS:2936-2946`). Exposed to apps in `/api/v1/config`
(`invoices.require_open_register`, `ASC:96`) and `GET /api/v1/register`
(`require_open_register`). **Not enforced on the sync push** (`createInvoice` never calls it).

#### 4.4 Where the cash movement lands

`RecordReceivablePaymentCashMovement::handle()` (`app/Listeners/CashManagement/RecordReceivablePaymentCashMovement.php:28-81`):

- Skipped for `store_credit` and zero amounts; one movement per payment (idempotent on the payment id,
  voided ones ignored).
- With a `RegisterClaim` (sync push) and either the claim holds or the tender is cash →
  `CashLedger::recordClaimed()` (section 6.3).
- Otherwise `CashLedger::record()` with the register chosen by rule 2 (web, till collect), or, when
  none was chosen (non-cash), the **custody** session: the operator's own open register, else the
  store's only open register, else none (`CashLedger.php:40-56`, `:78-96`). A movement with no session
  counts toward no register's total.
- `recorded_by` = operator; `cash_session_id` = drawer. They are different people by design.

#### 4.5 Device register endpoints (`/api/v1/register`, `app/Http/Controllers/Api/AppRegisterController.php`, `app/Modules/CashManagement/Services/DeviceRegisterService.php`)

| Call | Guard | Behaviour |
|---|---|---|
| `GET /api/v1/register?store_id=` | store access; **not** feature-gated | returns `enabled`, `on_duty`, `require_open_register`, `own_session`, `store_sessions` (all open registers in the store), `openable_drawers` (only when no own session) (`DeviceRegisterService.php:27-48`) |
| `POST /api/v1/register/open` | feature `CashManagement`, `cash_management:open_session` | body `store_id`, `drawer_id`, `opening_amount`, optional `opening_denominations[{denomination,count}]` (must add up), `notes`, `client_uuid`. Opens in the caller's name only; idempotent on `client_uuid` → `cash_sessions.sync_key` (`:50-85`). Drawer of another store → `drawer_id` error. |
| `POST /api/v1/register/{id}/close` | feature `CashManagement`, `cash_management:close_session` | body `counted_amount`, `denominations` (breakdown rules as on the web), `notes`. Only the caller's own session (else 403 `close_other_not_allowed`). Retry with the same count after it was counted returns the session; a different count falls through to `session` error `session_not_open` (`:87-115`). Expected amount and variance are returned only once counted (blind count, `:117-135`). |

Payload of a session: `id`, `session_number`, `store_id`, `status`, `drawer{id,identifier,name,deposit_account_id}`,
`cashier_id`, `opened_at`, `opening_amount`, `closed_at`, `closing_amount`, `expected_amount`, `variance`.
Use the drawer's `deposit_account_id` as the cash `account_id`.

#### 4.6 Decision table for an app at checkout (CashManagement on)

| User state (from `GET /register`) | Tender | Do |
|---|---|---|
| `on_duty` and no `own_session` | any | Block selling (web refuses with `own_register_required`); offer `openable_drawers` |
| `own_session` open | cash | send `cash_session_id = own_session.id`, `account_id = drawer.deposit_account_id`, `cash_tendered` |
| `own_session` open | card/transfer/check/other | send `cash_session_id` too (shift record), bank `account_id` |
| not `on_duty` | cash | allowed only into one of `store_sessions`; with several, the user must pick (web error `which_register`) |
| not `on_duty`, `store_sessions` empty | cash | hide cash; sell on credit, card, or leave the cash sale unpaid for the till to collect (section 7) |
| any | store credit only | no register needed for the money; rule 1 still applies to the person |
| user lacks `invoices:add_payment` | any | push the sale with no `payment`; a push that embeds one is refused (`rejected`, section 6.2) |

---

### 5. Financed invoices (credits)

#### 5.1 What the checkout sends

**Nothing credit-specific.** A financed sale is an ordinary invoice with `payment_type = credit`
(and its `due_in_days`). The installment schedule is attached afterwards by the Credits module
(feature `Credit`, routes `routes/tenant.php:1740-1793`, web only; no `/api/v1` route mentions
credits). `CreditService::sourceFor()` refuses an invoice that is not `payment_type = credit`
(`messages.credits.not_credit_type`) or is `draft`/`cancelled`/`refunded` (`invoice_not_issued`), or
already has a non-cancelled credit (`already_has_terms`) (`app/Modules/Credits/Services/TenantCreditService.php:142-181`).

A credit can instead start from a **quote** (draft, nothing moves); recording its down payment converts
the quote to a `credit` invoice through `convertToInvoice()` (`TenantCreditService.php:335-382`).

#### 5.2 Lifecycle and the down payment (prima)

`draft → pending_approval → approved → partial → completed` (+ `defaulted`, `cancelled`); spec §10.

1. `POST /credits` (`credits:create`, body `CreditStoreRequest`: `invoice_id` or `quote_id`,
   `credit_num_installments`, `credit_frequency`, `credit_interest_rate`, `credit_interest_type`
   `flat|declining_balance|level_payment`, `credit_rate_convention`, late-fee fields,
   `credit_down_payment_basis` `percent|amount`, `credit_down_payment_value`,
   `credit_override_minimum_deposit`). Locked policy fields are overwritten server-side
   (`CreditPolicy::enforceLocks`). An invoice source starts `pending_approval`; a quote source `draft`
   (`TenantCreditService.php:267-297`).
2. Prima amount: percent rounds **up** to the cent, capped at the total (`:207-219`).
3. Down payment `POST /credits/{id}/down-payment` (`register`, `invoices:add_payment`,
   `routes/tenant.php:1760-1762`) takes an ordinary invoice payment payload (section 3.2) through
   `createInvoicePayment()` (`:335-358`). A down payment taken on the invoice page before terms exist
   also counts (payments already allocated reduce the principal).
4. Approval `POST /credits/{id}/approve` (`credits:approve`): refused while
   `max(down_payment_amount, ceil(total × minimum_deposit_percent)/100) − paid > 0.009`
   (`deposit` error `down_payment_missing`); `credits:override_deposit` waives only the tenant minimum,
   never the agreed prima (`:387-413`). Then the schedule is drawn over `financeablePrincipal()` by
   `CreditScheduleCalculator`, `total_interest` is added to the client's balance (`:415-458`).
5. With `module_settings.credits.require_approval` off, saving terms on an invoice or recording a
   sufficient prima approves in the same step (`:291-293`, `:352-354`). Code default is **off**
   (`app/Support/Credits/CreditPolicy.php:67`); `minimum_deposit_percent` default 0 (`:66`).

#### 5.3 Effects on the invoice once financed

- Collectible balance = sum of outstanding installment balances (principal + interest + fees), not
  `invoice.balance` (`Invoice.php:975-986`); `isFullyPaid()` consults the schedule (`:996-1007`).
  So rule 10 (no overpayment) is measured against installments once a schedule exists.
- An invoice with a non-cancelled credit cannot be edited or cancelled (spec §10; see **Core flow**).

#### 5.4 Paying installments

- Any payment on a `credit` invoice with a live credit is allocated oldest installment first by
  `AllocatePaymentToInstallments` (`app/Listeners/Credits/AllocatePaymentToInstallments.php:36-127`),
  split fee/interest/principal in the credit's `allocation_order`.
- Choosing specific installments needs `credits:allocate` (receivables page only;
  `app/Modules/AccountReceivables/Services/TenantAccountReceivableService.php:863-880`).
- `POST /credits/{id}/payments` (`register`, `credits:update`) can put the excess over what is due
  today against capital with `apply_excess = capital` and `credits:capital_payment`
  (`app/Modules/Credits/Http/Controllers/CreditController.php:88-139`).

---

### 6. Sync push: `POST /api/v1/sync/invoices` with a payment

Implemented in `AppSyncService::pushInvoices()` / `createInvoice()` (`ASS:1063-1162`, `:1361-1568`).
Pinned by `APushedSaleIsWrittenOnceWithItsPaymentTest`, `SyncedCashLandsInTheRegisterItClaimedTest`,
`APushedSaleFollowsTheWebsRulesTest` and `APushedSaleIsFiledUnderItsTypeTest` (all in `tests/Feature/Sync/`).

#### 6.1 Document fields that matter here

| Field | Use |
|---|---|
| `client_uuid` (else `local_id`, else `id`, ≤100 chars) | idempotency key → `invoices.sync_key` (`ASS:2123-2134`) |
| `payment_type`, `issue_date`, `due_date` | stored as sent; a `credit` sale must pass the credit rules (section 2.5) |
| `invoice_type_id` | the type the sale is filed, numbered and stepped under; null/absent = `InvoiceType::systemDefault()` (`pushedInvoiceType`, `ASS:1622-1633`). See **Core flow** |
| `cash_session_id` (top level, not inside `payment`) | the register the device claims (`ASS:2085-2090`) |
| `occurred_at` | device time of sale; clamped to server now (`ASS:2067-2083`); becomes the cash movement's `recorded_at` and the default `payment_date` |
| `payment.method`, `payment.account_id` | **both required when `payment` is non-empty**; if either is missing the whole sale is refused as `invalid` with `errors.payment` = `messages.app_sync.payment_incomplete`, and nothing is written (`ASS:1966-1970`) |
| `payment.amount` | defaults to the server-computed invoice total, rounded to cents (`ASS:1545`) |
| `payment.store_credit_amount`, `cash_tendered`, `payment_date`, `reference_number`, `notes`, `payment_details` | forwarded (`ASS:1546-1553`) |

#### 6.2 Outcomes

Checks run in this order (`ASS:1082-1158`):

| Case | Response |
|---|---|
| `sync_key` seen before | first write's mapping with `replayed: true`, `payment: null`, current `register` placement; checked before validation and permission (`ASS:1082-1089`, `:2132-2158`) |
| Token user lacks `invoices:create` | code `rejected`, `errors.permission` = `messages.app_sync.permission_denied` (`ASS:1091-1097`) |
| Custom type (`is_system` false) and user lacks its `documents.<code>:create` (`DocumentTypePermissions::crud($type,'create')`) | code `rejected`, `errors.permission` = `messages.app_sync.permission_denied` (`ASS:1099-1107`) |
| Non-empty `payment` and user lacks `invoices:add_payment` | code `rejected`, `errors.payment` = `messages.app_sync.payment_not_permitted` (`ASS:1109-1115`) |
| Document fails validation (client, items, stock when the type takes it at creation, seller, discounts, unknown or non-sale `invoice_type_id`, incomplete `payment`) | code `invalid` (`ASS:1117-1122`, `:1941-1964`) |
| Credit rule refused (section 2.5) | **whole sale rolled back**, code `rejected` |
| Payment refused by the service (any rule in 3.3 from 6 onward, e.g. bad account, overpay, step gate) | **whole sale rolled back**, code `rejected` (or `register_required` if an error key is `cash_session`/`cash_session_id`, `ASS:78`, `:2200-2209`) |
| Unexpected exception | code `server` (`ASS:2223-2232`) |
| Written | `id_mappings[local_id] = { server_id, invoice_number, salesman, payment, register{cash_session_id, claimed_session_id, review_reason}, sequence }` and, if cash was flagged, an entry in `warnings` with `code` = the review reason (`ASS:1134-1146`) |

Codes are `invalid`, `rejected`, `register_required`, `server`; `retryable` is true only for
`register_required` and `server` (`ASS:2201`). HTTP 207 when any error, else 200 (`ASC:393-400`). Under
replay neither register rule runs (`RegisterDuty.php:101`, `:163`), so `register_required` is
effectively unreachable on a push.

Inside the transaction the order is: number, settle money, credit rules, write invoice and lines,
`DocumentStepService::placeAtStart()`, then (when the type does not defer the account)
`InvoiceFinalized` and `ProcessInvoicePostCreation::dispatchSync(shouldUpdateClientBalance: true)`, and
only then the embedded payment (`ASS:1517-1557`). When the type's first step allows payment, arriving
there posts the account (balance, client balance, limit check) before the payment
(`StepArrivalEffects.php:49-51`, `InvoiceAccountPosting.php:43-76`). When the first step does not
allow payment, an embedded payment fails the step gate (rule 9) and the sale is refused as `rejected`
(`test_a_payment_on_a_step_that_may_not_collect_refuses_the_sale`); push such a sale without payment.

#### 6.3 Where pushed cash lands (`RegisterClaim::resolve`, `app/Support/CashFlow/RegisterClaim.php:33-59`; `CashLedger::recordClaimed`, `CashLedger.php:104-125`)

| Device sent `cash_session_id` | Result |
|---|---|
| an open register in the pushed store, whoever opened it | posted to it |
| a register of the pushed store, closed since | `late_for_register` |
| a register of another store, or an id that does not exist / is not a UUID | `foreign_register` |
| none, and the pusher has an open register in the store | posted to the pusher's newest open one (older builds) |
| none, and the pusher has none | `cash_without_register` |

A flagged movement has `cash_session_id = null`, `claimed_session_id`, `review_reason`; it lands in
`CashLedger::pendingReview()` and changes no count. The single-open-register custody guess never
applies to pushed **cash**. Card/transfer tenders are placed on the claimed register only when the
claim holds; otherwise they fall back to the ordinary custody rule (section 4.4), never flagged
(`test_a_card_payment_with_no_register_is_not_held_for_cash_review`). The claim is only resolved
when `CashManagement` is on (`ASS:1537-1539`).

#### 6.4 Web vs push differences (payment)

| Behaviour | Web | Sync push |
|---|---|---|
| Permission to take the payment | `invoices:add_payment` | `invoices:add_payment` for an embedded payment, on top of `invoices:create` (`ASS:1109-1115`) |
| Rule 1 (own register open) | enforced (middleware + service) | not enforced; the sale is accepted (`test_a_cashier_whose_register_is_not_open_still_gets_the_sale_they_already_made`) |
| Rule 2 (cash needs a register) | refuses | places or flags (6.3) |
| `require_open_register` | enforced for cash invoices | not enforced |
| Cash tender ≥ amount, tender only for cash | enforced (Form Request) | not enforced |
| Incomplete payment (`method`/`account_id` missing) | 422 field error | whole sale `invalid`, nothing written |
| Excess to store credit | supported | not supported |
| Number of tenders | one per request, repeatable | one per document |
| Payment terms permissions (2.2) | silently overridden | refused (`rejected`) |
| Credit rules (2.4) | enforced | enforced (2.5); a `payment_type` other than `cash\|credit` is `invalid` |
| Client balance on creation | +total for every invoice whose account is not deferred, via queued `ProcessInvoicePostCreation` after commit (`TIS:899-905`) | +total for every pushed sale (cash and credit) whose account is not deferred, synchronously inside the transaction, before the embedded payment (`ASS:1519-1529`). A paid cash sale leaves the client's other debt as it was; a credit sale with a down payment owes the rest (`test_a_paid_cash_sale_leaves_the_clients_other_debt_alone`, `test_a_credit_sale_with_a_down_payment_owes_the_rest`) |
| Duplicate protection | `once` middleware (12 s) | `sync_key` |

---

### 7. Collecting later

#### 7.1 Till: `GET /api/v1/sync/pending-collections` and `POST /api/v1/sync/invoice-payments`

Both require `invoices:add_payment` and store access (`ASC:403-428`). Pinned by
`ATillCollectsASaleStillOwedTest`.

- **List** (`AppSyncService::pendingCollections`, `ASS:1244-1269`): invoices of the store, not deleted,
  `payment_type = cash`, status not in `draft|paid|cancelled|refunded`, `balance > 0.009`, optional
  `search` on number or client name (ILIKE), newest first, max 50. Fields: `id`, `invoice_number`,
  `client_name`, `total`, `balance`, `issue_date`, `created_at`. **Credit invoices are never listed.**
  An `account_pending` invoice has balance 0 and is not listed either.
- **Collect** body (`CollectInvoicePaymentFromDeviceRequest`): `store_id`, `invoice_id`,
  `client_uuid` (required), `amount > 0`, `method` (no `store_credit`), `account_id`, `cash_tendered`,
  `cash_session_id`, `reference_number`, `occurred_at`.
- Online and **not replayed**: both register rules apply as on the web against the named register; a
  closed register → 422 `cash_session` (own register closed) or `cash_session_id`. Invoice of another
  store → 422 `invoice_id` (`messages.app_sync.invoice_not_in_store`).
- Idempotent on `client_uuid` (`payments.sync_key`): a retry returns the first payment with
  `replayed: true` (`ASS:1281-1286`, `:1321-1355`).
- Response: `payment{id, amount, method, change_given}`, `invoice{id, invoice_number, balance, status}`,
  `cash_session_id`, `replayed`. Errors are standard Laravel 422 field errors, not the push `code` scheme.

Intended use (proposal §3.4 C2): a floor seller without a register pushes a cash sale with no payment;
the cashier collects it into their own register.

#### 7.2 Web receivables page (two-step collections, spec §25)

`/account-receivables/{client}` may store a `CollectionRequest` instead of paying when
`collection_approval_enabled` is on and the user lacks `payments:approve`. **Only that page** asks;
the invoice page, credits page, restaurant checkout, till and field sync record payments directly
(`TwoStepCollectionTest`). Apps do not need to model it.

---

### 8. Permissions

| Permission | Used for |
|---|---|
| `invoices:create` | write an invoice (web) / push invoices (sync) |
| `documents.<code>:create` | push a sale under a custom (non-system) invoice type (`DocumentTypePermissions::crud`) |
| `invoices:add_payment` (`PendingActionResolver::COLLECT_PERMISSION`) | web `POST /invoices/{id}/payments`; the invoice `payment` action and the post-create `?open_payment=1` redirect (`Invoice.php:562-567`, `InvoiceController.php:185-187`); credit down payment; till pending list and collect; a `payment` embedded in a push |
| `invoices:set_payment_type`, `invoices:set_credit_days` | section 2.2 (web override) and 2.5 (push refusal) |
| `payments:view`, `payments:reverse`, `payments:approve` | payment list, reversal, two-step approval |
| `cash_management:open_session`, `cash_management:close_session` | device open/close; web prompt |
| `cash_management:close_other_session` | release another cashier's register (desktop terminal hand-off, per proposal) |
| `credits:create`, `credits:update`, `credits:approve`, `credits:override_deposit`, `credits:allocate`, `credits:capital_payment`, `credits:view`, `credits:export_pdf` | section 5 |
| `clients:authorize_credit` | toggles `clients.credit_allowed` (see **Clients** section) |

`payments:create` no longer gates anything on the invoice payment path
(`TakingAPaymentNeedsAddPaymentTest::test_payments_create_alone_does_not_offer_a_payment_the_route_would_refuse`),
and `invoices:pay` is no longer referenced in `app/`. Seeded list: `database/seeders/TenantPermissionSeeder.php:529-607`,
`:657-658`; `clients:authorize_credit` is seeded as `authorize_credit` in the clients group (`:63`).

---

### 9. Open questions and inconsistencies found

- **Q1 (resolved): client balance on a pushed sale.** The push now adds the total to the client's
  balance synchronously for every sale before the embedded payment runs (6.4). Pinned by
  `test_a_paid_cash_sale_leaves_the_clients_other_debt_alone` and
  `test_a_credit_sale_with_a_down_payment_owes_the_rest`.
- **Q2 (resolved): payment action permission.** The invoice `payment` action and the post-create
  dialog now use `invoices:add_payment`, the same permission the route enforces (3.5, 8).
- **Q3: credit controllers pass `$request->all()` unvalidated** to `createInvoicePayment()`
  (`CreditController.php:96`, `:275`). That payload reads `user_id`, `allocation_metadata`
  (including `installment_targets`) and `sync_key`, so a caller could set `processed_by` or pick
  installments without `credits:allocate`. Not an app concern, but do not copy the pattern.
- **Q4 (partly resolved): push validation.** Credit rules and payment completeness now run on the
  push (2.5, 6.1). `payment_type` must be `cash` or `credit` (`invalid` otherwise). Still not validated: the Form
  Request tender rules 2-5 of 3.3. The app must
  replicate those itself.
- **Q5 (resolved): incomplete push payment.** A `payment` missing `method` or `account_id` now refuses
  the whole sale as `invalid` (6.1).
- **Q6 (resolved): step gate on a pushed payment.** The push now places the sale on its type's first
  step (`placeAtStart`). A payment is taken when that step allows payment; otherwise the sale is
  refused as `rejected` (6.2).
- **Resolved: push `issue_date` default.** It was the UTC date, which after 18:00 local time is the
  next day and made the credit-days count one short. It is now `TenantTime::today()`, and the
  credit-days check measures from the same date.
- **Doc drift:** `claudedocs/app-cash-session-flow-proposal.md` §3.6 says a colleague's register is
  `foreign_register`; the code posts to any open register in the store (`RegisterClaim.php:50-56`,
  `test_cash_claimed_for_a_colleagues_open_register_is_posted_to_it_as_on_the_web`). The spec §10c
  matches the code.
- **Doc drift:** `claudedocs/credit-down-payment-and-approval.md` §7 says `require_approval` defaults on
  for new tenants; `CreditPolicy.php:67` defaults it to `false`. **UNVERIFIED** whether tenant
  provisioning writes `true`.
- **Resolved: help article.** The seeded article `database/seeders/data/jev-articles/video-facturas-crud.html:19`
  now names `invoices:add_payment`. Tenants seeded earlier keep the old text until the guides are re-seeded.

---

# Part E — Configuration, permissions and the sync API


Scope: every setting, feature flag and permission that changes what happens when a sales
invoice (or a quote) is written, and the `/api/v1` contract a desktop or mobile app uses to
read that configuration and push documents. Pricing maths, numbering/stock, clients/credit
limits and payments/cash registers have their own sections; they are only cross-referenced
here as **[→ pricing]**, **[→ core flow]**, **[→ clients]**, **[→ payments]**.

Verified against the working tree of branch `fix/checkout-parity` (uncommitted changes on top
of main `9bc836de`). Paths are relative to the repo root. Line numbers are as of that tree.
Abbreviations: `ASS` = `app/Services/AppSyncService.php`, `ASC` =
`app/Http/Controllers/Api/AppSyncController.php`, `TIS` =
`app/Modules/Invoices/Services/TenantInvoiceService.php`, `ISR` =
`app/Modules/Invoices/Http/Requests/InvoiceStoreRequest.php`, `SEQ` =
`app/Modules/InvoiceSequences/Services/TenantInvoiceSequenceService.php`.

---

### 0. The one fact that frames everything else

The web and the app do **not** share a write path.

- **Web**: `POST /invoices` → `InvoiceStoreRequest` (sanitises, validates) → `TenantInvoiceService::create()`
  (re-prices against the engine, enforces credit, registers, document steps, stock, numbering by type).
- **App**: `POST /api/v1/sync/invoices` → `AppSyncService::pushInvoices()` → its own private
  `createInvoice()` (`ASS:1362-1569`). It **never** calls `InvoiceStoreRequest` or
  `TenantInvoiceService::create()`.

The push now runs a defined subset of the web's rules on the server: it recomputes tax from
the product, runs the credit rules on a credit sale, files and numbers the sale under its
document type, places it on the type's first step, and requires `invoices:add_payment` for an
embedded payment (section 3.7). It still does **not** re-price a line: `unit_price` and
`discount_amount` are taken as sent, and there is no cost floor. Price rules are the device's
job; credit rules are checked again at push. Everything in sections 1 and 2 marked "app must
enforce" is enforced **nowhere** for a pushed document. The desktop/web parity plan says the
same about pricing: "the push re-settles the document totals from the lines — but it never
re-prices a line" (`claudedocs/desktop-web-parity-test-plan.html`, "What is actually being compared").

---

### 1. Settings inventory

#### 1.1 Where settings live

| Store | What | Read through | Cache |
| --- | --- | --- | --- |
| `accounting_configurations` (one row per tenant DB) | JSON columns `tax_settings`, `financial_settings`, `feature_settings`, `numbering_settings`, `pricing_settings`, `module_settings`, `company_profile` | `AccountingConfiguration::current()` then `->settings('<column>')` (defaults deep-merged by `SettingsMerger`) | `tenant:{id}:accounting_config:current`, 3600 s, cleared on save (`app/Models/Tenant/AccountingConfiguration.php:165-166,173-192`) |
| Central `features` / `tenant_feature` pivot | Plan features + manual grants | `tenant()->featureEnabled('<Key>')` (`app/Models/Tenant.php:258`) | `tenant:{id}:features` |
| `module_settings.<section>.switched_off` | Tenant self-switch-off of some features | `Tenant::switchedOff()` (`app/Models/Tenant.php:204-215`) | same config cache |
| `stores.settings` (JSON) | `email`, `phone`, `website`, `tax_id` (+ setup-only `tax_rate`, `currency`, `timezone`) | `Store` accessors (`app/Models/Tenant/Store.php:178-240`) | — |
| Per-store tables | `product_store` (stock, store price, store cost), `price_list_products.store_id`, `pricing_rules.store_ids`, `invoice_sequences.store_id`, `cash_drawers` | services | — |

**Store settings do not change checkout.** `stores.settings.tax_rate|currency|timezone` are only
read by `app/Http/Controllers/Tenant/Setup/StoreSetupController.php:39-41`; nothing at checkout
reads them. The store-scoped behaviour that does matter comes from the per-store tables above
(cross-ref **[→ pricing]**, **[→ core flow]**).

Settings pages: `resources/js/pages/settings/modules/invoices.tsx`, `.../client-configuration.tsx`,
`.../cash-management.tsx`, `.../credits.tsx`, `resources/js/pages/settings/accounting.tsx`,
`.../price-lists.tsx`, `.../pricing-rules.tsx`. Writes for module settings go through
`PATCH /settings/modules/{module}` → `ModuleSettingsController::update()`
(`app/Http/Controllers/Settings/ModuleSettingsController.php:486`), whose rule table (lines 488-593)
is the authoritative list of keys and types.

#### 1.2 Tenant settings that change checkout

"Config" column: the JSON path in `GET /api/v1/config`, or **NO** (a gap; see 1.4).

##### Accounting / tax / currency

| Key (storage path) | Type | Default | Checkout effect (web) | Config |
| --- | --- | --- | --- | --- |
| `tax_settings.rate` (`tax_rate`) | decimal 0–1 | `0.15` (`AccountingConfiguration.php:273-277`, accessor `:622`) | Tenant default ISV rate; line tax uses the product's `tax_rate_id` **[→ pricing]** | `accounting.tax_rate` |
| `tax_settings.inclusive_pricing` (`tax_inclusive_pricing`) | bool | `true` (accessor `:642`) | Prices are tax-inclusive; fixed discounts converted to a net basis (`app/Support/Pricing/FixedDiscountBasis.php`, `Money.php`) **[→ pricing]** | `accounting.tax_inclusive_pricing` |
| Recoverable purchase tax (`CostingPolicy::ISV_RECOVERABLE`, a code constant, `app/Support/CostingPolicy.php:47`) | bool | `true` | Stored costs (`base_cost`, `product_store.cost`) include ISV; the cost floor divides by `(1 + rate/100)` for a percentage rate before comparing net with net (`CostingPolicy::costBasisFromRate`, `:97`) **[→ pricing]** | `accounting.recoverable_purchase_tax` |
| `financial_settings.base_currency` | string(3) | `'HNL'` | Invoice `currency_code`; push also writes it (`ASS:1433`) | `accounting.base_currency` |
| currency symbol (accessor `getCurrencySymbolAttribute`, `:576`) | string | derived | Display | `accounting.currency_symbol` |
| `pricing_settings.round_totals` | bool | `false` | **None at checkout.** Only shared as `roundTotals` (`app/Http/Middleware/HandleInertiaRequests.php:124`) and read by `resources/js/pages/settings/accounting.tsx`; no checkout component reads it | NO (harmless) |
| `company_profile.timezone` | string | `'America/Tegucigalpa'` (`:536-539`) | Web dates the invoice by the tenant's calendar (`TenantTime::now()`, `TIS:580`) | `accounting.timezone` (`TenantTime::zone()`) and `accounting.today` (`TenantTime::today()`). The push still takes `issue_date` from the device (`ASS:1413`) |
| `numbering_settings.invoice_pattern` / `quote_pattern` | string | `FA-{YYYY}-{####}` / `PE-{YYYY}-{####}` | **None.** Not read by any numbering code (only setup/settings controllers and the app config). Numbers come from the invoice type prefix or the store's active sequence **[→ core flow]** | `accounting.invoice_pattern` / `quote_pattern` (vestigial: the app must never number a document) |

##### Price-list layers (`pricing_settings`)

| Key | Type | Default | Effect | Config |
| --- | --- | --- | --- | --- |
| `pricing_settings.price_list_invoice_layer_enabled` | bool | `false` (`:291-296`) | Shows the document-level price-list picker (`InvoiceController::priceListConfig()` `:624-650`) **[→ pricing]** | `pricing.invoice_layer_enabled` |
| `pricing_settings.price_list_line_item_layer_enabled` | bool | `false` | Shows the per-line price-list picker | `pricing.line_item_layer_enabled` |
| Active, visible price lists | rows | — | Picker options (`PriceList::active()->visible()->ordered()`) | `pricing.price_lists` (`id,name,is_default,sort_order`) |
| Active pricing rules | rows | — | Engine rules | `pricing.pricing_rules` (`PricingRule::cachedActiveRules()`, `ASC:491`, inside `buildPricingSettings()` `ASC:470-513`) |

##### Invoice module (`module_settings.invoices`) — web reads this as `discountSettings` / `creditSettings`

Validation for writes: `ModuleSettingsController.php:497-525`. Defaults: `AccountingConfiguration.php:314-326`
and the page defaults at `ModuleSettingsController.php:74-90`.

| Key | Type / allowed | Default | Checkout effect (web) | Config |
| --- | --- | --- | --- | --- |
| `discount_enabled` | bool | `false` | Manual line discount control shown only if on **and** user has `invoices:apply_discount` (`resources/js/components/invoices/invoice-form.tsx:259`) | `invoices.discount_enabled` |
| `discount_type` | `percentage`\|`fixed` | `'percentage'` | Unit of the typed discount **[→ pricing]**. A typed percentage is kept to 4 decimals (`Money::precise`) on the web, like rule and fixed discounts | `invoices.discount_type` |
| `predefined_discount_rates` | number[] (0.01–100) | `[5,10,15,20,25]` | Quick-pick buttons; filtered by threshold unless deep-discount (`invoice-form.tsx:323-329`) | `invoices.predefined_discount_rates` |
| `discount_applies_to` | `base_price`\|`listing_price` | `'listing_price'` | Basis the discount is taken from **[→ pricing]** | `invoices.discount_applies_to` |
| `discount_approval_threshold` | number 1–100 \| null | `null` | Max % of the line's **whole** discount (rules included) without `invoices:apply_deep_discount`; server-enforced on web (`ISR:366-376`) **and**, on the same basis, on push (`ASS:2341-2349`) | `invoices.discount_approval_threshold` |
| `discount_display_mode` | `column`\|`menu` | `'column'` | Layout only (`invoice-form.tsx:308`) | `invoices.discount_display_mode` |
| `show_stock_availability` | bool | `true` | Shows the store's stock on the line (`InvoiceController.php:233`, `invoice-form.tsx:262`) | **NO** |
| `show_base_price` | bool | `false` | Print/PDF only (`app/View/Composers/PdfComposer.php:35`; `TIS:854`) | NO (print) |
| `require_open_register` | bool | `false` | A **cash** invoice cannot be written without an open register (`TenantInvoiceService::ensureCashSessionIfRequired()` `TIS:2929-2947`) **[→ payments]** | `invoices.require_open_register`; also `GET /register` → `require_open_register`. **Not enforced on push** (push runs under `RegisterDuty::replaying()`) |
| `credit_terms` | int[] 1–365, 1–12 items, distinct | `[15,30,45,60,90]` (`app/Support/Invoices/CreditSettings.php:17`) | Allowed `due_in_days` on credit invoices (`ISR:113-121`) **[→ clients]** | `invoices.credit.terms`; push enforces (3.7) |
| `credit_default_term` | int | `30` (forced into `credit_terms`) | Preselected term; the forced term without `invoices:set_credit_days` | `invoices.credit.default`; push enforces |
| `credit_exact_due_date` | bool | `false` | Allows any day count 1..max term | `invoices.credit.exactDueDate` (+ `maxTerm`); push enforces through `CreditSettings::accepts` |
| `credit_requires_authorization` | bool | `false` | Client must have `credit_allowed` to buy on credit (`CreditSettings::assertClientMayBuyOnCredit`, called from `TIS:767`) **[→ clients]** | `invoices.credit.requiresAuthorization`; the pulled client carries `credit_allowed`; push enforces |
| `custom_fields` | array of `{id,name,key,type,document_type,required}` | `[]` | Required custom fields validated on store (`ISR:41`, `CustomFieldsHelper::validate`); shared to web as `customFields` (`HandleInertiaRequests.php:141`) | **NO** — not exposed, not validated on push |
| `document_text` | map | `{}` | Print labels | NO (print) |
| `collection_approval_enabled`, `collection_cash_requires_approval` | bool | `false` | Receivables page collections only (`CollectionApprovalService`), not checkout | NO (n/a) |

`invoices.credit` is `CreditSettings::forFrontend()` (`CreditSettings.php:143-152`):
`{terms, default, maxTerm, exactDueDate, requiresAuthorization}`, the same object the web form gets.

Also validated on web store but configured elsewhere: invoice attributes
(`TenantInvoiceAttributeService::validateInto`, `ISR:42`, settings page
`resources/js/pages/settings/invoice-attributes`) — **NO** in config, not validated on push.

##### Clients module (`module_settings.clients`) — seller and portfolio

Validation: `ModuleSettingsController.php:526-537`. Page defaults: `:193-200`.

| Key | Type | Default | Checkout effect (web) | Config |
| --- | --- | --- | --- | --- |
| `invoice_salesman_enabled` | bool | falls back to legacy `feature_settings.invoice_salesman_enabled` (`false`) | Shows the seller picker (`InvoiceController::salesmanConfig()` `:605-608` → `SalesmanFormConfig::forCurrentUser()`) **[→ clients]** | `salesman.enabled` |
| `invoice_salesman_roles` | string[] (role names) | falls back to `feature_settings.invoice_salesman_roles` (`[]`) | Which users are sellers (user mode) | indirectly: `salesman.salesmen`, `salesman.current_user_is_salesman` |
| `salesman_assignment_enabled` | bool | `false` | Client↔seller assignment; portfolio | `clients.salesman_assignment_enabled` |
| `salesman_restrict_invoicing` | bool | `false` | With the above, a seller may only invoice their clients (`ClientAssignable` → `ClientPortfolio::mayInvoice`, `app/Rules/ClientAssignable.php:27`) | `clients.salesman_restrict_invoicing`, `salesman.restrict_clients_by_salesman` |
| `client_approval_enabled` | bool | `false` | New clients start pending (`is_active=false`) unless creator has `clients:approve` (`app/Modules/Clients/Services/ClientApprovalService.php:47-85`) | `clients.client_approval_enabled` |
| `client_location_enabled` | bool | `false` | Client map pin | `clients.client_location_enabled` |
| `duplicate_detection_enabled`, `duplicate_detection_fields` | bool, `name|phone|email|tax_id`[] | — | Web client form duplicate check | **NO** — and the push always runs its own name+phone/email duplicate match regardless (`findDuplicateClient()`, `ASS:2383-2418`) |

A portfolio-limited user (`ClientPortfolio::restricts` or `restrictsInvoicing`) who creates a
client with no salesman link becomes its salesman (`ClientPortfolio::claimForCreator`,
`app/Support/Clients/ClientPortfolio.php:121-134`). This runs on the web
(`TenantClientService::create`, after any salesman the form named) and on `/sync/clients`
(3.6). Pinned `ALimitedSellerOwnsTheClientTheyCreateTest::*`.

##### App module (`module_settings.app`) — removed

The `app_invoices_enabled`, `app_invoices_roles`, `app_quotes_enabled` and `app_quotes_roles`
switches no longer exist. They are gone from the `AccountingConfiguration` defaults, from the
`ModuleSettingsController::update()` rule table and from `GET /config` `features`. Selling from an
app is governed by permissions only: `invoices:create` / `quotes:create`, plus the type's own
`create` permission for a custom document type (section 2). Pinned
`WhatAPushedSaleRemembersTest::test_the_config_carries_no_app_selling_switch`. A tenant row that
still holds old `module_settings.app.*` values keeps them, but nothing reads them. A
`PATCH /settings/modules/app` now validates no keys (`default => []`, `ModuleSettingsController.php:593`)
and so writes nothing new.

##### Other module sections touching checkout

| Key | Effect | Config |
| --- | --- | --- |
| `module_settings.cash_management.*` (`blind_count`, `denominations`, `max_cash_out`, …) | Register open/close and cash movements **[→ payments]** | NO (the register endpoints apply them) |
| `module_settings.cash_management.switched_off` | Turns the `CashManagement` feature off (`toggleCashManagement`, `ModuleSettingsController.php:443-484`) | via `features.cash_management` |
| `module_settings.credits.minimum_deposit_percent`, `require_approval`, … (`CreditPolicy`) | Financed-credit creation after the invoice **[→ payments / credits]** | NO |
| `module_settings.field_sales.*` | Visit proof rules | `field_sales.*` |
| Invoice types (`invoice_types`: `prefix`, `affects_account`, `affects_stock`, `uses_sequences`, `default_price_list_id`, `default_payment_type`, `default_due_in_days`) | Web merges type defaults into the request (`ISR::mergeTypeDefaults` `:63-73`, `TypeDefaults`) and numbers by type **[→ core flow]** | `invoices.types` (3.2). The push files and numbers by type but does **not** apply type defaults; the device must |
| Default/walk-in client (`DocumentClient::anchorClient()`: `meta.source` in `DocumentClient::ANCHOR_SOURCES` = `walk_in|lael_default|shopify_default`, else `meta.preselect_invoice`) | Web preselects it (`InvoiceController.php:154`) **[→ clients]** | Pulled clients carry `is_walk_in` and `is_preselected` (3.3) |

#### 1.3 Feature flags that change checkout

`tenant()->featureEnabled($key)` (`app/Models/Tenant.php:258`). Permissions follow features:
`FeaturePermissionService::$featureModules` (`app/Services/FeaturePermissionService.php:20-53`)
strips a module's permissions when its feature is off, so the synced permission list already
reflects most features. Manual (never in a plan) features: `Tenant::MANUAL_FEATURES`
(`app/Models/Tenant.php:121-130`: `Appointments, BusinessIntelligence, Credit, FieldSales, RecurringInvoice, Restaurant, ShopifyIntegration, Storefront`).

| Feature key | What it changes at checkout | Where | Config |
| --- | --- | --- | --- |
| `Invoice`, `Quote`, `Client`, `Product`, `Payment` | Owns `invoices:*`, `quotes:*`, `clients:*`, `products:*`, `payments:*` permissions | `FeaturePermissionService.php:21-27` | indirectly via `user.permissions` |
| `CashManagement` | Register duty, `RequireOpenRegister` middleware, register claim on push | `RegisterDuty::enabled()` (`app/Support/CashFlow/RegisterDuty.php:225-230`); `/register/open|close` behind `tenant.feature:CashManagement` (`routes/api.php:92-95`) | `features.cash_management` |
| `InvoiceSequence` | Fiscal (CAI) numbering from the store's active sequence; off → prefix fallback numbers | `SEQ:198-203` (check at `SEQ:263-272`) **[→ core flow]** | **NO** (the push response's `sequence` tells the app after the fact). `invoices.types[].uses_sequences` says which types may use a sequence |
| `Payroll` | **No longer changes the seller.** New credits always name a `User` (#126); older employee links stay readable | `SalesmanResolver::defaultType()` (`app/Support/Salesman/SalesmanResolver.php:28-31`) | `salesman.type` is always `user` |
| `Proforma` | Typed invoice routes `/invoices/t/{code}` | `routes/tenant.php:942-949` | NO |
| `Credit` | Financed credits after a credit invoice **[→ payments]** | `credits:*` permissions | indirectly |
| `Dispatch` | Dispatch data on invoice view | `TIS:328` | NO (not checkout) |
| `FieldSales` (+ `module_settings.field_sales.enabled`) | `/api/v1/field/*`, `field_visit_id` linking | `routes/api.php:97` | `field_sales.enabled` |
| `Accounting` | Store-credit deposit posting | `app/Modules/AccountReceivables/Services/StoreCreditDeposit.php:42` | NO |

`config.features` only carries `cash_management`. **There is no list of enabled tenant
features in the app payload.**

#### 1.4 Gaps: what the web uses at checkout and how the app gets it

| Web input | How the app gets it now | Server backstop on push? |
| --- | --- | --- |
| `invoices.credit_terms`, `credit_default_term`, `credit_exact_due_date` | `GET /config` → `invoices.credit` | **Yes.** Days = `issue_date` → `due_date`; refused unless `CreditSettings::accepts`, and a non-default term needs `invoices:set_credit_days` (`ASS:1588-1596`) |
| `invoices.credit_requires_authorization` + client `credit_allowed` | `invoices.credit.requiresAuthorization`; pulled client `credit_allowed` | **Yes.** `CreditSettings::assertClientMayBuyOnCredit` (`ASS:1598`) |
| Client `credit_limit` / available credit | Pulled client `credit_limit` (null, 0 or negative = unlimited) and `balance` | **Yes.** `total − availableCredit() > 0.01` refuses (`ASS:1608-1614`). The server measures the billing client's outstanding credit invoices at sync time (`Client::availableCredit()`, `app/Models/Tenant/Client.php:645-654`), so the device's figure is an estimate |
| Client phone + address for credit | Pulled client `phone`, `address` | **Yes.** `CreditSettings::missingContactFields` (`ASS:1602-1606`) |
| `invoices.show_stock_availability` | **NO** | n/a (display) |
| `invoices.custom_fields`, invoice attributes | **NO** | **None** |
| Invoice types and their defaults/flags | `invoices.types` | **Partly.** Type must exist and be a sale; custom type needs its `create` permission; numbering, stock and account follow the type. Type **defaults are not applied** on push |
| Tenant timezone | `accounting.timezone`, `accounting.today` | Device `issue_date` stored as sent. When omitted it defaults to the tenant's today (`ASS:1413`) |
| Enabled features (`InvoiceSequence`, `Credit`, …) | **NO** | n/a |
| Default/walk-in client | Pulled client `is_walk_in`, `is_preselected` | n/a |
| Clients' `duplicate_detection_*` | **NO** | push applies its own fixed rule |
| Below-cost floor inputs (store cost net of ISV) | Catalog `base_cost`, `stock.cost`, `tax_rate_id`; `accounting.recoverable_purchase_tax` | **None** on push — no cost floor, no `invoices:sell_below_cost` check |

---

### 2. Permissions inventory (checkout path)

How checks resolve: `Gate::allows('module:action')`; superadmins bypass every gate via
`Gate::before` (spec section 5). A permission must exist in **both**
`database/seeders/TenantPermissionSeeder::getPermissionDefinitions()` (`:49-345`) and
`AuthorizationServiceProvider::registerPermissionGates()` (`app/Providers/AuthorizationServiceProvider.php:119`).
Roles are per store (Spatie teams keyed by `store_id`), so a check is only meaningful after the
store is set: for the API that is `ActsWithinAStore::verifyStoreAccess()`
(`app/Http/Controllers/Api/Concerns/ActsWithinAStore.php:16-28`).

Document-type permissions: the system invoice type uses `invoices:<action>`; a custom type uses
`documents.<code>:<action>` (spec 7a, `DocumentTypeGate`, `DocumentTypePermissions::crud`). The web
create route checks `DocumentTypeGate::authorize($type, 'create')` (`InvoiceController.php:134,172`).
The push checks `invoices:create` for every sale and, for a custom type (`is_system` false),
also `DocumentTypePermissions::crud($type, 'create')`; missing it → `rejected`,
`errors.permission` = `messages.app_sync.permission_denied` (`ASS:1099-1107`). `GET /config`
lists in `invoices.types` only the types `DocumentTypeGate::allows($type, 'create')` lets the
user create (`ASC:138-159`). Pinned
`TheDeviceGetsWhatItNeedsToSellOfflineTest::test_a_seller_without_a_types_create_permission_neither_sees_nor_pushes_it`.

"Seeded" = present in `TenantPermissionSeeder` (`:51-345`). Every row below also has a gate
in `AuthorizationServiceProvider.php:122-264`.

| Permission | Seeded | Gates on the web | Gates on push / app API |
| --- | --- | --- | --- |
| `invoices:create` | yes | Route `invoices.create` / `invoices.store` middleware (`routes/tenant.php:937-953`) | `/sync/invoices`: whole document `rejected` if missing (`ASS:1075,1091-1097`); pinned `SyncedCashLandsInTheRegisterItClaimedTest::test_a_user_who_may_not_create_invoices_has_the_push_refused` |
| `documents.<code>:create` | runtime, per custom type | `DocumentTypeGate::authorize` on create/store | `/sync/invoices` with a custom `invoice_type_id`: `rejected`, `errors.permission` (`ASS:1101-1107`) |
| `quotes:create` | yes | Quote routes (`routes/tenant.php:844-858`) | `/sync/quotes` `rejected` (`ASS:1178,1193-1199`). No type permission check on quotes |
| `invoices:apply_discount` | yes | Shows discount UI (`invoice-form.tsx:259`); **server silently zeroes** discounts without it (`ISR:187-202`); quotes use the same permission (`QuoteStoreRequest.php:141`) | Line with a **typed** discount → `invalid` (`ASS:2335-2339`). Rule discounts need no permission. An old build that sends no `manual_discount_type` has its whole `discount_amount` counted as typed (`ASS:2365-2381`). Pinned `APushedDiscountNeedsThePermissionToGrantItTest::*` |
| `invoices:apply_deep_discount` | yes | Lifts `discount_approval_threshold` (`ISR:308,367-375`; `invoice-form.tsx:325`) | Skips the whole discount check, typed-discount permission and threshold (`ASS:2318-2320`) |
| `invoices:sell_below_cost` | yes | Lifts the cost floor (`LineCostFloor::PERMISSION`, `app/Support/Pricing/LineCostFloor.php:22`; `ISR:305-406`; `TypedPrices`) | **Not checked.** No cost floor on push at all |
| `invoices:edit_price` / `quotes:edit_price` | yes | Typed unit price allowed (`TypedPrices::INVOICES/QUOTES`, `app/Support/Pricing/TypedPrices.php:18-20`; `invoice-form.tsx:258`) | **Not checked.** Device `unit_price` stored as sent |
| `invoices:set_payment_type` | yes | Without it the payment type is silently forced to cash (`app/Support/Invoices/CreditTermsPolicy.php:17,28-30`, applied in `ISR:83`) | A credit sale without it → `rejected`, `errors.payment_type` = `messages.app_sync.credit_not_permitted` (`ASS:1580-1582`). Pinned `APushedSaleFollowsTheWebsRulesTest::test_a_seller_who_may_not_choose_credit_is_refused` |
| `invoices:set_credit_days` | yes | Without it credit days are silently forced to the default term (`CreditTermsPolicy.php:19,36-38`) | A credit sale whose days ≠ `CreditSettings::defaultTerm()` without it → `rejected`, `errors.due_date` = `messages.app_sync.credit_days_not_permitted` (`ASS:1594-1596`). Pinned `::test_a_seller_who_may_not_choose_the_days_is_held_to_the_default_term` |
| `invoices:change_salesman` | yes | Seller picker editable (`app/Support/Salesman/SalesmanFormConfig.php:29-31`; also role `Admin`/`Superadmin`) | Config `salesman.can_change_salesman` (`ASC:65-67`); **push does not check it**, any existing seller id is accepted |
| `invoices:add_payment` | yes | `POST /invoices/{id}/payments` (`routes/tenant.php:973-975`), credit down payment (`:1760-1762`); also the invoice's `payment` action (`app/Models/Tenant/Invoice.php:562-567`) and the payment dialog after a cash sale (`InvoiceController.php:184-187`), both through `PendingActionResolver::COLLECT_PERMISSION` (`app/Services/ActionNotifications/PendingActionResolver.php:29`) | `/sync/pending-collections` and `/sync/invoice-payments` (`ASC:412,423`); pinned `ATillCollectsASaleStillOwedTest::test_collecting_needs_the_add_payment_permission`. **Also required for the payment embedded in `/sync/invoices`**: without it → `rejected`, `errors.payment` = `messages.app_sync.payment_not_permitted`, nothing written (`ASS:1109-1115`); pinned `APushedSaleFollowsTheWebsRulesTest::test_an_embedded_payment_needs_the_permission_to_take_payments` |
| `payments:create` | yes | No longer gates the invoice's payment action or the post-sale payment dialog. Pinned `TakingAPaymentNeedsAddPaymentTest::test_payments_create_alone_does_not_offer_a_payment_the_route_would_refuse` | — |
| `invoices:pay` | **NO — never seeded** | No longer referenced by any code; its label is gone from the roles i18n | — |
| `clients:view` / `clients:view_assigned` | yes | Portfolio: who the seller sees (`ClientPortfolio`, spec 27) | Client pull filtered by `ClientPortfolio::limitClients` (`ASS:392`); pinned `ADeviceOnlyCarriesThePortfolioOfItsSellerTest::*`. A limited seller who pushes a new client becomes its salesman (3.6) |
| `clients:create` | yes | Client create routes (`routes/tenant.php:457,461,525`) | **Not checked on `/sync/clients`** |
| `clients:approve` | yes | Creator with it skips pending approval (`ClientApprovalService.php:58`) | Same, through `initialize(..., 'app')` (`ASS:980-991`) |
| `clients:authorize_credit` | yes | Authorise a client for credit (`CreditSettings::AUTHORIZE_PERMISSION`, `CreditSettings.php:19`) | — |
| `clients:view_credit_limit` | yes | Display | — (the client pull sends `credit_limit` regardless) |
| `price_lists.<id>:view` (runtime) | runtime (`PriceListPermissionService`) | Restricted price lists (spec 5a) | Hidden lists filtered from config/pulls; a pushed hidden id is silently nulled (`priceListIdOrNull()`, `ASS:1736-1739`) |
| `products:view_cost` | yes | Product cost on the web: product list cost, inventory movements, client sales history (`ProductSummaryResource`, `InventoryMovementResource`) | `base_cost` and store `cost` are sent in every catalog row regardless (`ASS:330,342`) |
| `cash_management:open_session` | yes | Open register (`routes/tenant.php:1499`), register prompt (`app/Support/CashFlow/RegisterDutyPrompt.php:25`) | `POST /register/open` (`app/Http/Controllers/Api/AppRegisterController.php:35`) |
| `cash_management:close_session` | yes | Close register | `POST /register/{id}/close` (`AppRegisterController.php:48`) |
| `credits:*`, `credits:override_deposit` | yes | Financed credit after the invoice **[→ payments]** | — |

`user.permissions` in the login, profile and config payloads is
`User::getPermissionsArray()` → `getAllPermissions()->pluck('name')` (`app/Models/User.php:180-183`),
resolved for the store set by `actWithinDefaultStore()`. Pinned:
`AStoreScopedUserKeepsTheirPermissionsTest::test_the_config_payload_carries_the_permissions_of_a_role_held_per_store`.
Two consequences: (a) a Superadmin's array lists only what their role was given, though every
gate opens for them (**UNVERIFIED** whether the Superadmin role is seeded with every permission);
(b) `OwnWorkPermissions` expansion (`clients:view_assigned` opening `clients:view`) is not
reflected in the array (**UNVERIFIED** in practice). The runtime `documents.<code>:create`
permissions do appear in the array only if granted to the role (**UNVERIFIED**); the app can
rely on `invoices.types` instead.

---

### 3. Sync API contract

Base: tenant domain, prefix `/api` (routes in `routes/api.php`, wrapped in
`InitializeTenancyByDomain` + `PreventAccessFromCentralDomains`, `:22-25`).

#### 3.1 Authentication

| Endpoint | Auth | Body | Notes |
| --- | --- | --- | --- |
| `POST /api/v1/auth/login` | none, `throttle:api-auth` = 5/min per IP (`app/Providers/AppServiceProvider.php:232-234`) | `email` (required, email), `password` (required), `device_name` (required ≤255), `platform` (`mobile`\|`desktop`, optional, default `mobile`) | `AppAuthController::login()` `:22-103` |
| `POST /api/v1/auth/qr-login` | none, same throttle | `token` (exactly 64 chars), `device_name`, `platform` | One-time token from `ProfileController::generateQrToken()` (`app/Http/Controllers/Settings/ProfileController.php:49-69`): cached 5 min, `Cache::pull` so single use, must match the tenant; store defaults to the store the web user was in |
| `POST /api/v1/auth/refresh` | Sanctum | — | Deletes the current token, issues a new one with the **same abilities** (platform tag) and 30-day expiry (`:210-231`). Response `{ "token": "..." }` |
| `POST /api/v1/auth/logout` | Sanctum | — | Deletes current token |
| `GET /api/v1/user/profile` | Sanctum | `store_id` optional | Permissions resolved for `store_id` or first active store (`:236-262`) |

Login rules (`AppAuthController.php:31-69`): user must exist, password must match, `is_active`,
and have ≥1 active store; else 422 on `email`. Any existing token named `app:<device_name>` is
revoked. Token: Sanctum, name `app:<device_name>`, abilities `[<platform>]`, expires in 30 days.
The platform ability only tags the sales channel: `SalesChannel::fromTokenAbilities()` returns
`desktop` iff the ability list contains `desktop`, else `mobile` (`app/Enums/SalesChannel.php:21-24`).
Pinned: `WhatAPushedSaleRemembersTest::test_a_pushed_sale_is_recorded_as_coming_from_the_desktop`.

Login / qr-login response (`:78-102`):

```json
{
  "token": "12|plain-text-sanctum-token",
  "user": { "id": "uuid", "name": "Ana", "email": "ana@x.hn", "role": "Vendedor",
            "permissions": ["invoices:create", "invoices:apply_discount", "..."] },
  "store": { "id": "uuid", "name": "Tienda Centro", "code": "TC", "address": { } },
  "stores": [ { "id": "uuid", "name": "Tienda Centro", "code": "TC" } ],
  "tenant": { "id": "uuid", "domain": "demo.hondukash.test" }
}
```

**Store selection.** There is no "select store" endpoint. The device keeps a store id and sends
`store_id` on every store-scoped call. `verifyStoreAccess()` aborts **403**
(`messages.app_sync.store_access_denied`) if the user is not attached to that store, otherwise
sets the Spatie team so permissions resolve for it (`ActsWithinAStore.php:16-28`). Note it does
**not** check `stores.is_active` (login and default store do). `user.permissions` in the login
payload is for the first store only; after switching stores, re-read `GET /config?store_id=<id>`
to get that store's permissions. Pinned:
`AStoreScopedUserKeepsTheirPermissionsTest::test_a_store_the_caller_does_not_work_in_is_refused`.

#### 3.2 `GET /api/v1/config`

`AppSyncController::config()` (`ASC:44-130`). Query `store_id` optional (permissions resolved
for it; 403 if not the user's). Full shape:

```json
{
  "accounting": {
    "base_currency": "HNL",
    "currency_symbol": "L",
    "tax_rate": 0.15,
    "tax_inclusive_pricing": true,
    "recoverable_purchase_tax": true,
    "timezone": "America/Tegucigalpa",
    "today": "2026-11-19",
    "invoice_pattern": "FA-{YYYY}-{####}",
    "quote_pattern": "PE-{YYYY}-{####}"
  },
  "features": {
    "cash_management": true
  },
  "invoices": {
    "discount_enabled": false,
    "discount_type": "percentage",
    "predefined_discount_rates": [5, 10, 15, 20, 25],
    "discount_applies_to": "listing_price",
    "discount_approval_threshold": null,
    "discount_display_mode": "column",
    "require_open_register": false,
    "credit": { "terms": [15, 30, 45, 60, 90], "default": 30, "maxTerm": 90,
                "exactDueDate": false, "requiresAuthorization": false },
    "types": [ {
      "id": "uuid-type", "code": "invoice", "name": "Factura", "prefix": "FA",
      "is_system": true, "uses_sequences": true, "affects_stock": true,
      "stock_at_creation": true, "account_at_creation": true,
      "defaults": { "price_list_id": null, "payment_type": "cash", "due_in_days": null }
    } ]
  },
  "pricing": {
    "invoice_layer_enabled": false,
    "line_item_layer_enabled": false,
    "price_lists": [ { "id": "uuid", "name": "Mayoreo", "is_default": false, "sort_order": 1 } ],
    "pricing_rules": [ {
      "id": "uuid", "name": "10% tag VIP", "rule_type": "percentage_discount", "value": 10.0,
      "conditions": { }, "priority": 1, "is_stackable": false,
      "store_ids": null, "payment_types": null,
      "valid_from": "2026-01-01T00:00:00-06:00", "valid_to": null
    } ]
  },
  "clients": {
    "salesman_assignment_enabled": false,
    "salesman_restrict_invoicing": false,
    "client_location_enabled": false,
    "client_approval_enabled": false
  },
  "salesman": {
    "enabled": true,
    "type": "user",
    "salesmen": [ { "id": "uuid", "name": "Ana", "type": "user" } ],
    "default_for_current_user": { "id": "uuid", "name": "Ana", "type": "user" },
    "current_user_is_salesman": true,
    "can_change_salesman": false,
    "restrict_clients_by_salesman": false
  },
  "field_sales": {
    "enabled": false,
    "visit_radius_m": 100, "photo_required": true, "photo_max_age_min": 10,
    "comment_required": false, "signature_required": false,
    "extra_photos_enabled": false, "qr_required": false
  },
  "payments": {
    "methods": [
      { "value": "cash", "label": "Efectivo", "account_ids": ["uuid-cash"] },
      { "value": "bank_transfer", "label": "Transferencia", "account_ids": ["uuid-bank"] }
    ],
    "accounts": [ { "id": "uuid-cash", "code": "1110", "name": "Caja", "label": "1110 Caja",
                    "is_cash_account": true, "is_bank_account": false, "is_register_default": false } ],
    "cash_method": "cash"
  },
  "user": { "id": "uuid", "name": "Ana", "role": "Vendedor", "permissions": ["..."] }
}
```

Field rules (all cite `ASC` unless noted):

- `accounting.recoverable_purchase_tax` = `CostingPolicy::ISV_RECOVERABLE` (`:80`). When true,
  stored costs (`base_cost`, `product_store.cost` / catalog `stock.cost`) include tax: for a
  percentage tax rate the device divides by `(1 + rate/100)` before applying the cost floor.
  Pinned `APushedSaleFollowsTheWebsRulesTest::test_the_config_tells_the_device_that_stored_costs_carry_recoverable_tax`.
- `accounting.timezone` / `accounting.today` (`:81-82`): the tenant's zone and calendar date at
  the moment of the request. The device should date sales by the tenant's calendar, as the web does.
- `invoices.*` defaults are applied inline (`:89-99`) and are the same as the web's except the
  web also sends `show_stock_availability` and `show_base_price`
  (`InvoiceController::discountSettings()` `:610-622`).
- `invoices.credit` = `CreditSettings::forFrontend()` (`:97`).
- `invoices.types` = `sellableInvoiceTypes()` (`:138-159`): the system invoice type plus active
  custom types with `affects_account = true`, ordered by `sort_order`, filtered by
  `DocumentTypeGate::allows($type, 'create')`. `stock_at_creation` = `affects_stock` and no step
  takes the stock later (`DocumentStockService::defersToStep`); `account_at_creation` = no step
  posts the account later (`InvoiceAccountPosting::defersToStep`); `defaults` =
  `TypeDefaults::forForm($type)` = `{price_list_id, payment_type, due_in_days}`
  (`app/Support/Documents/TypeDefaults.php:67-76`; `payment_type` null for a non-financial type,
  `due_in_days` only for a credit default). The push does **not** apply these defaults; the
  device must. Pinned `TheDeviceGetsWhatItNeedsToSellOfflineTest::test_the_config_carries_credit_terms_the_tenant_clock_and_the_sale_types`.
- `salesman.enabled` reads `module_settings.clients.invoice_salesman_enabled`, falling back to
  `feature_settings`. `type` is always `user`. `salesmen` is
  `SalesmanResolver::candidates($salesmanRoles)` (`SalesmanResolver.php:110-123`): **active**
  users whose role is in `invoice_salesman_roles` (all active users when none are set), the same
  list the web picker gets through `SalesmanFormConfig`.
  When disabled, `salesmen` is `[]` and `default_for_current_user` is `null`; `can_change_salesman`
  is still computed (web returns `true` when disabled, `SalesmanFormConfig.php:24-26`).
  `default_for_current_user`: the user, as `type: user`, if their role is a seller role, else
  `null`. Pinned
  `SyncedCashLandsInTheRegisterItClaimedTest::test_config_tells_the_device_whether_registers_apply_and_who_sells_by_default`.
- `salesman.restrict_clients_by_salesman` = `salesman_assignment_enabled && salesman_restrict_invoicing && current_user_is_salesman` (`:69-70,116`).
- `pricing.price_lists` / `pricing_rules`: `buildPricingSettings()` (`:470-513`); lists filtered
  by visibility for the resolved store.
- `payments`: `TenantPaymentService::appPaymentConfiguration()`
  (`app/Modules/Payments/Services/TenantPaymentService.php:641-663`). Methods are all of
  `cash, bank_transfer, check, credit_card, debit_card, other` (store credit removed). Account
  compatibility (`accountSupportsMethod()`, `:780-787`): `cash` needs a cash account;
  `bank_transfer|check|credit_card|debit_card` a bank account; `other` either. Accounts are
  called with no store/user, so `is_register_default` is effectively always `false` here
  (**UNVERIFIED**, depends on `CashLedger::custodySession(null, null)`).
- `features.cash_management` = `RegisterDuty::enabled()` = `featureEnabled('CashManagement')`.
  It is the only key in `features`.

#### 3.3 Pull endpoints

All under `/api/v1/sync`, Sanctum. Common query (`validatePullRequest()`, `ASC:520-540`):
`store_id` (required uuid; 403 if not the user's store), `last_pulled_at` (optional, **unix
seconds**, the `timestamp` of the previous response — there is no `updated_since` parameter),
`cursor` (opaque), `page_size` (1–2000; 0/absent → per-entity default, capped at 2000,
`clampPageSize()`, `ASS:1890-1897`).

Paged response (`buildPagedResponseRaw()`, `ASS:1854-1885`):

```json
{
  "changes": { "<entity>": { "created": [ ], "updated": [ ], "deleted": ["uuid"] } },
  "timestamp": 1763560000,
  "pagination": { "has_more": true, "next_cursor": "eyJpZCI6...", "count": 500 }
}
```

- Without `last_pulled_at` every row is in `created`; `deleted` is empty.
- With it: a row is `deleted` when its `deleted_at` is set (only for entities with a delete
  predicate), `updated` when `created_at <= last_pulled_at`, else `created`.
- Delta filter is `updated_at > since` everywhere **except** `catalog`, which uses
  `products.sync_touched_at >= since` (inclusive, trigger-maintained across `products`,
  `product_store`, `price_list_products`) (`ASS:239-247,289-291`).
- Keep the first page's `timestamp` as the next checkpoint (**UNVERIFIED** convention: each page
  returns its own `now()`; taking the last page's could skip rows changed during the walk).

| Endpoint | Default page | Rows | Delta | Deletions | Fields |
| --- | --- | --- | --- | --- | --- |
| `GET /catalog` (preferred) | 500 | all products (left-join `product_store` for this store); first sync only `is_active` and not deleted | `sync_touched_at >= since` | soft-deleted products | product fields (incl. `base_cost`, `tax_rate_id`) + `tags`, `images[]`, `stock{quantity,reserved_quantity,price,cost,location}` or `null`, `price_overrides[{id,price_list_id,store_id,price}]` (active, visible lists, this store or global) (`ASS:248-353`). Pinned `CatalogSyncTest::*`, `DeletedProductSyncTest::*`, `WhatTheCatalogueTellsTheTillTest::*` |
| `GET /products` | 500 | products **in** `product_store` for this store | `updated_at > since` | soft-deleted | `id, server_id, sku, name, description, barcode, is_service, base_price, base_cost, category_id, tax_rate_id, is_active, tags, images, created_at, updated_at` (`ASS:169-229`) |
| `GET /product-stores` | 500 | this store | `updated_at > since` | none | `id, product_id, store_id, quantity, reserved_quantity, price, cost, location` (`ASS:355-386`) |
| `GET /clients` | 500 | `store_id = store` or `null`; portfolio-limited; first sync active, not deleted | `updated_at > since` | soft-deleted **or** left the seller's portfolio (`in_portfolio = false`) | `id, server_id, name, type, tax_id, email, phone, address, balance, is_active, price_list_id, parent_id, credit_limit (float\|null), credit_allowed (bool), is_walk_in, is_preselected, salesman_id, salesman_type, field_rep_ids[], tags[], created_at, updated_at` (`ASS:388-463`). `is_walk_in` = `meta.source` in `DocumentClient::ANCHOR_SOURCES`; `is_preselected` = `meta.preselect_invoice` is `true`. `credit_limit` null, 0 or negative means unlimited. **No store-credit balance, approval status or raw `meta`.** Pinned `TheDeviceGetsWhatItNeedsToSellOfflineTest::test_the_client_feed_carries_credit_standing_parent_and_counter_sale_flags` |
| `GET /invoices` | 200 | this store, last 6 months (`LOOKBACK_MONTHS`), portfolio-limited | `updated_at > since` | soft-deleted | `id, server_id, invoice_number, sequence{identifier,start_sequence,end_sequence,limit_date}\|null, client_id, store_id, status, payment_type, issue_date, due_date, subtotal, tax_amount, total, balance, discount_amount, notes (flattened), meta, price_list_id, created_at, updated_at` (`ASS:516-564`). Pinned `InvoiceSequenceSyncTest::test_the_pull_carries_the_sequence_for_a_numbered_invoice` |
| `GET /invoice-items` | 500 | items of the above invoices | item `updated_at > since` | none | `id, invoice_id, product_id, sku, quantity, unit_price, discount_amount, tax_amount, total, price_list_id, applied_rules, manual_discount_type, manual_discount_value` (`ASS:566-601`) |
| `GET /quotes` / `GET /quote-items` | 200 / 500 | same pattern, 6 months | `updated_at > since` | quotes: soft-deleted | quote: `quote_number, status, issue_date, expiry_date, subtotal, tax_amount, total, discount_amount, price_list_id, notes, meta`; item adds `description` (`ASS:603-682`) |
| `GET /price-list-products` | 500 | active, visible lists; this store or global | `updated_at > since` | none | `id, price_list_id, product_id, store_id, price` (`ASS:892-922`) |
| `GET /price-lists` | unpaged | visible lists; first sync active only | `updated_at > since` | soft-deleted ids | `id, server_id, name, description, is_default, is_active, sort_order` (`ASS:837-890`) |
| `GET /categories` | unpaged | all | `updated_at > since` | none | `id, server_id, name, parent_id, categorizable_type` (`ASS:684-725`) |
| `GET /tax-rates` | unpaged | all | `updated_at > since` | none | `id, server_id, name, tax_rate, calculation_type, compound, rules, is_default` (`ASS:727-775`) |
| `GET /pricing-rules` | unpaged | first sync active only; delta includes inactive | `updated_at > since` | none (inactive rows arrive as `updated` with `is_active:false`) | rule fields + `is_active` (`ASS:784-835`) |
| `GET /counts` | — | progress counts | `last_pulled_at` | — | `{counts:{products, product_stores, clients, invoices, invoice_items, quotes, quote_items, categories, tax_rates, price_lists}, timestamp}` (`ASS:91-163`). No `catalog` or `pricing_rules` count |

The four unpaged endpoints (`price-lists`, `categories`, `tax-rates`, `pricing-rules`) take no
`store_id` and do not call `actWithinDefaultStore()` (`ASC:273-340`), so
permission gates run with no store team set. For `price-lists` that means a restricted list
granted through a **per-store** role is hidden there while `catalog` (store set) still sends its
overrides — **UNVERIFIED by test; inferred from `ActsWithinAStore.php:30-36` and
`PriceListVisibility::canSee()` (`app/Services/PriceListVisibility.php:40-57`)**.

#### 3.4 `POST /api/v1/sync/invoices`

Request (`AppSyncController::pushInvoices()` `ASC:372-401`): `store_id` (required uuid),
`changes` (required array; only `changes.created` is read — `updated` and `deleted` are
ignored), `client_id_mappings` (optional map of device client id → server id).

Per document (fields read by `AppSyncService::createInvoice()` and validation):

```json
{
  "store_id": "uuid-store",
  "client_id_mappings": { "cli-local-7": "uuid-client" },
  "changes": { "created": [ {
    "id": "inv-local-42",
    "client_uuid": "2f0c4c1e-...-device-generated",
    "client_id": "cli-local-7",
    "client_server_id": null,
    "client_name": null,
    "payment_type": "cash",
    "issue_date": "2026-11-19",
    "due_date": "2026-11-19",
    "invoice_type_id": null,
    "price_list_id": null,
    "salesman_id": "uuid-of-a-user",
    "salesman_type": "user",
    "notes": null,
    "tags": [],
    "meta": {},
    "local_draft_number": "T1-0042",
    "field_visit_id": null,
    "occurred_at": "2026-11-19T10:31:05-06:00",
    "cash_session_id": "uuid-register",
    "items": [ {
      "product_id": "uuid-product",
      "product_server_id": null,
      "sku": "SKU-1", "description": "Producto",
      "quantity": 7, "unit_price": 350.0,
      "discount_amount": 245.0,
      "manual_discount_type": "percentage", "manual_discount_value": 10,
      "price_list_id": null,
      "applied_rules": [ { "rule_id": "uuid", "rule_name": "VIP", "rule_type": "percentage_discount", "value": 5, "discount_amount": 0 } ]
    } ],
    "payment": {
      "method": "cash", "account_id": "uuid-cash-account",
      "amount": 2205.0, "cash_tendered": 2300.0,
      "store_credit_amount": 0, "payment_date": "2026-11-19",
      "reference_number": null, "notes": null, "payment_details": {}
    }
  } ] }
}
```

Line `tax_amount`, `tax_rate`, `tax_rate_id` and `tax_label` may still be sent by older builds;
the server **ignores** them and derives all four from the product (3.7). `client_name` is read
only by the credit check: a filled value refuses a credit sale.

Processing order per document (`AppSyncService::pushInvoices()` `ASS:1063-1162`):

1. `syncKey` = first non-empty string ≤100 chars of `client_uuid`, `local_id`, `id` (`ASS:2123-2134`).
2. **Replay check first**: an invoice with that `sync_key` (unique column) → answer its
   mapping with `replayed: true`, no validation, nothing written (`ASS:1082-1089`, `:2132-2158`).
   Pinned `APushedSaleIsWrittenOnceWithItsPaymentTest::test_a_replayed_push_answers_with_the_first_sale_and_writes_nothing`,
   `::test_a_replay_is_recognised_even_when_the_stock_it_took_is_gone`,
   `::test_an_explicit_client_uuid_is_the_key_a_replay_is_matched_on`.
3. `invoices:create` for the store, else `rejected` with `errors.permission` (`ASS:1091-1097`).
4. A custom `invoice_type_id` (an existing sale type with `is_system` false) needs
   `documents.<code>:create`, else `rejected` with `errors.permission` (`ASS:1099-1107`).
5. An embedded `payment` (non-empty) needs `invoices:add_payment`, else `rejected` with
   `errors.payment` = `messages.app_sync.payment_not_permitted` (`ASS:1109-1115`).
6. Validation (`validateInvoiceData` → `validateDocumentData`, `ASS:1946-1973`, `:2225-2297`) →
   `invalid` on failure (see 3.7).
7. `DB::transaction(createInvoice)`; a race on `sync_key` (`UniqueConstraintViolationException`)
   re-reads and answers as a replay (`ASS:1146-1153`); a `ValidationException` → `rejected`, or
   `register_required` if the error keys include `cash_session`/`cash_session_id`
   (`rejection()`, `ASS:2209-2218`; `REGISTER_ERROR_KEYS`, `:77`); anything else → `server`.

Inside `createInvoice()`, in order: lock the client row (`lockForUpdate`, `ASS:1376`); resolve
the type (`ASS:1385-1387`); number the sale (`ASS:1389-1394`); settle the money (`ASS:1396`); run
the credit rules on a credit sale (`ASS:1402-1404`); write the invoice and lines; place it on the
type's first step (`DocumentStepService::placeAtStart`, `ASS:1517`); unless the type defers the
account, dispatch `InvoiceFinalized` and run `ProcessInvoicePostCreation` **synchronously** with
`shouldUpdateClientBalance: true` for every sale, cash or credit (`ASS:1519-1529`); then take the
embedded payment. Because the sale reaches the client's balance first, a paid cash sale leaves
the client's other debt alone, and a credit down payment is not lost to the clamp at zero.
Pinned `APushedSaleIsWrittenOnceWithItsPaymentTest::test_a_paid_cash_sale_leaves_the_clients_other_debt_alone`,
`::test_a_credit_sale_with_a_down_payment_owes_the_rest`.

The embedded payment runs inside the same transaction under `RegisterDuty::replaying()`
(`ASS:1531-1557`), so a refused payment refuses the sale (spec 10c; pinned
`APushedSaleIsWrittenOnceWithItsPaymentTest::test_a_payment_the_server_rejects_rejects_the_sale_and_says_it_will_not_pass_on_retry`).
A `payment` that is present but not an array, or lacks `method` or `account_id`, refuses the
whole sale as `invalid` with `errors.payment` = `messages.app_sync.payment_incomplete`; nothing is
written (`ASS:1966-1970`). Pinned `::test_a_payment_without_an_account_is_an_invalid_sale_not_an_unpaid_one`.
To push an unpaid sale, omit `payment` (or send it empty). `amount` defaults to the settled
`total`. A payment on a type whose first step does not allow payment is refused by the payment
gate → `rejected`, nothing written (pinned
`APushedSaleIsFiledUnderItsTypeTest::test_a_payment_on_a_step_that_may_not_collect_refuses_the_sale`;
the error key is **UNVERIFIED**). Cash placement (`RegisterClaim`) **[→ payments]**, pinned by
`SyncedCashLandsInTheRegisterItClaimedTest::*`.

Response (HTTP **200** if `errors` is empty, else **207**):

```json
{
  "ok": false,
  "id_mappings": {
    "inv-local-42": {
      "server_id": "uuid-invoice",
      "invoice_number": "000-001-01-00001234",
      "salesman": { "id": "uuid-user", "type": "user" },
      "payment": { },
      "register": { "cash_session_id": null, "claimed_session_id": "uuid-register", "review_reason": "late_for_register" },
      "sequence": { "identifier": "CAI-XXXX", "start_sequence": "000-001-01-00000001", "end_sequence": "000-001-01-00005000", "limit_date": "2027-03-31" }
    }
  },
  "errors": [
    { "local_id": "inv-local-43", "index": 1, "code": "invalid", "retryable": false,
      "errors": { "item_errors": { "0": { "stock": "Insufficient stock for Producto ..." } } } }
  ],
  "warnings": [
    { "local_id": "inv-local-42", "index": 0, "code": "late_for_register", "message": "..." }
  ]
}
```

- `id_mappings` is keyed by the document's `id` (only if `id` was sent). A fresh write has **no**
  `replayed` key; a replay has `replayed: true` and `payment: null` (`ASS:2156-2166`).
- `payment` is whatever `createInvoicePayment()` returns (**[→ payments]** for its shape).
- `register` is `null` when no cash movement exists. `sequence` is `null` when no fiscal
  sequence numbered it (including every sale of a `uses_sequences = false` type); the key is
  always present. Pinned
  `InvoiceSequenceSyncTest::test_the_sequence_key_is_always_present_so_the_client_can_rely_on_it`.
- `warnings[].code` ∈ `late_for_register`, `foreign_register`, `cash_without_register` (spec 10c
  table; `ASS:1138-1145`).
- `errors[].code`/`retryable` (`pushError()` `ASS:2195-2204`): `invalid` false, `rejected` false,
  `register_required` **true**, `server` **true**.
- A store the user cannot access is a whole-request **403**, not an `errors` entry. A missing
  store row or user gives `errors` as a flat map `{store_id: ..., user_id: ...}` without
  `code`/`retryable` (`validatePushContext()` `ASS:1903-1916`, returned at `:1068-1071`).

#### 3.5 `POST /api/v1/sync/quotes`

Same request envelope and replay rules (`pushQuotes()` `ASS:1167-1237`; `quotes:create`). Differences:

- Validation skips the stock check (`validateStock: false`), and there is no seller, payment,
  type-permission or credit validation.
- Fields read (`createQuote()` `ASS:1741-1843`): `status` (stored **as sent**, unvalidated; default
  `draft`), `issue_date`, `expiry_date` (default +30 days), `notes`, `tags`, `meta`,
  `invoice_type_id` (stored as sent, unvalidated; default the `quote` type; pinned
  `WhatAPushedSaleRemembersTest::test_a_pushed_quote_is_filed_under_a_document_type`),
  `price_list_id`, `field_visit_id`, items as for invoices. Line tax comes from the product
  exactly as for invoices; the device's tax fields are ignored (pinned
  `QuoteSyncTest::test_the_products_tax_rate_wins_over_the_one_the_terminal_sent`,
  `::test_an_omitted_tax_rate_still_falls_back_to_the_product`). The quote is placed on its
  type's first step (`ASS:1833`; pinned `QuoteSyncTest::test_a_pushed_quote_lands_on_the_first_step_of_its_type`).
- Response: `{ ok, id_mappings: { "<id>": { server_id, quote_number, replayed? } }, errors }` —
  **no `warnings` key** (`ASC:453-457`). Pinned
  `APushedSaleIsWrittenOnceWithItsPaymentTest::test_a_replayed_quote_push_answers_with_the_first_quote`.

#### 3.6 `POST /api/v1/sync/clients`

`pushClients()` (`ASS:931-1058`). Body `store_id`, `changes.created[]`,
`changes.updated[]`. **No permission check** (not even `clients:create`).

Created: `name` required (trimmed); `email` must be valid if present. Fields stored: `name, type`
(default `individual`), `tax_id, email, phone, address`; `balance 0`, `store_id` = pushed store,
`user_id` = pusher, approval state via `ClientApprovalService::initialize(..., source 'app')`.
Idempotency is **per user**: `client_uuid` is stored in `meta.app_sync_uuid` and matched with
`user_id = pusher` under a lock on the user row (`ASS:954-965`). Pinned
`OfflineClientSyncTest::test_retrying_a_name_only_offline_client_returns_the_original_id`.
Before creating, a duplicate (same name ILIKE and same digits-only phone, or same email) is
reused and flagged `meta.possible_duplicate` (`ASS:966-977`, `:2374-2409`); this runs
regardless of `duplicate_detection_enabled`. A newly created client (not a replay and not a
duplicate match) is then claimed for a portfolio-limited pusher:
`ClientPortfolio::claimForCreator` makes the pusher its salesman (`TYPE_USER`) when it has none
(`ASS:994`). Pinned `ALimitedSellerOwnsTheClientTheyCreateTest::test_a_client_a_limited_seller_pushes_from_a_device_is_theirs`,
`::test_a_client_someone_unlimited_pushes_stays_unassigned`.

Updated: `server_id` (or `id`) must be an existing client uuid. Last-writer-wins by timestamp: if
the server's `updated_at` is newer than the pushed `updated_at`, the change is dropped silently
(`ASS:1029-1035`). Only non-null `name, type, tax_id, email, phone, address` are written.

Response (200 / 207):

```json
{
  "ok": true,
  "id_mappings": { "cli-local-7": "uuid-client" },
  "approval_statuses": { "cli-local-7": "pending" },
  "errors": [ { "local_id": "cli-local-8", "index": 1, "action": "created", "errors": { "name": "..." } } ]
}
```

Client errors have **no `code` or `retryable`**; a server exception arrives as
`errors.server` with the raw message.

**Trap:** with `client_approval_enabled` on and a pusher without `clients:approve`, the new
client is created `is_active = false` (pending). An invoice pushed for it then fails validation
(`client_id` must be an active client, `ASS:2245-2249`) as `invalid`, `retryable: false` — even
though approving the client later would make the same push succeed. Use `approval_statuses` to
hold such invoices locally.

#### 3.7 What the server recomputes, enforces, or trusts on push

**Recomputed (settled) — `settleDocumentMoney()` `ASS:2011-2055`:** products are loaded once with
`taxRate` and `category`. Per line: `gross = quantity × unit_price`;
`discount = Money::precise(min(discount_amount, max(gross, 0)))` (4 dp); `net = max(gross − discount, 0)`;
`subtotal = Money::cents(net)`; `tax = ProductLineTax::amount(product, net, quantity)`;
`total = Money::cents(subtotal + tax)`. The line's `tax_rate_id` is the product's,
`tax_rate` = `ProductLineTax::percentage(product)` (0 for a fixed or missing rate), `tax_label` =
`ProductLineTax::label(rate)` (`"ISV {rate}%"` or `''`). A line with no product is taxed 0.
`ProductLineTax` (`app/Support/Pricing/ProductLineTax.php`) is the same code the web invoice and
quote saves use (`TIS::calculateProductTax`, `TenantQuoteService::calculateProductTax`): fixed
amounts, exemptions and other calculation types included **[→ pricing]**. Document `subtotal`,
`tax_amount`, `discount_amount`, `total` are sums of lines (subtotal and tax rounded to cents,
discount to 4 dp). **The device's document-level `subtotal`/`total`/`tax_amount`/`discount_amount`
and line `tax_amount`/`tax_rate`/`tax_rate_id`/`tax_label` are ignored**, for invoices and quotes.
Pinned `APushedSaleFollowsTheWebsRulesTest::test_the_server_taxes_a_line_from_its_product_whatever_the_device_sent`,
`WhatAPushedSaleRemembersTest::test_a_discounted_line_stores_the_total_the_customer_paid`,
`QuoteSyncTest::test_the_stored_header_reconciles_with_its_own_totals`.

**Server-derived:**

- Document type: `invoice_type_id` names it; null or absent = `InvoiceType::systemDefault()`
  (`pushedInvoiceType()`, `ASS:1622-1633`). Stored on the invoice (`ASS:1425`).
- Invoice number and fiscal sequence: `generateInvoiceNumber($storeId, hasTaxId, null, $type)`
  (`ASS:1389-1394`), so a `uses_sequences = false` type gets its prefix number and never spends a
  CAI number. Pinned `APushedSaleIsFiledUnderItsTypeTest::test_a_non_fiscal_type_is_numbered_by_its_prefix_and_leaves_the_cai_range_alone`.
- Stock: taken at creation only when `type.affects_stock` and no step takes it later
  (`takesStockAtCreation()`, `ASS:1638-1641`); then `stock_moved_at` = now (`ASS:1426`) and each
  non-service line decrements `product_store.quantity` (`ASS:1501-1506`).
- Account: when `InvoiceAccountPosting::defersToStep($type)`, `balance = 0`,
  `account_pending = true`, no `InvoiceFinalized`, no client balance job, and no credit-limit
  check (`ASS:1387,1431-1432,1519`). Otherwise `balance = total`.
  Pinned `APushedSaleIsFiledUnderItsTypeTest::test_a_type_that_collects_at_a_later_step_waits_for_it`.
- Step: `DocumentStepService::placeAtStart($invoice)` (`ASS:1517`). Pinned
  `::test_a_pushed_sale_lands_on_its_types_first_step`.
- `status = sent` (`ASS:1411`), `currency_code`, `cost_price` = store cost
  (`LineCostFloor::storedUnitCost`, `ASS:1473`; pinned
  `APushedDiscountNeedsThePermissionToGrantItTest::test_a_pushed_line_records_this_stores_cost_not_the_product_wide_one`),
  `base_unit_price = products.base_price`, `total_cost`, `meta.source = app`,
  `meta.sales_channel`, `meta.synced_at`, `user_id` = token user.

**Enforced (refusals):**

| Rule | Code | Where / test |
| --- | --- | --- |
| Store access | HTTP 403 | `ActsWithinAStore.php:23-25` |
| `invoices:create` / `quotes:create` | `rejected`, `errors.permission` | `ASS:1091-1097`, `:1192-1198` |
| Custom type needs `documents.<code>:create` | `rejected`, `errors.permission` | `ASS:1099-1107`; `TheDeviceGetsWhatItNeedsToSellOfflineTest::test_a_seller_without_a_types_create_permission_neither_sees_nor_pushes_it` |
| Embedded payment needs `invoices:add_payment` | `rejected`, `errors.payment` = `messages.app_sync.payment_not_permitted` | `ASS:1109-1115`; `APushedSaleFollowsTheWebsRulesTest::test_an_embedded_payment_needs_the_permission_to_take_payments` |
| `invoice_type_id` names a type that exists and has `affects_account = true` (a non-uuid string, an unknown id or a quote type fails) | `invalid`, `errors.invoice_type_id` = `messages.app_sync.invoice_type_not_found` | `ASS:1948-1957`; `APushedSaleIsFiledUnderItsTypeTest::test_a_type_that_does_not_exist_or_is_not_a_sale_is_invalid` |
| Client present, uuid, exists and `is_active` | `invalid` | `ASS:2245-2249` |
| ≥1 item; each `quantity > 0` | `invalid` | `ASS:2252-2290` |
| Product id (if given) is a uuid and not soft-deleted | `invalid` | `ASS:2262-2268`; `DeletedProductSyncTest::test_a_sale_of_a_deleted_product_is_rejected_on_push` |
| Stock: `product_store.quantity >= quantity` (only if a stock row exists; non-service; invoices only, and only when the type takes stock at creation) | `invalid` | `ASS:1949`, `:2260-2273`; `WhatAPushedSaleRemembersTest::test_a_sale_for_stock_that_is_gone_is_refused_and_not_worth_retrying` |
| Typed discount needs `invoices:apply_discount` (rule discounts exempt; builds that send no `manual_discount_type` have the whole `discount_amount` treated as typed) | `invalid`, `item_errors.<i>.discount_amount` = `validation.discount_not_permitted` | `ASS:2335-2339`, `:2356-2372`; `APushedDiscountNeedsThePermissionToGrantItTest::test_a_seller_without_the_discount_permission_cannot_book_one` |
| Whole line discount (`discount_amount`, rules included, clamped to gross) ≤ `discount_approval_threshold` % of gross unless `invoices:apply_deep_discount` | `invalid`, `item_errors.<i>.discount_amount` = `validation.discount_exceeds_threshold` | `ASS:2341-2349`; `::test_a_rule_discount_past_the_threshold_is_refused`, `::test_a_typed_discount_is_measured_together_with_the_rules_on_its_line` |
| Seller exists for its type | `invalid` | `ASS:1959-1964`; `APushedSaleIsWrittenOnceWithItsPaymentTest::test_a_seller_that_does_not_exist_is_an_invalid_sale` |
| `payment` present but not an array, or missing `method` or `account_id` | `invalid`, `errors.payment` = `messages.app_sync.payment_incomplete` | `ASS:1966-1970`; `::test_a_payment_without_an_account_is_an_invalid_sale_not_an_unpaid_one` |
| Credit sale (`payment_type = credit`): credit rules, below | `rejected` | `assertPushedCreditIsAllowed()`, `ASS:1578-1616` |
| Payment accepted by `createInvoicePayment()` (account/method compatibility, store credit balance, step allows payment, …) | `rejected` (or `register_required` on a register error key) | `ASS:1535-1557` **[→ payments]** |
| Sequence exhausted / past limit date | `rejected` (ValidationException) | `SEQ:235-249` **[→ core flow]** |

Credit rules on push, run inside the transaction after numbering and settling, with the client
row locked, in this order (each refusal is a `ValidationException` → `rejected`, nothing written;
`ASS:1578-1616`; pinned `APushedSaleFollowsTheWebsRulesTest::*`):

| Check | Error key | Message |
| --- | --- | --- |
| User lacks `invoices:set_payment_type` | `payment_type` | `messages.app_sync.credit_not_permitted` |
| `client_name` filled | `payment_type` | `validation.typed_client_cannot_use_credit` |
| Days (`issue_date` → `due_date`; `issue_date` defaults to the server date) missing, unparseable, < 1, or not `CreditSettings::accepts($days)` | `due_date` | `messages.app_sync.credit_days_invalid` |
| Days ≠ `CreditSettings::defaultTerm()` without `invoices:set_credit_days` | `due_date` | `messages.app_sync.credit_days_not_permitted` (`:days` = default term) |
| `CreditSettings::assertClientMayBuyOnCredit` (when `credit_requires_authorization`, the billing client needs `credit_allowed`) | `payment_type` | `validation.credit_not_authorized` |
| `CreditSettings::missingContactFields($client)` non-empty (phone; address with street or city) — the web ISR uses the same helper (`ISR:425`) | `client_id` | `validation.client_contact_required_for_credit` |
| Credit limit, skipped when the type defers the account: `total − availableCredit() > 0.01`; a null, zero or negative limit is unlimited | `payment_type` | `validation.credit_limit_exceeded` |

Push credit days are counted from dates, not sent as `due_in_days`: the device sends `due_date`
(and normally `issue_date`). The web differs in two ways: without `invoices:set_payment_type` or
`invoices:set_credit_days` it silently forces cash or the default term, where the push refuses;
for a type that defers the account both skip the authorization and the limit at creation
(`TIS:765-776`), and `InvoiceAccountPosting::post` checks both when the sale reaches the step that posts it.

**Trusted as sent (no server check on push), all enforced on the web:**

- `unit_price` (no engine re-price, no price-list reconciliation, no `invoices:edit_price`; web: `TypedPrices::validate`).
- `discount_amount` (no re-evaluation of rules; only the permission and threshold checks above).
- Cost floor / `invoices:sell_below_cost` (web: `ISR:305-406`, and `TIS::validateDiscountAboveCost`, which now compares net with net, `TIS:2496-2522`).
- `due_date` and `issue_date` are stored as sent (default: the tenant's today,
  `ASS:1413-1414`).
- `require_open_register` and operator register duty (push is "replaying").
- `ClientAssignable`: seller portfolio restriction and hidden-price-list clients.
- Price list ids: a hidden or `__none__` id is **silently nulled**, not refused (`ASS:1736-1739`); web refuses (`PriceListSelection`).
- Invoice type defaults (`TypeDefaults`): not applied.
- `invoices:change_salesman`.
- Custom fields, invoice attributes.

Web divergence in the other direction: without `invoices:apply_discount` the **web** silently
strips the discount and saves the sale (`ISR:198-202`); the **push** refuses the whole sale as
`invalid` (decision 3, left as is). The threshold is now measured on the same basis on both
sides: the line's whole `discount_amount`, rules included (`ISR:368`, `ASS:2345-2347`).

#### 3.8 Collecting a sale still owed

`GET /sync/pending-collections?store_id=&search=` (`invoices:add_payment`, else 403):
cash invoices of the store, not draft/paid/cancelled/refunded, `balance > 0.009`, newest first, max
50; search on number or client name (`ASS:1244-1269`). Rows:
`{id, invoice_number, client_name, total, balance, issue_date, created_at}`.

`POST /sync/invoice-payments` (`CollectInvoicePaymentFromDeviceRequest`,
`app/Modules/Payments/Http/Requests/CollectInvoicePaymentFromDeviceRequest.php:15-29`):
`store_id` uuid, `invoice_id` uuid, `client_uuid` (required ≤100, idempotency key →
`payments.sync_key`), `amount > 0`, `method` ∈ `cash|bank_transfer|check|credit_card|debit_card|other`,
`account_id` uuid, `cash_tendered ≥ 0`, `cash_session_id` uuid?, `reference_number` ≤100,
`occurred_at`. Online, **not** replaying: both register rules apply. Errors are ordinary 422s.
Response (`collectedPayment()` `ASS:1322-1356`):

```json
{
  "payment": { "id": "uuid", "amount": 500.0, "method": "cash", "change_given": 0.0 },
  "invoice": { "id": "uuid", "invoice_number": "FA-2026-0042", "balance": 0.0, "status": "paid" },
  "cash_session_id": "uuid-register",
  "replayed": false
}
```

Pinned `ATillCollectsASaleStillOwedTest::*`. Registers (`GET /register`, `POST /register/open`,
`POST /register/{id}/close`) **[→ payments]**; pinned `ARegisterIsOpenedAndClosedFromADeviceTest::*`.

---

### 4. Existing documents: what is relevant and what is stale

#### `claudedocs/system-specs.md` section 10c

Matches code for: replay before validation, sale+payment in one transaction, the four error codes
and `retryable`, `RegisterClaim` placement table, `occurred_at` capped at server time, device
register endpoints, pending collections, seller typing. Not stated there but true in code:

- Only `invoices` pushes return `warnings`; quotes and clients do not.
- Client push errors carry no `code`/`retryable`, and client idempotency is per pushing user.
- A whole-request 403 (store access) and a flat `validatePushContext` error map sit outside the
  `code`/`retryable` scheme.
- `changes.updated`/`deleted` for invoices and quotes are silently ignored.
- Section 10c lists only `invoices:create` / `quotes:create` as push permission refusals. The
  code also refuses (`rejected`) a custom type without its `create` permission, an embedded
  payment without `invoices:add_payment`, and a credit sale that fails the credit rules; and it
  refuses (`invalid`) an incomplete payment or an unknown/non-sale type. Section 10c does not yet
  describe server-side tax, type filing or step placement on push.

Section 5b says apps "receive the right in the permission list they already sync" — accurate, and
it implies the app must apply the cost floor itself: the push still does not.

#### `claudedocs/field-sales-app-contract.md`

Relevant here: `field_sales` block in `/config`, `field_visit_id` on `/sync/quotes` and
`/sync/invoices` (stored as `meta.field_visit_ref` and linked by `linkPushed()`,
`ASS:1422,1444` for invoices, `:1776,1830` for quotes), and `restrict_clients_by_salesman` +
`field_rep_ids`. **Stale:** its `/config` example omits `qr_required`, which
`FieldSalesSettings::toArray()` now sends
(`app/Modules/FieldSales/Support/FieldSalesSettings.php:67-78`).

#### `database/seeders/data/jev-articles/video-facturas-crud.html`

**Fixed:** line 19 now says the payment dialog opens after a cash sale for `invoices:add_payment`.
Tenants seeded before the fix keep the old text until the knowledge guides are re-seeded.

#### `claudedocs/desktop-web-parity-test-plan.html`

Relevant: the re-sync rule (nothing changed on the web reaches the till until it syncs; payment
config and account binding may need a re-login), Part A (each config key), Part G (permissions),
Part J (push/replay). Its "eight divergences the code already suggests", checked against the
server today:

| Item | Status vs server code |
| --- | --- |
| F2/F3 discount floor (server floors at store cost net of ISV, till at `base_cost`) | Web path: both `ISR` and `TIS::validateDiscountAboveCost` now compare net with net against the store cost. **The push still has no floor at all**, so whatever the till computes is stored. The till now gets `accounting.recoverable_purchase_tax` and the store cost to net its own floor |
| F4 till only flags `below_cost` when the cap fired | Till-side; not verifiable here |
| C8 till sends `tags: []` | Till-side; the server stores and the engine can use document tags. Not verifiable here |
| K2 push carries no `applied_rules`/manual discount fields | **Stale on the server side:** the push stores both (`ASS:1491-1494`; `WhatAPushedSaleRemembersTest::test_a_line_keeps_the_rules_and_typed_discount_that_explain_it`). Whether the till sends them is till-side |
| E9 `tax_rate` sent without type/compound | **Stale on the server side:** the device's tax fields are ignored; tax, `tax_rate`, `tax_rate_id` and `tax_label` come from the product (`ProductLineTax`). An invoice line still stores only `tax_rate`, `tax_rate_id`, `tax_label`, not the type or compound flag |
| K5 pushed line cost from `products.base_cost` | **Stale for invoices** (store cost per line and in `total_cost`, pinned). For **quotes** too: each line's `cost_price` and the `total_cost` sum use the store cost (`ASS:1805`, `ASS:1828`) |
| J8 issue date from the device clock | Still true (`ASS:1413`). The device can now read `accounting.today` / `accounting.timezone` |
| A9 `app_invoices_enabled` not enforced | **Stale:** the switch no longer exists (1.2) |

Other scenario expectations that do not match the server: **A11** expects both sides to refuse
with no register when `require_open_register` is on — the push never refuses for it (replaying),
so only the till can. **G4** expects the push to "refuse for the store" — it is an HTTP 403 for
the whole request, not an `errors` entry.

---

### 5. Open questions and inconsistencies

1. ~~`module_settings.app.*` switches~~ — resolved: removed (1.2).
2. The push does not run `TenantInvoiceService::create()`. Price rules (engine re-price, price
   lists, typed price, cost floor) are the device's job and are not checked at push. Credit
   rules, tax, type filing and the payment permission are checked at push. Inputs still missing
   from the sync payloads: custom fields, invoice attributes, enabled features,
   `show_stock_availability`, duplicate-detection settings.
3. ~~Pushed `invoice_type_id` ignored by numbering~~ — resolved: the push numbers under the type (3.7).
4. ~~`invoices:pay` checked but never seeded~~ — resolved: no code checks it now.
5. ~~Embedded payment needs only `invoices:create`~~ — resolved: it needs `invoices:add_payment`.
6. `/sync/clients` has no permission check (`clients:create` on the web).
7. Discount without permission: the web strips and saves, the push refuses (decision 3, left as
   is). The threshold basis now matches (whole line discount on both).
8. `/sync/price-lists`, `/categories`, `/tax-rates`, `/pricing-rules` resolve permissions with no
   store team (UNVERIFIED effect on restricted price lists).
9. `accounting.invoice_pattern`/`quote_pattern` in config drive nothing.
10. ~~Seller candidates differ between app and web~~ — not an inconsistency: both use
    `SalesmanResolver::candidates()`, which filters on `is_active` (`SalesmanResolver.php:112`).
11. ~~Invoice push stores `tax_rate = 0` when omitted~~ — resolved: both pushes take the rate from the product.
12. ~~When a sale omits `issue_date`, the push used the server's UTC date~~ — fixed: it uses
    `TenantTime::today()`, in `createInvoice` and in `pushedCreditDays()`. Devices should still send
    the date the sale was made.
13. ~~`payment_type` is not validated on push~~ — fixed: anything but `cash` or `credit` is `invalid`.
14. ~~Web and push differ on the authorization check for a type that defers the account~~ — fixed:
    both leave it to the posting step, which now checks authorization as well as the limit.
15. CAI limit date: the range issues through its limit date on the tenant's calendar
    (`TenantTime::today() > limit_date` refuses, `SEQ:235-239`; pinned
    `ACaiRangeIssuesThroughItsLimitDateTest::*`). SAR's "fecha límite de emisión" is the last day the
    range may still issue (confirmed by the owner, 2026-11-23). A range whose end is all 9s
    cannot issue its last number (`range_exhausted`, `SEQ:492-494`); accepted as a known edge case
    **[→ core flow]**.

---
