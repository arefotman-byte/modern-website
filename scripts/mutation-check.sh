#!/usr/bin/env bash
# Proves the invariant tests are not decorative: each mutant below deliberately
# breaks ONE security rule in the source, runs the tests that guard it, and
# requires them to FAIL. A mutant that survives means a test is missing.
# The source file is restored after every mutant, even on error.
set -uo pipefail
cd "$(dirname "$0")/.."

pass=0
fail=0
report=()

mutate() {
  local id="$1" file="$2" perl_expr="$3" tests="$4" what="$5"
  local backup
  backup="$(mktemp)"
  cp "$file" "$backup"
  trap 'cp "$backup" "$file"' EXIT
  perl -0pi -e "$perl_expr" "$file"
  if cmp -s "$file" "$backup"; then
    report+=("ERROR  $id  mutation did not apply to $file ($what)")
    fail=$((fail + 1))
  elif npx vitest run $tests >/dev/null 2>&1; then
    report+=("SURVIVED  $id  $what  (tests: $tests)")
    fail=$((fail + 1))
  else
    report+=("killed  $id  $what")
    pass=$((pass + 1))
  fi
  cp "$backup" "$file"
  rm -f "$backup"
  trap - EXIT
}

mutate M1 lib/core/inventory.ts 's/ AND available >= \$2`,\n      \[line.productId, line.quantity\],\n    \);\n    if \(res.rowCount !== 1\) throw new OutOfStockError\(line.productId\);\n  \}\n\}\n\n\/\*\* Reservation ends/`,\n      [line.productId, line.quantity],\n    );\n    if (res.rowCount !== 1) throw new OutOfStockError(line.productId);\n  }\n}\n\n\/** Reservation ends/' \
  tests/integration/concurrency.test.ts "I2 reserve without the stock check (oversell)"

mutate M2 lib/payments/stripe.ts 's/event = stripe\.webhooks\.constructEvent\(rawBody, signature, opts\.webhookSecret\);/event = JSON.parse(rawBody);/' \
  tests/integration/webhooks.test.ts "I3 accept webhooks without verifying the signature"

mutate M3 lib/core/webhooks.ts 's/if \(checkout\.amountTotal !== order\.amount_total\)/if (false)/' \
  tests/integration/webhooks.test.ts "I1 mark paid without comparing the charged amount"

mutate M4 lib/core/orders.ts 's/if \(!TRANSITIONS\[from\]\.includes\(to\)\) \{/if (false) {/' \
  "tests/integration/webhooks.test.ts tests/integration/cod.test.ts" "I7 allow any status change (late events move orders backwards)"

mutate M5 lib/core/webhooks.ts "s/if \(fresh\.rowCount === 0\) return 'duplicate';//" \
  tests/integration/webhooks.test.ts "I3 process the same webhook event twice"

mutate M6 lib/core/orders.ts "s/to === 'expired'\) return 'release';/to === 'expired') return null;/" \
  tests/integration/expiry.test.ts "I4 expire orders without releasing their stock"

mutate M7 lib/core/sweeper.ts 's/state = await deps\.provider\.getCheckout\(order\.provider_session_id\);/state = { ...(await deps.provider.getCheckout(order.provider_session_id)), status: "expired" };/' \
  tests/integration/expiry.test.ts "I4 release stock without asking the provider whether it was paid"

mutate M8 lib/core/cod.ts "s/if \(ch\.attempts >= config\.codMaxAttempts\) return \{ kind: 'locked' as const \};//" \
  tests/integration/cod.test.ts "I6 unlimited code guesses"

mutate M9 lib/core/cod.ts "s/if \(ch\.expires_at\.getTime\(\) <= now\.getTime\(\)\) return \{ kind: 'expired' as const \};//" \
  tests/integration/cod.test.ts "I6 codes never expire"

mutate M10 lib/core/cod.ts 's/ \|\| parsed\.country !== country//' \
  tests/integration/cod.test.ts "I6 send codes to any country (SMS pumping)"

mutate M11 lib/core/cod.ts "s/'UPDATE otp_challenges SET consumed_at = \\\$2 WHERE order_id = \\\$1 AND consumed_at IS NULL'/'UPDATE otp_challenges SET consumed_at = \\\$2 WHERE order_id = \\\$1'/; s/if \(ch\.consumed_at\) return \{ kind: 'invalid' as const \};//" \
  tests/integration/cod.test.ts "I6 codes can be reused"

mutate M12 lib/core/cart.ts 's/z\s*\.strictObject\(\{\s*productId/z.object({ productId/' \
  tests/unit/pricing.test.ts "I1 silently accept price fields sent by the browser"

mutate M13 lib/core/catalog.ts "s/if \(raw === row\.dashboard_value\) return verdict;[^\n]*\n//" \
  tests/integration/catalog-sync.test.ts "I8 treat our own stock write-back as an owner edit"

mutate M14 lib/core/orders.ts 's/  await expireOverdueCodOrders\(deps\);\n//' \
  tests/integration/expiry.test.ts "I4 abandoned cash orders hold bottles until the next scheduled sweep"

printf '%s\n' "${report[@]}"
echo "mutants killed: $pass, survived or errored: $fail"
[ "$fail" -eq 0 ]
