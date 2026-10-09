# Finding 1 — Putting a cashier on duty at a busy register locks them out of selling entirely

**Tenant** vemeg · **Store** Inversiones VEMEG #2 · **User** vendedor@hondukash.com (Vendedor)
**Found** 2026-10-09, terminal setup, before any document was rung.

## What happens

Assigning the seller to drawer `Caja1` flips the register status to `on_duty: true`.
That drawer is already held by another cashier's open session, so `openable_drawers`
comes back empty. The terminal then renders a single line — *"No hay una caja
disponible para abrir. Pida a un supervisor que habilite una."* — and **no buttons at
all**. The seller cannot start a shift.

Before the assignment the same seller was offered two ways forward: take cash into a
colleague's open register, or sell without a register (card/transfer/cheque only).

## Live evidence

`GET /api/v1/register?store_id=…` as the seller:

| Store | on_duty | own_session | openable_drawers | store_sessions | Terminal offers |
|---|---|---|---|---|---|
| Inversiones VEMEG #2 | `true` | `null` | `[]` | CS-20260928-001 (Adriel) | **nothing** |
| Inversiones VEMEG | `false` | `null` | `[]` | CS-20260921-001, CS-20260923-001 | shared register + sell-without |

## Cause

`RegisterSetup.tsx` gates the shared-register block and the sell-without-register
escape on `!status.on_duty`:

- `on_duty && openable_drawers.length === 0 && …` renders `registerNoneAvailable` alone.
- `!on_duty` renders the `store_sessions` picker **and** `registerSellWithout`.

So going on duty strictly removes options. The escape hatch exists for precisely this
situation and is withheld from the only people it was built for.

## Why it matters

A supervisor doing an ordinary, correct thing — rostering a cashier to a register —
takes that cashier offline whenever the register is occupied, which is the normal state
during a shift handover. There is no in-app route out; it needs a supervisor to close
the other session or an admin to unassign the drawer.

## Secondary: the warning named the wrong setting

Before the assignment the terminal said *"La cuenta de depósito de esta caja no está
habilitada para efectivo"* — the deposit account is not cash-enabled. In fact
`cash_drawers.deposit_account_id` was **NULL** for both drawers in the seller's stores.
"Not enabled for cash" sends an admin to the account's flags; the field was simply
never set.

## Suggested fix

Render the sell-without-register escape whenever the cashier has no usable session,
regardless of `on_duty`; an on-duty cashier whose drawer is taken is no worse placed
than one who was never rostered. Separately, distinguish a null `deposit_account_id`
from a non-cash account in the warning text.
