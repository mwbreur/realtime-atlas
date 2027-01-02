# Changelog

All notable changes to this project are documented here. Format follows Keep a Changelog.

## [Unreleased]

Changes on `main` since 1.1.1, not yet in a release. The README quickstart's
demo mode is among them — a downloaded 1.1.1 tarball does not have it yet.

### Added
- **Demo mode (#35, #37)**: `node bridge.mjs --demo` (or `DEMO=1`) runs a
  built-in synthetic engine so the page comes alive with no inference server
  running. Demo data is labelled **DEMO — synthetic data** in a persistent
  banner, the engine chip, and the bridge log; `STRATA_URL` is ignored and the
  privacy contract is unchanged.
- **Startup validation (#36, #37)**: invalid configuration (bad `BRIDGE_PORT`,
  non-http(s) `STRATA_URL`, Node older than 18, …) fails fast at startup with a
  message naming the bad value and the fix, instead of starting half-broken.
- **Donation link (#38)**: optional PayPal link in the README Support section
  and `.github/FUNDING.yml`.
- **Discussion templates (#40)**: templates for the enabled Discussions
  (general, ideas, Q&A, show-and-tell), a Discussions invitation in the
  README Support section, and a Discussions contact link in the
  issue-template chooser.
- **Code of Conduct**: added [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md)
  (Contributor Covenant 2.1), linked from the README and
  [`CONTRIBUTING.md`](CONTRIBUTING.md), which also gained
  questions/review-pace notes.

### Fixed
- **Listen errors fail fast (#34)**: a port clash (or other listen failure)
  exits with an actionable message instead of leaving a zombie process.
- **Proxied prompt preview (#37)**: the feed keeps the proxied prompt preview
  after a turn seals.

## [1.1.1] - 2027-01-01

Gate-state correctness fixes found by the e2e verification suite.

### Fixed
- **Re-lock race**: anonymous pre-unlock polls (`feed`, `buffer`) legitimately receive
  HTTP 401; previously ANY 401 cleared the stored key and re-locked the page — a slow
  anonymous 401 arriving after unlock could wipe a fresh session. Now only a 401 on a
  request that actually carried a key triggers `onLocked()`, and a gate-generation
  counter ignores stale responses whose lock state changed while in flight.
- **Model rail stayed stale after unlock**: `/model` was fetched once at page load
  (anonymous → 401 → "locked"), so the exact-model rail and its gguf-path tooltip never
  filled in after unlocking without a reload. The fetch is now a named
  `refreshModelRail()` re-invoked from every successful unlock/key-restore path.

## [1.1.0] - 2026-12-31

Privacy hardening, honest telemetry, reproducible CI and release packaging. Every item was
verified by execution before shipping; both test suites run without a live engine and the
workflow contains no secret literals (test keys are generated at runtime from `$RANDOM`).

### Security & privacy
- **Private-data gating (#1)**: when `REALTIME_KEY` is set, `POST /chat`, `GET`/`DELETE
  /buffer`, `GET /recording`, `GET /feed` and `GET /model` require the key (timing-safe);
  SSE `/events` stays anonymously connectable but private event types (`tok`, `buffer`,
  `chat_start`, `chat_end`, `agent`, `agent_progress`, `agent_event`) reach ONLY connections
  authenticated at connect time — anonymous clients see `sys`/`live`/heartbeat only.
- **Localhost default + fail-closed bind (#2)**: `BRIDGE_BIND` now defaults to `127.0.0.1`;
  a non-loopback bind without a key refuses to start unless `ATLAS_INSECURE_EXPOSE=1` is
  explicitly set (documented escape hatch).
- **Origin gate (#16)**: `ALLOWED_ORIGINS` allowlist rejects state-changing/private GETs
  from foreign origins with 403 BEFORE auth (DNS-rebinding hardening for reverse proxies).
- **Upstream bearer passthrough (#22)**: `UPSTREAM_API_KEY` (alias `STRATA_API_KEY`) adds
  `Authorization: Bearer …` to all upstream calls; never logged or echoed.

### Telemetry correctness & honesty
- **Request-ID normalization + per-request correlation (#3/#6)**: canonical `normId`
  (`String(id).trim()`) everywhere; transient `pending:<turn>` promoted to the real
  `chatcmpl-…` id on first chunk; stale entries pruned (>300 s).
- **Honest adapters (#7)**: `openai-generic` fallback with probe-latched capabilities
  (`props`/`slots`/`metrics`), additive `adapter{name, probes}` info in every `sys` frame;
  identity claimed only from positive evidence.
- **Cross-platform probes with honest unavailability (#18)**: `devices_probe`
  (`backend` + `reason`: `binary_missing`/`exec_failed`/`parse`) and `ram_probe`
  (`supported`/`platform`) surfaced in the sys payload — nvidia-smi → rocm-smi chain.
- **Prompt-size heuristic removed (#17)**: feed rows attributed by in-flight correlation
  only (`atlas` vs `external`); no synthetic "this conversation" ownership claims.
- **Logprobs-optional degradation (#5)**: one safe retry without logprob fields before any
  output is sent; `capabilities.logprobs` flips false; logprobs-less turns stream fine but
  report `buildable:false`.
- **Chat schema coercion (#15)**: `messages` validated as non-empty object array;
  `max_tokens` clamped 1..1024 (default 256), `top_logprobs` 1..20, `temperature` 0..2.
- **Machine-specific launch default removed (#24)**: `STRATA_LAUNCH` optional via env only;
  everything else derives from live `/props`.

### Robustness & operations
- **Poll overlap guard (#8)**: non-reentrant telemetry poller protecting seq watermarks
  (note: landed in v1.0.1; listed here for traceability).
- **Capture byte budgets + accounting fix (#9)**: `RAW_CAP` 4096/turn, `TOTAL_RAW_BUDGET`
  64 MiB, `TURN_CAP` 4 sealed turns, 48 MiB built-recording cache eviction; seal-turn size
  computed before flipping `sealed` (bug found by the new e2e suite).
- **Liveness vs readiness split (#19)**: `/health` = `{ok, uptime_s, engine, version}` with
  no upstream URL ever echoed; `/status` = readiness with `last_error` category strings
  only (`timeout`/`refused`/`http_*`/`parse`).
- **Graceful shutdown + request budgets (#20)**: SIGINT/SIGTERM drain (503 while draining,
  poller stopped, SSE ended, tracked upstream aborts, bounded 5 s exit); explicit
  `requestTimeout` 60 s / `headersTimeout` 15 s.
- **ETag/304 + gzip (#11)**: weak ETags on static responses, 304 on `If-None-Match`, gzip
  for text-ish payloads >4 KB; atlas/assets get short public cache.
- **Reference banner + capability chips (#21)**: viewer honesty banner ("Qwen4 architecture
  reference — fixed reference view; tensor internals are synthetic") and chips driven by
  real probe data.

### Limbo patch corrections (#10 + #23)
- Rebased, validated patch pinned to base commit `d952b67` (see `patches/README.md`):
  `first_token` recorded when the first token is ACTUALLY sampled (not at `decoding=true`),
  finished rows export `prompt_ms`/`decode_ms`, failed/aborted rows are recorded, and the
  snapshot carries the `first_seq`/`last_seq` backlog window.

### Docs, tests & releases
- **Telemetry contract doc (#12)**: `docs/telemetry-contract.md` — normative v1 wire
  contract (SSE event classes, sys fields, REST table, auth model, privacy levels,
  capability negotiation, runtime budgets).
- **Mock-engine e2e in CI (#4)**: `tests/mock-engine.mjs` + `tests/e2e.sh` exercise live
  streaming chat, SSE privacy, turn buffer, recording build and negative auth paths with
  zero dependencies; CI matrix extended to Node 18/20/22 and gains an e2e step.
- **Packaging (#13)**: `scripts/package.sh` stages the shippable tree into
  `dist-staging/realtime-atlas-$VERSION/` and emits tarball + `sha256sums.txt`; new CI
  `package` job uploads both as the `realtime-atlas-dist` artifact.

## [1.0.1] - 2026-12-31

Security & robustness hardening after a full bug-hunt pass (all findings verified by
execution before fixing; smoke suite extended from 6 to 11 probes).

### Fixed
- **Three unauthenticated crash paths** (malformed `Host`/URL → `URIError`/`TypeError` on
  bad percent-encoding, non-array `messages`): request handler now validates URL parsing,
  `serveStatic` guards `decodeURIComponent`, `/chat` validates `messages` is an array, plus
  process-level `unhandledRejection`/`uncaughtException` guards so one bad request can no
  longer kill the bridge.
- **Dotfile exposure**: static server now rejects any path segment starting with `.`
  (`/.git/*`, `bridge.env`, etc. → 404); traversal clamp retained.
- **XSS in the page**: engine-provided strings (`/model` parts, unknown-engine badge label)
  escaped before `innerHTML`; `esc()` extended to `> " '`; ids coerced numeric before HTML
  attributes; feed previews sliced before escaping.
- **Timing-safe password comparison** (`crypto.timingSafeEqual`) for both `/chat` gate and
  `/auth`.
- **Chat proxy durability**: request bodies accumulated as Buffers (multi-byte UTF-8 split
  across chunks no longer corrupts prompts), 413 instead of bare reset on oversize,
  45 s inactivity watchdog on the upstream stream, upstream body released on early `[DONE]`,
  error responses never written after end, no internal error strings leaked to clients.
- **Resource leaks**: SSE clients capped/dropped when stalled (>1 MB backpressure) or dead,
  `agentInflight` TTL-pruned, `__pending` inflight slot cleaned on failure, telemetry poller
  made non-reentrant (no overlapping runs corrupting seq watermarks).
- **Page reliability**: all SSE frames parsed through a guarded dispatcher, chat POST
  failures surfaced (key stored only on 2xx, optimistic busy state), poll staleness indicator
  after 3 failed polls, NaN/'—' guards for missing GPU/RAM/token fields, `postMessage`
  targets same-origin instead of `*`, agent-seen set capped at 200.
- Minor: `/health` no longer echoes the internal upstream URL; invalid `BRIDGE_PORT` falls
  back to 4190; non-finite logprobs collapse to 0 in recording trim.

## [1.0.0] - 2026-12-31

First public release. Everything below was built and verified same-day against a live
Qwen4-35B-A3B (GSQ-RCO-IQ3_XXS) served on Linux CUDA.

### Added
- **Bridge** (`bridge.mjs`, zero dependencies, Node 18+): static server, SSE fan-out
  (`/events`), OpenAI-compatible chat proxy (`POST /chat`), engine detection + adapters,
  password gate (`REALTIME_KEY`), health probe. Configurable entirely via env vars
  (`STRATA_URL`, `BRIDGE_PORT`, `BRIDGE_BIND`, `REALTIME_KEY`, `STRATA_LAUNCH`).
- **Engine adapter layer**: probes `/v1/telemetry` first; when absent (stock Limbo,
  llama.cpp, ollama, vLLM) synthesizes the system payload from real endpoints —
  `/props`, `/slots`, Prometheus `/metrics`, `nvidia-smi`, `/proc/meminfo` — and labels
  the engine from `build_info`. Features an engine doesn't export render as honest notes,
  never faked data.
- **Realtime page** (`index.html`): connection state, engine chip, model rail reading the
  live engine's exact model/quant/context from `/props` (gguf path in tooltip), token
  streaming with probabilities, live request feed with wall-clock rows, GPU/RAM panels,
  password unlock flow, fullscreen atlas overlay.
- **Turn buffer & recordings**: every proxied generation captured compactly; lazily built
  `qwen-atlas-v1` recordings (`/recording`, `/agent-live`) replayable in the viewer.
- **Embedded Qwen4 atlas viewer** (`atlas/index.html`, ~24 MB self-contained): 40 decoder
  layers, 256 routed experts/layer (8 active), weight-group breakdown, storage estimator.
  Architecture facts identical across BF16/FP8/IQ3_XXS variants — quantization changes
  encoding, not structure. Storage panel explicitly labels the BF16/8-bit/4-bit selector
  as a hypothetical estimator, not a checkpoint reading.
- **Limbo telemetry patch** (`patches/limbo-telemetry-export.patch`, +217 lines over
  `include/limbo/serve.hpp` and `src/serve.cpp`): real `GET /v1/telemetry` exporting the
  strata-shaped lifecycle contract — `TelemEvent` ring buffer (capped 512, mutex-guarded),
  events `queued → admitted → first_token → finished/failed/aborted`, recent finished rows
  (newest first, ≤50) with public `chatcmpl-…` ids and wall-clock epochs, last 32 activity
  events watermarked by monotonic seq, live slots with per-token generated counts.
  `Job` gains `pub_id`, `telem_queued`, `telem_first_s`, `live_gen`. This is what brings
  Limbo to full parity with Strata in the bridge.
- **Assets**: banner, logo, screenshot.
- **CI** (GitHub Actions): `node --check` on all JS + headless smoke test (boot without
  upstream; `/health` 200; static assets 200; `/chat` 401 when `REALTIME_KEY` set).
- **Tests**: `tests/smoke.sh` local equivalent of the CI smoke run.

### Verified
- Strata and patched Limbo reach feature parity through the same bridge (13/13 browser
  checks: SSE live, unlock, engine chip, lifecycle-aware agent chip, model rail + exact
  quant, no false vision claim, gguf path tooltip, streamed tokens, live panel, feed rows
  with `chatcmpl-` ids, wall-clock epochs, agent-live recordings).
- Standalone bundle re-verified on an alternate port against a live engine: SSE live
  instantly, iframe loads, zero console errors, password gating correct both ways.

### Known limits
- Non-streaming completions with very small `max_tokens` can return empty visible content
  when the engine spends all tokens on `reasoning_content` — observed identically on
  direct engine calls; not a bridge bug.
- Tensor internals are not exported by any supported engine; the viewer's internal map
  remains a labeled stand-in unless an engine grows that export.