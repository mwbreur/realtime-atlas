# Patches

## limbo-telemetry-export.patch

Adds a `/v1/telemetry` lifecycle-export endpoint to Limbo's GPU server, matching the shape strata's control plane
exports (engine `limbo`, wall-clock epochs, chatcmpl request ids), so the realtime bridge and agent-live panel get
real per-request telemetry from either engine.

- **Base commit:** `d952b67` (`perf(prefill): sm_7x dense MT=1, MoE MT=1 + IQ2_XXS/IQ2_XS frag, opt-in PF CPU-share`)
  of https://github.com/mwbreur/Limbo.git (remote `fork`; local HEAD is 2 ahead / 0 behind origin/main).
- **Files touched:** `include/limbo/serve.hpp` (+31), `src/serve.cpp` (+193/-1) — 223 insertions, 1 deletion; patch is 338 lines.

### Apply

From a checkout at the base commit (dirty working tree not required — apply onto pristine HEAD):

```sh
git apply patches/limbo-telemetry-export.patch
```

Verified: `git apply --check` passes on a fresh worktree of `d952b67`, the applied result is byte-identical to the
patched source, and `src/serve.cpp` parses (`g++ -std=c++20 -fsyntax-only`). Compile proof for the full binary comes
from rebuilding `make serve-gpu` in the limbo-engine repo.

### Corrected behaviours (issue #10 findings, fixed in this revision)

1. **first_token timing** — the `first_token` event and `t telem_first_s` are recorded only once the FIRST TOKEN IS
   ACTUALLY SAMPLED (top of the decode loop, guarded by `t >= 0`), not when `decoding=true` is set; a request aborted
   before any sample records no first_token moment. The Job field `telem_first_s` is now actually populated.
2. **prompt_ms / decode_ms exported** — the finished row carries `prompt_ms` (arrival→first token) and `decode_ms`
   (first token→finish, wall time), populated in the finish hook and emitted in the recent-row JSON.
3. **Failed rows included** — the recent-rows builder includes `failed` events (finish `"error"`), not just
   `finished`/`aborted`.
4. **Backlog detection** — the activity response carries `first_seq` (seq of the earliest retained event, or
   `last_seq+1` when the ring is empty) alongside `last_seq` and the last-32 events, so polling clients can detect
   dropped/backlogged moments.