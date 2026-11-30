# Perfume shop

Online shop for a collection of genuine designer perfumes: Stripe Checkout (card, Apple Pay, Google Pay) and cash on delivery, with the catalog managed in the Stripe dashboard.

**Security design, threat model, invariants and test evidence: [docs/security.md](docs/security.md).**

The storefront design waits on the owner's answers (style, language, shipping prices). What exists now is the payment and order core: server-side pricing, atomic stock reservation, verified webhooks, the order state machine and cash-order phone verification.

## Run locally

Requires Node 22.12+ and Postgres 16.

```bash
npm ci
cp .env.example .env.local          # fill in test-mode values
DATABASE_URL=postgres://… npm run db:migrate
npm run dev
```

## Checks (all run in CI)

```bash
npm run typecheck
TEST_DATABASE_URL=postgres://… npm test           # unit + integration against real Postgres
npm run build && REQUIRE_SENTINELS=1 npm run check:bundle-secrets
E2E_DATABASE_URL=postgres://… npm run test:e2e    # HTTP tests against the production build
npm run check:mutants                             # every invariant test must catch its deliberate bug
```

## Layout

- `lib/core/`: pricing, stock, orders (state machine), webhooks, cash-on-delivery codes, sweeper. Provider-agnostic and fully tested.
- `lib/payments/`: the payment provider interface and the Stripe adapter (the only Stripe-specific code).
- `lib/server/`: configuration and secrets (server-only), dependency wiring, HTTP guards.
- `app/api/`: thin route handlers.
- `db/migrations/`: schema, including the database-level `available >= 0` constraint.
- `tests/`: unit, integration, HTTP-level tests, and local mocks of Stripe, Turnstile and Twilio.
