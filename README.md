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
detected and labelled automatically (engine chip: `strata`, `Limbo GPU`, `llama.cpp`, …).

<p align="center">
  <img src="assets/screenshot.png" alt="The realtime page in action" width="82%">
</p>

## Quick start

Requires **Node.js 18+** (tested on v22). Nothing else — no npm install, no build step.

```bash
node bridge.mjs
```

With a local engine on `http://127.0.0.1:8080` that's it. The bridge binds to loopback by default. Open `http://localhost:4190`.

Point it somewhere else:

```bash
STRATA_URL=http://myserver:8080 BRIDGE_BIND=127.0.0.1 node bridge.mjs
```

### Network exposure and authentication

The bridge binds to `127.0.0.1` by default. A non-loopback bind is refused unless
`REALTIME_KEY` is set. For example, to bind to a private interface:

```bash
REALTIME_KEY='replace-with-a-long-random-secret' BRIDGE_BIND=192.168.1.10 node bridge.mjs
```

**Important: this is not yet a safe public deployment.** The key currently gates
`POST /chat` only. Observation endpoints (`/events`, `/buffer`, `/recording`, `/feed`,
`/agent-live`, `/model`) are not yet authenticated and can expose prompt previews,
generated token content, recordings, or host/model details. Do not expose the bridge to
untrusted networks or the public internet until the endpoint-authentication work is merged.
Visitors enter the key once to unlock chat; wrong/missing key → 401.

## Configuration (all env vars, all optional)

| Variable        | Default                            | Meaning                                      |
|-----------------|------------------------------------|----------------------------------------------|
| `STRATA_URL`    | `http://127.0.0.1:8080`            | Your engine's base URL                        |
| `BRIDGE_PORT`   | `4190`                             | Port the bridge listens on                    |
| `BRIDGE_BIND`   | `127.0.0.1`                        | Bind address (`127.0.0.1` = local only)       |
| `REALTIME_KEY`  | *(empty)*                          | Password gating chat/generation endpoints     |
| `STRATA_LAUNCH` | strata launch-json path            | Strata-only extra model detail; ignored safely on other engines |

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

## Limbo engine patch (`patches/limbo-telemetry-export.patch`)

Stock Limbo exposes only aggregate Prometheus counters. This patch adds a real
`/v1/telemetry` endpoint mirroring the lifecycle shape strata's control plane exports, which
is what lifts Limbo to full parity. It touches exactly two files (+217 lines):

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

Apply against a Limbo-engine checkout and rebuild `limbo_serve_gpu`:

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
patches/                limbo-telemetry-export.patch (+ this README's description above)
assets/                 banner, logo, screenshot
.github/workflows/      CI: syntax checks + headless smoke test
```

## Development & CI

CI runs on every push/PR: `node --check` on all JS, then boots the bridge with no upstream
reachable and asserts `/health` → 200, static assets → 200, and that `/chat` is correctly
gated with 401 when `REALTIME_KEY` is set. Local equivalent:

```bash
bash tests/smoke.sh
```

Full end-to-end verification (browser, live engine) lives outside the repo since it depends
on a running server and portal deployment.

## License

MIT — see [LICENSE](LICENSE).