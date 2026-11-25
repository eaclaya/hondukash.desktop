# Hondukash Desktop — Project Instructions

Tauri + React + Dexie POS client. The Tauri shell is thin: it wraps ESC/POS
printing and nothing else, so the app runs and can be tested entirely in a
browser via `npm run desktop:dev`.

## Comments

Do not add explanatory comments inside function or method bodies. Code should
read on its own; a running commentary on why a line exists is noise that goes
stale and obscures the logic it wraps.

Where context genuinely matters, it belongs somewhere durable instead:

- **The commit message** — why a change was made, what broke before it, what
  was rejected. This is the default home for rationale.
- **A function or module docblock** — what the unit is for and any contract a
  caller must honour.
- **A test name** — behaviour worth stating is worth pinning.

Narrow exceptions: a one-line note where the code is genuinely surprising and
cannot be made clearer (a workaround for an external bug, a deliberate
non-obvious ordering). Keep it to one line. If it needs a paragraph, it belongs
in the commit message.

## The Checkout Contract

`docs/checkout-contract.md` is how the web app sells: validation, fiscal
numbering, stock, client and salesman rules, credit standing, pricing, tax,
payments, cash registers, every setting and permission, and the `/api/v1` sync
contract. It is a copy of the web repo's own `docs/checkout-contract.md` — the
web code wins over it, and it wins over any older note in this repo.

Read it before changing anything on the sale path, and cite the section you
worked from in the commit message. `docs/checkout-contract-gaps.md` records
where this terminal still differs and how bad each difference is; keep it
current as gaps close, and add a row rather than a comment when a new one is
found.

The division of labour it sets (decision 2): **rules about the price are this
app's job while it sells; rules about credit are the server's job at push.** The
push enforces no cost floor, no `invoices:edit_price` and no re-pricing, so a
pricing bug here is stored money. It does refuse a credit sale that breaks the
rules, as `rejected` — not retryable, with the sale already rung up — so the
credit checks have to run at the counter too.

## Pricing Must Match the Backend

`resources/js/lib/pricing_calculator.ts` is a port of the Laravel pricing logic
in `app/Modules/Invoices/Services/TenantInvoiceService.php` and its
`ConditionEvaluator` / `TaxRate` collaborators.

The sync endpoint never re-prices a cart or re-evaluates a rule: it takes this
client's unit prices, discounts and tax as given. It does settle the money it is
handed, in `AppSyncService::settleDocumentMoney`, so a figure can still change
between what the till sends and what is stored — a discount keeps four decimals
and the subtotal, tax and total settle to cents, on both sides. Either way the
divergence is a data problem rather than a display one: the wrong number
persists to the tenant database, and the payment is for the till's figure, so a
cent of drift becomes a balance nobody can settle.

When changing pricing, rule evaluation, or tax resolution here, read the PHP
side first and change both together. Cover the behaviour in
`pricing_calculator.test.ts`; the backend has matching coverage in
`tests/Unit/Support/ConditionEvaluatorTest.php` and
`tests/Feature/Pricing/PricingParityTest.php`.

The acceptance test for the calculator is the shared fixture:
`tests/Feature/Pricing/DesktopParityFixtureTest.php` on the backend writes
`parity_scenarios.json`, and `parity_scenarios.test.ts` replays it here. Extend
that fixture rather than writing a second source of expected values, and
regenerate it whenever the server's pricing moves — a stale fixture is a green
suite that proves nothing.

## Translations

Always add both `en` and `es` entries to `resources/js/lib/i18n.ts`. A key that
exists in one locale only will render as the raw key for the other.

## Code Quality (Required Before Every Commit)

1. **Types**: `npx tsc --noEmit -p tsconfig.app.json`
2. **Lint**: `npm run lint`
3. **Tests**: `npm test`

Fix anything these report before committing.

The `-p` is not optional. `tsconfig.json` is a solution file — `"files": []`
and two project references — so bare `npx tsc --noEmit` resolves no input and
exits 0 without reading a line. It passed for every commit on
`fix/till-web-parity` while a real error sat in `POS.tsx`.

## API-owned data

Follow the API-owned data rule in AGENTS.md. Business options, payment methods,
deposit accounts, labels, and eligibility must come from the API. Never invent
client-side fallback records or duplicate backend eligibility rules.
