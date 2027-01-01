#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
tmp=$(mktemp -d)
wrangler dev --config services/rooms/wrangler.jsonc --local --port 8797 \
  --var REQUEST_BUDGET:2000 --persist-to "$tmp" --var ALLOWED_ORIGIN:http://127.0.0.1:8798 > "$tmp/log" 2>&1 &
pid=$!
trap 'kill "$pid" 2>/dev/null || true' EXIT
for i in {1..45}; do
  if curl --silent --fail http://127.0.0.1:8797/health | grep -q room-v1; then break; fi
  sleep 1
done
if ! (KN_NEGATIVE_TESTS=1 node services/rooms/smoke.mjs ws://127.0.0.1:8797 http://127.0.0.1:8798 &&
      node web/tools/cloud-room-e2e.js && node services/rooms/budget.mjs) > "$tmp/tests" 2>&1; then
  tail -n 20 "$tmp/log"
  cat "$tmp/tests"
  while IFS= read -r line; do echo "::error::$line"; done < <(tail -n 10 "$tmp/tests")
  exit 1
fi
cat "$tmp/tests"
