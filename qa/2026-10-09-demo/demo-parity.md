# demo — the layers the big tenants could not reach

demo has 26 products, 6 clients, **no price lists and no pricing rules**, so a
sweep of one line per product proves almost nothing. What it does have is two
users at different permission levels and a catalogue with zero-priced lines, so
this pass tests cart *shapes* rather than catalogue breadth.

Store `Tienda Demo`, 324 carts, run twice — once as
`vendedor@demo.hondukash.dev` (`can_deep_discount: false`) and once as
`demo@hondukash.com` (`true`).

| | result |
|---|---|
| as the seller | **324 / 324 agree** |
| as the deep-discount user | **324 / 324 agree** |

Each product was priced at quantities 1, 3 and 13; with a typed percentage
discount of 10, 7.5 and 33.333; with a typed fixed amount of 5, 13.37 and 99999;
with `__none__` on the line; and with a unit price typed at half its cost. Then
mixed carts pairing a priced product with a zero-priced one, and two carts
carrying all 26 lines at once.

## What actually fired

A green run on a small tenant is worth nothing unless the layers engaged, so,
from the server's own figures:

| layer | evidence |
|---|---|
| typed percentage discount | `discount > 0` on all 14 sellable products, every rate |
| typed fixed amount | same, and the conversion from the gross basis bit — a 13.37 off a tax-inclusive line records 11.63 |
| the discount cap at line gross | `mfix:99999` settles at the gross, never past it |
| **the cost floor** | `mfix:99999` gave a different total for 14 products depending on the user's permission |
| multi-line documents | 8 carts, including all 26 lines at once |

The floor is the one that matters, because this is the first time it has been
tested against live data — vemeg and smd were both run as sellers only, so the
branch that waives it never executed there:

| cart | as the seller | as the deep-discount user |
|---|---|---|
| `mfix:99999\|ABA-001` | 55.00 (capped at cost) | 0.00 |
| `mfix:13.37\|BEB-002` | 10.01 (capped) | 7.33 |
| `under-cost-mpct:40\|ABA-001` | 55.00 | 49.68 |

The till reproduced both columns exactly, which means it reads
`can_deep_discount` the same way the server reads the permission.

## The zero-priced lines

Twelve of the 26 products are `ING-*` recipe ingredients: `base_price` 0 with a
real cost — `ING-010 Café molido` costs 120 and sells for nothing. So they are
not a test of an *untaxed* product so much as of a line whose gross is zero
against a non-trivial cost, where the floor's
`max((unitPrice - costPrice) * quantity, 0)` collapses to 0 and every discount
must be capped away. Both sides did, including when a unit price was typed at
half of cost.

A genuinely untaxed product at a non-zero price is still covered only by
synthetic scenario `E5`.

## An open question, not a divergence

demo has **`discount_enabled: false`**, and both implementations applied the
typed discounts anyway. Neither calculator reads the flag: the server's
`preview()` honours `manual_discount_*` whenever the payload carries it, and the
till's `OfflinePricingCalculator` only consults `discount_applies_to`. The gate
lives in the UI on both sides — `POS.tsx:1045` for the till.

So the two agree, and this is not a parity bug. But the sync endpoint stores
whatever the till computes, so the flag protects a tenant only as long as every
client is the UI. Worth deciding whether `discount_enabled: false` should be
enforced in the calculators as well.

## What demo cannot cover

No price lists, no pricing rules, 26 products. Price resolution and rule
evaluation are covered by smd and vemeg respectively; nothing here touches them.
