// realtime-atlas bridge — zero-dependency Node.
// Routes:
//   GET    /events       SSE: system telemetry @2Hz ("sys"), chat tokens ("tok"),
//                        turn-buffer state ("buffer"), agent live lifecycle ("agent")
//   POST   /chat         proxy to strata :8080 /v1/chat/completions with stream+logprobs.
//                        Every generation is CAPTURED into the turn buffer with its real
//                        tokens + top-k logprobs; sealed when finished. A new prompt starts
//                        a fresh capture ("does it all over"); sealed turns stay replayable.
//   GET    /buffer       turn-buffer state (active capture + sealed turns)
//   DELETE /buffer       clear the buffer
//   GET    /recording    build a qwen-atlas-v1 recording of a buffered turn
//                        (?turn=last|<id>) — for hot-swap into the atlas viewer
//   GET    /agent-live   synthetic live recording skeleton for THIS agent conversation:
//                        real per-request lifecycle from strata telemetry (token counts,
//                        speed), zero content — strata exports no text for non-proxy requests
//   GET    /feed         labeled recent requests from strata telemetry
// Static files served from this directory (index.html etc.).
import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
// Request ids seen as "in flight" in telemetry — lets us mark the page's own chat
// requests; everything else on :8080 is real work happening elsewhere (e.g. this agent chat).
// Canonical FULL request-id string → { at, preview }. A transient `pending:<turn>`
// key lives here until the first chunk reveals the real id (issues #3/#6).
const inflight = new Map();
const agentInflight = new Map(); // agent request id → admitted time (for elapsed tracking)
// Canonical id normalization for telemetry correlation (issues #3/#6): engine ids
// may arrive numeric or string; every comparison goes through this single form.
function normId(x) { return String(x ?? '').trim(); }
import { readFile, stat } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { buildRecording, trimStrataEntries } from './lib/recording.mjs';
import { createDemoEngine } from './lib/demo-engine.mjs';

const ROOT = fileURLToPath(new URL('.', import.meta.url));
// Single source of truth for the release version (issue #30): the VERSION file
// next to this script. A standalone copy of bridge.mjs without VERSION reports
// 'unknown' rather than a stale hardcoded number.
const VERSION = (() => {
  try {
    const v = readFileSync(join(ROOT, 'VERSION'), 'utf8').trim();
    return /^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?$/.test(v) ? v : 'unknown';
  } catch { return 'unknown'; }
})();
// ---- startup validation (issue #36): fail fast, name the variable, show the fix.
// A first-run misconfiguration must never become a silent fallback or a cryptic
// stack trace three subsystems later.
function fatalConfig(lines) {
  for (const line of lines) console.error(`[bridge] ${line}`);
  process.exit(1);
}
const nodeMajor = Number(process.versions.node.split('.')[0]);
if (!Number.isFinite(nodeMajor) || nodeMajor < 18) {
  fatalConfig([
    `Node.js 18 or newer is required (detected ${process.version}).`,
    'Fix: install a current Node.js LTS from https://nodejs.org and re-run: node bridge.mjs',
  ]);
}
const CLI_ARGS = process.argv.slice(2);
if (CLI_ARGS.includes('--help') || CLI_ARGS.includes('-h')) {
  console.log('Usage: node bridge.mjs [--demo]');
  console.log('  --demo   Run with the built-in synthetic demo engine (no inference engine needed).');
  console.log('           Equivalent to DEMO=1. All data is labelled DEMO in the UI and logs.');
  console.log('Config is via environment variables; see the Configuration table in README.md.');
  process.exit(0);
}
const unknownArgs = CLI_ARGS.filter(a => a !== '--demo');
if (unknownArgs.length) {
  fatalConfig([
    `Unknown argument(s): ${unknownArgs.join(' ')}`,
    'Fix: the only flag is --demo (or --help). Everything else is an environment variable,',
    'e.g. STRATA_URL=http://127.0.0.1:8080 BRIDGE_PORT=4190 node bridge.mjs',
  ]);
}
// Demo mode (issue #35): a synthetic in-process engine so anyone can see the
// page alive without an inference server. DEMO=1 or --demo; clearly labelled
// everywhere, and the privacy contract (key gating, loopback default,
// fail-closed bind) is unchanged.
const DEMO = CLI_ARGS.includes('--demo') || ['1', 'true', 'yes'].includes(String(process.env.DEMO || '').toLowerCase());
if (process.env.DEMO && !DEMO) {
  fatalConfig([
    `DEMO="${process.env.DEMO}" is not a value I understand.`,
    'Fix: use DEMO=1 (or --demo) for demo mode, or leave DEMO unset for a real engine.',
  ]);
}
function parseStrataUrl(raw) {
  let u;
  try { u = new URL(raw); } catch {
    fatalConfig([
      `STRATA_URL="${raw}" is not a valid URL.`,
      'Fix: give the engine base URL including scheme and port,',
      'e.g. STRATA_URL=http://127.0.0.1:8080 node bridge.mjs',
    ]);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    fatalConfig([
      `STRATA_URL="${raw}" uses scheme "${u.protocol}" — only http:// and https:// engines are supported.`,
      'Fix: e.g. STRATA_URL=http://127.0.0.1:8080 node bridge.mjs',
    ]);
  }
  if (u.username || u.password) {
    fatalConfig([
      'STRATA_URL contains embedded credentials, which would leak into logs and process lists.',
      'Fix: remove them from the URL and pass the engine key as UPSTREAM_API_KEY instead.',
    ]);
  }
  if (u.search || u.hash) {
    fatalConfig([
      `STRATA_URL="${raw}" must be a plain base URL without a query string or fragment.`,
      'Fix: e.g. STRATA_URL=http://127.0.0.1:8080 node bridge.mjs',
    ]);
  }
  // Trailing slashes are the natural copy-paste; upstream paths are appended
  // as `${STRATA}/v1/...`, so strip them instead of producing `//v1/...`.
  return u.href.replace(/\/+$/, '');
}
let STRATA = parseStrataUrl(process.env.STRATA_URL || 'http://127.0.0.1:8080');
let demoServer = null;
let demoTimer = null;
if (DEMO) {
  if (process.env.STRATA_URL) {
    console.warn('[bridge] DEMO mode: STRATA_URL is set but ignored — the synthetic demo engine is the upstream.');
  }
  demoServer = createDemoEngine({ label: 'demo', model: 'demo-model' });
  await new Promise((resolve, reject) => {
    demoServer.once('error', reject);
    demoServer.listen(0, '127.0.0.1', resolve);
  }).catch(e => fatalConfig([`Could not start the demo engine: ${e?.message || e}`]));
  STRATA = `http://127.0.0.1:${demoServer.address().port}`;
}
// Process-level guards: never die on stray rejections/exceptions.
process.on('unhandledRejection', e => console.error('[bridge] unhandled rejection:', e?.message || e));
process.on('uncaughtException', e => console.error('[bridge] uncaught exception:', e?.message || e));

const PORT = (() => {
  const raw = process.env.BRIDGE_PORT;
  if (raw === undefined || raw === '') return 4190;
  if (!/^\d+$/.test(raw.trim()) || Number(raw) < 1 || Number(raw) > 65535) {
    fatalConfig([
      `BRIDGE_PORT="${raw}" is not a valid port (want an integer 1-65535).`,
      'Fix: e.g. BRIDGE_PORT=4190 node bridge.mjs — or leave it unset for the default 4190.',
    ]);
  }
  return Number(raw);
})();

// Privacy contract: when REALTIME_KEY is set, private endpoints (GET/DELETE /buffer,
// GET /recording, GET /feed, GET /model) and POST /chat require the key via header
// x-realtime-key OR ?key=<value> (timing-safe compare). SSE /events stays connectable
// anonymously, but private event TYPES (tok, buffer, chat_start, chat_end, agent,
// agent_progress, agent_event) reach ONLY authenticated connections (key via ?key=<value>
// connect time); public types (sys, live, heartbeat) always flow. Empty key = open dev mode.
const KEY = process.env.REALTIME_KEY || '';
if (!KEY) console.warn('[bridge] WARNING: REALTIME_KEY is empty — exposure is unauthenticated (dev mode only).');
// Timing-safe key compare (both gate sites share this helper).
function keyOk(provided) {
  if (!KEY) return true;
  const a = Buffer.from(String(provided ?? '')), b = Buffer.from(KEY);
  return a.length === b.length && timingSafeEqual(a, b);
}
// Per-request gate: header OR query param. The key value is never logged or echoed.
function reqKeyOk(req, url) {
  if (!KEY) return true;
  if (keyOk(req.headers['x-realtime-key'])) return true;
  return keyOk(url?.searchParams.get('key'));
}
// Issue #22: optional bearer auth for the upstream engine. Never logged or echoed.
const UPSTREAM_API_KEY = process.env.UPSTREAM_API_KEY || process.env.STRATA_API_KEY || '';
function upFetch(url, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (UPSTREAM_API_KEY) headers.Authorization = `Bearer ${UPSTREAM_API_KEY}`;
  return fetch(url, { ...opts, headers });
}
// Issue #24: no machine-specific default launch path — derive from live /props only.
const LAUNCH_JSON = process.env.STRATA_LAUNCH || null;

// Issue #16: DNS-rebinding hardening via an explicit origin allowlist.
// ALLOWED_ORIGINS is a comma-separated origin list (e.g. 'https://portal.example.com').
// When set, state-changing routes (/chat POST, /buffer DELETE) and private-data GETs
// reject requests whose Origin header matches neither the list nor same-origin-as-Host.
// When UNSET, behavior is unchanged: loopback bind + REALTIME_KEY remain the baseline
// protection — DNS-rebinding hardening requires explicitly configured origins.
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '')
  .split(',').map(s => s.trim().replace(/\/+$/, '')).filter(Boolean);
for (const origin of ALLOWED_ORIGINS) {
  let ok = false;
  try { const u = new URL(origin); ok = (u.protocol === 'http:' || u.protocol === 'https:') && u.origin === origin; } catch { ok = false; }
  if (!ok) {
    fatalConfig([
      `ALLOWED_ORIGINS entry "${origin}" is not a valid origin.`,
      'Fix: comma-separated scheme://host[:port] origins with no path,',
      'e.g. ALLOWED_ORIGINS=https://portal.example.com node bridge.mjs',
    ]);
  }
}
function originBlocked(req) {
  if (!ALLOWED_ORIGINS.length) return false;              // unset -> no opinion (baseline protections apply)
  const origin = req.headers.origin;
  if (!origin) return false;                              // no Origin header: curl/scripts/non-CORS clients proceed
  const clean = String(origin).trim().replace(/\/+$/, '');
  if (ALLOWED_ORIGINS.includes(clean)) return false;      // explicit allowlist hit
  try { return new URL(clean).host !== req.headers.host; } catch { return true; } // unparseable origin -> block; same-origin-as-Host passes
}

// ---- engine adapter --------------------------------------------------------
// Issue #7: honest adapter capability model. Engine identity is NEVER claimed from
// absence of evidence. Positive signals only:
//   - a live /v1/telemetry answering with an engine label ('limbo'/'llama.cpp'/'ollama')
//   - a recognisable build_info in /props ('limbo', 'llama', 'ollama')
// Anything else -> 'openai-generic': the chat proxy still works, system panels report
// exactly which probes answered, and unprobed sections are OMITTED from snapshots —
// never fabricated zeros. Devices/ram remain honest local measurements.
// plus a local log of every /chat generation this bridge proxies (so /feed and
// the recent-rows stay populated with genuine data instead of going stale).
const adapter = { name: 'openai-generic', probes: { telemetry: false, props: false, slots: false, metrics: false } };
const fallbackData = { props: null, slots: null, metrics: null }; // cached probe payloads (latched on success)
let adapterRetryAt = 0;   // earliest next probe attempt while nothing has answered yet
let adapterLogged = false;
let engineMode = 'unknown'; // displayed engine id; mirrors adapter.name (+ evidence detail)
const localRecent = []; // { id, time, duration_s, finish, prompt_tokens, output_tokens, preview }
const gpuCache = { at: 0, devices: [] };
const ramCache = { at: 0, info: null };
// Issue #18: honest probe provenance, surfaced in the sys payload. Never throws.
let devicesProbe = { backend: 'none', reason: null }; // backend: 'nvidia'|'amd'|'none'; reason: null|'binary_missing'|'exec_failed'|'parse'
const ramProbe = process.platform === 'linux'
  ? { supported: true, reason: null }
  : { supported: false, reason: 'platform' }; // non-Linux: marked, not silently null

async function execProbe(bin, args) {
  const { execFile } = await import('node:child_process');
  return new Promise((res2, rej) => execFile(bin, args, { timeout: 3000, killSignal: 'SIGTERM' }, (e, out) => e ? rej(e) : res2(out)));
}

async function gpuDevices() {
  const now = Date.now();
  if (now - gpuCache.at < 2000) return gpuCache.devices;
  gpuCache.at = now;
  const num = (x) => { const n = Number(x); return Number.isFinite(n) ? n : null; };
  // NVIDIA first.
  try {
    const stdout = await execProbe('nvidia-smi', ['--query-gpu=index,name,memory.used,memory.total,utilization.gpu,temperature.gpu,power.draw,power.limit', '--format=csv,noheader,nounits']);
    const devs = stdout.trim().split('\n').filter(Boolean).map(line => {
      const f = line.split(',').map(s => s.trim());
      return { index: Number(f[0]), name: f[1], mem_used: Math.round((num(f[2]) || 0) * 1048576), mem_total: Math.round((num(f[3]) || 0) * 1048576), util: num(f[4]), temp: num(f[5]), power: num(f[6]), power_limit: num(f[7]) };
    });
    if (devs.length) { gpuCache.devices = devs; devicesProbe = { backend: 'nvidia', reason: null }; return gpuCache.devices; }
  } catch { /* fall through to the AMD probe */ }
  // AMD best-effort: rocm-smi --showuse --csv ("GPU use (%)" column).
  try {
    const stdout = await execProbe('rocm-smi', ['--showuse', '--csv']);
    const rows = stdout.trim().split('\n').filter(Boolean);
    const hdr = rows.shift() || '';
    const cols = hdr.split(',').map(s => s.trim());
    const useIdx = Math.max(1, cols.findIndex(c => /use/i.test(c)));
    const devs = rows.map((line, i) => {
      const f = line.split(',').map(s => s.trim());
      return { index: Number(f[0]) || i, name: null, mem_used: null, mem_total: null, util: num(f[useIdx]), temp: null, power: null, power_limit: null };
    }).filter(d => d.index != null);
    if (devs.length) { gpuCache.devices = devs; devicesProbe = { backend: 'amd', reason: null }; return gpuCache.devices; }
    devicesProbe = { backend: 'none', reason: 'parse' };
  } catch (e) {
    devicesProbe = e?.code === 'ENOENT' ? { backend: 'none', reason: 'binary_missing' } : { backend: 'none', reason: 'exec_failed' };
  }
  return gpuCache.devices; // keep last known on failure
}

async function ramInfo() {
  const now = Date.now();
  if (now - ramCache.at < 2000 && ramCache.info) return ramCache.info;
  if (!ramProbe.supported) return null; // issue #18: non-Linux marked via ram_probe, not silently null
  try {
    const txt = await readFile('/proc/meminfo', 'utf8');
    const kb = (name) => { const m = txt.match(new RegExp(`^${name}:\\s+(\\d+)`, 'm')); return m ? Number(m[1]) * 1024 : null; };
    const total = kb('MemTotal'), avail = kb('MemAvailable');
    ramCache.at = now;
    ramCache.info = total != null ? { used: total - (avail || 0), total } : null;
  } catch { /* keep last known */ }
  return ramCache.info;
}

function parseProm(txt) {
  const m = {};
  for (const line of txt.split('\n')) {
    if (!line || line.startsWith('#')) continue;
    const sp = line.lastIndexOf(' ');
    const val = Number(line.slice(sp + 1));
    if (Number.isFinite(val)) m[line.slice(0, sp).replace(/^llamacpp:/, '')] = val;
  }
  return m;
}

// Issue #7: probe the Limbo-style endpoints through upFetch (so UPSTREAM_API_KEY
// applies). A probe answering 200 with a parseable body latches TRUE forever; failed
// probes are retried at most every 10s so a dead upstream stays cheap. Only probing
// what has not answered yet keeps successful probes from being re-fetched each poll.
async function probeAdapterEndpoints() {
  if (adapter.probes.props && adapter.probes.slots && adapter.probes.metrics) return; // fully latched
  const anyLatched = adapter.probes.props || adapter.probes.slots || adapter.probes.metrics;
  const now = Date.now();
  if (adapterRetryAt > now && !anyLatched) return; // nothing answered yet: back off to <=1 attempt / 10s
  adapterRetryAt = now + 10000;
  const grab = async (path, kind) => {
    try {
      const r = await upFetch(`${STRATA}${path}`, { signal: AbortSignal.timeout(3000) });
      if (!r.ok) return null;
      if (kind === 'text') { const txt = await r.text(); return txt.trim() ? txt : null; }
      const j = await r.json();
      if (kind === 'array' && !Array.isArray(j)) return null;
      if (kind === 'object' && (j == null || typeof j !== 'object' || Array.isArray(j))) return null;
      return j;
    } catch { return null; }
  };
  const tasks = [];
  if (!adapter.probes.props) tasks.push(grab('/props', 'object').then(j => { if (j) { fallbackData.props = j; caps.props = true; adapter.probes.props = true; } }));
  if (!adapter.probes.slots) tasks.push(grab('/slots', 'array').then(j => { if (j) { fallbackData.slots = j; caps.slots = true; adapter.probes.slots = true; } }));
  if (!adapter.probes.metrics) tasks.push(grab('/metrics', 'text').then(j => { if (j) { fallbackData.metrics = parseProm(j); caps.metrics = true; adapter.probes.metrics = true; } }));
  if (tasks.length) await Promise.all(tasks);
}

// Snapshot built from whichever probes ACTUALLY answered — unprobed sections are
// OMITTED (the page degrades gracefully on missing keys), never zero-filled.
async function fallbackSnapshot() {
  const props = fallbackData.props, slots = fallbackData.slots, m = fallbackData.metrics;
  const slotArr = Array.isArray(slots) ? slots : [];
  const devices = await gpuDevices();
  const snap = {
    engine: adapter.name,
    sampled_at: Date.now() / 1000,
    model: props ? { id: props.model_alias || null, loaded: !props.is_sleeping, context: props.n_ctx ?? null, vision: !!props.vision } : null,
    devices,
    ram: await ramInfo(),
    recent: localRecent.slice(0, 8).map(r => ({ ...r })),
    totals: m ? { output_tokens: m.tokens_predicted_total ?? 0, prompt_tokens: m.tokens_predicted_total ?? 0 } : undefined,
    activity: { events: [] }, // this engine exports no per-request event history
  };
  if (props || slotArr.length || m) {
    snap.work = {
      active: slotArr.filter(s => s.is_processing).length,
      queued: m?.requests_deferred ?? null,
      slots_effective: props?.total_slots ?? (slotArr.length || null),
    };
  }
  if (m) {
    snap.rates = {
      answer_tok_s: m.predicted_tokens_seconds ?? null,
      answer_window_s: null,
      prefill_tok_s: m.prompt_tokens_seconds ?? null,
      output_tokens_server_counter: m.tokens_predicted_total ?? null,
    };
  }
  return snap;
}

// Evidence-based classification from build_info ONLY. Returns null when there is no
// evidence at all — callers must then report 'openai-generic', never guess 'limbo'.
// An unrecognisable but REAL build_info yields an 'other:' display hint only.
function classifyBuildInfo(info) {
  const low = String(info || '').toLowerCase();
  if (/limbo/.test(low)) return 'limbo';
  if (/llama/.test(low)) return 'llama.cpp';
  if (/ollama/.test(low)) return 'ollama';
  return low ? 'other:' + low : null;
}

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml' };

// ---- turn buffer ------------------------------------------------------------
// Captures REAL token texts + top-k logprobs of every generation through /chat
// (strata fills top_logprobs in streaming mode — verified live 2026-12-31).
// Sealed on completion; recordings are built lazily from the compact capture.
// Tensor internals stay synthetic-deterministic at build time (strata exposes none).
const MAX_STEPS = 32;   // viewer validator caps recording count at 33
const TOPK = 10;
const TURN_CAP = 4;     // sealed turns kept, newest first
const RAW_CAP = 4096;   // per-turn raw entry cap (issue #9): past it we stop appending but keep counting
const TOTAL_RAW_BUDGET = 64 * 1024 * 1024; // approx bytes across all sealed turns
const BUILT_BYTES_CAP = 48 * 1024 * 1024;  // cumulative built-recording JSON bytes (replaces the bare count cap)
let builtBytes = 0;     // running sum of buffer.built value lengths
const buffer = { seq: 0, active: null, turns: [], built: new Map() };

// Approximate footprint of one raw capture entry: token text (~2B/char UTF-8-ish)
// + top-k logprob slots. Used for budget accounting only — estimates, not exact.
function entryBytes(e) {
  return String(e.token ?? '').length * 2 + (e.top_logprobs?.length || 0) * 24 + 16;
}
function turnBytes(t) { let b = t.bytes || 0; if (!t.sealed) { b = 0; for (const e of t.raw) b += entryBytes(e); } return b; }

function bufferState() {
  let approxBytes = 0;
  for (const t of buffer.turns) approxBytes += t.bytes || 0;
  if (buffer.active) approxBytes += turnBytes(buffer.active);
  return {
    capturing: !!buffer.active,
    active: buffer.active ? { id: buffer.active.id, preview: buffer.active.preview, tokens: buffer.active.raw.length, generated: buffer.active.generated, truncated: !!buffer.active.truncated, started: buffer.active.started } : null,
    turns: buffer.turns.map(t => ({
      id: t.id, preview: t.preview, prompt: t.prompt, started: t.started, finished: t.finished,
      steps: Math.min(t.raw.length, MAX_STEPS), captured: t.raw.length,
      generated: t.generated, truncated: !!t.truncated,
      // Buildable ONLY with >=3 entries carrying numeric logprobs + real top-k
      // (logprobs-less turns cannot produce a recording — issues #5/#9).
      buildable: t.raw.some(e => Number.isFinite(e.logprob)) && trimStrataEntries(t.raw.slice(0, MAX_STEPS), TOPK).length >= 3,
    })),
    approx_bytes: approxBytes,
  };
}
function broadcastBuffer() { broadcast('buffer', bufferState()); }

function sealTurn(t) {
  if (t.sealed) return;
  t.finished = Date.now() / 1000;
  // Compute byte size BEFORE flipping `sealed`: turnBytes() only recomputes from
  // raw entries while a turn is unsealed (issue #9 accounting bug found by e2e).
  t.bytes = turnBytes(t);
  t.sealed = true;
  buffer.turns.unshift(t);
  // Evict oldest sealed turns beyond TURN_CAP or beyond the total raw-byte budget
  // (issue #9). Keeps at least the newest turn even in the (unreachable given
  // RAW_CAP) case where a single turn exceeded the budget.
  while (buffer.turns.length > 1 && (buffer.turns.length > TURN_CAP || buffer.turns.reduce((a, x) => a + (x.bytes || 0), 0) > TOTAL_RAW_BUDGET)) {
    const old = buffer.turns.pop();
    builtBytes -= buffer.built.get(old.id)?.length || 0;
    buffer.built.delete(old.id);
  }
  if (buffer.active === t) buffer.active = null;
  broadcastBuffer();
}

// ---- telemetry poller: keep latest snapshot, broadcast to SSE clients ----
let latestSys = null;
// Capability flags for /status and the page (issues #17/#19): what the engine exports.
const caps = { telemetry: false, lifecycle: false, props: false, slots: false, metrics: false, logprobs: true };
// Poll health for /status (issue #19): category strings only, never stack traces.
let lastPollOk = false;
let lastPollAtTs = 0;
let lastError = null; // {category:'timeout'|'refused'|'http_'+code|'parse'} | null
async function pollTelemetry() {
  try {
    // TTL prune: 'admitted' entries whose 'finished' never arrived must not leak.
    const nowS = Date.now() / 1000;
    for (const [id, at] of agentInflight) if (nowS - (at || 0) > 600) agentInflight.delete(id);
    // Issue #3/#6: prune stale inflight correlations (>300s) on every poll.
    for (const [id, meta] of inflight) if (nowS - (meta?.at || 0) > 300) inflight.delete(id);
    const r = await upFetch(`${STRATA}/v1/telemetry`, { signal: AbortSignal.timeout(4000) });
    let t;
    if (!r.ok) {
      lastError = { category: 'http_' + r.status };
      caps.telemetry = false;
      adapter.probes.telemetry = false;
      // Issue #7: no telemetry export -> probe the real endpoints, classify ONLY
      // from positive evidence, and build the snapshot from what actually answered.
      await probeAdapterEndpoints();
      const info = String(fallbackData.props?.build_info || '');
      const ev = classifyBuildInfo(info);
      if (ev === 'limbo' || ev === 'llama.cpp' || ev === 'ollama') { adapter.name = ev; engineMode = ev; }
      else if (ev) { if (adapter.name === 'openai-generic') engineMode = ev; } // real-but-unrecognised build_info: display hint, never an identity claim
      else { adapter.name = 'openai-generic'; if (engineMode === 'unknown') engineMode = 'openai-generic'; }
      if (!adapterLogged) {
        adapterLogged = true;
        console.log(`[bridge] /v1/telemetry unavailable -> adapter '${adapter.name}' (build_info: ${info || 'none'}; probes: props=${adapter.probes.props} slots=${adapter.probes.slots} metrics=${adapter.probes.metrics})`);
      }
      t = await fallbackSnapshot();
    } else {
      t = await r.json();
      caps.telemetry = true;
      adapter.probes.telemetry = true;
      // A 200 does not mean strata: trust the engine's OWN label; unrecognised
      // labels stay 'openai-generic' rather than guessing an identity (issue #7).
      const ek = String(t.engine || '').toLowerCase();
      const next = DEMO ? 'demo' : /limbo/.test(ek) ? 'limbo' : /llama/.test(ek) ? 'llama.cpp' : /ollama/.test(ek) ? 'ollama' : 'openai-generic';
      if (adapter.name !== next || engineMode !== next) {
        adapter.name = next; engineMode = next;
        console.log(`[bridge] engine '${next}' (telemetry label: ${t.engine || 'unset'})`);
      }
    }
    // Upstream answered this cycle (telemetry directly, or a successful fallback snapshot).
    lastPollOk = true;
    lastPollAtTs = Date.now();
    lastError = null;
    caps.lifecycle = !!(t.activity?.events?.length || (t.recent || []).length);
    // keep payload small & stable for the page
    latestSys = {
      engine: DEMO ? 'demo' : (t.engine || engineMode),
      demo: DEMO, // issue #35: page shows a persistent DEMO banner when true
      sampled_at: t.sampled_at,
      model: t.model,
      // Pass-through: sections no probe proves are null/omitted, never zero-filled (issue #7).
      work: t.work ? { active: t.work.active ?? 0, queued: t.work.queued ?? 0, slots_effective: t.work.slots_effective } : null,
      rates: t.rates || null,
      devices: (t.devices?.length ? t.devices : await gpuDevices()).map(d => ({ index: d.index, name: d.name, mem_used: d.mem_used, mem_total: d.mem_total, util: d.util, temp: d.temp, power: d.power, power_limit: d.power_limit })),
      ram: t.ram || await ramInfo(),
      devices_probe: devicesProbe, // issue #18: honest probe provenance
      ram_probe: ramProbe,
      adapter: { name: adapter.name, probes: { telemetry: caps.telemetry, props: caps.props, slots: caps.slots, metrics: caps.metrics } }, // issue #7: ADDITIVE adapter info
      lifecycle: caps.lifecycle, // per-request history exists -> page drops the "no export" note
      // Capability matrix mirrored onto the sys payload so the page can react to
      // logprobs-less engines (issue #5) without polling /status separately.
      capabilities: { telemetry: caps.telemetry, lifecycle: caps.lifecycle, props: caps.props, slots: caps.slots, metrics: caps.metrics, gpu: devicesProbe.backend !== 'none', ram: ramProbe.supported, logprobs: caps.logprobs },
      recent: (t.recent || []).slice(0, 8),
      totals: t.totals || null,
    };
    // Label each recent request by origin using the observed in-flight correlation.
    const seen = new Set();
    for (const s of (t.work?.slots || [])) {
      const id = s.id || s.request_id;
      if (id) seen.add(String(id));
    }
    for (const ev of (t.activity?.events || [])) {
      if (ev.request_id) seen.add(String(ev.request_id));
    }
    latestSys.recent = latestSys.recent.map(r => {
      // Honest attribution (issue #17): only requests THIS bridge proxies carry an
      // in-flight correlation; everything else is simply external. No size heuristics.
      const meta = inflight.get(normId(r.id));
      return { ...r, src: meta ? 'atlas' : 'external', preview: meta?.preview };
    });
    broadcast('sys', latestSys);

    // ---- batched 'live' stream: engine activity while busy ------------------
    {
      const counterNow = t.rates?.output_tokens_server_counter ?? 0;
      const dCounter = lastCounter == null ? 0 : Math.max(0, counterNow - lastCounter);
      lastCounter = counterNow;
      const nowMs = Date.now();
      const pollDt = (nowMs - lastPollAt) / 1000;
      lastPollAt = nowMs;
      const evs = t.activity?.events || [];
      let maxSeq = 0;
      for (const ev of evs) if ((ev.seq || 0) > maxSeq) maxSeq = ev.seq;
      if (lastLiveSeq == null) lastLiveSeq = maxSeq; // first poll: don't replay backlog
      else {
        for (const ev of evs) {
          if ((ev.seq || 0) > lastLiveSeq && ['queued', 'admitted', 'first_token', 'finished'].includes(ev.event)) {
            liveBuf.push({ seq: ev.seq, id: ev.request_id ? String(ev.request_id).slice(-8) : null, event: ev.event, outcome: ev.outcome || null });
          }
        }
        lastLiveSeq = maxSeq;
      }
      const active = t.work?.active ?? 0, queued = t.work?.queued ?? 0;
      const busy = active > 0 || queued > 0;
      if (liveBuf.length || busy || lastBusy) {
        const tokS = pollDt > 0.2 && dCounter > 0 ? +(dCounter / pollDt).toFixed(1) : null;
        broadcast('live', { at: nowMs / 1000, active, queued, dtok: dCounter, tok_s: tokS, busy, events: liveBuf.splice(0, liveBuf.length) });
        lastBusy = busy;
      }
    }

    // ---- agent-live lifecycle events for THIS conversation ------------------
    // Strata exports no text/tokens for non-proxy requests — only lifecycle.
    // Emit one event per newly finished agent request so the page can drive a
    // synthetic ticker (real token counts + speed, zero content).
    const activeIds = new Set();
    for (const s of (t.work?.slots || [])) { const id = s.id || s.request_id; if (id) activeIds.add(String(id)); }
    for (const ev of (t.activity?.events || [])) if (ev.request_id) activeIds.add(String(ev.request_id));
    // Track agent request lifecycle: admitted → running, finished → done w/ totals.
    // Strata exports no text for non-proxy requests; counts + rates are real.
    {
      let maxSeq2 = 0;
      for (const ev of (t.activity?.events || [])) if ((ev.seq || 0) > maxSeq2) maxSeq2 = ev.seq;
      // first pass seeds without emitting (avoid replaying history on restart)
      if (!pollTelemetry.seeded && maxSeq2) { pollTelemetry.seeded = true; agentSeenSeed.lastSeq = maxSeq2; }
      else if (maxSeq2 && maxSeq2 !== (agentSeenSeed.lastSeq || 0)) {
        for (const ev of (t.activity?.events || [])) {
          const id = ev.request_id ? String(ev.request_id) : null;
          if (!id || (ev.seq || 0) <= (agentSeenSeed.lastSeq || 0)) continue;
          if (ev.event === 'admitted') agentInflight.set(id, t.sampled_at || Date.now() / 1000);
          if (ev.event === 'finished') {
            agentInflight.delete(id);
            const r = (t.recent || []).find(x => String(x.id) === id);
            if (r && Date.now() / 1000 - (r.time || 0) < 600) {
              broadcast('agent', { id, at: r.time, prompt_tokens: r.prompt_tokens, output_tokens: r.output_tokens, duration_s: r.duration_s, decode_ms: r.decode_ms, finish: r.finish, state: 'done' });
            }
          }
        }
        agentSeenSeed.lastSeq = maxSeq2;
      }
      // In-flight agent requests → progress broadcast (only when something runs).
      // Observed active requests only — lifecycle, NOT ownership: the engine exports
      // no origin metadata, so nothing here claims which client a request belongs to (#17).
      const runningAgents = [...activeIds];
      if (runningAgents.length) {
        broadcast('agent_progress', {
          at: Date.now() / 1000,
          running: runningAgents.map(id => ({ id: id.slice(-8), since: agentInflight.get(id) || null })),
          counter: t.rates?.output_tokens_server_counter ?? null,
        });
      } else if (pollTelemetry.lastRunning) {
        broadcast('agent_progress', { at: Date.now() / 1000, running: [], counter: t.rates?.output_tokens_server_counter ?? null });
      }
      pollTelemetry.lastRunning = runningAgents.length > 0;
    }
    // Event-level pulses: admitted / first_token / finished as they happen.
    // Unlabeled lifecycle pulses — no origin claim is possible or made (issue #17).
    let lastSeq = 0;
    for (const ev of (t.activity?.events || [])) if (ev.seq > lastSeq) lastSeq = ev.seq;
    if (lastSeq && lastSeq !== lastActivitySeq) {
      if (lastActivitySeq) {
        for (const ev of (t.activity?.events || [])) {
          if (ev.seq > lastActivitySeq && ['admitted', 'first_token', 'finished'].includes(ev.event)) {
            broadcast('agent_event', { seq: ev.seq, id: ev.request_id ? String(ev.request_id) : null, event: ev.event, outcome: ev.outcome || null });
          }
        }
      }
      lastActivitySeq = lastSeq;
    }
  } catch (e) {
    // Issue #19: categorize failures WITHOUT stack traces; successes reset above.
    const nm = e?.name || '';
    if (nm === 'TimeoutError' || nm === 'AbortError') lastError = { category: 'timeout' };
    else if (nm === 'SyntaxError') lastError = { category: 'parse' };
    else lastError = { category: 'refused' }; // connection refused / DNS / network level
    /* strata momentarily down; keep last snapshot */
  }
}
let lastActivitySeq = 0;     // seq of last processed activity event (0 = skip backlog)
const agentSeenSeed = { lastSeq: 0 }; // activity seq watermark for agent lifecycle tracking

// ---- batched live stream state --------------------------------------------
// One compact 'live' payload per poll while the engine is busy or changing:
// work counts + output-counter delta (tok/s) + newly seen lifecycle events.
// The page coalesces heartbeats into a single in-place line, so logs stay small.
let lastCounter = null;      // last seen rates.output_tokens_server_counter
let lastPollAt = Date.now();
let lastLiveSeq = null;      // null = first poll (skip backlog)
let liveBuf = [];            // batched lifecycle events not yet broadcast
let lastBusy = false;

const sseClients = new Set();
// Issue #20: in-flight upstream AbortControllers (chat proxy) so graceful shutdown
// can abort them; SSE heartbeat timers ride on res.hbTimer and die with the client.
const upstreamCtrls = new Set();
// Privacy contract: private event types reach ONLY authenticated SSE connections.
// Public: sys, live, heartbeat (+ comment frames). Everything else is private.
const PRIVATE_EVENTS = new Set(['tok', 'buffer', 'chat_start', 'chat_end', 'agent', 'agent_progress', 'agent_event']);
function broadcast(event, data) {
  const priv = PRIVATE_EVENTS.has(event);
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    if (res.writableEnded || res.destroyed) { sseClients.delete(res); continue; }
    if (priv && !res.sseAuthed) continue; // anonymous clients receive public types only
    if (res.writableLength > 1_000_000) { sseClients.delete(res); try { res.end(); } catch {} continue; }
    try { res.write(msg); } catch { sseClients.delete(res); try { res.end(); } catch {} }
  }
}

// Reentrancy guard: a slow poll must not overlap the next tick (seq watermarks).
let polling = false;
const pollTimer = setInterval(() => { // issue #20: named so shutdown can clearInterval it
  if (polling) return;
  polling = true;
  pollTelemetry().catch(() => {}).finally(() => { polling = false; });
}, 500);

// ---- chat proxy with logprob extraction + turn buffering ----
async function handleChat(req, res) {
  req.on('error', () => {});
  const chunks = [];
  let bytes = 0;
  // Accumulate Buffers so multi-byte UTF-8 split across chunks decodes intact.
  req.on('data', c => { bytes += c.length; if (bytes > 1e6) { res.writeHead(413, { 'Content-Type': 'application/json' }); try { res.end('{"error":"body too large"}'); } catch {} req.destroy(); return; } chunks.push(c); });
  req.on('end', async () => {
    let parsed;
    try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { res.writeHead(400, { 'Content-Type': 'application/json' }); return res.end('{"error":"bad json"}'); }
    // Issue #15: structural validation — clear JSON errors; coerce/clamp every field.
    if (!Array.isArray(parsed.messages) || !parsed.messages.length
        || parsed.messages.some(m => m == null || typeof m !== 'object' || Array.isArray(m))) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end('{"error":"messages must be a non-empty array of objects"}');
    }
    const messages = parsed.messages.map(m => ({ role: m.role != null ? String(m.role) : 'user', content: String(m.content ?? '') }));
    const promptText = messages.map(m => m.content).join('\n');
    const mtRaw = Math.trunc(Number(parsed.max_tokens));
    const maxTokens = Number.isFinite(mtRaw) && mtRaw >= 1 ? Math.min(mtRaw, 1024) : 256; // integer 1..1024, invalid/negative -> 256, never negative
    const tlRaw = Math.trunc(Number(parsed.top_logprobs));
    const topLogprobs = Number.isFinite(tlRaw) && tlRaw >= 1 ? Math.min(tlRaw, 20) : TOPK;  // integer 1..20
    const tempNum = Number(parsed.temperature);
    const temperature = Number.isFinite(tempNum) && tempNum >= 0 && tempNum <= 2 ? tempNum : 0.8; // finite 0..2 else 0.8
    // A new prompt starts a fresh capture; previously sealed turns stay in history.
    const turn = {
      id: ++buffer.seq,
      preview: promptText.replace(/\s+/g, ' ').trim().slice(0, 120),
      prompt: promptText.slice(0, 640),
      started: Date.now() / 1000,
      raw: [],          // strata logprob entries {token, logprob, top_logprobs}
      generated: 0,     // tokens seen — counted even past RAW_CAP (issue #9)
      truncated: false,
      finished: null, sealed: false,
      bytes: 0,
    };
    buffer.active = turn;
    broadcastBuffer();

    const ac = new AbortController();
    upstreamCtrls.add(ac); // issue #20: tracked so shutdown can abort in-flight upstreams
    let done = false;
    let idleT = null;
    // Issues #3/#6: per-request correlation replaces the global '__pending' sentinel.
    // pendingKey holds the meta until the first chunk reveals the canonical FULL id;
    // from then on the entry lives under String(j.id). Deleted on completion, failure
    // and client disconnect alike.
    const reqMeta = { at: Date.now() / 1000, preview: turn.preview };
    const pendingKey = `pending:${turn.id}`;
    inflight.set(pendingKey, reqMeta);
    let trackedId = null;
    let logprobsLess = false; // issue #5: set when we had to retry without logprobs
    let lastUsage = null;     // preserved into chat_end when the engine reports usage
    const dropInflight = () => { if (trackedId) inflight.delete(trackedId); inflight.delete(pendingKey); upstreamCtrls.delete(ac); };
    // Inactivity watchdog: no upstream chunk for 45s aborts the proxy.
    const armIdle = () => { clearTimeout(idleT); idleT = setTimeout(() => { done = true; ac.abort(); }, 45000); };
    // Detect client disconnect on the RESPONSE stream: on Node 22, req 'close'
    // fires as soon as the request body is fully read — not when the peer leaves.
    res.on('close', () => {
      if (!done && !res.writableEnded) { ac.abort(); dropInflight(); if (buffer.active === turn) { buffer.active = null; broadcastBuffer(); } }
    });

    try {
      const completionsUrl = `${STRATA}/v1/chat/completions`;
      const basePayload = { model: parsed.model || undefined, messages, max_tokens: maxTokens, temperature, stream: true };
      let up = await upFetch(completionsUrl, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...basePayload, logprobs: true, top_logprobs: topLogprobs }), signal: ac.signal,
      });
      // Issue #5: logprobs-optional engines. Nothing has been sent to the client yet,
      // so ANY non-ok pre-output allows ONE safe retry without the logprob fields.
      if (!up.ok) {
        let why = '';
        try { why = String(await up.text()).replace(/\s+/g, ' ').slice(0, 160); } catch {}
        logprobsLess = true;
        caps.logprobs = false; // surfaces via latestSys.capabilities so the UI can say so
        console.warn(`[bridge] upstream rejected logprobs (HTTP ${up.status})${why ? ': ' + why : ''} — retrying once without logprobs`);
        up = await upFetch(completionsUrl, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(basePayload), signal: ac.signal,
        });
      }
      armIdle();
      if (!up.ok || !up.body) { dropInflight(); buffer.active = null; broadcastBuffer(); res.writeHead(502, { 'Content-Type': 'application/json' }); return res.end('{"error":"strata upstream"}'); }
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'Connection': 'keep-alive' });
      broadcast('chat_start', { at: Date.now() / 1000, model: basePayload.model, prompt_preview: turn.preview });

      const finish = extra => {
        if (done) return; done = true;
        clearTimeout(idleT);
        dropInflight();
        if (turn.raw.length) sealTurn(turn);
        else if (buffer.active === turn) { buffer.active = null; broadcastBuffer(); }
        // Local request log — feeds /feed + synthetic recent rows when the engine
        // (Limbo) exports no per-request history. Real numbers, bridge-measured.
        localRecent.unshift({
          id: trackedId || `local-${turn.id}`, time: turn.started,
          duration_s: +(Date.now() / 1000 - turn.started).toFixed(2),
          finish: extra?.finish || null, prompt_tokens: null, reused: null,
          output_tokens: turn.generated, prompt_ms: null, decode_ms: null,
          preview: turn.preview,
        });
        while (localRecent.length > 12) localRecent.pop();
        // Preserve finish_reason AND any j.usage the engine reported (issues #5/#3).
        broadcast('chat_end', { at: Date.now() / 1000, ...(extra || {}), ...(lastUsage ? { usage: lastUsage } : {}) });
      };

      const dec = new TextDecoder();
      let buf = '';
      for await (const chunk of up.body) {
        armIdle(); // reset inactivity watchdog per chunk
        buf += dec.decode(chunk, { stream: true });
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
          if (!line.startsWith('data:')) continue;
          const payloadStr = line.slice(5).trim();
          if (payloadStr === '[DONE]') { finish(); try { res.end(); } catch {}; ac.abort(); return; } // abort after end: release upstream body
          try {
            const j = JSON.parse(payloadStr);
            if (j.usage) lastUsage = j.usage;
            const ch = j.choices?.[0];
            if (!ch) continue;
            // Issue #3/#6: promote pendingKey -> canonical FULL id string on first chunk.
            if (j.id && !trackedId) {
              trackedId = String(j.id);
              inflight.set(trackedId, reqMeta);
              inflight.delete(pendingKey);
            }
            const d = ch.delta || {};
            const lp = ch.logprobs;
            const lpField = lp?.content?.length ? 'content' : (lp?.reasoning_content?.length ? 'reasoning_content' : null);
            // delta.content ?? delta.reasoning_content — ALWAYS usable, with or without logprobs.
            const text = d.content ?? d.reasoning_content ?? '';
            if (!text && !lpField) { if (ch.finish_reason) finish({ finish: ch.finish_reason }); continue; }
            const channel = lpField === 'reasoning_content' ? 'thinking' : 'answer';
            if (lpField) {
              // Logprobs present: keep the real entries (token + top-k logprobs), strata shape.
              const toks = lp[lpField] || [];
              for (const t of toks) {
                turn.generated++;
                if (turn.raw.length < RAW_CAP) turn.raw.push({ token: t.token, logprob: t.logprob, top_logprobs: (t.top_logprobs || []).slice(0, TOPK) });
                else turn.truncated = true; // past cap (issue #9): stop appending, keep counting
              }
              broadcast('tok', {
                at: Date.now() / 1000, channel,
                tokens: toks.map(t => ({ tok: t.token, p: Math.exp(t.logprob), top: (t.top_logprobs || []).slice(0, 8).map(x => ({ tok: x.token, p: Math.exp(x.logprob) })) })),
              });
            } else {
              // Logprobs-less mode (issue #5): text still streams fine. One compact raw
              // entry per chunk with null logprob; such turns report buildable:false
              // because a recording needs real top-k logprobs.
              turn.generated++;
              if (turn.raw.length < RAW_CAP) turn.raw.push({ token: text, logprob: null, top_logprobs: [] });
              else turn.truncated = true;
              broadcast('tok', { at: Date.now() / 1000, channel, tokens: [{ tok: text, p: null }] });
            }
          } catch { /* skip malformed chunk */ }
        }
      }
      finish();
      try { res.end(); } catch {}
    } catch (e) {
      console.error('[bridge] chat upstream fail:', e?.message);
      dropInflight();
      clearTimeout(idleT);
      if (done) { try { res.end(); } catch {} return; } // idle-timeout/client-close: benign
      if (buffer.active === turn) { buffer.active = null; broadcastBuffer(); }
      if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json' });
      try { res.end('{"error":"bridge failed"}'); } catch {} // never write after end
    }
  });
}

// Issue #11: text-ish MIME types worth gzipping (>4KB only; smaller stays raw).
const GZIP_MIME = new Set(['text/html', 'text/javascript', 'text/css', 'application/json', 'image/svg+xml']);

// ---- static files ----
async function serveStatic(req, res) {
  let urlPath;
  try { urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname); }
  catch { res.writeHead(400, { 'Content-Type': 'application/json' }); return res.end('{"error":"bad request url"}'); }
  let p = normalize(urlPath).replace(/^(\.\.[/\\])+/, '');
  if (p === '/' || p === '') p = '/index.html';
  // Never expose dotfiles (.git, .env-style) or the bridge secret file.
  if (p.split('/').some(seg => seg.startsWith('.') || seg === 'bridge.env')) { res.writeHead(404); return res.end('not found'); }
  const file = join(ROOT, p);
  if (!file.startsWith(ROOT)) { res.writeHead(403); return res.end(); }
  let st;
  try { st = await stat(file); } catch { res.writeHead(404); return res.end('not found'); }
  // Stat-based weak ETag from RAW bytes — stays correct whether or not we gzip below.
  const etag = `W/"${Math.round(st.mtimeMs)}-${st.size}"`;
  if (req.headers['if-none-match'] === etag) { res.writeHead(304); return res.end(); }
  const data = await readFile(file);
  const mime = MIME[extname(file)] || 'application/octet-stream';
  const cacheable = p === '/atlas' || p.startsWith('/atlas/') || p === '/assets' || p.startsWith('/assets/');
  const headers = {
    'Content-Type': mime,
    'ETag': etag,
    'Vary': 'Accept-Encoding',
    // atlas/** and assets/** are bundled viewer/static assets: short public cache.
    // index.html and everything else stay no-store (fresh state matters).
    'Cache-Control': cacheable ? 'public, max-age=300' : 'no-store, max-age=0',
  };
  if (!cacheable) headers['CDN-Cache-Control'] = 'no-store';
  const acceptGzip = /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''));
  if (acceptGzip && st.size > 4096 && GZIP_MIME.has(mime)) {
    const gz = gzipSync(data);
    if (gz.length < data.length) {
      headers['Content-Encoding'] = 'gzip';
      res.writeHead(200, headers);
      return res.end(gz);
    }
  }
  res.writeHead(200, headers);
  res.end(data);
}

// Issue #2: fail-closed bind. Default is loopback-only ('127.' prefix, 'localhost',
// '::1' count as loopback). Binding a NON-loopback interface without a password
// refuses to start unless ATLAS_INSECURE_EXPOSE === '1' is explicitly set — the
// documented escape hatch for a deliberate unauthenticated exposure. Live deployments
// behind portal nginx keep BRIDGE_BIND=0.0.0.0 + a real password: that combination
// passes unchanged.
const BIND_HOST = process.env.BRIDGE_BIND || '127.0.0.1';
const isLoopback = h => h === 'localhost' || h === '::1' || /^127\./.test(h);
if (!isLoopback(BIND_HOST) && !KEY && process.env.ATLAS_INSECURE_EXPOSE !== '1') {
  console.error(`[bridge] REFUSING to bind ${BIND_HOST}:${PORT} without a password.`);
  console.error('[bridge] Fix: set a bridge password (recommended), or leave BRIDGE_BIND unset for loopback-only,');
  console.error('[bridge] or set ATLAS_INSECURE_EXPOSE=1 to explicitly allow an unauthenticated non-loopback exposure.');
  process.exit(1);
}
const server = http.createServer(async (req, res) => {
  res.on('error', () => {}); // destroyed streams must never emit unhandled 'error'
  // Issue #20: refuse new requests while draining on SIGINT/SIGTERM.
  if (shuttingDown) { res.writeHead(503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Connection': 'close' }); return res.end('{"error":"shutting down"}'); }
  let url;
  try { url = new URL(req.url, `http://${req.headers.host}`); }
  catch { res.writeHead(400, { 'Content-Type': 'application/json' }); return res.end('{"error":"bad request url"}'); }
  if (url.pathname === '/events') {
    // Privacy contract: anyone may connect anonymously, but private event types are
    // delivered ONLY to connections authenticated via the ?key query param (or header) at connect time.
    res.sseAuthed = reqKeyOk(req, url);
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'Connection': 'keep-alive' });
    res.write('retry: 2000\n\n');
    // Public 'sys' frame always flows: the live snapshot, or an honest offline marker
    // when no poll has succeeded yet (dead upstream / cold start).
    if (latestSys) res.write(`event: sys\ndata: ${JSON.stringify(latestSys)}\n\n`);
    // Offline marker carries the SAME additive adapter info (issue #7): honest
    // probe state even before any poll succeeded — never a guessed identity.
    else res.write(`event: sys\ndata: ${JSON.stringify({ engine: DEMO ? 'demo' : engineMode, demo: DEMO, sampled_at: Date.now() / 1000, offline: true, adapter: { name: adapter.name, probes: { telemetry: caps.telemetry, props: caps.props, slots: caps.slots, metrics: caps.metrics } } })}\n\n`);
    // Private 'buffer' frame: suppressed for anonymous clients.
    if (res.sseAuthed) res.write(`event: buffer\ndata: ${JSON.stringify(bufferState())}\n\n`);
    sseClients.add(res);
    const keep = setInterval(() => { try { res.write(': hb\n\n'); } catch {} }, 15000);
    res.hbTimer = keep; // issue #20: tracked so shutdown ends it together with the client
    req.on('close', () => { clearInterval(keep); res.hbTimer = null; sseClients.delete(res); });
    return;
  }
  if (url.pathname === '/chat' && req.method === 'POST') {
    // Issue #16: origin gate BEFORE auth on state-changing + private-data routes.
    if (originBlocked(req)) { res.writeHead(403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); return res.end('{"error":"origin not allowed"}'); }
    if (!keyOk(req.headers['x-realtime-key'])) {
      res.writeHead(401, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end('{"error":"bridge password required"}');
    }
    return handleChat(req, res);
  }

  // Key check for the page's unlock flow — reveals nothing but ok/not-ok.
  if (url.pathname === '/auth' && req.method === 'GET') {
    const ok = keyOk(req.headers['x-realtime-key']);
    res.writeHead(ok ? 200 : 401, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ ok }));
  }

  // Exact model actually loaded/running: strata /props + the launch config args.
  if (url.pathname === '/model' && req.method === 'GET') {
    if (originBlocked(req)) { res.writeHead(403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); return res.end('{"error":"origin not allowed"}'); } // issue #16
    if (!reqKeyOk(req, url)) { res.writeHead(401, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); return res.end('{"error":"bridge password required"}'); }
    const out = {};
    let lp = null;
    try {
      const pr = await (await upFetch(`${STRATA}/props`, { signal: AbortSignal.timeout(4000) })).json();
      lp = pr;
      out.alias = pr.model_alias || null;
      out.n_ctx = pr.default_generation_settings?.n_ctx ?? null;
    } catch {}
    // Issue #24: launch config is OPTIONAL (STRATA_LAUNCH env only — no machine-specific
    // default path). When unset or unreadable, everything derives from live /props below.
    if (LAUNCH_JSON) {
    try {
      const l = JSON.parse(await readFile(LAUNCH_JSON, 'utf8'));
      const a = l.args || [];
      out.model_name = l.model_name || out.alias || null;
      out.arch = l.arch || null;
      const at = a.indexOf('--native');
      out.model_path = at >= 0 ? a[at + 1] : null;
      const base = String(out.model_path || '').split('/').pop();
      out.quant = base ? base.replace(/^trunk\d+-/, '').replace(/\.gguf$/, '') : null;
      const mx = a.indexOf('--max-context'); out.max_context = mx >= 0 ? Number(a[mx + 1]) : null;
      const kv = a.indexOf('--kv'); out.kv = kv >= 0 ? String(a[kv + 1]) : null;
      out.vision = a.includes('--vision');
    } catch {}
    }
    // The LIVE engine outranks the strata launch config: when it states its own
    // truth in /props (build_info, model_path, n_ctx, vision) use that. E.g.
    // Limbo reports vision:false even though the strata config says true.
    if (lp) {
      if (lp.build_info) out.engine = String(lp.build_info).toLowerCase();
      if (lp.model_path) {
        out.model_path = lp.model_path;
        const b = String(lp.model_path).split('/').pop().replace(/-\d{5}-of-\d{5}\.gguf$/, '').replace(/\.gguf$/, '');
        // Strip leading model-family segments so quant reads like strata's ('GSQ-RCO-IQ3_XXS'),
        // keeping whatever quant tag the file actually carries.
        const parts = b.split('-');
        while (parts.length > 1 && !/^(GSQ|IQ|TQ|MXFP|F16|BF16|Q\d)/i.test(parts[0])) parts.shift();
        out.quant = parts.join('-') || b;
      }
      if (lp.n_ctx) out.max_context = lp.n_ctx;
      if (typeof lp.vision === 'boolean') out.vision = lp.vision;
      if (out.engine === 'limbo') out.kv = null; // not exported by Limbo — don't claim int8
    }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify(out));
  }

  if (url.pathname === '/buffer') {
    if (originBlocked(req)) { res.writeHead(403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); return res.end('{"error":"origin not allowed"}'); } // issue #16 (covers GET + DELETE)
    if (!reqKeyOk(req, url)) { res.writeHead(401, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); return res.end('{"error":"bridge password required"}'); }
    if (req.method === 'DELETE') {
      buffer.turns = []; buffer.built.clear(); builtBytes = 0; broadcastBuffer();
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify(bufferState()));
    }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify(bufferState()));
  }

  if (url.pathname === '/recording' && req.method === 'GET') {
    if (originBlocked(req)) { res.writeHead(403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); return res.end('{"error":"origin not allowed"}'); } // issue #16
    if (!reqKeyOk(req, url)) { res.writeHead(401, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); return res.end('{"error":"bridge password required"}'); }
    const want = url.searchParams.get('turn') || 'last';
    const t = want === 'last' ? buffer.turns[0] : buffer.turns.find(x => String(x.id) === want);
    if (!t) { res.writeHead(404, {'Content-Type':'application/json'}); return res.end('{"error":"no such buffered turn"}'); }
    const cached = buffer.built.get(t.id);
    if (cached) { res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); return res.end(cached); }
    const trimmed = trimStrataEntries(t.raw.slice(0, MAX_STEPS), TOPK);
    if (trimmed.length < 3) { res.writeHead(422, {'Content-Type':'application/json'}); return res.end('{"error":"turn too short to build (<3 tokens with top-k)"}'); }
    try {
      const rec = buildRecording(trimmed, t.prompt);
      const json = JSON.stringify(rec);
      buffer.built.set(t.id, json);
      builtBytes += json.length;
      // Issue #9: evict oldest cached recordings once cumulative JSON bytes pass 48MB
      // (replaces the bare count cap of 2).
      while (builtBytes > BUILT_BYTES_CAP) { const k = buffer.built.keys().next().value; if (k === t.id) break; builtBytes -= buffer.built.get(k)?.length || 0; buffer.built.delete(k); }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(json);
    } catch (e) {
      console.error('[bridge] recording build fail:', e?.message);
      res.writeHead(500, {'Content-Type':'application/json'});
      return res.end('{"error":"build failed"}');
    }
  }

  // Synthetic LIVE skeleton for THIS agent conversation: real lifecycle numbers from
  // engine telemetry (strata, or patched Limbo's /v1/telemetry), no content — engines
  // export none for non-proxy requests. The page drives a labeled synthetic ticker.
  if (url.pathname === '/agent-live' && req.method === 'GET') {
    try {
      const r = await upFetch(`${STRATA}/v1/telemetry`, { signal: AbortSignal.timeout(4000) });
      if (!r.ok) {
        // This engine exports no per-request history: say so honestly
        // instead of throwing, and let the page show the explanation.
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify({
          engine: engineMode,
          note: `${engineMode} does not export per-request lifecycle for non-proxy traffic — only aggregate counters (/metrics). Aggregate totals are shown on the main panels instead.`,
        }));
      }
      const t = await r.json();
      // Issue #17: the engine exports NO request-origin metadata, so recent rows are
      // shown UNATTRIBUTED. Only ids this bridge itself proxied can be matched
      // honestly (in-flight correlation); everything else is 'external'. No synthetic
      // "THIS CONVERSATION" skeleton — that claimed ownership we cannot verify.
      const rows = (t.recent || []).slice(0, 6).map(x => ({
        id: normId(x.id), time: x.time, duration_s: x.duration_s, finish: x.finish,
        prompt_tokens: x.prompt_tokens, reused: x.reused, output_tokens: x.output_tokens,
        prompt_ms: x.prompt_ms, decode_ms: x.decode_ms,
        src: inflight.has(normId(x.id)) ? 'atlas' : 'external',
      }));
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({
        engine: engineMode,
        rows,
        note: `${engineMode} does not export request-origin metadata — requests cannot be attributed to a specific client; shown unattributed.`,
      }));
    } catch (e) {
      console.error('[bridge] agent-live fail:', e?.message);
      res.writeHead(502, {'Content-Type':'application/json'});
      return res.end('{"error":"telemetry unavailable"}');
    }
  }

  if (url.pathname === '/feed') {
    if (originBlocked(req)) { res.writeHead(403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); return res.end('{"error":"origin not allowed"}'); } // issue #16
    if (!reqKeyOk(req, url)) { res.writeHead(401, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); return res.end('{"error":"bridge password required"}'); }
    try {
      const r = await upFetch(`${STRATA}/v1/telemetry`, { signal: AbortSignal.timeout(4000) });
      if (r.ok) {
        const t = await r.json();
        if ((t.recent || []).length) {
          const rows = (t.recent || []).slice(0, 12).map(r2 => {
        const id = normId(r2.id);
        const meta = inflight.get(id);
        // Honest attribution (issue #17): correlated -> 'atlas', otherwise 'external'.
        const src = meta ? 'atlas' : 'external';
        // Preview survives completion via the bridge's own proxied-request log
        // (in-flight correlation alone would drop it the moment a turn seals).
        const preview = meta?.preview ?? localRecent.find(r3 => r3.id === id)?.preview;
        return { id, time: r2.time, duration_s: r2.duration_s, finish: r2.finish, prompt_tokens: r2.prompt_tokens, reused: r2.reused, output_tokens: r2.output_tokens, prompt_ms: r2.prompt_ms, decode_ms: r2.decode_ms, src: meta || preview ? 'atlas' : src, preview };
      });
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          return res.end(JSON.stringify({ rows, engine: engineMode }));
        }
      }
    } catch (e) { /* fall through to the bridge's own log */ }
    // No per-request export (unpatched engines): serve the bridge's own log of
    // proxied generations (real token counts/timings, labeled atlas).
    // These rows are bridge-proxied generations by construction — labeled 'atlas'
    // honestly (issue #17); no correlation lookup is possible after completion.
    const rows = localRecent.slice(0, 12).map(r2 => ({ ...r2, src: 'atlas' }));
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ rows, engine: engineMode }));
  }
  // Issue #19: liveness vs readiness. /health says NOTHING about the upstream.
  if (url.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ ok: true, uptime_s: +process.uptime().toFixed(1), engine: DEMO ? 'demo' : engineMode, demo: DEMO, version: VERSION }));
  }
  // Readiness: upstream reachability, adapter, last poll state, capability matrix.
  if (url.pathname === '/status') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({
      alive: true,
      demo: DEMO,
      upstream_reachable: lastPollOk,
      adapter: engineMode,
      last_poll_ok: lastPollOk,
      last_poll_age_s: lastPollAtTs ? +((Date.now() - lastPollAtTs) / 1000).toFixed(1) : null,
      last_error: lastError,
      capabilities: {
        telemetry: caps.telemetry,
        lifecycle: caps.lifecycle,
        props: caps.props,
        slots: caps.slots,
        metrics: caps.metrics,
        gpu: devicesProbe.backend !== 'none',
        ram: ramProbe.supported && ramCache.info != null,
      },
    }));
  }
  serveStatic(req, res).catch(() => { try { res.writeHead(500); res.end(); } catch {} });
});

// Issue #20: explicit request/time budgets (Node defaults were fine — made explicit).
server.requestTimeout = 60000;
server.headersTimeout = 15000;

// Issue #20: graceful shutdown. SIGINT/SIGTERM -> drain: stop the telemetry poller,
// end every tracked SSE response, abort in-flight upstream controllers, close the
// listener, then exit 0. A bounded 5s forced-exit safety net caps the drain.
let shuttingDown = false;
let shutdownClean = false;
function shutdown(sig) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[bridge] ${sig} received — draining`);
  clearInterval(pollTimer);
  if (demoTimer) clearInterval(demoTimer);
  if (demoServer) { try { demoServer.close(); } catch {} }
  for (const res of sseClients) {
    clearInterval(res.hbTimer);
    try { res.end(); } catch {}
  }
  sseClients.clear();
  for (const c of upstreamCtrls) { try { c.abort(); } catch {} }
  upstreamCtrls.clear();
  server.close(() => { shutdownClean = true; process.exit(0); });
  try { server.closeIdleConnections(); } catch {} // drop idle keep-alive sockets so close() completes promptly
  setTimeout(() => process.exit(shutdownClean ? 0 : 1), 5000); // bounded forced exit
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

// Listen failures (port in use, bad bind address) must be fatal and
// actionable: without this handler the process-level uncaughtException guard
// would log the error and leave a zombie bridge that looks alive but serves
// nothing — the worst possible first-run experience.
server.on('error', e => {
  if (e?.code === 'EADDRINUSE') {
    console.error(`[bridge] Port ${PORT} on ${BIND_HOST} is already in use — another bridge (or service) is listening there.`);
    console.error('[bridge] Fix: stop the other process, or start with a different BRIDGE_PORT, e.g. BRIDGE_PORT=4191 node bridge.mjs');
  } else {
    console.error(`[bridge] Could not listen on ${BIND_HOST}:${PORT}: ${e?.code || e?.message || e}`);
    console.error('[bridge] Fix: check BRIDGE_BIND is an address this machine owns and BRIDGE_PORT is free.');
  }
  process.exit(1);
});
// Periodic synthetic generation (issue #35): drives the demo through the
// bridge's own /chat capture path, so tokens, feed rows and lifecycle move
// exactly like a real proxied turn — with prompts that say DEMO out loud.
const DEMO_PROMPTS = [
  'DEMO synthetic prompt: watch these tokens stream in',
  'DEMO synthetic prompt: no real engine is running',
  'DEMO synthetic prompt: point STRATA_URL at your engine for real data',
];
let demoBusy = false;
let demoTick = 0;
async function demoGenerate() {
  if (demoBusy || shuttingDown) return;
  demoBusy = true;
  try {
    const host = (BIND_HOST === '0.0.0.0' || BIND_HOST === '::') ? '127.0.0.1' : BIND_HOST;
    const urlHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
    const headers = { 'Content-Type': 'application/json' };
    if (KEY) headers['x-realtime-key'] = KEY; // operator's own key, server-side only; never logged
    const r = await fetch(`http://${urlHost}:${PORT}/chat`, {
      method: 'POST', headers,
      body: JSON.stringify({ messages: [{ role: 'user', content: DEMO_PROMPTS[demoTick++ % DEMO_PROMPTS.length] }], max_tokens: 64 }),
      signal: AbortSignal.timeout(15000),
    });
    await r.text(); // drain the capture response so the turn seals cleanly
  } catch { /* demo generation is best-effort; the next tick retries */ }
  demoBusy = false;
}
server.listen(PORT, BIND_HOST, () => {
  // Effective config summary (issue #36): bind, port, upstream ORIGIN only —
  // never keys, never a full URL that could carry credentials or paths.
  let upstreamOrigin = STRATA;
  try { upstreamOrigin = new URL(STRATA).origin; } catch {}
  if (DEMO) {
    console.log(`[bridge] DEMO MODE — synthetic data only, no real engine connected.`);
    console.log(`realtime bridge (DEMO) on http://${BIND_HOST}:${PORT} (upstream: built-in demo engine)`);
    console.log('[bridge] Open the page and watch it move; restart without --demo/DEMO=1 for your real engine.');
    setTimeout(demoGenerate, 1000);
    demoTimer = setInterval(demoGenerate, 7000);
  } else {
    console.log(`realtime bridge on http://${BIND_HOST}:${PORT} (upstream ${upstreamOrigin})`);
  }
});