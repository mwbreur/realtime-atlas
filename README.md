<p align="center">
  <img src="assets/banner.png" alt="Realtime Atlas — live inference telemetry for any OpenAI-compatible engine" width="100%">
</p>

# Realtime Atlas

A zero-dependency Node.js bridge + web page that shows what **your own inference server**
is doing, live: streamed tokens, request feed with token counts and timings, lifecycle
telemetry, GPU/RAM stats, and an embedded Qwen4 architecture viewer (40 layers, 256 routed
experts per layer, weight-group breakdown, MoE routing maps).

It talks to anything OpenAI-shaped. Point it at your server once — it auto-listens from
there: SSE events stream into the page the moment you load it, and whatever answers is
labelled from positive evidence only — engine chip: `limbo`, `llama.cpp`, `ollama`, or an
honest `openai-generic` when nothing identifies itself (#7/#17). Wire format:
[docs/telemetry-contract.md](docs/telemetry-contract.md).

<p align="center">
  <img src="assets/screenshot.png" alt="The realtime page in action" width="82%">
</p>

## Quick start

Requires **Node.js 18+** (tested on v22). Nothing else — no npm install, no build step.

Get the code (or download the tarball from
[Releases](https://github.com/mwbreur/realtime-atlas/releases) and unpack it —
note the demo mode below is on `main` but not in the 1.1.1 tarball yet, so
clone the repo if you want to try it):

```bash
git clone https://github.com/mwbreur/realtime-atlas.git
cd realtime-atlas
node bridge.mjs
```

With a local engine on `http://127.0.0.1:8080` that's it. Open `http://localhost:4190`.

**No engine handy? Try the demo in 30 seconds** — a built-in synthetic engine
makes the page come alive (tokens, feed, telemetry) with nothing else running:

```bash
node bridge.mjs --demo    # or: DEMO=1 node bridge.mjs
```

Demo data is labelled **DEMO — synthetic data** in a persistent banner, the
engine chip, and the bridge log; it can never be confused with a real engine.
The privacy contract is unchanged (loopback by default, `REALTIME_KEY` still
gates private surfaces). Restart without `--demo` once your engine is up.

`node bridge.mjs --help` prints the short version of all this.

Point it somewhere else:

```bash
STRATA_URL=http://myserver:8080 BRIDGE_BIND=127.0.0.1 node bridge.mjs
```

### Password, privacy & exposure (whenever the port is reachable by strangers)

System panels and the viewer stay open. When `REALTIME_KEY` is set, every per-request
surface is gated (#1):

```bash
REALTIME_KEY="pick-a-long-random-string" node bridge.mjs
```

- REST: `POST /chat`, `GET`/`DELETE /buffer`, `GET /recording`, `GET /feed`, `GET /model`
  require the key via header `x-realtime-key` (timing-safe compare); wrong/missing → 401.
- SSE: anyone may connect to `/events` anonymously but receives ONLY the public event
  types (`sys`, `live`, heartbeat). Private types (`tok`, `buffer`, `chat_start`,
  `chat_end`, `agent`, `agent_progress`, `agent_event`) reach only connections
  authenticated at connect time (`?key=<value>`).
- With no key set the bridge prints a dev-mode warning: everything is unauthenticated —
  *anyone who reaches the port can burn your GPU through `/chat`*. Fine on localhost while
  testing, never on an exposed bind.

Fail-closed bind (#2): `BRIDGE_BIND` now defaults to `127.0.0.1`. Binding a non-loopback
interface without a key **refuses to start** unless you explicitly set
`ATLAS_INSECURE_EXPOSE=1`. Recommended exposed shape behind a portal reverse proxy — real
key plus an origin allowlist (DNS-rebinding hardening, #16; mismatches get 403 BEFORE
auth):

```bash
REALTIME_KEY="<long random string>" BRIDGE_BIND=0.0.0.0 \
  ALLOWED_ORIGINS='https://portal.example.com' node bridge.mjs
```

## Configuration (all env vars, all optional)

| Variable        | Default                            | Meaning                                      |
|-----------------|------------------------------------|----------------------------------------------|
| `STRATA_URL`    | `http://127.0.0.1:8080`            | Your engine's base URL (trailing slash is fine; invalid values fail fast with the fix) |
| `DEMO` / `--demo` | *(unset)*                       | `DEMO=1` or `node bridge.mjs --demo`: built-in synthetic demo engine, labelled DEMO everywhere; `STRATA_URL` is ignored |
| `BRIDGE_PORT`   | `4190`                             | Port the bridge listens on                    |
| `BRIDGE_BIND`   | `127.0.0.1` *(changed in 1.1.0)*   | Bind address; non-loopback without a key refuses to start (#2) |
| `REALTIME_KEY`  | *(empty)*                          | Password gating private REST routes + private SSE event types (#1); since 1.1.1 an anonymous pre-unlock poll can never re-lock an already-unlocked session |
| `UPSTREAM_API_KEY` | *(empty)*                       | Optional `Authorization: Bearer` passthrough to your engine (#22); never logged or echoed (alias `STRATA_API_KEY`) |
| `ALLOWED_ORIGINS` | *(unset)*                         | Comma-separated origin allowlist; violations get 403 before auth (#16) |
| `ATLAS_INSECURE_EXPOSE` | *(unset)*                  | Escape hatch allowing a non-loopback bind without a key (#2) |
| `STRATA_LAUNCH` | *(unset)*                          | Optional launch-json path for extra model detail; no machine-specific default (#24) |

No auto-discovery anywhere: one URL decides everything, and the header chip tells you what
was detected from whatever actually answered.

## Engine compatibility

| Engine | What you get |
|---|---|
| **Strata** | Full: token streams + top-k logprobs, per-request lifecycle telemetry, feed rows, recordings |
| **Limbo** (with the patch below) | Full parity with Strata — real `/v1/telemetry` export |
| **llama.cpp / llama-server, ollama, vLLM, any OpenAI API** | Adapter mode: streaming + feed rows from proxied requests; aggregate counters from Prometheus `/metrics` when present; honest "not exported" notes where the engine exports nothing |
| Tensor internals | Not exported by any of these engines — the viewer shows its embedded stand-in, clearly labeled as such |

The UI's honesty policy is baked in: anything an engine does not export is labeled as such.
The model rail always reads the *live* engine's `/props` for exact model name, quant and
context — never hardcoded values. The viewer's storage estimator marks its bits-per-weight
numbers (BF16 / 8-bit / 4-bit chips) explicitly as assumptions, not checkpoint readings.
Request-feed rows are attributed by in-flight correlation only: a row this bridge proxied
is `atlas`, everything else is `external` — no prompt-size heuristic, no ownership claim
the engine cannot prove (#17). The viewer opens with an honesty banner ("Qwen4
architecture reference — fixed reference view; tensor internals are synthetic") and
capability chips driven by real probe data (#21).

## Limbo engine patch (`patches/limbo-telemetry-export.patch`)

Stock Limbo exposes only aggregate Prometheus counters. This patch adds a real
`/v1/telemetry` endpoint mirroring the lifecycle shape strata's control plane exports, which
is what lifts Limbo to full parity. It is pinned to base commit `d952b67` of
mwbreur/Limbo and validated rebased — see [patches/README.md](patches/README.md) for the
pin, application proofs, and the corrected lifecycle behaviours (#10/#23): `first_token`
fires when the first token is ACTUALLY sampled, finished rows export `prompt_ms`/`decode_ms`,
failed/aborted rows are recorded, and the snapshot carries the `first_seq`/`last_seq` window.
It touches exactly two source files:

- **`include/limbo/serve.hpp`** — new `TelemEvent` struct (seq, public request id, event kind:
  `queued → admitted → first_token → finished/failed/aborted`, slot, prompt/cached/gen token
  counts, durations, finish reason); a capped ring buffer (512 moments) guarded by a mutex in
  `Service`, plus `telem_record()` / `telemetry_json()` declarations and boot timestamps so
  exported times are wall-clock epoch.
- **`src/serve.cpp`** — the recorder and JSON snapshot builder (recent finished rows newest
  first, last 32 activity events watermarked by seq, live slots with generated-so-far counts);
  `Job` gains `pub_id` (the `chatcmpl-…` id clients see), `telem_queued`, `telem_first_s`,
  `live_gen` mirrored each decoded token; record hooks at queue entry, admission, first token
  and completion; and the HTTP route wiring for `GET /v1/telemetry`.

Apply against a clean checkout at the pinned base commit and rebuild `limbo_serve_gpu`:

```bash
cd Limbo-engine
git apply /path/to/patches/limbo-telemetry-export.patch
# rebuild as usual — the patched serve.cpp/serve.hpp compile into both serve binaries
```

Without the patch Limbo still works through the bridge in adapter mode — you just lose
per-request lifecycle rows.

## Repository layout

```
bridge.mjs              the bridge: HTTP/SSE server, engine adapters, password gate
index.html              realtime page (embeds the atlas viewer in a fullscreen iframe)
atlas/index.html        Qwen4 Neural Atlas viewer (~24 MB self-contained, includes
                        embedded sample tensors and recording schema support)
lib/recording.mjs       qwen-atlas-v1 recording builder used for turn replay
lib/demo-engine.mjs     synthetic demo/mock engine (powers --demo and the e2e suite)
patches/                limbo-telemetry-export.patch (+ this README's description above)
docs/                   telemetry-contract.md — normative v1 wire contract
scripts/                package.sh — release tarball + sha256sums
tests/                  smoke.sh, e2e.sh, mock-engine.mjs (reproducible suites)
assets/                 banner, logo, screenshot
.github/workflows/      CI: syntax checks, smoke matrix (Node 18/20/22), mock-engine e2e, package job
```

## Development & CI

Everything below runs locally and in CI — no live engine, no portal, and no secrets in the
workflow (test keys are generated at runtime from `$RANDOM` fragments):

```bash
bash tests/smoke.sh    # dead-upstream suite: adapter fallbacks, privacy gates,
                      # fail-closed bind, liveness/readiness, caching, schema coercion
bash tests/e2e.sh      # mock-engine end-to-end: live streaming chat, SSE privacy,
                       # turn buffer, recording build, negative auth paths
bash scripts/package.sh  # release artifacts: dist-staging/*.tar.gz + sha256sums.txt
```

CI runs both suites on every push/PR across Node 18/20/22 and uploads the packaged
tarball + checksums as the `realtime-atlas-dist` artifact. Browser-level checks against a
live engine remain optional and live outside the repo.

## Operations

- **Liveness vs readiness** (#19): `GET /health` reports only THIS process
  (`{ok, uptime_s, engine, version}`) and never mentions or echoes the upstream URL.
  `GET /status` reports readiness: `upstream_reachable`, `adapter`, poll age, and
  `last_error` as a category string only — `timeout`, `refused`, `http_<code>` or `parse` —
  never stack traces or internal URLs.
- **Graceful shutdown** (#20): SIGINT/SIGTERM drain — new requests get 503 while draining,
  the telemetry poller stops, tracked SSE responses end, in-flight upstream calls are
  aborted, and exit lands within a bounded 5 s safety net. Explicit HTTP budgets: 60 s
  request timeout, 15 s headers timeout.
- **Performance** (#11): static responses carry weak ETags (`If-None-Match` → 304) and gzip
  for text-ish payloads over 4 KB; bundled atlas/assets get a short public cache while
  stateful endpoints stay `no-store`.

## Troubleshooting

- **Page loads but everything says not exported / openai-generic** — the
  bridge could not positively identify your engine. Check `GET /status`:
  `upstream_reachable`, `adapter`, and `last_error` (a category like
  `refused`/`timeout`, never a stack trace) tell you whether `STRATA_URL`
  points at a live engine.
- **Bridge refuses to start** — a non-loopback `BRIDGE_BIND` without
  `REALTIME_KEY` fails closed on purpose; set a key (recommended) or
  `ATLAS_INSECURE_EXPOSE=1` if you really mean it.
- **401 on feed/buffer/model** — `REALTIME_KEY` is set and the page has not
  unlocked yet; enter the key in the page (it is sent as `x-realtime-key`).
- **Port already in use** — another bridge is on `BRIDGE_PORT` (default
  4190); stop it or pick another port.
- **Bridge exits immediately naming a variable** — startup validation caught
  a misconfiguration (`BRIDGE_PORT` not a port, `STRATA_URL` not an
  http(s) URL, Node older than 18, …). The message names the bad value and
  the fix; nothing was started, so fix the variable and re-run.
- **Everything says DEMO** — you started with `--demo` / `DEMO=1`. Restart
  without it to talk to your real engine.

## Contributing & security

Contributions welcome — see [CONTRIBUTING.md](CONTRIBUTING.md) (zero-dependency
rule, honesty policy, and how to run the suites) and the
[Code of Conduct](CODE_OF_CONDUCT.md). Found a security issue?
Please report it privately per [SECURITY.md](SECURITY.md), not as a public
issue.

## Support

Questions, ideas, or a setup you're proud of? Join the
[Discussions](https://github.com/mwbreur/realtime-atlas/discussions) — hearing
from people who actually use it genuinely helps.

Realtime Atlas is a hobby project and free to use. If you find it useful and would like to chip in toward the time and hosting behind it, you can do so via [PayPal](https://paypal.me/MichielBreur) — entirely optional, and appreciated.

## License

MIT — see [LICENSE](LICENSE).