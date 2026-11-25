# smd — whole-catalogue parity across every way a price can be chosen

smd is the price-list tenant. vemeg's test client owned no list, so that whole
resolution layer went untested there; smd has three lists, one of them the
default, and clients that carry their own.

Store `SMD Automotriz Mayoreo`, user `ruta307@supermercadosdigital.com`
(`can_deep_discount: false`), 630 active products × 8 ways of choosing a price:

| variant | what it exercises |
|---|---|
| `plain` | a client with no list — the default `Mayoreo C` applies |
| `client:Precio Especial B` | the client's own list (via `prueba`) |
| `client:Distribuidor A` | the client's own list (via `Taller de Soluciones Hidráulicas`) |
| `doc:<each of the 3 lists>` | a list chosen for the whole document |
| `detalle` | `__none__` on the line, which skips every list |
| `qty13` | the same resolution at quantity 13 |

**5,040 carts · 5,040 agree · 0 diverge.** About a minute, almost all of it the
server pricing carts.

Not a trivial pass: the server itself priced **569 of the 630 skus differently
across the eight variants**, so every layer bit. `Distribuidor A` carries 593
store-specific override rows for this store and 46 global ones, and the
store-specific row beating the global one is part of what agreed.

## What it does not cover

- **No pricing rule is in force.** smd's only rule, `MULTIAUTO`, is expired, set
  to 0 and conditioned on a sku no product has. So rule evaluation, stacking and
  priority are untested against smd's live data — only vemeg's NOVIEMBRE and the
  synthetic Tier 1 fixture exercise those.
- **ISV 18% is reached by exactly one product** of 630. The second rate is
  effectively untested here.
- Arithmetic only. Nothing about what the till stores, prints or syncs.

## The first run reported 593 divergences, and every one was the harness

Worth recording, because they looked exactly like product bugs — whole-lempira
gaps, and in one class the server charging nothing at all:

```
client:Distribuidor  A|K256IRS8   server=75   till=65
plain|C-0002                      server=0    till=55.83
```

`qa/dump_tenant.php` selected on `is_active` and ignored `deleted_at`. smd has
**5 soft-deleted products and 4 soft-deleted clients that are still flagged
active**; vemeg has none, which is why the vemeg sweep was clean on the same
code. The server's SoftDeletes scope drops those rows, so:

- the four "server = 0" products were deleted products the server would not price;
- the 565 `Distribuidor A` rows came from `HANAH`, a client deleted on
  2026-09-16. The server priced with no client at all, which falls to the default
  list; the harness priced from the deleted client's list.

Fixed by excluding `deleted_at IS NOT NULL` from products, clients and price
lists in the dump. **A dirty tenant is the better test** — the clean one hid a
harness bug for a whole run.

It also pointed at something real: see `finding-06-deleted-clients-are-never-withdrawn.md`.
