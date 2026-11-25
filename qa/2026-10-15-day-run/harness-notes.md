# Day run — setup log, deviations and pre-run findings

Seed `20261015`. Tenant **vemeg**, store **Inversiones VEMEG #2** (`019ee975`).

## Gate (plan §2 steps 1–4) — all green

| | |
|---|---|
| `npx tsc --noEmit` | clean |
| `npm run lint` | exit 0 (pre-existing exhaustive-deps warnings only) |
| `npm test` | 1181 tests, 17 files |
| fixture regenerated from the web repo | 44 tests, 116 assertions; **came back byte-identical**, so it was not stale |
| Tier 1 `parity_scenarios` | 581 assertions |
| Tier 1.5, store `019effc0` | 9,896 carts · 0 diverge |
| Tier 1.5, store `019ee975` (the run's store) | 9,896 carts · 0 diverge |

## Deviations from the written plan

| plan | actual | why |
|---|---|---|
| three terminals, three cashiers | **two** — T1 Vendedor, T2 Ivonne | only two logins available |
| origins `localhost` / `127.0.0.1` / `[::1]` :5173 | `localhost:5173` and `localhost:5174` | the preview pane only opens its registered origin, so T2 got its own dev server; still separate origins, so still separate IndexedDB (verified: T2 booted with no tenant configured) |
| store Inversiones VEMEG | **Inversiones VEMEG #2** | Ivonne is not a member of Inversiones VEMEG; the two terminals must share a store for the concurrency hazards |
| rule coverage (Contratista volume, Liquidación) | **none** | see F-D |
| exempt products, services, tags | none exist in vemeg | 9,896 products all ISV 15%, zero tags, zero services at this store |
| percentage discounts + 15% approval threshold | `discount_type: fixed`, threshold `null` | tenant configuration |
| T3 shares T1's drawer | T2 shares T1's drawer | two terminals |

## Tenant changes made for the run

1. **Closed two stale cash sessions** at Inversiones VEMEG (`CS-20260921-001`, open since 21 Sep, Adonay; `CS-20260923-001`, since 23 Sep, Adriel). Closed through `CashSessionService::closeSession` counted exactly to expected, so variance is 0 on both. Record: `stale-sessions-closed.json`. One landed in `pending_reconciliation` rather than `closed`.
2. **Put Ivonne on duty** for drawer `CAJA PRINCIPAL` at VEMEG #2 (`cash_drawer_user` row, via the model relation). Record: `tenant-change-duty-row.json`; revert with `QA_REVERT=1 php revert-duty-row.php`.

Both were approved by the user. Nothing else in the tenant has been written.

## Pre-run findings

### F-A — nobody who can log in can open a register at this store
`DeviceRegisterService::status()` builds `openable_drawers` from `RegisterDuty::registersFor()`,
which is drawer **duty** (`cash_drawer_user`). The till then gates the Open button on the
**permission** `cash_management:open_session` (`RegisterSetup.tsx:115`).

At VEMEG #2 those two sat on different people: Vendedor had duty but not the permission
(shown "No tiene permiso para abrir una caja"), Ivonne had the permission but no duty
(shown "No hay cajas abiertas"). With no open session, **cash tendering is disabled for every
terminal in the store** — half this ledger. Neither user could reach a register without a
tenant change.

### F-B — the drawer ships unusable: no deposit account
With duty granted, the open form appears and then refuses: *"Esta caja no tiene una cuenta de
depósito configurada."* `cash_drawers.deposit_account_id` is null on `CAJA PRINCIPAL` at VEMEG #2
(and on `CAJA PRINCIPAL` at Inversiones VEMEG). The other two drawers in the tenant both point at
`1110 Caja`. The refusal is correct — the till must not invent an account — but it means a drawer
can exist, be active, carry duty rows, and still be impossible to open.

### F-C — a store-scoped manager does not get the deep-discount permission
`$user->can('invoices:apply_deep_discount')` resolves **false** for Magali and Adonay (Gerente at
the store) and for Adriel (Admin at three stores), though the Gerente and Admin roles both hold
that permission. It is true only for global Superadmins (Erick, Ivonne). Either store-scoped role
assignments do not grant permissions, or the CLI resolution misses the store context — worth
confirming against the permission list the till receives at login, because the below-cost floor
depends on it.

### F-D — every pricing rule in vemeg is expired, so a green parity run proves nothing about rules
All four rules' `valid_to` are in the past (latest `2026-10-11`; today is `2026-10-15`). No rule
fires in the till or on the server, so the 9,896-cart Tier 1.5 sweep agrees **without evaluating a
single rule**. That is the stale-fixture trap in another form: the run is green and the rule engine
is untested. Rule coverage currently comes only from Tier 1's synthetic scenarios.

### F-E — four invoices are paid and still carry a balance (pre-existing)
`FA-2026-0001`, `FA-2026-0002`, `FA-2026-0019` at `0.0005`, and `0001-0001-0000006` at `0.01`.
All predate this run; recorded in `baseline.json` so the end-of-day check measures only new ones.

## Resolved slots

Products at `019ee975` are priced backwards from round shelf prices (net `1.3043` → gross `1.50`),
which is the awkward-numbers shape the README asks for. Store coverage: 3,186 products carry a
`product_store` row at `019effc0`; slot resolution for `019ee975` is in `slots.json`.
