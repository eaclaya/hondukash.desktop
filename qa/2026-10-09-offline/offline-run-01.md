# Offline run 1 — vemeg, create client + four sales, reconnect

Connectivity was cut at the only place that matters: `axios.ts` reads its
`baseURL` from the `apiUrl` row in Dexie on **every** request, so pointing that
row at `http://127.0.0.1:9` produces a genuine `ERR_NETWORK` in 5 ms — the exact
shape `statusAfterRequestFailure(undefined) → 'pending'` expects, with no 15 s
timeout and no mocking.

## What was done offline

1. Registered a client, `QA Offline Uno`, RTN `08019001234567`
2. Rang four sales: two to that local client, two to a server client (`Edy`)
3. Raised a line quantity, removed a line from a cart, tendered 50.00 against a
   22.40 cart, and hit the stock guard twice
4. Reconnected and pushed

## What held

| | |
|---|---|
| offline detected | header switched to *Sin servidor* |
| client queued | `c-local-5eb5c946…`, RTN stored under `identification_number` |
| sales queued | `is_synced: 0`, `sync_status: 'pending'`, `sync_attempts: 0` |
| **no invoice number offline** | correct — the document is provisional until the server numbers it |
| the blocked push explained itself | *"No se pudo conectar para sincronizar el cliente. La factura permanece guardada."* |
| `cash_tendered` | **50 stored** |
| on reconnect | all four pushed, queue drained to zero |
| client remapping | `c-local-5eb5c946…` → `01a121c0-3c69-71c1-85fc-a016088d2ac1`, local row replaced rather than duplicated |
| **duplicates** | none — no `sync_key` appears twice in the tenant |
| totals, issue dates, client links | all exact |

Invoices `0001-0001-0000008` … `0000011` landed at 28.00, 11.20, 7.20 and 8.00,
each matching what the terminal displayed.

`cash_tendered` resolves an open question from the first session: it stored null
then because the typed figure never reached React, not because the field was
broken. A non-exact tender made that unambiguous.

## Finding 3 verified in both directions

The RTN was typed offline, stored as `identification_number`, rendered in the
client chip as *QA Offline Uno (08019001234567)*, pushed as `tax_id`, and is in
the tenant database. Searching the client box for a **server** client's RTN
(`03003030303030`) returned *Edy* — the thing the placeholder has always
advertised and which had never worked.

## Finding 4 left a cent in the books

Every invoice created since the fix reconciles exactly. One created before it
does not:

```
0001-0001-0000006   total=132.0100   paid=132.0000   balance=0.0100   status=paid
0001-0001-0000007   total=11.2000    paid=11.2000    balance=0        status=paid
0001-0001-0000008   total=28.0000    paid=28.0000    balance=0        status=paid
0001-0001-0000009   total=11.2000    paid=11.2000    balance=0        status=paid
0001-0001-0000010   total=7.2000     paid=7.2000     balance=0        status=paid
0001-0001-0000011   total=8.0000     paid=8.0000     balance=0        status=paid
```

**An invoice marked `paid` carrying a balance of 0.01.** The customer paid
132.00, which is what the sale was worth; the terminal wrote 132.01 as the
total, and the difference is now a receivable nobody will collect. This is the
same divergence measured across 1,011 of vemeg's products, caught here as its
consequence rather than its arithmetic — it was never a display bug.

(`FA-2026-0057` and `0001-0001-0000003` also show a gap, but those are
`status=sent` with no payment at all — unpaid documents raised on the web, not
anomalies.)

## Two things to look at, neither confirmed as a bug

**Stored `discount_amount` is settled to cents where the server keeps four.**
Invoice `0000009` stores `discount_amount 2.4300`; the server's own `preview()`
for the same cart returns `2.4348`. The totals agree to the cent either way, so
no money moves — but a report that sums line discounts will differ between a
sale rung at the terminal and the same sale raised on the web.

**Every payment row carries `sync_key = NULL`**, including the four just pushed.
`AppSyncService` documents payment idempotency — *"A retry carrying the same
client_uuid returns the first payment"* — but a payment created as part of an
invoice push is not given the key. It is protected transitively today, because
the invoice dedupe returns before a second payment can be written. Any path that
re-pushes a payment without going through that check would double it.

## Not covered yet

Deleting a queued invoice, editing an already-synced client offline, and the
three failure modes that are not "no network": a 5xx (`failed`, backoff), a 4xx
(`blocked`, never retried), and the dangerous one — a request that reaches the
server whose response is lost.
