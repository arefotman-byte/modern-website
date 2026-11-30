# Perfume shop: threat model, invariants and proof

Status: core built and verified on 2026-11-30. Storefront design, shipping prices, the owner's alert channel and the courier flow wait on the owner's questionnaire answers.

**Scope (agreed, not widened):** resale of genuine designer bottles; Stripe Checkout (card, Apple Pay, Google Pay) plus cash on delivery; catalog managed in the Stripe dashboard; shipping within one country.

**How to read this:** section 1 is the short version. Every claim about Stripe, PCI, Twilio or OWASP cites a primary source in section 13 as [S1], [A], etc. Every invariant in section 6 names the test that breaks when the rule is broken, and the deliberate bug ("mutant") that proved it. Raw scanner and test output is in [`docs/security-evidence/`](security-evidence/).

---

## 1. Summary

The five risks that matter most for a one-person perfume shop, in order:

1. **Stripe may refuse or freeze the account.** Stripe's prohibited list includes "Unauthorized sale of brand-name or designer products" and "Counterfeit goods" [S6]. Reselling genuine bottles is not obviously "unauthorized", but that is Stripe's call, not ours. **Before launch, the owner should describe the business to Stripe support and get a written answer, and keep a supplier invoice for every bottle.** No code fixes this.
2. **Someone takes over the owner's email, Stripe, domain or hosting account.** Whoever controls the email can reset everything else. Fix: the checklist in section 12.
3. **"Counterfeit" or "not received" disputes.** Card networks treat dispute activity above 0.75% as excessive [S7]. Fix: evidence captured per order (section 9), plus what the owner keeps.
4. **Fake cash-on-delivery orders.** Fix: the phone code, attempt limits, country lock and rate limits, all built and tested (I6).
5. **The last bottle sold twice.** The agreed plan kept stock in Stripe, which cannot be decremented atomically. Fix: stock moved to Postgres with an atomic check-and-decrement (I2, G1), proven with 20 concurrent buyers.

Built in this change: Next.js 14.2.15 → 16.4.6 (39 known advisories → 0), server-side pricing, atomic stock reservation, verified and de-duplicated webhooks, an order state machine with failure paths, cash-order phone verification, and the payment provider behind one small module.

---

## 2. Data flow

```mermaid
flowchart LR
  subgraph Internet["Untrusted: the internet"]
    B["Buyer's browser"]
    BOT["Bots / attackers"]
  end
  subgraph Server["Trust boundary: our server (Vercel)"]
    N["Next.js routes<br/>/api/checkout, /api/cod/*,<br/>/api/webhooks/stripe, /api/cron/sweep"]
    DB[("Postgres<br/>stock, orders, codes,<br/>audit log, rate limits")]
  end
  subgraph Stripe["Stripe (PCI Level 1)"]
    SC["Stripe Checkout<br/>(hosted payment page)"]
    SA["Stripe API"]
    SW["Stripe webhooks"]
    SD["Stripe dashboard<br/>(catalog, refunds, disputes)"]
  end
  TS["Cloudflare Turnstile<br/>(bot check)"]
  SMS["SMS provider (Twilio)"]
  ALERT["Owner alerts<br/>(email / WhatsApp: pending)"]
  COUR["Courier<br/>(pending)"]
  OWN["Owner"]
  ACC["Owner accounts: email, Stripe,<br/>registrar, Vercel, GitHub, Twilio"]

  B -- "cart: product IDs + quantities only" --> N
  BOT -.-> N
  N -- "verify token" --> TS
  N -- "reserve / record" --> DB
  N -- "create session with Price IDs" --> SA
  B -- "redirect; card data never touches our server" --> SC
  SW -- "signed events" --> N
  N -- "stock write-back" --> SA
  N -- "6-digit code" --> SMS --> B
  N --> ALERT --> OWN
  OWN -- "edits products, prices, stock" --> SD
  SD --> SA
  OWN --> COUR --> B
  OWN --- ACC
```

**Money:** the buyer pays only on Stripe's page. Our server never sees card numbers, so it stays in Stripe's "low risk integration" category [S10]. Cash is paid to the courier at delivery.
**Stock:** the owner types a number in the dashboard, and the database holds the authoritative count.
**Personal data:** names, phones and addresses (in Postgres and Stripe), plus client IPs (cleared after 30 days).

---

## 3. STRIDE by element

S = spoofing, T = tampering, R = repudiation, I = information disclosure, D = denial of service, E = elevation of privilege. "Status" is **Built** (code plus test), **Config** (owner setting), **Residual** (accepted or pending), or **Business** (not a code problem).

| Element | | Threat | Control | Status |
|---|---|---|---|---|
| Browser → `/api/checkout` | T | Change price, currency or amount in the request | Strict schema rejects any extra field; price comes only from the server catalog; Stripe charges the dashboard Price ID (ASVS 2.2.1, 2.2.2) | Built: I1 |
| | T | Send a cheap, archived or foreign Price ID | The client cannot send price IDs, only product IDs. The server picks the product's current default price and refuses unsellable products | Built: I1 |
| | D | Bots reserve every single bottle (stock hoarding) | Turnstile before any reservation; 10 checkouts per IP per hour; reservations expire (Stripe minimum 30 min [S3]) | Built; residual: a 30-minute hold is the floor |
| | D/S | Card testing through our checkout | Stripe Checkout's own CAPTCHA and rate limiting [S5]; our Turnstile and per-IP limit before a session is even created | Built + Stripe |
| | S | Cross-site request from another website | JSON-only content type, Origin must match the site, no cookies used | Built (HTTP test) |
| Next.js server | E | Known framework vulnerabilities (Next 14.2.15 had 4 critical, including middleware auth bypass and image-optimizer RCE) | Upgraded to 16.4.6; `npm audit`, osv-scanner and Semgrep in CI | Built: 0 advisories |
| | I | Secret keys reach the browser bundle | Secrets read only in `lib/server/config.ts` (`server-only` breaks the build if a client file imports it); CI builds with sentinel secrets and scans every client file | Built: I5 |
| | I | Verbose errors or version banners | Generic 500s; `x-powered-by` removed; API CSP `default-src 'none'` | Built (HTTP test) |
| | T | XSS / injected scripts on our pages | Per-request nonce CSP with `strict-dynamic`, `frame-ancestors 'none'`, `base-uri 'none'`; HSTS; nosniff (ASVS 3.4.x) | Built (HTTP test, ZAP) |
| Postgres | T | Oversell through a race (two buyers, one bottle) | One-statement conditional decrement plus `CHECK (available >= 0)` (ASVS 2.3.4, 15.4.2) | Built: I2 |
| | R | "I never changed that order" | Append-only `order_events` with reason and source event ID | Built |
| | I | Personal data kept forever | Client IPs cleared after 30 days; logs carry order IDs only, never names or phones (ASVS 14.2.4) | Built; full retention policy pending |
| Stripe webhooks → server | S | Forged "payment succeeded" event | Signature check over the raw body with the endpoint secret [S1] | Built: I3 |
| | T/R | Replay of an old genuine event | 5-minute timestamp tolerance [S1] plus event-ID de-duplication | Built: I3 |
| | T | Duplicate or out-of-order delivery ("doesn't guarantee the delivery of events in the order that they're generated" [S1]) | Dedup table, guarded state machine, provider reconciliation | Built: I3, I4, I7 |
| | T | A genuine event for a different amount or session | Amount, currency and session ID compared with the order; any mismatch → `needs_review`, never shipped | Built: I1 |
| `/api/cod/*` | S | Order with someone else's phone, or a fake one | 6-digit code by SMS, bound to the order (HMAC), single use, 10-minute life, 5 attempts (ASVS 6.5.1–6.5.5, 6.6.2, 6.6.3) | Built: I6 |
| | D | SMS pumping (texts to premium numbers abroad) | Only valid numbers in the shop's country; 3 codes per phone per day; Turnstile; Twilio geo permissions [T1] | Built + Config |
| | D | Prank orders refused at the door | Verified phone, order limits; restock on refusal | Built; residual: courier fees |
| `/api/cron/sweep` | E | Anyone triggers internal jobs | Bearer secret compared in constant time | Built (HTTP test) |
| Stripe dashboard (catalog) | T | Owner edits stock while a sale is in flight | DB authoritative; edits applied relative to open reservations; alert when an edit races a sale | Built: I8; residual race (G1) |
| Owner accounts | S/E | Account takeover → payouts redirected, catalog changed, secrets stolen | Section 12 checklist | Config |
| Courier | R | "Never received" | Tracking with signature or delivery code | Pending courier answer |
| Supply chain | T | Malicious or vulnerable npm package | Lockfile, 8 runtime dependencies, osv-scanner + `npm audit` in CI | Built |

---

## 4. Attack trees

**Goal A: get a perfume without paying (or pay less).** `OR` = any branch suffices.

```
A  Get a perfume without paying                                   [OR]
├─ A1 Pay less than the price                                    [OR]
│  ├─ A1.1 Edit amount/price in the request ......... blocked: strict schema, server pricing (I1, M12)
│  ├─ A1.2 Point at a cheaper or archived Price ID .. blocked: client sends product IDs only; server picks price (I1)
│  └─ A1.3 Stripe charges a different amount ........ caught: amount/currency/session check → needs_review (I1, M3)
├─ A2 Make the shop think you paid                               [OR]
│  ├─ A2.1 Open the "thank you" URL directly ........ no effect: page never marks paid (I3, HTTP test)
│  ├─ A2.2 Forge a Stripe webhook .................... blocked: signature over raw body (I3, M2)
│  ├─ A2.3 Replay a captured real webhook ............ blocked: 5-min tolerance + event-ID dedup (I3, M5)
│  └─ A2.4 Reuse another order's paid session ........ caught: session ID must match the order (I1)
├─ A3 Abuse cash on delivery                                     [OR]
│  ├─ A3.1 Use a fake or someone else's phone ........ blocked: code to that phone (I6)
│  ├─ A3.2 Guess the code ............................ blocked: 5 tries, 10 min, CSPRNG, bound to order (I6, M8, M9, M11)
│  └─ A3.3 Order then refuse at the door ............. reduced: verified phone, limits; residual: courier fee (owner policy)
├─ A4 Pay with a stolen card ............................. Stripe Radar + Checkout CAPTCHA [S5]; residual: chargeback → section 9
├─ A5 Receive it, then dispute ("counterfeit", "not received") ... evidence pack (section 9); signature on delivery
└─ A6 Win a race for the last bottle that someone else paid for .. blocked: atomic reservation (I2, M1)
```

**Goal B: take over the shop.**

```
B  Take over the shop                                            [OR]
├─ B1 Owner's email ........................ resets every other account → passkey/authenticator 2FA, no SMS fallback (§12)
├─ B2 Stripe login ......................... change payout bank, refund to self → 2FA, payout alerts (§12)
├─ B3 Domain registrar ..................... repoint the site to a fake checkout → 2FA, registrar lock, DNSSEC (§12)
├─ B4 Vercel (hosting) ..................... read secret keys, deploy code → 2FA, minimal team (§12)
├─ B5 GitHub ............................... push malicious code → 2FA, branch protection + required CI (§12)
├─ B6 Leaked Stripe secret key ............. API access → restricted key, secrets only in host env, gitleaks + bundle scan (I5), rotation runbook
├─ B7 Leaked webhook secret ................ forge "paid" events → host env only; rotate on suspicion (§12)
├─ B8 Malicious dependency ................. code execution on server → lockfile, minimal deps, osv-scanner/npm audit in CI
└─ B9 Phishing the owner ("Stripe" email) .. credentials → passkeys bind to the real domain; type stripe.com yourself
```

---

## 5. Ranked risks (likelihood × impact, 1–5 each, for a one-person shop)

| # | Risk | L | I | Score | Where it stands |
|---|---|---|---|---|---|
| 1 | Stripe declines or freezes the account (designer resale on prohibited list [S6]) | 3 | 5 | 15 | **Business: confirm with Stripe before launch** (G3) |
| 2 | Owner account takeover (email → everything) | 3 | 5 | 15 | Config: §12 checklist |
| 3 | Vulnerable framework (Next 14.2.15 had critical RCE + auth bypass) | 3 | 5 | 15 → 0 open | Built: upgraded, scanners in CI |
| 4 | "Counterfeit" / "not received" disputes | 3 | 4 | 12 | Built (evidence capture) + owner process (§9) |
| 5 | Fake or prank cash orders | 4 | 3 | 12 | Built (I6) |
| 6 | Last bottle sold twice | 3 | 4 | 12 | Built (I2) |
| 7 | Forged or replayed payment webhook | 2 | 5 | 10 | Built (I3) |
| 8 | Secret key leaked (repo, bundle, logs) | 2 | 5 | 10 | Built (I5) |
| 9 | Stock hoarding by bots (single bottles held 30 min) | 3 | 3 | 9 | Built (Turnstile, limits); residual |
| 10 | Card testing | 3 | 3 | 9 | Stripe Checkout CAPTCHA [S5] + our limits |
| 11 | SMS pumping | 3 | 3 | 9 | Built (country lock, limits) + Twilio config |
| 12 | Price tampering | 2 | 4 | 8 | Built (I1) |
| 13 | Domain hijack | 1 | 5 | 5 | Config: registrar lock, 2FA |

---

## 6. Invariants, the tests that break them, and the proof the tests work

Each mutant is a deliberate bug inserted by [`scripts/mutation-check.sh`](../scripts/mutation-check.sh). The guarding tests must fail for every one; CI runs this. Result: **14 of 14 killed** ([output](security-evidence/test-run.txt)).

| ID | Invariant (a rule a test can break) | Tests | Mutants killed |
|---|---|---|---|
| **I1** | The amount charged equals the server-computed catalog price. The browser cannot influence it, and a payment that disagrees with the order is never treated as paid. | `tests/unit/pricing.test.ts` (property-based: any cart, any extra field); `tests/integration/webhooks.test.ts` (Price IDs only; amount, currency and session mismatch → `needs_review`); `tests/e2e/api.spec.ts` (tampered HTTP requests, each with an untampered control) | M3, M12 |
| **I2** | Stock never goes below zero; a bottle is never reserved twice. | `tests/integration/concurrency.test.ts` (20 buyers / 1 bottle → exactly 1; card + cash mixed; opposite lock order, no deadlock; DB `CHECK` refuses −1); HTTP race in `api.spec.ts` | M1 |
| **I3** | An order becomes paid only after a verified, de-duplicated webhook. | `webhooks.test.ts` (wrong secret, body changed after signing, missing header, 10-minute-old signature, same event twice, two events for one session, unpaid completion); `api.spec.ts` (unsigned and forged over HTTP; thank-you page changes nothing; replay → `duplicate`) | M2, M5 |
| **I4** | Abandoned reservations release their stock exactly once, and never while a payment may have completed. | `tests/integration/expiry.test.ts` (expired webhook ×2; sweeper expires at Stripe first; late-paid session is marked paid, not released; provider unreachable → hold; cash code expiry; abandoned cash order freed without the sweeper; transient vs lasting provider failure) | M6, M7, M14 |
| **I5** | No secret in the repo, its history, or any file sent to browsers. | gitleaks (history + tree); `scripts/check-bundle-secrets.mjs` with sentinel secrets (negative control: a planted `NEXT_PUBLIC_` leak is caught); `server-only` (negative control: a client import of the config fails the build) | Controls demonstrated, see §10 |
| **I6** | A cash order is confirmed only by the right, unexpired, single-use code for that order, within 5 attempts; texts go only to numbers in the shop's country; per-phone limit. | `tests/integration/cod.test.ts` (40 parallel guesses still stop at 5; code of order A fails on B; 10-minute expiry; reuse; only a hash stored; foreign numbers send nothing and reserve nothing; 4th code per phone per day refused); cash brute force over HTTP | M8, M9, M10, M11 |
| **I7** | Every status change follows one transition table and is logged; late events cannot move an order backwards. | `tests/unit/state-machine.test.ts`; "late expired after paid" in `webhooks.test.ts`; refused-then-delivered refused in `cod.test.ts` | M4 |
| **I8** | Owner stock edits in the dashboard take effect; our own write-backs are never mistaken for owner edits; conflicts alert the owner. | `tests/integration/catalog-sync.test.ts` (echo after an in-between sale cannot resurrect a bottle; edit minus open reservations; below-reserved edit → alert; event body ignored in favour of a fresh read; malformed stock → unsellable) | M13 |

How the tests reach the outside world: the real Stripe SDK talks to a local copy of the five Stripe endpoints we use (`tests/mock-services/`), and webhooks are signed with Stripe's own `generateTestHeaderString`. Postgres is real (16.15).

---

## 7. Gaps in the agreed plan, and the smallest fix

| | Gap | Smallest fix | State |
|---|---|---|---|
| **G1** | **Stock kept in Stripe breaks I2.** Stripe metadata is a text field with no atomic decrement, and for one-of-a-kind bottles two concurrent buyers can both pay. | Postgres holds the authoritative count. The dashboard's `stock` field stays the owner's input and display: owner edits sync in, and sales are written back. An edit is detected by comparing with the last value we saw or wrote, so our own echo is ignored (I8). | Built. **Residual:** Stripe has no version check, so if the owner edits a number they loaded seconds before a sale, the edit can overwrite that sale's decrement. We alert when an edit lands while a write-back is pending. Owner guidance: edit stock only to restock. |
| **G2** | **Cash orders can't live in Stripe** (no payment happens there), and the owner needs to see them and mark them delivered or refused without an admin panel. | Orders live in Postgres (built). For owner actions, proposed: create a Stripe Invoice per cash order; marking it "paid outside of Stripe" when the cash arrives = delivered, voiding it = refused. Both arrive as signed webhooks, so the dashboard stays the only admin screen. | **Decision needed** (check Stripe's invoicing fee on out-of-band invoices). State machine and restock-on-refusal are built and tested. |
| **G3** | **Business fit with Stripe.** Prohibited: "Counterfeit goods", "Unauthorized sale of brand-name or designer products"; also listed under dangerous materials: "Toxic, flammable, combustible, or radioactive materials" [S6]. | Ask Stripe support in writing before launch, describing genuine resale with invoices and perfume shipping. Keep invoices. If declined, a local provider swaps in behind `lib/payments/` (G9). | **Owner action** |
| **G4** | Vercel's free plan runs scheduled jobs at most once a day, so an abandoned cash order could hold a bottle all day. | Every new order first releases overdue cash reservations; the daily sweep is a backstop. Card holds are released by Stripe's `expired` webhook. | Built (M14) |
| **G5** | Stripe's minimum checkout lifetime is 30 minutes [S3], so an abandoned card checkout holds a single bottle for 30 minutes. | Turnstile + 10 checkouts per IP per hour now. Optional: cap open checkouts per IP. | Residual |
| **G6** | Shipping price and terms acceptance aren't in checkout yet. Visa 13.4 evidence includes "terms that were agreed upon regarding product authenticity and returns" [S8]. | Add shipping to server pricing (the amount check then covers it) and Checkout's terms-of-service consent once the owner answers. | Pending answers |
| **G7** | Per-IP limits trust the `x-forwarded-for` header. | Safe only behind a proxy that overwrites it; the header name is configurable. | Verify on the chosen host |
| **G8** | Owner alerts go to the server log only. | Implement the `Notifier` for email or WhatsApp. | Pending answer |
| **G9** | If the owner's country isn't on Stripe. | Only `lib/payments/stripe.ts` changes (six methods in `PaymentProvider`). The dashboard-as-catalog decision would change too. | Ready |

---

## 8. Order state machine

```mermaid
stateDiagram-v2
  [*] --> awaiting_payment: card checkout (stock reserved)
  [*] --> cod_unverified: cash order (stock reserved, code sent)
  awaiting_payment --> paid: verified webhook, amount matches (sold)
  awaiting_payment --> needs_review: amount / currency / session mismatch (held)
  awaiting_payment --> expired: Stripe expired, or sweep confirmed with Stripe (released)
  cod_unverified --> cod_confirmed: right code (sold)
  cod_unverified --> expired: 10 min passed (released)
  expired --> paid: late payment and bottle still free (re-taken)
  expired --> needs_review: late payment, bottle gone (refund)
  paid --> shipped
  cod_confirmed --> shipped
  cod_confirmed --> canceled: buyer cancels (restocked)
  shipped --> delivered: cash collected
  shipped --> refused: refused at door (restocked)
  paid --> refunded
  shipped --> refunded
  delivered --> refunded
  paid --> disputed
  shipped --> disputed
  delivered --> disputed
  refunded --> disputed
  needs_review --> refunded
  needs_review --> disputed
  disputed --> dispute_won
  disputed --> dispute_lost
```

The table in [`lib/core/orders.ts`](../lib/core/orders.ts) (`TRANSITIONS`) is the single source; anything not in it is refused. Every transition locks the order row, applies its stock effect in the same database transaction (ASVS 2.3.3), and writes `order_events`.

**Failure paths and what happens:**

| Situation | Behaviour | Test |
|---|---|---|
| Same webhook delivered twice | Second is `duplicate`; nothing changes | webhooks, HTTP |
| Two distinct events for the same session (Stripe: "two separate Event objects are generated" [S1]) | State guard: second is `ignored` | webhooks |
| `expired` arrives after `completed` | Refused by the table; stock untouched | webhooks |
| `completed` arrives after `expired` | Bottle re-taken if free, otherwise `needs_review` + alert | webhooks |
| Webhook late or lost | Sweep asks Stripe before releasing: paid → `paid`; open → expire at Stripe first; Stripe unreachable → hold | expiry |
| Buyer abandons Stripe's page | Stripe expires the session (30 min) → webhook releases | expiry |
| Session creation fails once | Stripe SDK retries with the same idempotency key → one session | expiry |
| Session creation keeps failing | Reservation released immediately, buyer sees "unavailable" | expiry |
| Payment still processing | Not paid; waits for `async_payment_succeeded` (only cards are enabled, so it shouldn't occur) | webhooks |
| Cash code never entered | Released before the next order, or by the sweep | expiry |
| Cash order refused at the door | `shipped → refused`, bottle restocked; nothing can move it to `delivered` afterwards | cod |
| Dispute opened / won / lost | `disputed → dispute_won / dispute_lost`, owner alerted | webhooks |
| Full refund in dashboard | `refunded`; partial refunds change nothing | webhooks |

How `shipped` and `delivered` get set is pending the courier answer (see G2).

---

## 9. Evidence to win a "counterfeit" or "not as described" dispute

Visa reason code 13.4 (Counterfeit Merchandise) lists: "Marketing materials and listings … Supplier and certification records: Include invoices, certificates of authenticity, or official distributor agreements … Order and fulfillment records … Customer communications … Return policies and terms" [S8]. Code 13.1 (not received) asks for "tracking details, carrier confirmation, or signed delivery receipts" [S8].

**Captured automatically for every order (built):**
- `order_items.listing_snapshot`: name, description, photos, attributes (brand, concentration, size, condition, fill level, batch code) and price **as the buyer saw them**.
- `order_events`: timestamped history of every status change and the Stripe event that caused it.
- Stripe payment ID, buyer email and phone, shipping address; client IP (kept 30 days).

**The owner keeps, per bottle and per order:**
1. The supplier invoice or receipt for the bottle (also what Stripe may ask for, G3).
2. Photos of the actual bottle **including the batch code**, taken before packing.
3. A short video or photos of the sealed parcel.
4. Tracking with a delivery signature or delivery code.
5. All messages with the buyer.
6. The terms and returns policy the buyer accepted (G6).

---

## 10. Verification results

All output is in [`docs/security-evidence/`](security-evidence/).

| Check | Result | File |
|---|---|---|
| `npm audit`, before (next 14.2.15, postcss 8.4.41) | **39 advisories: 4 critical, 13 high, 18 moderate, 4 low**, e.g. GHSA-f82v-jwr5-mffw (middleware authorization bypass), GHSA-2464-fhr4-w9xw / GHSA-2xp9-vwfh-vxw4 (RCE in image optimization) | `npm-audit-before.txt` |
| `npm audit`, after (next 16.4.6) | found 0 vulnerabilities | `npm-audit-after.txt` |
| osv-scanner 2.7.1 | 142 packages, no issues found | `osv-scanner.txt` |
| gitleaks 8.30.1, git history (all 3 commits, including this one) | no leaks found (re-run in CI on every push). The first run flagged the CI's deliberately fake `SENTINEL` values; they are now allowlisted by that marker only | `gitleaks-history.json` |
| gitleaks, working tree | no leaks found. Config allows exactly the two fake test strings (`whsec_testsecret…`, `whsec_e2esecret…`), the `SENTINEL` marker, and gitignored build folders | `gitleaks-worktree.json`, `../.gitleaks.toml` |
| Semgrep 1.187.0 (p/default, p/typescript, p/nextjs, p/secrets) | First CI run: **6 blocking findings**. The workflow referenced GitHub Actions by movable tags (`actions/checkout@v4`, …), which their owner can silently repoint, a real supply-chain risk. My earlier local run predated the workflow file. Fixed by pinning each action to the full commit SHA GitHub had resolved (read from our own CI log), and the ZAP image by digest. After the fix: 254 rules on 47 files, including every file in `app/` and `lib/`: **0 findings** | `semgrep.txt`, `semgrep-scanned-files.txt` |
| OWASP ZAP baseline (stable) against the production build | **61 PASS, 0 FAIL, 1 WARN**: 10109 "Modern Web Application" (informational: suggests an AJAX spider) | `zap-baseline.txt`, `zap-baseline.json` |
| Type check | clean | `test-run.txt` |
| Unit + integration (real Postgres 16) | **55 passed** | `test-run.txt` |
| HTTP tests against `next build` output | **11 passed** | `test-run.txt` |
| Mutation check | **14 of 14 mutants killed** | `test-run.txt` |
| Bundle secret scan (sentinels) | 9 client files, 7 sentinels + 4 key patterns absent. Negative control: a planted `NEXT_PUBLIC_STRIPE_SECRET_KEY` was caught (exit 1) | `test-run.txt` |
| `server-only` guard | Negative control: a client component importing the server config failed the build | (run manually, described here) |

---

## 11. What could not be verified here

- **Stripe CLI replays and forgeries against a real Stripe account.** There is no Stripe account or key in this session. Substituted: events signed with Stripe's official SDK and a local mock of the Stripe API. Still unverified: Radar, real webhook delivery, Checkout's CAPTCHA, and the restricted key's exact permission names. Once the owner has a test-mode key, run `stripe listen --forward-to localhost:3000/api/webhooks/stripe` and `stripe trigger checkout.session.completed`.
- **PCI DSS SAQ A eligibility text.** The PCI SSC document library only serves the PDF after a license click in a browser, so it could not be quoted. Stripe's guide confirms the shared responsibility and the annual attestation [S10]. The owner should download SAQ A from pcisecuritystandards.org and confirm the required form under Stripe Dashboard → Settings → Compliance.
- **Cloudflare Turnstile and NIST SP 800-63B.** Their documentation hosts were not on this environment's allowlist, so the Turnstile `siteverify` fields (`success`, `hostname`) are coded from working knowledge, not a fetched page. The OTP limits rest on ASVS 5.0 [A], which was read.
- **Whether Vercel overwrites `x-forwarded-for`.** Not checked against Vercel's docs (G7).
- **ZAP coverage.** The baseline only crawls pages and runs passive rules. The API is covered by the HTTP tests instead. No active scan was run.
- **Mutation testing is targeted**: 14 hand-written mutants for the invariants above, not an exhaustive tool run.
- **Concurrency** is proven on one Postgres 16 server; a serverless pooler (Neon, Supabase) is not tested.
- **CI on GitHub** ([first run](https://github.com/arefotman-byte/modern-website/actions/runs/46479387927)): the invariants job (typecheck, 55 tests, build, bundle scan, 11 HTTP tests, 14/14 mutants), gitleaks, osv-scanner and the ZAP baseline all passed on GitHub's machines; Semgrep failed on the pinning issue above, since fixed. Not pinned yet: the `postgres:16` service image tag (Docker Hub rate-limited this session).

---

## 12. Account security checklist for the owner

Do these before taking the first payment.

**Email (the master key)**
- [ ] A dedicated business email account.
- [ ] 2-step login with a passkey or authenticator app (not SMS). Print the recovery codes and keep them offline.
- [ ] Remove old recovery phone numbers and emails you no longer control.

**Stripe**
- [ ] 2-step login with a passkey or authenticator app.
- [ ] Turn on email alerts for payouts and for bank-account changes.
- [ ] Give the website a **restricted key** (Developers → API keys → Create restricted key) with only Checkout Sessions: write, Products: write, Prices: read. Never use the full secret key on the site.
- [ ] Webhook endpoint: subscribe only to `checkout.session.completed`, `checkout.session.expired`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`, `charge.refunded`, `charge.dispute.created`, `charge.dispute.closed`, `product.created`, `product.updated`, `product.deleted`, `price.created`, `price.updated`, `price.deleted`.
- [ ] Radar: keep the default rules; block payments when the CVC check fails.
- [ ] Get Stripe's written OK for designer resale (G3). Keep every supplier invoice.

**Domain registrar**
- [ ] 2-step login; registrar (transfer) lock on; auto-renew on; DNSSEC on if offered.

**Email authentication for the shop's domain** (stops fake "order" emails in the shop's name)
- [ ] SPF and DKIM for whichever service sends order emails.
- [ ] DMARC: start with `p=none` plus a report address, then move to `quarantine` or `reject` once reports are clean.

**Hosting (Vercel), GitHub, Twilio, Cloudflare**
- [ ] 2-step login on each.
- [ ] Vercel: secrets only as encrypted environment variables; production secrets not shared with preview deployments.
- [ ] GitHub: protect `main` and require the CI workflow to pass.
- [ ] Twilio: Geo Permissions = only the shop's country; SMS Pumping Protection on; a spending limit with alerts [T1].

**If a key may have leaked**
- [ ] Roll it in the provider's dashboard, update it in Vercel, redeploy, and check Stripe's logs for unfamiliar requests. For the webhook secret, roll it in Stripe; old signatures stop verifying.

**Phishing**
- [ ] Never sign in from an email link. Type `dashboard.stripe.com` yourself. Passkeys refuse to work on fake look-alike domains.

---

## 13. Sources

Quotes are verbatim from the pages as fetched on 2026-11-30.

- **[S1] Stripe, "Receive Stripe events in your webhook endpoint"**, https://docs.stripe.com/webhooks
  - "Stripe requires the raw body of the request to perform signature verification."
  - "Webhook endpoints might occasionally receive the same event more than once. You can guard against duplicated event receipts by logging the event IDs you’ve processed, and then not processing already-logged events."
  - "In some cases, two separate Event objects are generated and sent. To identify these duplicates, use the ID of the object in `data.object` along with the `event.type`."
  - "Stripe doesn’t guarantee the delivery of events in the order that they’re generated."
  - "Our libraries have a default tolerance of 5 minutes between the timestamp and the current time."
  - "Stripe attempts to deliver events to your destination for up to three days with an exponential back off in live mode."
- **[S2] Stripe, "Fulfill orders"** (full-page Checkout), https://docs.stripe.com/checkout/fulfillment?ui=full-page
  - "your `fulfill_checkout` function might be called multiple times, possibly concurrently, for the same Checkout Session."
  - "Check the payment_status property to determine if it requires fulfillment."
- **[S3] Stripe API, "Create a Checkout Session"**, https://docs.stripe.com/api/checkout/sessions/create
  - `expires_at`: "It can be anywhere from 30 minutes to 24 hours after Checkout Session creation."
  - `line_items.price`: "The ID of the Price or Plan object."
  - `allowed_payment_method_types` (replaces `payment_method_types` in the current API version): "this acts as a filter on the dynamically computed set of eligible payment methods".
- **[S4] Stripe API, "Expire a Checkout Session"**, https://docs.stripe.com/api/checkout/sessions/expire
  - "After it expires, a customer can’t complete a Checkout Session".
- **[S5] Stripe, "Protect yourself from card testing"**, https://docs.stripe.com/disputes/prevention/card-testing
  - "We recommend using Stripe Checkout to take advantage of the automated CAPTCHA based protection."
  - "Make sure the CAPTCHA requires validation on all requests that enable card validations or payments with Stripe."
  - "In some cases, you can reduce card testing by adding networking rate limits (for example, in your web shop front end)."
- **[S6] Stripe, "Prohibited and Restricted Businesses"**, https://stripe.com/legal/restricted-businesses
  - Prohibited businesses → "Products and services that infringe on intellectual property rights": "Counterfeit goods"; "Unauthorized sale of brand-name or designer products or services".
  - Prohibited businesses → "Illegal weapons, explosives, and dangerous materials": "Toxic, flammable, combustible, or radioactive materials".
- **[S7] Stripe, "Measuring disputes"**, https://docs.stripe.com/disputes/measuring
  - "The credit card processing industry standard recognizes dispute activity above 0.75% as excessive".
- **[S8] Stripe, "Dispute reason codes"**, https://docs.stripe.com/disputes/reason-codes-defense-requirements
  - Visa 13.4 Counterfeit Merchandise: "Supplier and certification records: Include invoices, certificates of authenticity, or official distributor agreements."
  - Visa 13.1: "Proof of shipment and delivery: Provide tracking details, carrier confirmation, or signed delivery receipts."
- **[S9] Stripe, "Apple Pay"**, https://docs.stripe.com/apple-pay
  - "For Payment Links or hosted Checkout, Apple Pay works with no additional configuration."
- **[S10] Stripe, "Integration security guide"**, https://docs.stripe.com/security/guide
  - "As a business accepting payments, you must do so in a PCI-compliant manner, and annually attest to this compliance."
  - "You can instead use one of our low risk payment integrations to securely collect and transmit payment information directly to Stripe without it passing through your servers, reducing your PCI obligations."
- **[A] OWASP Application Security Verification Standard 5.0.0 (May 2025)**, https://github.com/OWASP/ASVS/tree/master/5.0/en. Requirements cited: 2.2.1, 2.2.2, 2.3.1, 2.3.3, 2.3.4 ("limited quantity resources … cannot be double-booked"), 2.4.1, 3.4.1–3.4.8, 6.5.1, 6.5.3, 6.5.4, 6.5.5 ("Out of band requests must have a maximum lifetime of 10 minutes"), 6.6.2, 6.6.3, 11.5.1, 13.3.1, 13.4.6, 14.2.4, 15.2.1, 15.4.2, 16.3.3.
- **[T1] Twilio, "Preventing toll fraud" / "What is SMS pumping fraud"**, https://www.twilio.com/docs/verify/preventing-toll-fraud, https://www.twilio.com/docs/glossary/what-is-sms-pumping-fraud
  - "Implement rate limits by user, IP, or device identifier."
  - "disable all countries that you do not plan to send messages to."
- **[N] Next.js 16.4.6, "Content Security Policy" guide** (shipped in `node_modules/next/dist/docs/01-app/02-guides/content-security-policy.md`): nonce via `proxy.ts`, dynamic rendering required.
- **[AUD] `npm audit` and GitHub Security Advisories** for the lockfile before and after (see `security-evidence/`).
