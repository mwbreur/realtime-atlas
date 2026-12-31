# Changelog

All notable changes to this project are documented here. Format follows Keep a Changelog.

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