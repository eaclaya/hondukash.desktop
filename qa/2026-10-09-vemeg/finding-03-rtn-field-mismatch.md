# Finding 3 — The till never sees a client's RTN: sync writes `tax_id`, every reader wants `identification_number`

**Tenant** vemeg · **Severity** high — fiscal data missing from printed invoices
**Found** 2026-10-09 while selecting a billing client.

## Evidence

In the terminal's own IndexedDB, after a complete client sync:

| | count |
|---|---|
| clients synced | 292 |
| with `identification_number` | **0** |
| with `tax_id` | 8 |

Stored client keys: `id, server_id, name, type, tax_id, email, phone, address, balance,
is_active, price_list_id, salesman_id, salesman_type, field_rep_ids, tags, created_at,
updated_at` — there is no `identification_number` at all.

`LocalClient` in `db.ts:42` declares `identification_number: string | null`, and eleven
read sites use it. The pull writes the server's JSON verbatim, and the server calls the
field `tax_id`. The two never meet.

## What breaks

| Site | Effect |
|---|---|
| `db.ts:375` | Client search by RTN never matches — while the search box placeholder reads *"Buscar cliente por nombre, teléfono o identificación/RTN"* |
| `POS.tsx:1430`, `1832` | `clientTaxId` is always `undefined`, so **the RTN never prints on a receipt** — neither at checkout nor on a reprint |
| `POS.tsx:2711`, `2765`, `3453`, `4364` | Every synced client displays as `Walk-In` or with the RTN omitted, including the 8 who have one |
| `POS.tsx:3478`, `4398` | The edit form prefills RTN as empty, so saving an edit blanks it |

## Why it is not caught locally

`handleCreateClientSubmit` (`POS.tsx:1668`) writes `identification_number` on a
client created *at the till*, and `client_sync.ts:28` pushes it as
`tax_id: client.identification_number`. So the create path works end to end and looks
correct — until the next catalogue pull rewrites that client from the server as
`tax_id` and the RTN vanishes from the terminal's view.

That asymmetry is why the field name survived: it is right on the way out and wrong on
the way in.

## Fiscal consequence

A Honduran invoice to a business customer carries the buyer's RTN. This terminal cannot
print one for any customer it did not itself create in the current local database.

## Fix

Normalise on read, the way the sync already normalises booleans: map the server's
`tax_id` onto `identification_number` when storing a client, or rename the field in
`LocalClient` and the eleven readers and keep `tax_id` as the wire name. A migration is
needed either way, since existing rows carry neither.

## Regression test

`client_sync.test.ts` covers the push direction only. A pull-direction test asserting
that a server client arrives with its RTN readable by `searchClients` and
`buildReceiptText` would have caught this.

---

## Fixed

The push already translated `identification_number` → `tax_id`; the pull did not
translate back, so a pulled client arrived with the server's spelling and every
reader saw nothing. Three changes:

- **`resources/js/lib/synced_rows.ts`** (new) — `normalizeSyncedClient()` puts a
  pulled row's `tax_id` under `identification_number` and drops the API spelling
  so it cannot be read instead.
- **`useSync.ts`** — the clients branch of the pull now normalizes before storing.
- **`db.ts` version 12** — repairs rows already cached. Needed because an
  incremental pull never mentions an unchanged client again, so terminals in the
  field would otherwise stay broken until a full pull they may never make.

The receipt and the search were never wrong. `receipt.test.ts:261` already
pinned `clientTaxId` → `RTN:`, and `searchClients` already filtered on
`identification_number`; both were waiting for a field that was always empty.

## Verified on vemeg's real data

The migration ran on the terminal's own IndexedDB (Dexie v120), then through the
real `db.ts` and `receipt.ts` modules:

| | before | after |
|---|---|---|
| clients holding `tax_id` | 8 | 0 |
| clients holding `identification_number` | **0 of 292** | **8 of 292** |

```
searchClients('03003030303030')  → ['Edy']        full RTN
searchClients('030030')          → ['Edy']        partial RTN
searchClients('Edy')             → 4 hits         name, unchanged
```

## Regression cover

`synced_rows.test.ts` — five cases, including a row that already carries the
local name (the API value must not overwrite it) and a client with no RTN at all
(null, not undefined).

## Still mismatched, not fixed here

`AppSyncService` serves a client's seller as **`salesman_type_class`**, and
`seller.ts:52` reads **`salesman_type`**. Unlike the RTN this is not a rename:
the column is `client_links.linkable_type`, a PHP class name, where the till
expects `'user' | 'employee'`, so it needs a mapping rather than an alias.

It degrades quietly today — `defaultSeller` skips the type check when
`salesman_type` is absent, so it still matches the assigned seller by id alone.
It would pick the wrong one only if a user id and an employee id collided. Left
alone deliberately; guessing the class strings would be worse than the gap.
