# Finding 4 — The till settles a line discount to cents before taxing it; the server does not. 10.5% of the catalogue is a cent out.

**Tenant** vemeg · **Severity** high — wrong money persists to the tenant database
**Found** 2026-10-09, step 6, ringing SKU `156-10-0050`.

## The divergence

One unit of `156-10-0050` *Perno #17 M10 1.50 x 50mm*, base price 12.1739 net,
ISV 15% tax-inclusive, rule NOVIEMBRE at 20%:

| | Till | `preview()` |
|---|---|---|
| subtotal | 9.74 | 9.74 |
| discount | 2.43 | 2.43 |
| **tax** | **1.47** | **1.46** |
| **total** | **11.21** | **11.20** |

Per CLAUDE.md the sync endpoint stores what the till computes without recalculating,
so the extra cent is written to the tenant database, not merely displayed.

## Cause

`pricing_calculator.ts:527` settles the line discount to whole cents:

```js
let totalDiscount = this.cents(Math.min(existingDiscount + rulesDiscount + manualDiscount, quantity * unitPrice));
```

and line 545 computes the net from that already-rounded figure:

```js
const lineNet = Math.max(quantity * unitPrice - totalDiscount, 0);
```

The server carries the discount at full precision — `preview()` returns
`discount_amount: 2.4348`, against the till's `2.43`. Feeding that cent of difference
into `percentageTax` is what moves the gross:

```
net 12.1739 − 2.4348 (full precision) = 9.73912 → ×1.15 = 11.199988 → cents 11.20 − 9.74 = 1.46   server
net 12.1739 − 2.43   (pre-rounded)    = 9.7439  → ×1.15 = 11.205485 → cents 11.21 − 9.74 = 1.47   till
```

`money.ts` itself is faithful to the server's `Money`; the bug is upstream of it, in
*when* the discount is settled.

## Blast radius

Replaying both calculations over the terminal's own synced catalogue, one unit each,
at the 20% rule now in force:

| | |
|---|---|
| products priced | 9,896 |
| **products that diverge by a cent** | **1,042 (10.5%)** |

It goes both ways — the till over-charges on some lines and under-charges on others:

| SKU | Product | Base | Server | Till | Δ |
|---|---|---|---|---|---|
| 116117 | Porta fricción GXT200 | 252.1739 | **232.00** | 232.01 | +0.01 |
| 7501206647295 | CUBO 12MM 1/2 TRUPER | 52.1739 | **48.00** | 48.01 | +0.01 |
| 9905602003330 | KIT DE PISTON YAMAHA FZ-16 | 452.1739 | **416.00** | 416.01 | +0.01 |
| 302615 | CADENA PARA PERRO DE ESLABON | 147.8261 | **136.00** | 135.99 | −0.01 |
| 1000377 | CABLE DE CLUTCH DM150 | 47.8261 | **44.00** | 43.99 | −0.01 |

Note the server column: this catalogue is deliberately priced so the discounted gross
lands on a round lempira. That is the shelf price the customer is promised, and the
comment on `percentageTax` states the intent outright — *"the gross line settles first,
so the customer pays the shelf price rather than a cent either side of it."* The till
breaks that promise on a tenth of the catalogue.

## Why the first document looked clean

Invoice `0001-0001-0000002` matched all four ways at 1.60, so the arithmetic looked
sound. It was luck of the rounding: the till stored `discount_amount: 0.35` where the
server computed `0.3478`, and on that line the cent did not cross a boundary in the
gross. The rounded discount is persisted on every line — it only sometimes changes the
total.

## Fix

Keep the rule and manual discounts at full precision through `lineNet`, and settle only
where the server settles — the gross line and the stored `discount_amount`. The server's
`TenantInvoiceService` is the reference; `pricing_calculator.ts` is a port of it and
should not round earlier than its original.

## Regression test

`pricing_calculator.test.ts` should gain a case per direction, named for the behaviour,
e.g. *a percentage rule whose discount has sub-cent precision taxes the unrounded net*.
`PricingParityTest.php` has matching coverage on the backend. The 1,042 divergent SKUs
make an obvious fixture source.

---

## Root cause, named exactly

The server keeps a discount at four decimals and the till settled it to two. The
divergence is one word, at two sites:

| | server | till (before) |
|---|---|---|
| `$lineDiscount = … * $quantity` | `Money::precise` | `this.cents` |
| `$totalDiscount = min(…)` | `Money::precise` | `this.cents` |
| manual fixed amount | `Money::precise(toTaxExclusive(…))` | `this.cents`, conversion open-coded |
| cost-floor cap | `Money::cents` | `this.cents` ✓ |

`Money::precise` exists for exactly this reason, and says so:

> The precision a figure derived from a gross amount keeps: four decimals, the
> same as a unit price. Settling a discount to cents on the net side moves the
> gross it produces.

`money.ts` had no counterpart, so the port had nothing to reach for.

## The fix

`precise()` added to `money.ts` as a faithful port, and used at all three sites.
The manual fixed-amount branch now calls the existing
`fixedDiscountToTaxExclusive()` helper instead of open-coding the same division.

## Regression cover

60 fixture scenarios under `G` / `GX` in
`tests/Feature/Pricing/DesktopParityFixtureTest.php` — three percentage rates
across six prices that do not divide into whole cents, at quantities 1, 3 and 95,
tax-inclusive and tax-exclusive. Twenty of them failed before this fix.

`G20-121739-q01` is the case found by hand on the terminal — SKU `156-10-0050`,
*Perno #17 M10 1.50 x 50mm*, 12.1739 net under NOVIEMBRE's 20%. The server says
`discount 2.4348, tax 1.46, total 11.20`; the till said 11.21 and now says 11.20.
