#!/usr/bin/env bash
# Offline-resilience regression tests. No Pi, no network, no browser needed.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
fail=0
for t in test/cache-helper.test.js test/cache-frontend.test.js; do
  echo "=== $t"
  node "$t" || fail=1
done
echo "=== test/wifi-watchdog.test.sh"
bash test/wifi-watchdog.test.sh || fail=1
exit $fail
