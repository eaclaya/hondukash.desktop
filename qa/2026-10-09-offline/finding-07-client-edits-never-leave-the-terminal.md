# Finding 7 — a client edit is reported as saved and never leaves the terminal

**Severity: high.** The cashier is told it worked. The server never hears. In
Honduras the field that diverges is the RTN, which is what the customer's
invoice is issued against.

## The code

`handleEditClientSubmit` (`POS.tsx`) writes the row and says so:

```ts
await db.clients.put(updatedClient);
setToast({ message: t('toastClientUpdated'), type: 'success' });
```

That is the whole operation. No push, no queue flag — `LocalClient` has no
`is_synced` or `sync_status` at all, so nothing downstream can find the edit to
send. And `client_sync.ts` only ever sends `changes.created`, for ids prefixed
`c-local-`, and only when a document referencing one is pushed. A client the
server already knows about has no path back.

## Demonstrated on vemeg

Edited the client created earlier in this run, then ran a full sync:

| | name | phone | RTN |
|---|---|---|---|
| terminal, after the edit | `QA Offline Uno EDITADO` | `+504 9800-9999` | `08019009999999` |
| server, after the sync | `QA Offline Uno` | `+504 9800-0001` | `08019001234567` |

The server's `updated_at` is still `17:40:09`, the moment the client was
created. The sync reported success.

## Why it stays hidden

The divergence is stable rather than self-correcting. An incremental pull only
carries clients whose `updated_at` moved **on the server**, so an untouched
client is never mentioned again and the terminal keeps showing the edited
values indefinitely. The moment anyone edits that client on the web — or a full
pull runs — the server's version lands on top and the cashier's correction
disappears with no message.

So the terminal prints one RTN on a receipt while the tenant database holds
another, and whichever side is consulted first looks authoritative.

## Suggested fix

Clients need the queue invoices already have: a `sync_status` on `LocalClient`,
an edit that marks the row dirty, and a push that sends `changes.updated` for
server-owned ids. `client_sync.ts` already owns the push and the id remapping;
it is the `updated` half that was never written.

Until then the edit button is worse than no edit button, because it reports
success.

---

## Fixed

The server has always accepted `changes.updated` for clients —
`AppSyncService::pushClients()` applies name, type, tax_id, email, phone and
address, and keeps its own copy when the server's `updated_at` is newer. Only
the terminal half was missing.

- **`db.ts`** — `LocalClient` gains `sync_status?: 'pending' | 'synced'`. No
  schema version: the field is filtered in memory rather than indexed, so no
  migration and none of the undefined-key traps an index brings.
- **`POS.tsx`** — `handleEditClientSubmit` writes `sync_status: 'pending'`, so
  the edit is now findable by something other than the cashier's memory.
- **`client_sync.ts`** — `pushClientEdits(storeId)` sends every dirty,
  server-owned client as `changes.updated` and clears the flag only on the ones
  the server did not refuse. A refusal, or no connection at all, leaves the row
  queued.
- **`useSync.ts`** — the push runs at the start of a sync, before the pull asks
  for the server's copy. A failure there is logged and does not abort the pull.

### The edit also had to survive until it was sent

A pull writes the server's copy over the local row, so the fix would have been
self-defeating without two guards:

- `withoutUnsentEdits()` drops pulled rows whose local copy is still `pending`,
  so the server's stale version cannot land on an edit that has not gone yet.
- the client reconcile pass keeps a dirty row for the same reason it keeps a
  `c-local-` one — it is not the server's to withdraw.

## Verified on vemeg

Edited the client, ran a sync, read the tenant database:

```
before   name=QA Offline Uno          phone=+504 9800-0001   tax_id=08019001234567   updated=17:40:09
after    name=QA Offline Uno EDITADO  phone=+504 9800-9999   tax_id=08019009999999   updated=18:07:19
```

The terminal's queue is empty afterwards and its row matches the server's.

## What this still does not do

`AppSyncService` applies the update through `array_filter(..., fn ($v) => $v !== null)`,
so a field **cleared** at the terminal is not cleared on the server — it is
simply not sent. Removing a wrong RTN still needs the web app. Fixing that is a
server change, not a terminal one.

Regression cover: `synced_rows.test.ts`, *a pull does not overwrite an edit that
has not been sent*.
