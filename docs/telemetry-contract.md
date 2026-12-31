# Telemetry Contract — realtime-atlas v1

Contract version: **v1** (bridge `1.1.0`). This document is the normative description of
everything the bridge (`bridge.mjs`) emits and accepts, verified field-by-field against
the shipped code. Consumers: `index.html` (the page), third-party dashboards, and the
test suites (`tests/smoke.sh`, `tests/e2e.sh` via `tests/mock-engine.mjs`).

Design rules baked into every section below:

- **Probe, don't assume** (#7): engine identity and capabilities are claimed only from
  positive evidence. No identity is ever inferred from absence, prompt size, or request
  shape (#17). Unprobed sections are omitted, never zero-filled.
- **Honest unavailability** (#18): anything an engine does not export is reported as such
  (`ram_probe.supported=false`, `devices_probe.reason='binary_missing'`, ...).
- **Fail-closed privacy** (#1/#2): private data requires authentication; a non-loopback
  bind without a key refuses to start unless `ATLAS_INSECURE_EXPOSE=1`.

## 1. Transport

Single origin serving both the static page and the API: `http://HOST:PORT`
(default `127.0.0.1:4190`). Live updates ride one SSE stream at `GET /events`;
everything else is REST JSON. There is no WebSocket path.

## 2. SSE event stream (`GET /events`)

Frame format is standard SSE (`event:` + `data:` JSON, `retry: 2000`). Authenticated
connections supply the key once at connect time via `?key=<value>` (or the header).

### Public event types (always delivered)

| Event | When | Payload |
|---|---|---|
| `sys` | every successful poll (~2 Hz cadence timer, 500 ms tick) | full system snapshot (§3). On cold start with no successful poll yet, an offline marker is sent first: `{engine, sampled_at, offline:true, adapter:{name, probes}}`. |
| `live` | batched per poll while the engine is busy or changing | `{at, active, queued, dtok, tok_s, busy, events:[{seq, id(last 8 chars), event, outcome}]}` |
| heartbeat | every 15 s while connected | SSE comment frame `: hb` (no data) |

### Private event types (authenticated connections ONLY when `REALTIME_KEY` is set)

When no key is configured (dev mode), everything flows — that's the documented dev-mode
warning. With a key set, these reach **only** connections authenticated at connect time;
anonymous clients silently receive nothing but the public trio.

| Event | When | Payload highlights |
|---|---|---|
| `tok` | per upstream chunk during a proxied generation | `{at, channel:'answer'|'thinking', tokens:[{tok, p, top?[{tok,p}]}]}` — logprobs-less engines send `p:null` (#5) |
| `buffer` | on any turn-buffer state change | `{capturing, active{id,preview,tokens,generated,truncated,started}, turns:[{id,preview,prompt,started,finished,steps,captured,generated,truncated,buildable}], approx_bytes}` |
| `chat_start` | proxy accepted a `/chat` request | `{at, model, prompt_preview}` |
| `chat_end` | generation completed/failed/timed out | `{at, finish?, usage?}` — preserves the engine's own `usage` block when reported (#3) |
| `agent` | a NON-proxied engine request finished (lifecycle only) | `{id, at, prompt_tokens, output_tokens, duration_s, decode_ms, finish, state:'done'}` — real counts, zero content (engines export none for non-proxy traffic) |
| `agent_progress` | while engine requests run | `{at, running:[{id(last 8), since}], counter}` — lifecycle observation, NOT ownership (#17) |
| `agent_event` | lifecycle pulses as they happen | `{seq, id, event:'admitted'|'first_token'|'finished', outcome}` |

Backpressure guard: a client whose SSE buffer exceeds ~1 MB is dropped.

## 3. `sys` payload fields (per poll)

```
engine               string — trusted engine label ('limbo' | 'llama.cpp' | 'ollama' | display hint)
sampled_at           number — epoch seconds
model                object|null — {id, loaded, context, vision} (null if unprobed)
work                 object|null — {active, queued, slots_effective}; null when no probe proves it (#7)
rates                object|null — {answer_tok_s, answer_window_s, prefill_tok_s, output_tokens_server_counter}
devices              array — local measurement {index,name,mem_used,mem_total,util,temp,power,power_limit}
ram                  object|null — {used,total} from /proc/meminfo (Linux); null on other platforms
devices_probe        {backend:'nvidia'|'amd'|'none', reason:null|'binary_missing'|'exec_failed'|'parse'}   (#18)
ram_probe            {supported:boolean, reason:null|'platform'}                                           (#18)
adapter              {name:'limbo'|'llama.cpp'|'ollama'|'openai-generic',
                      probes:{telemetry,props,slots,metrics}}                                              (#7 additive info)
lifecycle            boolean — per-request history exists (page drops the "no export" note)
capabilities         {telemetry,lifecycle,props,slots,metrics,gpu,ram,logprobs}                            (#5/#19)
recent               array(≤8) of request rows (see §4), each labeled src:'atlas'|'external' (#17)
totals               object|null — cumulative token counters
```

Adapter classification is evidence-only: a live `/v1/telemetry` label, or a recognisable
`build_info` in `/props`. Anything else stays `openai-generic`; a real-but-unrecognised
`build_info` yields an `other:<...>` display hint and never an identity claim.

## 4. Upstream telemetry row consumption

The bridge consumes a strata-shaped `/v1/telemetry` snapshot (mocked by
`tests/mock-engine.mjs`). Row/window semantics the consumer relies on:

- **Monotonic `seq`**: activity-event sequence numbers never repeat; watermarks
  (`lastLiveSeq`, `agentSeenSeed.lastSeq`, `lastActivitySeq`) advance monotonically so a
  restart never replays backlog. The poller is non-reentrant (overlap guard, #8/v1.0.1).
- **Backlog window**: optional `first_seq`/`last_seq` bounds describe which seq range the
  retained `recent` history covers; consumers tolerate their absence.
- **Canonical ids**: every id comparison goes through `normId(x) = String(x ?? '').trim()`
  (#3/#6) — engine ids may arrive numeric or string. Per-request correlation replaces the
  old global `__pending` sentinel: a transient `pending:<turn>` entry lives until the first
  chunk reveals the canonical full `chatcmpl-…` id, then moves under `String(j.id)`; deleted
  on completion, failure, and client disconnect alike (>300 s stale entries pruned).
- **Finished rows** carry `{id, time, duration_s, finish, prompt_tokens, reused,
  output_tokens, prompt_ms, decode_ms}` where `finish ∈ {'finished','aborted','failed'}`,
  `prompt_ms` = arrival→first token, `decode_ms` = decode-phase wall time. Rows whose
  `finished` moment never arrived are TTL-pruned (>600 s admitted entries).
- **Attribution** (#17): only requests THIS bridge proxies (in-flight correlation match) get
  `src:'atlas'` + preview; everything else is simply `external`. No prompt-size heuristics,
  no synthetic "this conversation" skeletons.

## 5. REST surface

| Route | Method | Auth (when key set) | Behaviour |
|---|---|---|---|
| `/`, `/index.html`, `/atlas/...`, `/assets/...` | GET | none | Static files. atlas/assets: `Cache-Control: public, max-age=300`; index.html: `no-store`. Dotfile segments → 404. Weak ETag (`W/"mtime-size"`) → 304 on `If-None-Match`; gzip for text-ish MIME >4 KB (#11). |
| `/events` | GET | see §2 | Anonymous connect allowed; private event types gated (§2). |
| `/auth` | GET | header key | Unlock check; returns `{ok:true/false}` — reveals nothing beyond ok/not-ok. Page stores the key in `sessionStorage['rt-key']` after a 2xx. |
| `/chat` | POST | header key (`x-realtime-key`) | Streaming chat proxy to `<STRATA_URL>/v1/chat/completions` with capture into the turn buffer. Body cap 1 MB → 413; bad JSON → 400; messages validated/coerced (#15): non-empty array of objects, `max_tokens` integer 1..1024 (default 256), `top_logprobs` 1..20 (default 10), `temperature` finite 0..2 (default 0.8). Logprobs rejection triggers ONE retry without logprob fields before anything is sent (#5). 45 s inactivity watchdog aborts a stalled upstream. |
| `/buffer` | GET / DELETE | origin gate + key | Turn-buffer state / clear. `buildable` requires ≥3 entries with numeric logprobs + real top-k (#5/#9). |
| `/recording` | GET | origin gate + key | `?turn=last|<id>` builds a qwen-atlas-v1 recording from the buffered turn; 404 unknown turn, 422 too-short turn (<3 usable tokens), cached JSON evicted past a 48 MB cumulative budget (#9). |
| `/feed` | GET | origin gate + key | Labeled recent rows from engine telemetry, falling back to the bridge's own log of proxied generations (rows labeled `src:'atlas'` by construction). |
| `/model` | GET | origin gate + key | Exact loaded model: alias, n_ctx, quant, vision — LIVE engine `/props` outranks optional launch config (`STRATA_LAUNCH` env only; no machine-specific default, #24). Limbo reports `kv:null` rather than claiming int8. |
| `/agent-live` | GET | none* | Lifecycle rows for non-proxy traffic, UNATTRIBUTED with an honest note when the engine exports no origin metadata (#17). (*not in the private-endpoint list; returns lifecycle numbers only, no content.) |
| `/health` | GET | none | **Liveness** (#19): `{ok:true, uptime_s, engine, version}`. Says NOTHING about the upstream and never echoes the internal upstream URL. |
| `/status` | GET | none | **Readiness** (#19): `{alive, upstream_reachable, adapter, last_poll_ok, last_poll_age_s, last_error, capabilities}`. `last_error` is a category string only — `{category:'timeout'|'refused'|'http_<code>'|'parse'}` or null; never stack traces, never internal URLs. |

## 6. Authentication model (#1, timing-safe)

- Key source: `REALTIME_KEY` env. Comparison uses `crypto.timingSafeEqual` on equal-length
  buffers; length mismatch rejects fast. The key value is **never logged or echoed**.
- Two carriers: header `x-realtime-key` (all gated routes incl. `/chat`, `/auth`) and query
  `?key=<value>` (gated GETs and SSE connect-time auth).
- Page flow: unlock form → `GET /auth` with header key → on 2xx store in
  `sessionStorage['rt-key']` → append `?key=` to the `/events` connection; on 401 clear it.
- Empty key = open dev mode with a startup warning (`[bridge] WARNING: REALTIME_KEY is
  empty...`) — fine on localhost, never on an exposed bind.
- **Upstream passthrough** (#22): `UPSTREAM_API_KEY` (alias `STRATA_API_KEY`) adds
  `Authorization: Bearer <key>` to ALL upstream calls (chat proxy AND probes). It is never
  logged, never echoed back to any client, and independent of the bridge's own key.

## 7. Origin gate — DNS-rebinding hardening (#16)

`ALLOWED_ORIGINS` is a comma-separated origin allowlist (e.g.
`https://portal.example.com,https://atlas.internal`). When SET, state-changing routes
(`/chat` POST, `/buffer` DELETE) and private-data GETs (`/buffer`, `/recording`, `/feed`,
`/model`) reject requests whose `Origin` header matches neither the list nor
same-origin-as-Host, with **403 `{"error":"origin not allowed"}` — checked BEFORE auth**.
Unparseable origins block; requests with no `Origin` header (curl/scripts/non-CORS clients)
pass through to the normal gates. When UNSET, behavior is unchanged: loopback bind +
`REALTIME_KEY` remain the baseline protection.

## 8. Privacy levels & exposure policy (#2)

| Level | Data | Exposure stance |
|---|---|---|
| Aggregate | device/RAM stats, token counters, adapter state, liveness/readiness | Public-readable by design; contains no user content |
| Per-request sensitive | prompt previews, generated tokens/logprobs, feed rows, recordings, agent lifecycle ids | Gated behind `REALTIME_KEY` whenever the port is reachable by strangers; SSE private types additionally require connect-time auth |

Bind policy (fail-closed): default `BRIDGE_BIND=127.0.0.1`. A non-loopback bind without a
key **refuses to start** (`process.exit(1)` with remediation hints) unless
`ATLAS_INSECURE_EXPOSE=1` explicitly acknowledges the unauthenticated exposure. Loopback
means `127.*`, `localhost`, `::1`. Recommended production shape behind a portal reverse
proxy: `BRIDGE_BIND=0.0.0.0` + real `REALTIME_KEY` + `ALLOWED_ORIGINS`.

## 9. Capability negotiation (#5/#7/#17/#18/#19)

1. Poll `/v1/telemetry`; if it answers, trust its own `engine` label (unrecognised labels
   stay `openai-generic`). If not, probe `/props` (object), `/slots` (array), `/metrics`
   (Prometheus text) with a 3 s timeout; successful probes latch true forever, failed ones
   retry at most every 10 s so a dead upstream stays cheap.
2. Snapshot built only from probes that ACTUALLY answered; unprobed sections are omitted.
3. Capability matrix surfaces identically in `sys.capabilities` and `GET /status` so pages
   react without extra polls. `capabilities.logprobs` flips false after a logprobs-less
   fallback (#5); UI degrades to plain text streaming and marks turns `buildable:false`.
4. Local GPU/RAM probes are real measurements with honest provenance: `nvidia-smi` first,
   `rocm-smi` best-effort AMD second; failures keep last-known devices and record a reason.

## 10. Runtime budgets (issue #9 accounting)

Capture-side limits bounding what the bridge will hold in memory:

| Knob | Value | Meaning |
|---|---|---|
| `RAW_CAP` | 4096 entries/turn | Past it, appending stops (`truncated:true`) but `generated` keeps counting |
| `TOTAL_RAW_BUDGET` | 64 MiB | Approx bytes across all sealed turns; oldest evicted past it (newest always kept) |
| `TURN_CAP` | 4 sealed turns | Newest-first eviction |
| `MAX_STEPS` / `TOPK` | 32 / 10 | Recording build window (viewer caps count at 33) / top-k logprob depth |
| built-recording cache | 48 MiB cumulative JSON | Oldest cached recordings evicted (#9; replaced bare count cap) |
| chat body cap | 1 MB → 413 | Proxy request ceiling |
| idle watchdog | 45 s | No upstream chunk for 45 s aborts the proxy |
| HTTP server | `requestTimeout` 60 s, `headersTimeout` 15 s | Explicit request/time budgets (#20) |

Seal-turn byte accounting: size computed BEFORE flipping `sealed` (the fix found by e2e,
#9) — otherwise `turnBytes()` recomputes from raw entries and miscounts sealed turns.

## 11. Shutdown (#20)

`SIGINT`/`SIGTERM` → drain: refuse new requests (503), stop the poller, end every tracked
SSE response (heartbeat timers die with the client), abort tracked in-flight upstream
controllers, close the listener (idle connections closed), exit 0 — bounded by a 5 s
forced-exit safety net (exit 1 if the drain didn't complete cleanly).