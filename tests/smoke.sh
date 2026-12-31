#!/usr/bin/env bash
# Local bridge smoke test. No inference engine required.
set -u
cd "$(dirname "$0")/.."

PORT="${BRIDGE_PORT:-8791}"
BASE="http://127.0.0.1:$PORT"
KEY="realtime-atlas-smoke-key"
export STRATA_URL="http://127.0.0.1:9" BRIDGE_PORT="$PORT" BRIDGE_BIND=127.0.0.1 REALTIME_KEY="$KEY"

fail=0
check() {
  if [ "$2" != "$3" ]; then echo "FAIL $1 -> $3 (want $2)"; fail=1
  else echo "ok   $1 -> $3"; fi
}

node --check bridge.mjs || exit 1
node --check lib/recording.mjs || exit 1
echo "ok   syntax checks"

node bridge.mjs >/tmp/realtime-smoke.log 2>&1 & pid=$!
trap 'kill "$pid" 2>/dev/null' EXIT

up=0
for _ in $(seq 1 40); do
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 "$BASE/health" 2>/dev/null)
  [ "$code" = "200" ] && { up=1; break; }
  sleep 0.5
done
if [ "$up" != "1" ]; then echo "FAIL bridge never came up (see /tmp/realtime-smoke.log)"; exit 1; fi

check "GET /health" 200 "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$BASE/health")"
check "GET /" 200 "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$BASE/")"
check "GET /atlas/index.html" 200 "$(curl -s -o /dev/null -w '%{http_code}' --max-time 20 "$BASE/atlas/index.html")"
check "POST /chat gated" 401 "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 -X POST "$BASE/chat" -H 'content-type: application/json' -d '{}')"
check "GET /auth with key" 200 "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$BASE/auth" -H "x-realtime-key: $KEY")"

# Exposed interfaces must fail closed when no key is configured.
if env -u REALTIME_KEY BRIDGE_BIND=0.0.0.0 BRIDGE_PORT="$((PORT + 1))" node bridge.mjs >/tmp/realtime-bind-reject.log 2>&1; then
  echo "FAIL non-loopback bind without key was accepted"
  fail=1
elif ! grep -q 'refusing non-loopback bind without REALTIME_KEY' /tmp/realtime-bind-reject.log; then
  echo "FAIL non-loopback bind failed for an unexpected reason"
  cat /tmp/realtime-bind-reject.log
  fail=1
else
  echo "ok   non-loopback bind without key is refused"
fi

if [ "$fail" = "0" ]; then echo "smoke OK"; else exit 1; fi
