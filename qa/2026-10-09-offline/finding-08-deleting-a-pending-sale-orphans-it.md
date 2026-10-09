# Finding 8 — deleting a pending sale can leave a paid invoice the terminal cannot see

**Severity: critical.** An ordinary cashier action produces a sale that exists in
the books, is marked paid, deducted stock — and that the terminal has no record
of, before or after any sync.

## The two halves

**The terminal lets you delete a `pending` sale:**

```ts
const canModifyInvoice = (invoice: PendingInvoice) => {
  const status = documentStatus(invoice);
  return status === 'pending' || status === 'failed' || status === 'blocked';
};

const handleDeleteInvoice = async () => {
  if (!invoicePendingDelete || !canModifyInvoice(invoicePendingDelete)) return;
  await db.pendingInvoices.delete(invoicePendingDelete.id);
  ...
};
```

A local delete and a success toast. Nothing asks the server whether it has the
sale.

**`pending` does not mean the server lacks it.** `statusAfterRequestFailure`
reads *no response* as a connection problem:

```ts
if (httpStatus === undefined) return 'pending';
```

That is right for a cable pulled out. It is also what happens when the request
arrived, the server wrote the sale, and the reply was lost — a dropped
connection, a proxy timeout, a laptop lid closing mid-push. The terminal cannot
tell those apart, so `pending` covers both.

Between those two facts there is a window where the cashier is shown an
apparently unsent sale that the server has already committed.

## Reproduced end to end

`qa/flaky_proxy.py` in `blackhole` mode forwards the request, waits for the
server to answer, and then drops the response:

1. Rang a 4.00 sale. The server wrote `0001-0001-0000014` and recorded the
   payment; the terminal saw a network error and marked it `pending`.
2. Deleted it at the terminal, exactly as `handleDeleteInvoice` does.
3. Restored the connection and ran a full sync.

Afterwards:

```
server:    0001-0001-0000014   total=4.0000   paid=4.0000   status=paid   client=Edy
           sync_key=inv-1791568667250-xlsl693

terminal:  no row by sync key, no row by invoice number, nothing in the queue
```

**A full sync did not bring it back.** The terminal is permanently blind to a
paid sale in its own store.

## What makes it worse than it looks

The same `sync_key` that makes retries safe is what would make this recoverable
— the server can always say "I already have this one". The terminal just never
asks, because by then it has thrown the key away.

Note the contrast with how well the rest of this path behaves: a retry after a
dropped response does **not** duplicate the sale, a 5xx backs off correctly, and
a 4xx blocks and stays blocked. All of that was verified in the same run. The
deletion is the one place the design lets local state win over the server's.

## Suggested fix

Do not allow a local delete for a document that has ever been sent. `pending`
with `sync_attempts > 0` is the dangerous state: the request left the terminal
and the outcome is unknown. Either

- restrict `canModifyInvoice` to documents with no attempt against them, and
  offer the others a *void* that reaches the server, or
- before deleting, ask the server whether it holds that `sync_key` — the lookup
  already exists as `pushedInvoiceMapping()` and needs only an endpoint — and
  adopt the server's invoice instead of discarding it when the answer is yes.

The second also repairs terminals that have already lost a sale this way.

---

## Fixed

The rule now lives with the rest of the queue policy, in `sync_retry.ts`
alongside `isDueForRetry` and the two `statusAfter*` functions:

```ts
export const canModifyLocally = (doc: SyncableDoc): boolean => {
  if (doc.sync_status === 'synced') return false;
  if (doc.sync_status === 'blocked') return true;

  return (doc.sync_attempts || 0) === 0;
};
```

Local edits and deletes are allowed only where the server cannot be holding the
document: **before anything was sent**, or **after the server read it and
refused it**. `blocked` is reached only from a response — a non-retryable status
in `statusAfterRequestFailure`, or an explicit rejection — so the server
answered and did not write.

Everything else has an unknown outcome and is left to the server, which the
retry schedule settles on its own: `pending` is retried freely and `failed`
after its backoff, so nothing stays locked for long.

`POS.tsx`'s `canModifyInvoice` now defers to it, which covers editing as well as
deleting — editing a sale the server already holds would have produced a
divergent second version of the same document.

## Verified on the terminal

Against the live queue, after the change:

```
blocked sale (the 422, server refused it)   deletable: true    <- cashier can still clear it
pending with sync_attempts = 1              deletable: false   <- the state that lost 0001-0001-0000014
```

So the stuck sale a cashier actually needs to get rid of is still removable, and
the one that silently orphans a paid invoice is not.

## Still worth doing on the server

This closes the window rather than making it recoverable. A terminal that has
already lost a sale this way stays blind to it, and `0001-0001-0000014` in vemeg
is still an example of one.

The repair needs an endpoint the terminal can ask: *do you hold this
`sync_key`?* The lookup already exists as `pushedInvoiceMapping()` and is what
makes retries idempotent — it is simply not reachable except as a side effect of
pushing. Exposed, it would let a terminal adopt a sale it had given up on
instead of discarding it.

Regression cover: `sync_retry.test.ts`, *a document the server may already hold
is not the terminal to delete* — six cases including the lost-response state and
the server-refused state.
