# Finding 5 — the till reads a sale price adjustment as a price, the web reads it as a percentage

**Severity: critical.** Not a rounding cent — an order-of-magnitude mispricing, in
the till's favour or the customer's depending on the value.

## The divergence

A `special_price` pricing rule with value `10`, on a product listed at 150.00:

| | unit price | line total (qty 2) |
|---|---|---|
| web / server | **135.00** | **270.00** |
| till | **10.00** | **20.00** |

The server treats the value as *a percentage off*:

```php
// app/Models/Tenant/PricingRule.php:179
self::TYPE_SPECIAL_PRICE => $basePrice * (1 - min(max($value, 0), 100) / 100),
```

and the settings screen labels the field accordingly —
`'Sale price adjustment (% off)'` (`PricingRuleController.php:108`), rendered on a
line as `Sale price -10.00%`.

The till treated it as a replacement price:

```ts
// resources/js/lib/pricing_calculator.ts:710 (before this fix)
case 'special_price':
  return Math.max(0, ruleValue);
```

It also ran the value through `fixedDiscountToTaxExclusive()` first, so on a taxed
product the till sold at `value / 1.15` — 8.70 rather than 10.00, and neither
figure is the web's 135.00.

## Why nobody noticed

Three things hid it at once:

1. **The parity fixture was stale.** `parity_scenarios.json` is generated from the
   web repo by hand and nothing checks it is current. The web side had already
   renamed the behaviour to "sale price adjustment" and changed the arithmetic;
   the committed fixture still carried the old server answers, so scenarios C3
   and C12 compared the till's wrong number against the server's *old* number
   and passed. Regenerating the fixture turned both red immediately.
2. **The till's own unit tests pinned the wrong contract** — a block named
   `a special price is the price`, including a case asserting the rule "applies
   even when it raises the line" (value 125 on a 100 product → 125.00). Under the
   server's clamp of 0..100 that case cannot occur.
3. **No tenant has an active rule of this type**, so the UI run never reached it.

## No SKU is affected today

`smd` has the only `special_price` rule in any tenant:

```
MULTIAUTO   special_price   value=0.0000   priority=0   active=y
            conditions: product.sku equals "37.5"
            window: 2026-08-03 .. 2026-08-15  (expired)
```

It is inert three times over: the window closed in August, the value is 0, and
**no product in smd has the SKU `37.5`** — so the condition can never match. The
rule was meant for the client *Multiauto* (smd has `Multiauto` and
`Multiauto, San Miguel`), and `37.5` reads like a percentage or a price typed
into the SKU box. Whoever set it up got the field and the value wrong, and then
dated it into the past.

So this is a code divergence, not money lost: it is proved by fixture scenarios
C3 and C12 against the server, not by any document in any tenant. What makes it
worth the severity is that nothing stands between the bug and a real document
except the fact that no one has successfully configured this rule type yet. The
first one that matches anything prices 13.5× wrong on the terminal — and the
near miss in smd shows the field invites exactly the value that makes the till
sell for nothing.

## The fix

`pricing_calculator.ts` now mirrors `PricingRule::applyToPrice`:

```ts
case 'special_price':
  return basePrice * (1 - Math.min(Math.max(ruleValue, 0), 100) / 100);
```

with the basis conversion restricted to `discount_fixed` (a percentage needs
none), the `perUnitDiscount <= 0` guard made unconditional so a 0% adjustment
records no rule at all as the server does, and the line label changed to
`Sale price -10.00%`.

## Regression cover

- `pricing_calculator.test.ts` → `a sale price adjustment lowers the price`,
  six cases including 0% and a value above 100.
- Fixture scenarios `C3` and `C12`, now regenerated against the current server.
