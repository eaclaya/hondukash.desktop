# Running the parity checks

A UI pass through the terminal takes about five minutes: log in, open a
register, search a product, pick a client, tender, read the totals. Four of
those minutes buy nothing. The arithmetic the run is actually checking does not
need a browser, and the browser is the slowest, least reliable way to ask about
it — half the oddities in `harness-notes.md` are the harness mis-clicking, not
the product.

Three tiers. Use the cheapest one that can answer the question.

## Tier 1 — arithmetic, no browser

The whole pricing surface, every rule type, every tax basis, the cost floor,
against the server's own `TenantInvoiceService::preview()` as the oracle:

```bash
npx vitest run resources/js/lib/parity_scenarios.test.ts
```

**116 scenarios, 581 assertions, 250 ms.** Nothing to log into, no register, no
dev server. This is where a pricing question belongs.

Regenerate the fixture from the web repo whenever the server's pricing changes —
and before trusting a green run, because a stale fixture compares the till's
wrong answer against the server's old answer and passes:

```bash
cd ~/Herd/hondukash && DESKTOP_PARITY_FIXTURES=../hondukash.desktop/resources/js/lib/__fixtures__ \
  php artisan test tests/Feature/Pricing/DesktopParityFixtureTest.php
```

8.6 s, and the fixture lands under review in this repo. Findings 4 and 5 were
both sitting green until it was regenerated.

**Feed it awkward numbers.** Parts B–F are priced in tidy figures — 100.00,
88.00, 350.00 — where the order in which a discount and a tax settle to cents
never changes the total, so they cannot see a rounding bug. Part G is priced the
way a real catalogue is, backwards from round shelf prices: 14.00 gross at 15%
inclusive is 12.1739 net, and a percentage rule then leaves a discount carrying
four decimals. Twenty of those 60 scenarios failed on code that passed all 56
tidy ones. When you add a scenario, pick a price that does not divide.

## Tier 1.5 — a tenant's whole live catalogue

Tier 1's catalogue is synthetic. To ask whether the till agrees with the server
on *this* tenant's real products, rules and price lists, dump the catalogue and
replay it. The calculator is a pure module, so this needs no browser either:

```bash
QA_TENANT=8f5889a7-6e87-4a04-844e-c342a22f3e79 \
  QA_STORE=019effc0-6cc2-7341-b4a1-03e16b8408df php qa/dump_tenant.php > /tmp/vemeg.json

export QA_TENANT_FILE=/tmp/vemeg.json QA_TENANT=8f5889a7-6e87-4a04-844e-c342a22f3e79
npx tsx qa/catalogue_parity.ts --carts /tmp/carts.json
QA_BATCH=/tmp/carts.json QA_BATCH_OUT=/tmp/server.json php qa/preview_batch.php
npx tsx qa/catalogue_parity.ts --compare /tmp/carts.json /tmp/server.json
```

**9,896 products, about two and a half minutes**, almost all of it the server
pricing carts. Exits non-zero on any divergence, so it can gate a release.

Dump only what the server would serve. `qa/dump_tenant.php` excludes
`deleted_at IS NOT NULL`, because a soft-deleted row can still be `is_active`:
smd carries five such products and four such clients. Selecting on `is_active`
alone produced 593 divergences that all looked like till bugs — the server
refusing to price a deleted product reads as `server=0`, and a deleted client
reads as the server ignoring its price list.

**Prefer the dirty tenant.** vemeg has no soft-deleted rows, so a whole clean run
there never exposed the harness bug.

Pass `QA_STORE` deliberately: the store decides which `product_store` row and
which price list applies, and vemeg has three. Defaulting to the oldest prices a
different shop than the one the terminal is open on.

### Cart shapes, for a tenant too small to sweep

`--matrix` widens the catalogue; `--probe` widens the cart. On a tenant with few
products but more than one kind of user it is the only one worth running:

```bash
npx tsx qa/catalogue_parity.ts --probe /tmp/carts.json
```

Each product at three quantities, with typed percentage and fixed discounts
including one past the line gross, with a unit price typed under cost, and mixed
multi-line carts. Run it once per permission level — the cost floor is waived by
`invoices:apply_deep_discount`, so a run as a seller never executes the branch
that waives it, and `qa/tenant_settings.php` is what tells you which user is
which.

## Tier 2 — one priced cart against the live tenant

For a question about *this* tenant's data — its rules, its price lists, its
client tags — rather than the arithmetic:

```bash
QA_BATCH=carts.json QA_BATCH_OUT=out.json php qa/preview_batch.php
```

Booting Laravel costs about a second and pricing a cart costs milliseconds, so
put every cart you care about in the one file rather than looping — 66 carts
come back in 1.2 s, where `qa/preview.php` costs that much per cart.

Do not run either through `artisan tinker`: it hangs once its stdin is not a
terminal. `preview_batch.php` boots the framework itself.

Run it as the user the till is logged in as. The below-cost floor depends on
`invoices:apply_deep_discount`, and running as anyone else makes correct results
look like divergences.

## Tier 3 — the terminal itself

Only for what genuinely lives in the UI: register gating, the offline
transitions, edit and delete of an unsynced document, printing, what the seller
is allowed to see. Budget five minutes a pass and keep the count low.

Carry the session rather than rebuilding it — one logged-in tab for the whole
sitting, no re-login or re-open of the register between flows. Then:

- `browser_batch` a whole flow in one round trip instead of a call per click.
- Read totals with one `javascript_tool` call returning compact JSON. A
  screenshot costs more and says less; keep them for the moment something is
  wrong and for the record at the end.
- Click by `ref` from `read_page` or `find`, never by coordinate: the click
  frame is 800 px wide while the viewport is 991 CSS px, so coordinates land
  about 20% off and small controls get missed.
- `form_input` does not drive React's `onChange`. Click the field and type.

## Reading a mismatch

Four sources, and which pair disagrees names the layer:

1. the till's IndexedDB row
2. the server's `preview()` for the same cart — Tier 2
3. the stored tenant row after sync
4. the same document rung on the web

1≠2 is the pricing port. 2≠3 is the push path. 3≠4 is the web UI. The sync
endpoint stores whatever the till computes without recalculating, so 1≠2 is the
wrong number in the database, not a display bug.
