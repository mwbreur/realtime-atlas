#!/usr/bin/env bash
# Local equivalent of the CI smoke test: boots the bridge with a deliberately dead
# upstream and probes endpoints — including the v1.1.0 privacy contract, fail-closed
# bind, liveness/readiness split, static caching and schema coercion. No engine required.
# The test key is generated HERE (via $RANDOM) and exported by this script, so CI
# never hardcodes a secret and the script works with or without REALTIME_KEY preset.
set -u
cd "$(dirname "$0")/.."

# Parallel-safe workspace (issue #31): every log/capture lives in a private
# mktemp dir, removed on success and preserved (path printed) on failure.
TMP="$(mktemp -d /tmp/realtime-smoke.XXXXXX)"
fail=0
pids=""
cleanup() {
  for p in $pids; do kill "$p" 2>/dev/null; done
  if [ "$fail" = "0" ]; then rm -rf "$TMP"; else echo "smoke logs preserved in $TMP"; fi
}
trap cleanup EXIT

# Ports (issue #31): a preset BRIDGE_PORT keeps the historical +1..+5 probe
# offsets (CI relies on this). Unset, each probe gets its own ephemeral port
# (python3 bind-to-0, same approach as tests/e2e.sh) so concurrent local runs
# — or a dev bridge on the old fixed 8795 — cannot collide.
free_port() {
  python3 - <<'PYEOF'
import socket
s = socket.socket()
s.bind(('127.0.0.1', 0))
print(s.getsockname()[1])
s.close()
PYEOF
}
if [ -n "${BRIDGE_PORT:-}" ]; then
  PORT="$BRIDGE_PORT"              # main instance
  P_FAIL=$((PORT + 1))             # fail-closed bind probe (must exit, never listens)
  P_LOOP=$((PORT + 2))             # default-bind loopback probe
  P_OPEN=$((PORT + 3))             # ATLAS_INSECURE_EXPOSE escape-hatch probe
  P_ORIGIN=$((PORT + 4))           # origin-allowlist probe
  P_SHUT=$((PORT + 5))             # graceful-shutdown probe
  P_DEMO=$((PORT + 6))             # demo-mode probe (issue #35)
else
  PORT=""; P_FAIL=""; P_LOOP=""; P_OPEN=""; P_ORIGIN=""; P_SHUT=""; P_DEMO=""
  for _try in 1 2 3 4 5; do
    _ports=""
    for _i in 1 2 3 4 5 6 7; do
      _p=$(free_port 2>/dev/null) || { echo "FAIL python3 unavailable for port selection"; fail=1; exit 1; }
      case " $_ports " in *" $_p "*) _p="" ;; esac
      [ -n "$_p" ] && _ports="$_ports $_p"
    done
    # shellcheck disable=SC2086
    set -- $_ports
    if [ "$#" = "7" ]; then PORT=$1; P_FAIL=$2; P_LOOP=$3; P_OPEN=$4; P_ORIGIN=$5; P_SHUT=$6; P_DEMO=$7; break; fi
  done
  [ -n "$PORT" ] || { echo "FAIL could not grab seven distinct free ports"; fail=1; exit 1; }
  echo "ok   picked free ports: main=$PORT fail=$P_FAIL loop=$P_LOOP open=$P_OPEN origin=$P_ORIGIN shut=$P_SHUT"
fi
BASE="http://127.0.0.1:$PORT"
UPSTREAM="${STRATA_URL:-http://127.0.0.1:9}"   # deliberately dead: exercises fallbacks
BIND="${BRIDGE_BIND:-127.0.0.1}"

# Build the test key at runtime from harmless fragments + $RANDOM so no secret-shaped
# literal ever appears in this file (credential masking can corrupt literals written by tools).
_P1="ab"; _P2="cd"
KEY="${_P1}${_P2}-${RANDOM}-${RANDOM}"
BOGUS="${KEY}-rejected"
export REALTIME_KEY="$KEY"
unset ATLAS_INSECURE_EXPOSE 2>/dev/null || true

check() { # desc expected actual
  if [ "$2" != "$3" ]; then echo "FAIL $1 -> $3 (want $2)"; fail=1; else echo "ok   $1 -> $3"; fi
}
contains() { # desc needle haystack
  case "$3" in *"$2"*) echo "ok   $1";; *) echo "FAIL $1 -> missing '$2' (got: $(printf '%s' "$3" | head -c 120))"; fail=1;; esac
}
not_contains() { # desc needle haystack
  case "$3" in *"$2"*) echo "FAIL $1 -> unexpectedly contains '$2'"; fail=1;; *) echo "ok   $1";; esac
}

node --check bridge.mjs || exit 1
node --check lib/recording.mjs || exit 1
node --check lib/demo-engine.mjs || exit 1
node --check tests/mock-engine.mjs || exit 1
echo "ok   syntax checks"

# ---- version consistency (issues #28/#30): VERSION is the single source ----
# Guards the 1.1.1 drift (CHANGELOG/README shipped 1.1.1 while VERSION, the
# /health payload and both suites still said 1.1.0, so packaging would have
# produced a 1.1.0 tarball for a 1.1.1 release). bridge.mjs and both suites
# now read VERSION at runtime, so the only hand-written copy left to check
# is the CHANGELOG top entry; the greps below pin the derivation in place.
_v="$(tr -d '[:space:]' < VERSION)"
_top="$(grep -m1 -E '^## \[[0-9]' CHANGELOG.md)"  # first versioned entry; [Unreleased] may sit above it
case "$_top" in "## [$_v]"*) echo "ok   CHANGELOG top entry is $_v" ;; *) echo "FAIL CHANGELOG top entry '$_top' is not $_v"; fail=1 ;; esac
for _f in bridge.mjs tests/smoke.sh tests/e2e.sh; do
  if grep -q 'VERSION' "$_f"; then echo "ok   $_f derives version from VERSION"; else echo "FAIL $_f no longer reads VERSION"; fail=1; fi
done

wait_up() { # url-base -> 0 once /health answers 200
  for _ in $(seq 1 40); do
    code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 "$1/health" 2>/dev/null)
    [ "$code" = "200" ] && return 0
    sleep 0.5
  done
  return 1
}

# ---- main instance (dead upstream, loopback bind, random key) ---------------
STRATA_URL="$UPSTREAM" BRIDGE_PORT="$PORT" BRIDGE_BIND="$BIND" node bridge.mjs >$TMP/main.log 2>&1 &
pid=$!; pids="$pids $pid"
if ! wait_up "$BASE"; then echo "FAIL bridge never came up (see $TMP/main.log)"; fail=1; exit 1; fi

# ---- baseline routes ---------------------------------------------------------
check "GET /"                     200 "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$BASE/")"
check "GET /atlas/index.html"     200 "$(curl -s -o /dev/null -w '%{http_code}' --max-time 60 "$BASE/atlas/index.html")"
check "POST /chat gated"          401 "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 -X POST "$BASE/chat" -H 'content-type: application/json' -d '{}')"
check "GET /auth with key"        200 "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$BASE/auth" -H "x-realtime-key: $KEY")"
check "GET /auth wrong key"       401 "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$BASE/auth" -H 'x-realtime-key: $BOGUS')"
check "GET /.git/config blocked"  404 "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 --path-as-is "$BASE/.git/config")"
check "GET /bridge.env blocked"   404 "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$BASE/bridge.env")"
check "GET /%zz -> 400"           400 "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 --path-as-is "$BASE/%zz")"
check "process survives bad URL"  200 "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$BASE/health")"
check "malformed chat -> 400"     400 "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 -X POST "$BASE/chat" -H "x-realtime-key: $KEY" -H 'content-type: application/json' -d '{"messages":"hi"}')"

# ---- privacy contract: private endpoints require the key ---------------------
for ep in "/buffer" "/recording" "/feed" "/model"; do
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$BASE$ep")
  check "GET $ep anonymous -> 401" 401 "$code"
done
code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 -X DELETE "$BASE/buffer")
check "DELETE /buffer anonymous -> 401" 401 "$code"
body=$(curl -s --max-time 5 "$BASE/buffer")
contains "401 body explains gate" "bridge password required" "$body"
check "GET /buffer ?key=<test key> -> 200" 200 "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$BASE/buffer?key=$KEY")"
check "GET /buffer header key -> 200" 200 "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$BASE/buffer" -H "x-realtime-key: $KEY")"
check "GET /buffer wrong ?key -> 401" 401 "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$BASE/buffer?key=$BOGUS")"
bufstate=$(curl -s --max-time 5 "$BASE/buffer?key=$KEY")
contains "bufferState reports approx_bytes" '"approx_bytes":' "$bufstate"

# ---- SSE privacy: anonymous sees 'sys' but NOT 'buffer' -----------------------
curl -sN --max-time 3 "$BASE/events" >$TMP/sse-anon.txt 2>/dev/null || true
sse_anon=$(cat $TMP/sse-anon.txt 2>/dev/null)
contains "SSE anonymous first-frame has event: sys" "event: sys" "$sse_anon"
not_contains "SSE anonymous suppresses event: buffer" "event: buffer" "$sse_anon"
curl -sN --max-time 3 "$BASE/events?key=$KEY" >$TMP/sse-auth.txt 2>/dev/null || true
sse_auth=$(cat $TMP/sse-auth.txt 2>/dev/null)
contains "SSE authenticated gets event: buffer" "event: buffer" "$sse_auth"
contains "SSE authenticated also gets event: sys" "event: sys" "$sse_auth"

# ---- liveness vs readiness (issue #19) ----------------------------------------
health=$(curl -s --max-time 5 "$BASE/health")
contains "/health ok:true"            '"ok":true' "$health"
contains "/health version $_v (from VERSION)" "\"version\":\"$_v\"" "$health"
contains "/health uptime_s present"   '"uptime_s":' "$health"
not_contains "/health leaks no upstream URL" "http" "$health"
status=$(curl -s --max-time 5 "$BASE/status")
contains "/status alive:true"             '"alive":true' "$status"
contains "/status has capabilities"       '"capabilities":{' "$status"
for cap in telemetry lifecycle props slots metrics gpu ram; do
  contains "/status capability .$cap" "\"$cap\":" "$status"
done
contains "/status dead upstream detected" '"upstream_reachable":false' "$status"
contains "/status last_error categorized" '"category":"refused"' "$status"

# ---- static caching + compression (issue #11) ----------------------------------
hdrs=$(curl -s -o /dev/null -D - --max-time 60 -H 'Accept-Encoding: identity' "$BASE/atlas/index.html")
etag=$(printf '%s\n' "$hdrs" | tr -d '\r' | awk -F': ' 'tolower($1)=="etag"{print $2}')
[ -n "$etag" ] && echo "ok   atlas ETag present ($etag)" || { echo "FAIL atlas ETag missing"; fail=1; }
check "If-None-Match -> 304" 304 "$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 -H "If-None-Match: $etag" "$BASE/atlas/index.html")"
contains "atlas Cache-Control public" "public, max-age=300" "$(printf '%s\n' "$hdrs" | tr -d '\r' | grep -i '^cache-control:' || true)"
gz_hdr=$(curl -sI --max-time 60 -H 'Accept-Encoding: gzip' "$BASE/atlas/index.html" | tr -d '\r' | grep -i '^content-encoding:' || true)
contains "atlas gzipped for gzip clients" "gzip" "$gz_hdr"
root_cc=$(curl -sI --max-time 5 "$BASE/" | tr -d '\r' | grep -i '^cache-control:' || true)
contains "index.html stays no-store" "no-store" "$root_cc"

# ---- chat schema coercion (issue #15): odd values must not yield 400 ----------
code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 -X POST "$BASE/chat" \
       -H "x-realtime-key: $KEY" -H 'content-type: application/json' \
       -d '{"messages":[{"role":"user","content":"hi"}],"max_tokens":-5,"temperature":99,"top_logprobs":0}')
if [ "$code" != "400" ]; then echo "ok   coerced chat params accepted (not 400; got $code — dead upstream)"; else echo "FAIL coerced chat params rejected structurally"; fail=1; fi
check "process survives coercion probe" 200 "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$BASE/health")"

# ---- fail-closed bind (issue #2): 0.0.0.0 without key must refuse -------------
timeout 15 env -u REALTIME_KEY -u ATLAS_INSECURE_EXPOSE \
  BRIDGE_BIND=0.0.0.0 BRIDGE_PORT="$P_FAIL" STRATA_URL="$UPSTREAM" \
  node bridge.mjs >$TMP/failbind.log 2>&1
rc=$?
check "non-loopback bind w/o key exits nonzero" 1 "$rc"
fb_log=$(cat $TMP/failbind.log 2>/dev/null)
contains "refusal message is actionable" "REFUSING" "$fb_log"

# ---- escape hatch: ATLAS_INSECURE_EXPOSE=1 allows explicit exposure -----------
env ATLAS_INSECURE_EXPOSE=1 REALTIME_KEY='' BRIDGE_BIND=0.0.0.0 BRIDGE_PORT="$P_OPEN" STRATA_URL="$UPSTREAM" \
  node bridge.mjs >$TMP/openbind.log 2>&1 &
pid=$!; pids="$pids $pid"
if wait_up "http://127.0.0.1:$P_OPEN"; then echo "ok   ATLAS_INSECURE_EXPOSE=1 boot allowed"; else echo "FAIL escape hatch did not boot"; fail=1; fi

# ---- default bind is loopback (issue #2) --------------------------------------
env -u BRIDGE_BIND REALTIME_KEY="$KEY" BRIDGE_PORT="$P_LOOP" STRATA_URL="$UPSTREAM" \
  node bridge.mjs >$TMP/loopbind.log 2>&1 &
pid=$!; pids="$pids $pid"
if ! wait_up "http://127.0.0.1:$P_LOOP"; then echo "FAIL default-bind instance never came up"; fail=1; else
  listen_addr() { # port -> local address of its listener (ss preferred, netstat fallback)
    local p="$1" out
    out=$(ss -ltn 2>/dev/null | awk -v P=":$p" '$4 ~ P"$" {print $4; exit}')
    [ -z "$out" ] && out=$(netstat -ltn 2>/dev/null | awk -v P=":$p" '$4 ~ P"$" {print $4; exit}')
    printf '%s' "$out"
  }
  addr=$(listen_addr "$P_LOOP")
  case "$addr" in
    127.*|\[::1\]|::1) echo "ok   default bind is loopback-only ($addr)" ;;
    *) echo "FAIL default bind exposed on '$addr' (want 127.0.0.1/loopback)"; fail=1 ;;
  esac
fi

# ---- origin allowlist (issue #16): explicit origins gate private/state-changing routes
ORIGIN_BASE="http://127.0.0.1:$P_ORIGIN"
env ALLOWED_ORIGINS='http://allowed.example' REALTIME_KEY="$KEY" \
  STRATA_URL="$UPSTREAM" BRIDGE_PORT="$P_ORIGIN" BRIDGE_BIND="$BIND" \
  node bridge.mjs >$TMP/origin.log 2>&1 &
pid=$!; pids="$pids $pid"
if ! wait_up "$ORIGIN_BASE"; then echo "FAIL origin-gated instance never came up"; fail=1; else
  evil='Origin: http://evil.example'
  good='Origin: http://allowed.example'
  code=$(curl -s -o $TMP/origin-body.txt -w '%{http_code}' --max-time 5 -X POST "$ORIGIN_BASE/chat" \
         -H "x-realtime-key: $KEY" -H "$evil" -H 'content-type: application/json' \
         -d '{"messages":[{"role":"user","content":"hi"}]}')
  check "POST /chat bad Origin -> 403" 403 "$code"
  contains "403 body explains origin gate" "origin not allowed" "$(cat $TMP/origin-body.txt 2>/dev/null)"
  # allowed Origin proceeds past the gate (then dies on dead upstream = 502, NOT 403)
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 -X POST "$ORIGIN_BASE/chat" \
         -H "x-realtime-key: $KEY" -H "$good" -H 'content-type: application/json' \
         -d '{"messages":[{"role":"user","content":"hi"}]}')
  [ "$code" != "403" ] && echo "ok   POST /chat allowed Origin proceeds past gate (got $code — dead upstream)" || { echo "FAIL allowed Origin blocked by origin gate"; fail=1; }
  # no-Origin request still allowed (curl sends none by default)
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 -X POST "$ORIGIN_BASE/chat" \
         -H "x-realtime-key: $KEY" -H 'content-type: application/json' \
         -d '{"messages":[{"role":"user","content":"hi"}]}')
  [ "$code" != "403" ] && echo "ok   POST /chat without Origin allowed (got $code)" || { echo "FAIL no-Origin request blocked"; fail=1; }
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$ORIGIN_BASE/buffer?key=$KEY" -H "$evil")
  check "GET /buffer bad Origin -> 403" 403 "$code"
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$ORIGIN_BASE/buffer?key=$KEY" -H "$good")
  check "GET /buffer allowed Origin -> 200" 200 "$code"
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$ORIGIN_BASE/buffer?key=$KEY" -H "Origin: http://127.0.0.1:$P_ORIGIN")
  check "GET /buffer same-origin-as-Host Origin -> 200" 200 "$code"
fi
# main instance has NO ALLOWED_ORIGINS: behavior unchanged, Origin headers ignored
code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$BASE/buffer?key=$KEY" -H 'Origin: http://evil.example')
check "ALLOWED_ORIGINS unset -> Origin ignored" 200 "$code"

# ---- graceful shutdown (issue #20): SIGTERM mid-SSE-stream exits 0, port released
env REALTIME_KEY="$KEY" STRATA_URL="$UPSTREAM" BRIDGE_PORT="$P_SHUT" BRIDGE_BIND="$BIND" \
  node bridge.mjs >$TMP/shutdown.log 2>&1 &
pid=$!; pids="$pids $pid"
if ! wait_up "http://127.0.0.1:$P_SHUT"; then echo "FAIL shutdown instance never came up"; fail=1; else
  curl -sN --max-time 10 "http://127.0.0.1:$P_SHUT/events" >$TMP/shutdown-sse.txt 2>/dev/null &
  sse_pid=$!
  sleep 1
  kill -TERM "$pid"
  alive() { local st; st=$(ps -o stat= -p "$1" 2>/dev/null | tr -d ' '); [ -n "$st" ] && [ "${st:0:1}" != "Z" ]; }
  t0=$SECONDS; rc=99
  while alive "$pid" && [ $((SECONDS - t0)) -lt 6 ]; do sleep 0.2; done
  if alive "$pid"; then kill -9 "$pid" 2>/dev/null; wait "$pid" 2>/dev/null; else wait "$pid"; rc=$?; fi
  wait "$sse_pid" 2>/dev/null
  check "SIGTERM mid-SSE-stream exits 0 within 6s" 0 "$rc"
  sleep 0.5
  leftover=$(ss -ltn 2>/dev/null | awk -v P=":$P_SHUT" '$4 ~ P"$" {print $4; exit}')
  [ -z "$leftover" ] && echo "ok   shutdown released port $P_SHUT" || { echo "FAIL port $P_SHUT still bound ($leftover)"; fail=1; }
  contains "shutdown logged drain" "draining" "$(cat $TMP/shutdown.log 2>/dev/null)"
fi

# ---- honest adapter (issue #7): additive sys adapter info; never bogus 'limbo'
sse_adapter=$(curl -sN --max-time 2 "$BASE/events" 2>/dev/null | head -c 8000)
contains "sys frame carries additive adapter field" '"adapter":{"name":' "$sse_adapter"
not_contains "adapter never claims limbo without evidence (sys)" '"name":"limbo"' "$sse_adapter"
status=$(curl -s --max-time 5 "$BASE/status")
not_contains "/status never claims limbo without evidence" '"adapter":"limbo"' "$status"
case "$status" in
  *'"adapter":"openai-generic"'*|*'"adapter":"unknown"'*) echo "ok   /status engine honest with dead upstream" ;;
  *) echo "FAIL /status engine dishonest (dead upstream): $(printf '%s' "$status" | head -c 200)"; fail=1 ;;
esac
contains "/status capabilities reflect real probes (props unprobed=false)" '"props":false' "$status"
contains "/sys capabilities mirror probe reality" '"telemetry":false' "$sse_adapter"

# ---- port-in-use must fail fast and actionably (not a zombie process) --------
timeout 15 env REALTIME_KEY="$KEY" STRATA_URL="$UPSTREAM" BRIDGE_PORT="$PORT" BRIDGE_BIND="$BIND" \
  node bridge.mjs >"$TMP/port-in-use.log" 2>&1
rc=$?
check "second bridge on same port exits nonzero" 1 "$rc"
contains "port-in-use message is actionable" "already in use" "$(cat "$TMP/port-in-use.log" 2>/dev/null)"
check "main bridge still healthy after port clash" 200 "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$BASE/health")"

# ---- startup validation (issue #36): misconfiguration fails fast, actionably --
expect_config_fail() { # desc needle env-assignments...
  _desc="$1"; _needle="$2"; shift 2
  timeout 10 env "$@" node bridge.mjs >"$TMP/cfgfail.log" 2>&1
  _rc=$?
  check "$_desc exits nonzero" 1 "$_rc"
  contains "$_desc message names the fix" "$_needle" "$(cat "$TMP/cfgfail.log" 2>/dev/null)"
}
expect_config_fail "BRIDGE_PORT=abc"        "BRIDGE_PORT"  REALTIME_KEY="$KEY" BRIDGE_PORT=abc STRATA_URL="$UPSTREAM"
expect_config_fail "BRIDGE_PORT=70000"      "BRIDGE_PORT"  REALTIME_KEY="$KEY" BRIDGE_PORT=70000 STRATA_URL="$UPSTREAM"
expect_config_fail "STRATA_URL not a URL"   "STRATA_URL"   REALTIME_KEY="$KEY" BRIDGE_PORT="$P_FAIL" STRATA_URL="not-a-url"
expect_config_fail "STRATA_URL wrong scheme" "STRATA_URL"  REALTIME_KEY="$KEY" BRIDGE_PORT="$P_FAIL" STRATA_URL="ftp://127.0.0.1:8080"
expect_config_fail "STRATA_URL credentials" "UPSTREAM_API_KEY" REALTIME_KEY="$KEY" BRIDGE_PORT="$P_FAIL" STRATA_URL="http://user:pass@127.0.0.1:8080"
expect_config_fail "DEMO=banana"            "DEMO"         REALTIME_KEY="$KEY" BRIDGE_PORT="$P_FAIL" DEMO=banana
timeout 10 node bridge.mjs --bogus >"$TMP/cfgfail.log" 2>&1; _rc=$?
check "unknown flag exits nonzero" 1 "$_rc"
contains "unknown flag message shows --demo" "--demo" "$(cat "$TMP/cfgfail.log" 2>/dev/null)"
timeout 10 node bridge.mjs --help >"$TMP/help.log" 2>&1; _rc=$?
check "--help exits 0" 0 "$_rc"
contains "--help documents --demo" "--demo" "$(cat "$TMP/help.log" 2>/dev/null)"

# Trailing-slash STRATA_URL boots (paths must not become //v1/...; e2e proves
# it against the mock engine, here the dead upstream just has to start).
env REALTIME_KEY="$KEY" BRIDGE_PORT="$P_FAIL" BRIDGE_BIND="$BIND" STRATA_URL="http://127.0.0.1:9/" \
  node bridge.mjs >"$TMP/slash.log" 2>&1 &
_slash_pid=$!; pids="$pids $_slash_pid"
if wait_up "http://127.0.0.1:$P_FAIL"; then echo "ok   trailing-slash STRATA_URL boots"; else echo "FAIL trailing-slash STRATA_URL did not boot"; fail=1; fi
contains "boot log shows effective upstream origin" "upstream http://127.0.0.1:9" "$(cat "$TMP/slash.log" 2>/dev/null)"
kill "$_slash_pid" 2>/dev/null; wait "$_slash_pid" 2>/dev/null

# ---- demo mode (issue #35): synthetic engine, labelled, privacy unchanged ----
env REALTIME_KEY="$KEY" BRIDGE_PORT="$P_DEMO" BRIDGE_BIND="$BIND" DEMO=1 \
  node bridge.mjs >"$TMP/demo.log" 2>&1 &
_demo_pid=$!; pids="$pids $_demo_pid"
DEMO_BASE="http://127.0.0.1:$P_DEMO"
if ! wait_up "$DEMO_BASE"; then echo "FAIL demo bridge never came up (see $TMP/demo.log)"; fail=1; else
  contains "demo boot log says DEMO MODE" "DEMO MODE" "$(cat "$TMP/demo.log" 2>/dev/null)"
  demo_health=$(curl -s --max-time 5 "$DEMO_BASE/health")
  contains "demo /health engine is demo" '"engine":"demo"' "$demo_health"
  contains "demo /health flags demo" '"demo":true' "$demo_health"
  demo_status=$(curl -s --max-time 5 "$DEMO_BASE/status")
  contains "demo /status flags demo" '"demo":true' "$demo_status"
  demo_page=$(curl -s --max-time 5 "$DEMO_BASE/")
  contains "demo page carries the DEMO banner element" 'id="demo-banner"' "$demo_page"
  contains "demo banner text says synthetic" "DEMO — synthetic data" "$demo_page"
  check "demo POST /chat still gated without key" 401 \
    "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 -X POST "$DEMO_BASE/chat" -H 'content-type: application/json' -d '{"messages":[{"role":"user","content":"hi"}]}')"
  # Let the first periodic synthetic generation run, then prove: anonymous SSE
  # sees the public demo-labelled sys frame but no private tok frames.
  sleep 3
  demo_sse=$(curl -sN --max-time 2 "$DEMO_BASE/events" 2>/dev/null | head -c 16000)
  contains "demo sys frame flags demo" '"demo":true' "$demo_sse"
  contains "demo sys frame engine is demo" '"engine":"demo"' "$demo_sse"
  not_contains "demo anonymous SSE gets no private tok frames" "event: tok" "$demo_sse"
  demo_feed=$(curl -s --max-time 5 "$DEMO_BASE/feed" -H "x-realtime-key: $KEY")
  contains "demo feed shows synthetic generation" "DEMO synthetic prompt" "$demo_feed"
  contains "demo feed engine is demo" '"engine":"demo"' "$demo_feed"
fi
kill "$_demo_pid" 2>/dev/null; wait "$_demo_pid" 2>/dev/null

if [ "$fail" = "0" ]; then echo "smoke OK"; else exit 1; fi
