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
const inflight = new Map(); // request id → { at, preview }
const agentInflight = new Map(); // agent request id → admitted time (for elapsed tracking)
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildRecording, trimStrataEntries, fnv, VOCAB } from './lib/recording.mjs';

const ROOT = fileURLToPath(new URL('.', import.meta.url));
const STRATA = process.env.STRATA_URL || 'http://127.0.0.1:8080';
// Process-level guards: never die on stray rejections/exceptions.
process.on('unhandledRejection', e => console.error('[bridge] unhandled rejection:', e?.message || e));
process.on('uncaughtException', e => console.error('[bridge] uncaught exception:', e?.message || e));

const pn = Number(process.env.BRIDGE_PORT || 4190);
const PORT = Number.isFinite(pn) && pn > 0 && pn < 65536 ? pn : 4190;

// Password gate for POST /chat — the page is public through portal nginx, so
// generations require the bridge password (REALTIME_KEY in bridge.env).
// Empty key = no gate (local dev only). Read-only endpoints stay open.
const KEY = process.env.REALTIME_KEY || '';
// Timing-safe key compare (both gate sites share this helper).
function keyOk(hdr) {
  if (!KEY) return true;
  const a = Buffer.from(String(hdr || '')), b = Buffer.from(KEY);
  return a.length === b.length && timingSafeEqual(a, b);
}
const LAUNCH_JSON = process.env.STRATA_LAUNCH || '/home/michiel/.local/state/strata/launch/gsq-rco-iq3_xxs-100k.json';

// ---- engine adapter --------------------------------------------------------
// Strata exports rich /v1/telemetry. Unpatched Limbo returns 404 there and only
// exposes /props, /slots and Prometheus /metrics — then the snapshot below is
// synthesized from those real endpoints. The patched limbo_serve_gpu DOES export
// /v1/telemetry (queued/admitted/first_token/finished moments + recent rows with
// real token counts), so the 200-path serves it directly; engine stays 'limbo'
// per its own label, and devices/ram are measured locally when omitted.
// plus a local log of every /chat generation this bridge proxies (so /feed and
// the recent-rows stay populated with genuine data instead of going stale).
let engineMode = 'strata';
const localRecent = []; // { id, time, duration_s, finish, prompt_tokens, output_tokens, preview }
const gpuCache = { at: 0, devices: [] };
const ramCache = { at: 0, info: null };

async function gpuDevices() {
  const now = Date.now();
  if (now - gpuCache.at < 2000) return gpuCache.devices;
  gpuCache.at = now;
  try {
    const { execFile } = await import('node:child_process');
    const stdout = await new Promise((res2, rej) => execFile(
      'nvidia-smi',
      ['--query-gpu=index,name,memory.used,memory.total,utilization.gpu,temperature.gpu,power.draw,power.limit', '--format=csv,noheader,nounits'],
      (e, out) => e ? rej(e) : res2(out)));
    gpuCache.devices = stdout.trim().split('\n').map(line => {
      const f = line.split(',').map(s => s.trim());
      const num = (x) => { const n = Number(x); return Number.isFinite(n) ? n : null; };
      return { index: Number(f[0]), name: f[1], mem_used: Math.round((num(f[2]) || 0) * 1048576), mem_total: Math.round((num(f[3]) || 0) * 1048576), util: num(f[4]), temp: num(f[5]), power: num(f[6]), power_limit: num(f[7]) };
    });
  } catch { /* keep last known */ }
  return gpuCache.devices;
}

async function ramInfo() {
  const now = Date.now();
  if (now - ramCache.at < 2000 && ramCache.info) return ramCache.info;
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

async function limboSnapshot() {
  const [propsR, slotsR, metR] = await Promise.all([
    fetch(`${STRATA}/props`, { signal: AbortSignal.timeout(3000) }),
    fetch(`${STRATA}/slots`, { signal: AbortSignal.timeout(3000) }),
    fetch(`${STRATA}/metrics`, { signal: AbortSignal.timeout(3000) }),
  ]);
  const props = await propsR.json();
  const slotsRaw = await slotsR.json();
  const m = parseProm(await metR.text());
  const slotArr = Array.isArray(slotsRaw) ? slotsRaw : [];
  const devices = await gpuDevices();
  return {
    engine: 'limbo',
    sampled_at: Date.now() / 1000,
    model: { id: props.model_alias || null, loaded: !props.is_sleeping, context: props.n_ctx ?? null, vision: !!props.vision },
    work: { active: slotArr.filter(s => s.is_processing).length, queued: m.requests_deferred ?? 0, slots_effective: props.total_slots ?? slotArr.length },
    rates: {
      answer_tok_s: m.predicted_tokens_seconds ?? null,
      answer_window_s: null,
      prefill_tok_s: m.prompt_tokens_seconds ?? null,
      output_tokens_server_counter: m.tokens_predicted_total ?? 0,
    },
    devices,
    ram: await ramInfo(),
    recent: localRecent.slice(0, 8).map(r => ({ ...r })),
    totals: { output_tokens: m.tokens_predicted_total ?? 0, prompt_tokens: m.prompt_tokens_total ?? 0 },
    activity: { events: [] }, // Limbo has no per-request event export
  };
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
const BUILT_CAP = 2;    // cached built recordings (each ~17 MB)
const buffer = { seq: 0, active: null, turns: [], built: new Map() };

function bufferState() {
  return {
    capturing: !!buffer.active,
    active: buffer.active ? { id: buffer.active.id, preview: buffer.active.preview, tokens: buffer.active.raw.length, started: buffer.active.started } : null,
    turns: buffer.turns.map(t => ({
      id: t.id, preview: t.preview, prompt: t.prompt, started: t.started, finished: t.finished,
      steps: Math.min(t.raw.length, MAX_STEPS), captured: t.raw.length,
      buildable: trimStrataEntries(t.raw.slice(0, MAX_STEPS), TOPK).length >= 3,
    })),
  };
}
function broadcastBuffer() { broadcast('buffer', bufferState()); }

function sealTurn(t) {
  if (t.sealed) return;
  t.sealed = true;
  t.finished = Date.now() / 1000;
  buffer.turns.unshift(t);
  while (buffer.turns.length > TURN_CAP) { const old = buffer.turns.pop(); buffer.built.delete(old.id); }
  if (buffer.active === t) buffer.active = null;
  broadcastBuffer();
}

// ---- telemetry poller: keep latest snapshot, broadcast to SSE clients ----
let latestSys = null;
async function pollTelemetry() {
  try {
    // TTL prune: 'admitted' entries whose 'finished' never arrived must not leak.
    const nowS = Date.now() / 1000;
    for (const [id, at] of agentInflight) if (nowS - (at || 0) > 600) agentInflight.delete(id);
    const r = await fetch(`${STRATA}/v1/telemetry`, { signal: AbortSignal.timeout(4000) });
    let t;
    if (!r.ok) {
      // No strata telemetry (Limbo): synthesize from its real endpoints.
      if (engineMode === 'strata') {
        let info = '';
        try { info = String((await (await fetch(`${STRATA}/props`, { signal: AbortSignal.timeout(3000) })).json()).build_info || ''); } catch {}
        const low = info.toLowerCase();
        engineMode = /limbo/.test(low) ? 'limbo' : /llama/.test(low) ? 'llama.cpp' : (low ? 'other:' + low : 'limbo');
        console.log(`[bridge] /v1/telemetry unavailable -> engine '${engineMode}' (build_info: ${info || 'none'})`);
      }
      t = await limboSnapshot();
    } else {
      t = await r.json();
      // A 200 does not mean strata: the patched Limbo answers too. Trust its own label.
      const ek = String(t.engine || '').toLowerCase();
      const next = /limbo/.test(ek) ? 'limbo' : /llama/.test(ek) ? 'llama.cpp' : /vllm|ollama/.test(ek) ? ek : 'strata';
      if (engineMode !== next) { engineMode = next; console.log(`[bridge] engine '${engineMode}' (telemetry label: ${t.engine || 'unset'})`); }
    }
    // keep payload small & stable for the page
    latestSys = {
      engine: t.engine || engineMode,
      sampled_at: t.sampled_at,
      model: t.model,
      work: { active: t.work?.active ?? 0, queued: t.work?.queued ?? 0, slots_effective: t.work?.slots_effective },
      rates: t.rates,
      devices: (t.devices?.length ? t.devices : await gpuDevices()).map(d => ({ index: d.index, name: d.name, mem_used: d.mem_used, mem_total: d.mem_total, util: d.util, temp: d.temp, power: d.power, power_limit: d.power_limit })),
      ram: t.ram || await ramInfo(),
      lifecycle: !!(t.activity?.events?.length || (t.recent || []).length),  // per-request history exists -> page drops the "no export" note
      recent: (t.recent || []).slice(0, 8),
      totals: t.totals,
    };
    // Label each recent request by origin using observed in-flight telemetry.
    const seen = new Set();
    for (const s of (t.work?.slots || [])) {
      const id = s.id || s.request_id;
      if (id) seen.add(String(id));
    }
    for (const ev of (t.activity?.events || [])) {
      if (ev.request_id) seen.add(String(ev.request_id));
    }
    latestSys.recent = latestSys.recent.map(r => {
      const id = String(r.id);
      const meta = inflight.get(id);
      let src;
      if (meta) src = 'atlas';                      // page's own chat proxy request
      else if ((r.prompt_tokens || 0) > 4000) src = 'agent'; // huge cached prompt = this conversation
      else src = 'other';
      return { ...r, src, preview: meta?.preview };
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
      const big = new Set((t.recent || []).filter(r => (r.prompt_tokens || 0) > 4000).map(r => String(r.id)));
      const runningAgents = [...activeIds].filter(id => big.has(id) || agentInflight.has(id));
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
    // Size/source is unknown until the request finishes, so these are unlabeled
    // pulses; the page upgrades them to "this conversation" when the id later
    // completes agent-sized (>4000 prompt tokens).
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
    const seenIds = new Set(agentSeen.keys());
    for (const r of (t.recent || []).slice(0, 12)) {
      const id = String(r.id);
      if ((r.prompt_tokens || 0) <= 4000) continue; // not this conversation
      if (seenIds.has(id)) continue;
      agentSeen.set(id, { time: r.time });
      // Only emit fresh completions — stale history must not trigger auto-replays.
      if (Date.now() / 1000 - (r.time || 0) > 120) continue;
      broadcast('agent', { id, at: Date.now() / 1000, prompt_tokens: r.prompt_tokens, output_tokens: r.output_tokens, duration_s: r.duration_s, decode_ms: r.decode_ms, finish: r.finish, state: activeIds.has(id) ? 'running' : 'done' });
    }
    if (agentSeen.size > 200) { const ks = [...agentSeen.keys()]; for (let i = 0; i < ks.length - 100; i++) agentSeen.delete(ks[i]); }
  } catch { /* strata momentarily down; keep last snapshot */ }
}
const agentSeen = new Map(); // request id → first-seen meta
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
function broadcast(event, data) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    if (res.writableEnded || res.destroyed) { sseClients.delete(res); continue; }
    if (res.writableLength > 1_000_000) { sseClients.delete(res); try { res.end(); } catch {} continue; }
    try { res.write(msg); } catch { sseClients.delete(res); try { res.end(); } catch {} }
  }
}

// Reentrancy guard: a slow poll must not overlap the next tick (seq watermarks).
let polling = false;
setInterval(() => {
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
    try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { res.writeHead(400); return res.end('{"error":"bad json"}'); }
    if (!Array.isArray(parsed.messages)) { res.writeHead(400, { 'Content-Type': 'application/json' }); return res.end('{"error":"messages must be an array"}'); }
    const promptText = parsed.messages.map(m => String(m?.content ?? '')).join('\n');
    const payload = {
      model: parsed.model || undefined,
      messages: parsed.messages,
      max_tokens: Math.min(Number(parsed.max_tokens) || 256, 1024),
      temperature: parsed.temperature ?? 0.8,
      stream: true,
      logprobs: true,
      top_logprobs: Math.min(Number(parsed.top_logprobs) || TOPK, 20),
    };
    // A new prompt starts a fresh capture; previously sealed turns stay in history.
    const turn = {
      id: ++buffer.seq,
      preview: promptText.replace(/\s+/g, ' ').trim().slice(0, 120),
      prompt: promptText.slice(0, 640),
      started: Date.now() / 1000,
      raw: [],          // strata logprob entries {token, logprob, top_logprobs}
      finished: null, sealed: false,
    };
    buffer.active = turn;
    broadcastBuffer();

    const ac = new AbortController();
    let done = false;
    let idleT = null;
    // Inactivity watchdog: no upstream chunk for 45s aborts the proxy.
    const armIdle = () => { clearTimeout(idleT); idleT = setTimeout(() => { done = true; ac.abort(); }, 45000); };
    // Detect client disconnect on the RESPONSE stream: on Node 22, req 'close'
    // fires as soon as the request body is fully read — not when the peer leaves.
    res.on('close', () => { if (!done && !res.writableEnded) { ac.abort(); if (buffer.active === turn) { buffer.active = null; broadcastBuffer(); } } });

    try {
      const up = await fetch(`${STRATA}/v1/chat/completions`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload), signal: ac.signal,
      });
      armIdle();
      if (!up.ok || !up.body) { buffer.active = null; broadcastBuffer(); res.writeHead(502); return res.end('{"error":"strata upstream"}'); }
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'Connection': 'keep-alive' });
      broadcast('chat_start', { at: Date.now() / 1000, model: payload.model, prompt_preview: turn.preview });
      inflight.set('__pending', { at: Date.now() / 1000, preview: turn.preview });

      const finish = extra => {
        if (done) return; done = true;
        clearTimeout(idleT);
        if (turn.raw.length) sealTurn(turn);
        else if (buffer.active === turn) { buffer.active = null; broadcastBuffer(); }
        // Local request log — feeds /feed + synthetic recent rows when the engine
        // (Limbo) exports no per-request history. Real numbers, bridge-measured.
        localRecent.unshift({
          id: trackedId || `local-${turn.id}`, time: turn.started,
          duration_s: +(Date.now() / 1000 - turn.started).toFixed(2),
          finish: extra?.finish || null, prompt_tokens: null, reused: null,
          output_tokens: turn.raw.length, prompt_ms: null, decode_ms: null,
          preview: turn.preview,
        });
        while (localRecent.length > 12) localRecent.pop();
        broadcast('chat_end', { at: Date.now() / 1000, ...(extra || {}) });
      };

      const dec = new TextDecoder();
      let buf = '';
      let trackedId = null;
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
            const ch = j.choices?.[0];
            if (!ch) continue;
            // Track strata's request id so telemetry can mark this row as "atlas".
            if (j.id && !trackedId) {
              trackedId = String(j.id).split('-').pop();
              const meta = inflight.get('__pending');
              if (meta) { inflight.set(trackedId, meta); inflight.delete('__pending'); }
              // prune: keep the map bounded
              if (inflight.size > 50) { for (const k of inflight.keys()) { if (k !== trackedId && Date.now() / 1000 - (inflight.get(k)?.at || 0) > 300) inflight.delete(k); } }
            }
            const d = ch.delta || {};
            const lp = ch.logprobs;
            const lpField = lp?.content?.length ? 'content' : (lp?.reasoning_content?.length ? 'reasoning_content' : null);
            const text = d.content || d.reasoning_content || '';
            if (!text && !lpField) { if (ch.finish_reason) finish({ finish: ch.finish_reason }); continue; }
            const toks = lpField ? lp[lpField] : [];
            // Buffer capture: keep the real entries (token + top-k logprobs), strata shape.
            for (const t of toks || []) turn.raw.push({ token: t.token, logprob: t.logprob, top_logprobs: (t.top_logprobs || []).slice(0, TOPK) });
            const ev = {
              at: Date.now() / 1000,
              channel: lpField === 'reasoning_content' ? 'thinking' : 'answer',
              tokens: (toks || []).map(t => ({ tok: t.token, p: Math.exp(t.logprob), top: (t.top_logprobs || []).slice(0, 8).map(x => ({ tok: x.token, p: Math.exp(x.logprob) })) })),
            };
            broadcast('tok', ev);
          } catch { /* skip malformed chunk */ }
        }
      }
      finish();
      try { res.end(); } catch {}
    } catch (e) {
      console.error('[bridge] chat upstream fail:', e?.message);
      inflight.delete('__pending');
      clearTimeout(idleT);
      if (done) { try { res.end(); } catch {} return; } // idle-timeout/client-close: benign
      if (buffer.active === turn) { buffer.active = null; broadcastBuffer(); }
      if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json' });
      try { res.end('{"error":"bridge failed"}'); } catch {} // never write after end
    }
  });
}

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
  try {
    const data = await readFile(file);
    res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store, max-age=0', 'CDN-Cache-Control': 'no-store' });
    res.end(data);
  } catch { res.writeHead(404); res.end('not found'); }
}

// Bind host: portal nginx (192.168.1.2 container) proxies /unsloth/realtime/ here, so
// this is publicly reachable. Read-only endpoints stay open; POST /chat requires REALTIME_KEY.
const BIND_HOST = process.env.BRIDGE_BIND || '0.0.0.0';
const server = http.createServer(async (req, res) => {
  res.on('error', () => {}); // destroyed streams must never emit unhandled 'error'
  let url;
  try { url = new URL(req.url, `http://${req.headers.host}`); }
  catch { res.writeHead(400, { 'Content-Type': 'application/json' }); return res.end('{"error":"bad request url"}'); }
  if (url.pathname === '/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'Connection': 'keep-alive' });
    res.write('retry: 2000\n\n');
    if (latestSys) res.write(`event: sys\ndata: ${JSON.stringify(latestSys)}\n\n`);
    res.write(`event: buffer\ndata: ${JSON.stringify(bufferState())}\n\n`);
    sseClients.add(res);
    const keep = setInterval(() => { try { res.write(': hb\n\n'); } catch {} }, 15000);
    req.on('close', () => { clearInterval(keep); sseClients.delete(res); });
    return;
  }
  if (url.pathname === '/chat' && req.method === 'POST') {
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
    const out = {};
    let lp = null;
    try {
      const pr = await (await fetch(`${STRATA}/props`, { signal: AbortSignal.timeout(4000) })).json();
      lp = pr;
      out.alias = pr.model_alias || null;
      out.n_ctx = pr.default_generation_settings?.n_ctx ?? null;
    } catch {}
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
    if (req.method === 'DELETE') {
      buffer.turns = []; buffer.built.clear(); broadcastBuffer();
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify(bufferState()));
    }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify(bufferState()));
  }

  if (url.pathname === '/recording' && req.method === 'GET') {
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
      while (buffer.built.size > BUILT_CAP) { const k = buffer.built.keys().next().value; if (k === t.id) break; buffer.built.delete(k); }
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
      const r = await fetch(`${STRATA}/v1/telemetry`, { signal: AbortSignal.timeout(4000) });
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
      const agents = (t.recent || []).filter(x => (x.prompt_tokens || 0) > 4000).slice(0, 6);
      if (!agents.length) { res.writeHead(200, {'Content-Type':'application/json','Cache-Control':'no-store'}); return res.end(JSON.stringify({ rows: [] })); }
      const a = agents[0];
      // Synthetic skeleton: real lifecycle numbers, placeholder content.
      // buildRecording handles offsets/partition/rows/tensors correctly; we only
      // need per-step text + top choices (padded to 10 by the builder).
      const total = Math.max(a.output_tokens || 1, 1);
      const count = Math.min(total, MAX_STEPS); // validator caps at 32 steps
      const fake = [];
      for (let i = 0; i < count; i++) {
        const seed = fnv(`agent|${a.id}|${i}`);
        fake.push({
          text: `token ${i + 1}/${count}`,
          top: [
            [seed % VOCAB, '·', 0.72, Math.log(0.72)],
            [(seed + 13) % VOCAB, '·', 0.14, Math.log(0.14)],
            [(seed + 29) % VOCAB, '·', 0.06, Math.log(0.06)],
          ],
        });
      }
      const speed = a.decode_ms ? `${(a.output_tokens / (a.decode_ms / 1000)).toFixed(1)} tok/s`
        : (a.duration_s ? `${(a.output_tokens / a.duration_s).toFixed(1)} tok/s` : '');
      const rec = buildRecording(fake,
        `THIS CONVERSATION · ${total} tokens generated in ${Math.round(a.duration_s || 0)}s${speed ? `, ${speed}` : ''} — REAL lifecycle numbers measured by ${engineMode} telemetry. Token content is not exported for non-proxy requests, so steps are placeholders.`);
      if (count < total) rec.prompt += ` (showing first ${count} of ${total})`;
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify(rec));
    } catch (e) {
      console.error('[bridge] agent-live fail:', e?.message);
      res.writeHead(502, {'Content-Type':'application/json'});
      return res.end('{"error":"telemetry unavailable"}');
    }
  }

  if (url.pathname === '/feed') {
    try {
      const r = await fetch(`${STRATA}/v1/telemetry`, { signal: AbortSignal.timeout(4000) });
      if (r.ok) {
        const t = await r.json();
        if ((t.recent || []).length) {
          const rows = (t.recent || []).slice(0, 12).map(r2 => {
        const id = String(r2.id);
        const meta = inflight.get(id);
        let src;
        if (meta) src = 'atlas';
        else if ((r2.prompt_tokens || 0) > 4000) src = 'agent'; // this conversation: huge cached prompt
        else src = 'other';
        return { id, time: r2.time, duration_s: r2.duration_s, finish: r2.finish, prompt_tokens: r2.prompt_tokens, reused: r2.reused, output_tokens: r2.output_tokens, prompt_ms: r2.prompt_ms, decode_ms: r2.decode_ms, src, preview: meta?.preview };
      });
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          return res.end(JSON.stringify({ rows, engine: engineMode }));
        }
      }
    } catch (e) { /* fall through to the bridge's own log */ }
    // No per-request export (unpatched engines): serve the bridge's own log of
    // proxied generations (real token counts/timings, labeled atlas).
    const rows = localRecent.slice(0, 12).map(r2 => ({
      ...r2, src: inflight.has(String(r2.id)) ? 'atlas' : 'other',
    }));
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ rows, engine: engineMode }));
  }
  if (url.pathname === '/health') { res.writeHead(200, {'Content-Type':'application/json'}); return res.end(JSON.stringify({ ok: true, engine: engineMode })); }
  serveStatic(req, res).catch(() => { try { res.writeHead(500); res.end(); } catch {} });
});

server.listen(PORT, BIND_HOST, () => console.log(`realtime bridge on http://${BIND_HOST}:${PORT} (strata ${STRATA})`));