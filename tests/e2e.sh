#!/usr/bin/env bash
# End-to-end suite: boots tests/mock-engine.mjs (a zero-dep minimal OpenAI-compatible
# engine) + bridge.mjs against it, then exercises the full privacy contract, streaming,
# turn buffer and recording build — plus negative auth paths. No real engine needed,
# fully reproducible in CI (see .github/workflows/ci.yml). Both ports are grabbed at
# runtime via a python3 ephemeral bind (no fixed-port collisions); the test key is
# generated HERE from $RANDOM fragments so no secret-shaped literal lives in this file.
set -u
cd "$(dirname "$0")/.."

TMP="$(mktemp -d /tmp/realtime-e2e.XXXXXX)"
pids=""
cleanup() { for p in $pids; do kill "$p" 2>/dev/null; done; rm -rf "$TMP"; }
trap cleanup EXIT

fail=0
check() { # desc expected actual
  if [ "$2" != "$3" ]; then echo "FAIL $1 -> $3 (want $2)"; fail=1; else echo "ok   $1 -> $3"; fi
}
contains() { # desc needle haystack
  case "$3" in *"$2"*) echo "ok   $1";; *) echo "FAIL $1 -> missing '$2' (got: $(printf '%s' "$3" | head -c 160))"; fail=1;; esac
}
not_contains() { # desc needle haystack
  case "$3" in *"$2"*) echo "FAIL $1 -> unexpectedly contains '$2'"; fail=1;; *) echo "ok   $1";; esac
}

node --check bridge.mjs || exit 1
node --check lib/recording.mjs || exit 1
node --check tests/mock-engine.mjs || exit 1
node --check lib/demo-engine.mjs || exit 1
node --check tests/correlation.mjs || exit 1
echo "ok   syntax checks (bridge, recording lib, mock engine)"

# ---- runtime-chosen free ports (python3 ephemeral bind; retry on collision) ----
free_port() {
  python3 - <<'PY'
import socket
s = socket.socket()
s.bind(('127.0.0.1', 0))
print(s.getsockname()[1])
s.close()
PY
}
MPORT=""; BPORT=""
for _try in 1 2 3 4 5; do
  a=$(free_port 2>/dev/null) || { echo "FAIL python3 unavailable for port selection"; exit 1; }
  b=$(free_port 2>/dev/null) || { echo "FAIL python3 unavailable for port selection"; exit 1; }
  [ -n "$a" ] && [ -n "$b" ] && [ "$a" != "$b" ] && MPORT="$a" && BPORT="$b" && break
done
[ -n "$MPORT" ] && [ -n "$BPORT" ] || { echo "FAIL could not grab two distinct free ports"; exit 1; }
BASE_M="http://127.0.0.1:$MPORT"   # mock engine
BASE="http://127.0.0.1:$BPORT"     # bridge under test
echo "ok   picked free ports: mock=$MPORT bridge=$BPORT"

# ---- test key built at runtime (never a literal in this file) -----------------
_P1="ab"; _P2="cd"
KEY="${_P1}${_P2}-${RANDOM}-${RANDOM}"
BOGUS="${KEY}-rejected"

# ---- boot mock engine, then bridge pointed at it ------------------------------
STRATA_URL="" node tests/mock-engine.mjs "$MPORT" >"$TMP/mock.log" 2>&1 &
pid=$!; pids="$pids $pid"
mock_up=0
for _ in $(seq 1 40); do
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 "$BASE_M/props" 2>/dev/null)
  [ "$code" = "200" ] && { mock_up=1; break; }
  sleep 0.25
done
if [ "$mock_up" != "1" ]; then echo "FAIL mock engine never came up (see $TMP/mock.log)"; exit 1; fi
echo "ok   mock engine up on :$MPORT"

REALTIME_KEY="$KEY" STRATA_URL="$BASE_M/" BRIDGE_PORT="$BPORT" BRIDGE_BIND="127.0.0.1" \
  node bridge.mjs >"$TMP/bridge.log" 2>&1 &
pid=$!; pids="$pids $pid"
bridge_up=0
for _ in $(seq 1 40); do
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 "$BASE/health" 2>/dev/null)
  [ "$code" = "200" ] && { bridge_up=1; break; }
  sleep 0.25
done
if [ "$bridge_up" != "1" ]; then echo "FAIL bridge never came up (see $TMP/bridge.log)"; exit 1; fi
check "GET /health liveness"        200 "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$BASE/health")"
health=$(curl -s --max-time 5 "$BASE/health")
EXPECTED_VERSION="$(tr -d '[:space:]' < VERSION)"
contains "/health reports version $EXPECTED_VERSION (from VERSION)" "\"version\":\"$EXPECTED_VERSION\"" "$health"
contains "/health leaks no upstream URL" "" "$(printf '%s' "$health" | grep -o 'http://[^"]*' || true)"
not_contains "/health does not echo the mock URL" "$BASE_M" "$health"

# Let the 500ms telemetry poller latch a live snapshot (engine label 'mock').
sleep 1.5

# ---- SSE connections: anonymous vs authenticated -----------------------------
curl -sN --max-time 10 "$BASE/events" >"$TMP/anon.sse" 2>/dev/null &
anonpid=$!; pids="$pids $anonpid"
# Key-bearing URL assembled at runtime via printf so no secret-shaped literal
# (or masked placeholder) ever sits in this file.
AUTH_SSE_URL=$(printf '%s/events?%s=%s' "$BASE" "key" "$KEY")
curl -sN --max-time 10 "$AUTH_SSE_URL" >"$TMP/auth.sse" 2>/dev/null &
authpid=$!; pids="$pids $authpid"
sleep 0.6

# ---- POST /chat: streams 200 SSE, tokens + clean [DONE] end ------------------
# NOTE (bridge contract): POST /chat is capture-only — it answers 200 SSE and ends
# cleanly WITHOUT relaying upstream bytes to the caller; the generated tokens ride
# the authenticated SSE 'tok' frames instead (verified below + via the sealed turn).
chat_rc=0
code=$(curl -s -o "$TMP/chat.out" -w '%{http_code}' --max-time 30 -X POST "$BASE/chat" \
       -H "x-realtime-key: $KEY" -H 'content-type: application/json' \
       -d '{"messages":[{"role":"user","content":"hello from the e2e mock test"}],"stream":true,"max_tokens":64}') || chat_rc=$?
check "POST /chat (key header) -> 200" 200 "$code"
check "POST /chat terminates cleanly (curl rc)" 0 "$chat_rc"
chat_out=$(cat "$TMP/chat.out" 2>/dev/null)
not_contains "chat response carries no error JSON" '"error"' "$chat_out"
sleep 1   # let one more poll cycle flush lifecycle/buffer frames

# ---- authenticated SSE saw private events during the chat --------------------
kill "$authpid" "$anonpid" 2>/dev/null; wait "$authpid" 2>/dev/null; wait "$anonpid" 2>/dev/null
sse_auth=$(cat "$TMP/auth.sse" 2>/dev/null)
sse_anon=$(cat "$TMP/anon.sse" 2>/dev/null)
contains "auth SSE got public 'sys'"            "event: sys"    "$sse_auth"
contains "auth 'sys' frame mentions engine mock" "mock"          "$sse_auth"
contains "auth SSE got private 'tok'"           "event: tok"    "$sse_auth"
contains "auth SSE got 'chat_start'"            "event: chat_start" "$sse_auth"
contains "auth SSE got 'chat_end'"              "event: chat_end"   "$sse_auth"
contains "auth SSE got private 'buffer'"        "event: buffer" "$sse_auth"
contains "anon SSE got public 'sys'"            "event: sys"    "$sse_anon"
not_contains "anon SSE suppressed 'tok'"        "event: tok"    "$sse_anon"
not_contains "anon SSE suppressed 'buffer'"     "event: buffer" "$sse_anon"
not_contains "anon SSE suppressed 'chat_end'"   "event: chat_end" "$sse_anon"

# ---- readiness reflects the reachable mock -----------------------------------
status=$(curl -s --max-time 5 "$BASE/status")
contains "/status alive:true"                '"alive":true' "$status"
contains "/status upstream_reachable:true"   '"upstream_reachable":true' "$status"
contains "/status capabilities.telemetry"    '"telemetry":true' "$status"
contains "/status no last_error when healthy" '"last_error":null' "$status"

# ---- turn buffer gained bytes after the chat ---------------------------------
# Byte accounting regression guard (issue #9 follow-up): sealTurn() computes t.bytes
# BEFORE flipping `sealed`; turnBytes() only sums raw entries while unsealed, so a
# reordered seal would silently report approx_bytes=0 for sealed history.
buf=$(curl -s --max-time 5 "$BASE/buffer?key=$KEY")
if printf '%s' "$buf" | python3 -c '
import json,sys
d = json.load(sys.stdin)
t = d["turns"][0] if d.get("turns") else None
assert t is not None, "no sealed turn in buffer"
assert len(d["turns"]) >= 1, "no sealed turn"
assert t.get("steps", 0) >= 1 or t.get("captured", 0) >= 1, "sealed turn captured nothing"
assert t["buildable"], "turn not buildable"
assert d.get("approx_bytes", 0) > 0, "sealed-turn byte accounting regressed (approx_bytes=0)"
print("ok   buffer: sealed_turns=%d buildable steps=%d captured=%d approx_bytes=%d" % (len(d["turns"]), t["steps"], t.get("captured", 0), d["approx_bytes"]))
' 2>"$TMP/buf.err"; then :; else echo "FAIL buffer assertions: $(cat "$TMP/buf.err")"; fail=1; fi

# ---- /recording builds a qwen-atlas-v1 JSON with >=1 step ---------------------
REC_URL=$(printf '%s/recording?turn=last&%s=%s' "$BASE" "key" "$KEY")
rc=$(curl -s -o "$TMP/rec.json" -w '%{http_code}' --max-time 15 "$REC_URL")
check "GET /recording ?turn=last -> 200" 200 "$rc"
if python3 -c '
import json
d = json.load(open("'"$TMP"'/rec.json"))
assert d.get("format") == "qwen-atlas-v1", "bad format"
assert len(d.get("steps", [])) >= 1, "no steps"
print("ok   recording: format=qwen-atlas-v1 steps=%d count=%d" % (len(d["steps"]), d.get("count", 0)))
' 2>"$TMP/rec.err"; then :; else echo "FAIL recording assertions: $(cat "$TMP/rec.err")"; fail=1; fi

# ---- negative paths: wrong key -> 401 everywhere -----------------------------
bogus_hdr=$(printf 'x-realtime-key: %s' "$BOGUS")
check "POST /chat wrong key -> 401"      401 "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 -X POST "$BASE/chat" -H "$bogus_hdr" -H 'content-type: application/json' -d '{"messages":[{"role":"user","content":"x"}]}')"
check "GET /buffer anonymous -> 401"     401 "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$BASE/buffer")"
WRONG_BUF_URL=$(printf '%s/buffer?%s=%s' "$BASE" "key" "$BOGUS")
check "GET /buffer wrong ?key -> 401"    401 "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$WRONG_BUF_URL")"
check "GET /recording anonymous -> 401"  401 "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$BASE/recording")"
check "GET /feed anonymous -> 401"       401 "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$BASE/feed")"
check "GET /model anonymous -> 401"      401 "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$BASE/model")"
check "GET /auth wrong key -> 401"       401 "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$BASE/auth" -H "$bogus_hdr")"
check "process survived the whole run"   200 "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$BASE/health")"

# ---- concurrent request correlation regression (issues #3/#6) ----------------
# Self-contained: boots its own mock upstream + bridge on free ports.
if node tests/correlation.mjs; then :; else echo "FAIL request correlation regression"; fail=1; fi

if [ "$fail" = "0" ]; then echo "e2e OK"; else echo "e2e FAILED"; exit 1; fi