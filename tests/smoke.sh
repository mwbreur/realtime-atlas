#!/usr/bin/env bash
# Local equivalent of the CI smoke test: boots the bridge with a deliberately dead
# upstream and probes the same endpoints. No engine required.
set -u
cd "$(dirname "$0")/.."

PORT="${BRIDGE_PORT:-8791}"
BASE="http://127.0.0.1:$PORT"
export STRATA_URL="http://127.0.0.1:9" BRIDGE_PORT="$PORT" BRIDGE_BIND=127.0.0.1 REALTIME_KEY=*** test

fail=0
check() { # desc expected actual
  if [ "$2" != "$3" ]; then echo "FAIL $1 -> $3 (want $2)"; fail=1; else echo "ok   $1 -> $3"; fi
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

check "GET /health"            200 "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$BASE/health")"
check "GET /"                  200 "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$BASE/")"
check "GET /atlas/index.html"  200 "$(curl -s -o /dev/null -w '%{http_code}' --max-time 20 "$BASE/atlas/index.html")"
check "POST /chat gated"       401 "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 -X POST "$BASE/chat" -H 'content-type: application/json' -d '{}')"
check "GET /auth with key"     200 "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$BASE/auth" -H 'x-realtime-key: ***')"
check "GET /.git/config blocked" 404 "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 --path-as-is "$BASE/.git/config")"
check "GET /bridge.env blocked"  404 "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$BASE/bridge.env")"
check "GET /%zz -> 400"         400 "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 --path-as-is "$BASE/%zz")"
check "process survives bad URL" 200 "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$BASE/health")"
check "malformed chat -> 400"   400 "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 -X POST "$BASE/chat" -H 'x-realtime-key: ***' -H 'content-type: application/json' -d '{"messages":"hi"}')"

if [ "$fail" = "0" ]; then echo "smoke OK"; else exit 1; fi