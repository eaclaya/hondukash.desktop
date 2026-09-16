# Repository Rules

Follow the project guidance in CLAUDE.md.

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
