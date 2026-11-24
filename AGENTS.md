# Repository Rules

Follow the project guidance in CLAUDE.md.

## The checkout contract

`docs/checkout-contract.md` is the reference for everything on the sale path —
what the web app does when it writes an invoice, and what `/api/v1/sync`
enforces, trusts or recomputes when a terminal pushes one. Read it before
changing the checkout, and record divergences in
`docs/checkout-contract-gaps.md`.

## API-owned data

Use API data as the source of truth for business options, labels, identifiers,
availability, and relationships. Never hardcode payment methods, deposit
accounts, or fallback business records in the client. Render payment methods
and eligible accounts from the API configuration and persist their identifiers
unchanged. If necessary metadata is missing, extend the backend contract
instead of reproducing its rules in the frontend. Cached API data may support
offline use; missing or invalid data must show an unavailable state and block
dependent actions. Explicit migrations for previously stored identifiers are
allowed, but must not introduce selectable options or silent defaults.
