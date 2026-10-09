# Offline run 2 — the three failures that are not "no network"

`statusAfterRequestFailure` branches four ways and each lands a sale in a
different queue state, so pulling the cable only ever tests one of them.
`qa/flaky_proxy.py` sits between the terminal and Herd and can be switched with
`GET /__mode/<name>`:

| mode | what it does |
|---|---|
| `pass` | forwards normally |
| `500` | replies 500 without forwarding |
| `422` | replies 422 without forwarding |
| `blackhole` | **forwards**, waits for the server to commit, then drops the response |

`blackhole` is the reason it exists: it is the only way to ask whether a retry
writes the sale twice.

## Results — the queue behaved correctly in all three

| | outcome |
|---|---|
| **500** | `sync_status: 'failed'`, `attempts: 1`, `due_now: false`, next retry in **30 s** — the second rung of `RETRY_BACKOFF_MS`. Never reached the server. Retried successfully once the backoff elapsed, landing as `0001-0001-0000013`. |
| **422** | `sync_status: 'blocked'`, and `isDueForRetry` returns false **now and a year from now**. Never reached the server, never retried. Exactly as documented. |
| **blackhole** | Server committed `0001-0001-0000012`; terminal recorded `pending`. On retry the server returned the **existing** invoice rather than writing a second — **one copy, no duplicate `sync_key` anywhere in the tenant** — and the terminal adopted the server's id and number. |

Errors surfaced usefully too, carrying the status and the server's message:
*"El servidor encontró un error interno (HTTP 500)"*, *"La API rechazó la
factura (HTTP 422)"*.

The idempotency is real: `AppSyncService::pushedInvoiceMapping()` looks the
document up by `sync_key` and returns what the first push answered. Payments and
quotes have the same guard.

## And then the one that failed

The same `blackhole` state — a sale the server holds and the terminal thinks is
unsent — is deletable at the terminal, and deleting it orphans the sale
permanently. See `finding-08-deleting-a-pending-sale-orphans-it.md`.

## Test data left in vemeg

Created during this run, all identifiable:

- invoices `0001-0001-0000008` … `0001-0001-0000014`
- **`0001-0001-0000014` is the orphan** — paid, on the server, invisible to the terminal
- one queued sale still `blocked` at the terminal (the 422), never sent
- client `QA Offline Uno` (`01a121c0-3c69-71c1-85fc-a016088d2ac1`), whose
  terminal copy now reads `QA Offline Uno EDITADO` — see finding 7

`0001-0001-0000006` is older and not from this run; it is the invoice carrying
the pre-fix one-cent balance.
