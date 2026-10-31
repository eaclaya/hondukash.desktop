# Finding 9 — a cashier on duty is stranded when the store's only drawer is already open

**Severity: high.** The cashier cannot sell at all. Not cash, not card — they never get past
terminal setup. The fix on the cashier's side is to *remove* their drawer duty, which is the
opposite of what the word means.

## What the server says

`GET /api/v1/register?store_id=019ee975` as Vendedor, with Ivonne holding the only drawer:

```json
{"enabled":true,"on_duty":true,"require_open_register":false,"own_session":null,
 "openable_drawers":[],
 "store_sessions":[{"drawer":"CAJA PRINCIPAL","cashier":"Ivonne","id":"01a13f99-…"}]}
```

A shareable session **is in the payload**. The terminal never offers it.

## Why

Three branches in `RegisterSetup.tsx`, and this state falls between them:

| branch | condition | Vendedor |
|---|---|---|
| open a drawer | `openable_drawers.length > 0 && canOpenRegister` | `openable_drawers` is `[]` — the only drawer is taken |
| **share someone's session** | `!status.on_duty` | **`on_duty` is `true`, so never rendered** |
| nothing available | `openable_drawers.length === 0 && on_duty` | renders `registerNoneAvailable` — a sentence, no action |

The share path is gated on *not* being on duty. Being on duty for the drawer you want to share
is exactly the case it refuses. The "Continuar sin caja" button lives in the share branch too,
so an on-duty cashier loses that escape as well — even though `require_open_register` is `false`
and the server would happily take the sale.

## Reproduction

1. One store, one active drawer, cashier A on duty for it.
2. Supervisor B opens that drawer.
3. A signs in and picks the store → *"No hay una caja disponible para abrir. Pida a un
   supervisor que habilite una."* and nothing else. No open, no share, no continue.

Removing A's `cash_drawer_user` row unblocks them: `on_duty` goes false and the share selector
appears. A cashier with *less* configuration can work where one with more cannot.

## Suggested direction

The share branch's condition is about whether the cashier has a drawer of their own available,
not about duty. `!own_session && openable_drawers.length === 0` is the state that needs the
share selector, regardless of `on_duty`; and the "continue without a register" escape should not
be reachable only through that branch while `require_open_register` is false.
