# Finding 2 (latent) — Rule validity windows are parsed in the terminal's local timezone

**Tenant** vemeg · **Status** not triggered today; a boundary case waiting to happen.

## What the till does

`pricing_calculator.ts`:

```js
if (rule.valid_from && new Date(rule.valid_from) > now) return false;
if (rule.valid_to   && new Date(rule.valid_to)   < now) return false;
```

The server sends `valid_to` as `"2026-10-11 01:15:00"` — no timezone, no `T`.
`new Date(...)` on such a string resolves it in the **terminal's own timezone**.

## Observed

The terminal under test reports `GMT+0200 (CEST)` while the vemeg tenant is
configured `America/Tegucigalpa` (`GMT-0600`) — an eight-hour skew.

`NOVIEMBRE` (`valid_to 2026-10-11 01:15:00`) therefore expires on this terminal at
`2026-10-10 17:15` Tegucigalpa time: **roughly eight hours before the server stops
applying it**. Today is 2026-10-09, a day and a half clear of the boundary, so the run
is unaffected and both sides agree that NOVIEMBRE applies.

## Why it matters

Inside that skew window the till prices a line with the rule applied and the server
prices it without (or the reverse at `valid_from`). The push stores whatever the till
computed, so the wrong figure persists — per CLAUDE.md this is a data problem, not a
display one. Any till whose OS timezone differs from the tenant's is exposed, which
includes every terminal travelling or configured wrong, not just this dev machine.

## How to demonstrate it on demand

Set a rule's `valid_to` to a moment inside the skew — for vemeg on this terminal,
anything between "now in Tegucigalpa" and "now + 8h" — then ring the same line on the
till and in the web app. They will disagree by the rule's value.

## Related caveat, unverified

This run drives the till in the pane's Chromium (`Chrome/152`). The packaged macOS app
runs **WKWebView**, which has historically been stricter about space-separated
datetime strings. If WKWebView returns `Invalid Date`, every comparison above is
`false` and **all four rules apply, expired or not**. Worth confirming against a real
`npm run desktop:dev` Tauri window before trusting the browser result.
