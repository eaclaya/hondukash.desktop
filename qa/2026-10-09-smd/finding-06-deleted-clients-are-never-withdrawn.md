# Finding 6 — a deleted product is withdrawn from the till, a deleted client never is

**Severity: high.** The till can price a document from a client the server does
not have, and nothing brings the two back into step.

## The asymmetry

`useSync.ts` reconciles products on a full pull. The reasoning is written down
and correct:

> An incremental pull only names what changed since the terminal last asked, so
> a product deleted before that watermark is never mentioned again — and
> `bulkPut` only ever adds. A till that had already synced past the deletion
> therefore keeps selling it forever […] A full pull is the one moment the
> terminal holds the authoritative set, so it is the one moment it can tell.

So a full pull collects every id the server served and withdraws the rest,
guarded against reading an empty response as "the shop sells nothing":

```ts
// useSync.ts:167
const fullCatalogSync = !sinceTimestamp && (entityName === 'catalog' || entityName === 'products');
```

Clients are not in that list, and there is no equivalent pass for them. A client
deleted on the web is therefore never removed from the terminal — not by an
incremental pull, and not by a full one.

The second half: **`deleted_at` appears nowhere in the till's source** (0 hits
across `resources/js`). The API sends it deliberately —
`AppSyncService::getClientPage()` selects `deleted_at` and, when `since` is set,
*includes* soft-deleted rows so the client can act on the tombstone, while a
full pull excludes them. The till drops the field as unknown and `bulkPut`s the
row back in, deletion and all.

## What it costs

A deleted client that carries a price list prices differently on the two sides.
The till applies the client's list; the server, which cannot find the client,
prices as though no client was named and falls to the default list. On smd's
`Distribuidor A` that is a gap of whole lempiras in both directions:

| sku | server (no client → default list) | till (deleted client's list) |
|---|---|---|
| `K256IRS8` | 75.00 | 65.00 |
| `V001AW68` | 1550.00 | 1465.00 |
| `*RLL04M-GL` | 192.61 | 107.00 |
| `COO30LF` | 231.00 | 253.00 |

565 of smd's 630 products differ this way for one such client. The figures above
are measured — they are what the server's own `preview()` and the till's own
calculator returned for the same carts while the harness was still caching a
deleted client, which is the same state a real terminal reaches by syncing
before the deletion and never again being told.

## Reachable today

smd has four soft-deleted clients still flagged `is_active`, one of which —
`HANAH`, deleted 2026-09-16 — carries `Distribuidor A`. Any terminal that pulled
clients before that date and has not reinstalled still holds it.

**Not verified:** whether a specific terminal in the field currently holds HANAH.
Confirming that means syncing a till against smd and reading its IndexedDB, which
this pass did not do. What is verified is the code path: nothing in the till can
remove it.

## Suggested fix

Add clients to the reconciled set, with the same empty-response guard products
have, and act on the `deleted_at` the API already sends rather than discarding
it. A tombstone arriving on an incremental pull should delete the row, not
re-insert it.

Worth checking the same question for price lists, price-list overrides, pricing
rules and tax rates — only products are reconciled today, and a stale pricing
rule would be worse than a stale client.

---

## Fixed

Two halves, because the till was missing both:

**The tombstone.** `partitionWithdrawn()` in the new
`resources/js/lib/synced_rows.ts` splits a pulled page into rows to store and
ids to delete. Wired into the clients and products branches of the pull and into
the `catalog` branch, which also clears the withdrawn products' price-list
overrides. This fixes products too: an incremental pull carrying a product's
tombstone previously `bulkPut` it straight back, and only a later full pull
removed it.

**The reconcile.** `fullCatalogSync` became `reconciles` and now covers
`clients` alongside `catalog` and `products`, keeping the existing guard that an
empty or failed response must never be read as "there are no customers".

### The dangerous half

A client created at the terminal is pushed only when a document referencing it
syncs (`client_sync.ts`), so a customer added offline and not yet billed is
absent from **every** pull. Withdrawing it would delete the only copy.
`staleIds(held, served, protect)` takes the predicate, and the clients branch
passes the existing `isLocalClient` — ids prefixed `c-local-` survive.

`synced_rows.test.ts` pins that case by name: *keeps a client created at the
terminal that no pull can mention*.

## Verified, and not

Unit-tested and type-checked; 1,172 tests green. **Not exercised against a live
sync.** The watermark on this terminal is current, so a pull would be
incremental: the reconcile pass would not run, and no tombstone would arrive for
an unchanged row. Proving it end to end means clearing `last_sync_timestamp` and
forcing a full re-pull of 9,896 products on a terminal that is mid-test, which is
the operator's call rather than something to do unasked.

## The gap underneath this one

Only **products and clients** carry `deleted_at` in the sync API. Price lists,
price-list overrides, pricing rules, tax rates and categories do not, so the
terminal cannot learn those were deleted by any means — not from a tombstone,
and not from a reconcile pass, because none exists for them.

A deleted pricing rule therefore keeps discounting at the till indefinitely, and
the push stores whatever the till computed. That is a worse version of this
finding and it cannot be fixed on the client: `AppSyncService` has to send the
field first.
