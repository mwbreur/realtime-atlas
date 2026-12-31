// tests/mock-engine.mjs — ZERO-DEP minimal mock of an OpenAI-compatible engine.
// Used ONLY by tests/e2e.sh (and the CI mock-engine sanity step). Never part of
// the shipped bridge. Implements just enough surface for the bridge to boot in
// "telemetry answering" mode and proxy a real streaming generation:
//   POST /v1/chat/completions  -> chunked SSE chatcmpl deltas (with top-k logprobs)
//   GET  /v1/telemetry         -> strata-shaped snapshot {engine, recent, seq window, ...}
//   GET  /props                -> {model:'mock-model', build_info:'mock', ...}
//   GET  /slots                -> []
//   GET  /metrics              -> minimal Prometheus counters
// Usage: node tests/mock-engine.mjs [port]   (omitted/0 = ephemeral; prints MOCK_ENGINE_PORT=<p>)
// Optional: MOCK_API_KEY=<k> makes /v1/* require a matching 'Authorization: Bearer <k>'.
import http from 'node:http';

const HOST = '127.0.0.1';
const portArg = Number(process.argv[2] || 0);
const MOCK_API_KEY = process.env.MOCK_API_KEY || '';
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---- telemetry state --------------------------------------------------------
let seq = 0;               // monotonic telemetry sequence (never reused)
const recent = [];         // finished rows, newest first, capped at 50
let outCounter = 0;        // cumulative generated tokens (rates.output_tokens_server_counter)
let promptCounter = 0;     // cumulative prompt tokens

function recordRow(id, promptTokens, outTokens, durationS) {
  seq += 1;
  recent.unshift({
    id,                              // public chatcmpl id the client saw
    seq,                             // monotonic; window bounds derive from this
    time: Date.now() / 1000,         // wall-clock epoch seconds
    duration_s: +durationS.toFixed(2),
    finish: 'finished',              // finished | aborted | failed
    prompt_tokens: promptTokens,
    reused: null,
    output_tokens: outTokens,
    prompt_ms: 15,
    decode_ms: outTokens * 20,
  });
  while (recent.length > 50) recent.pop();
  outCounter += outTokens;
  promptCounter += promptTokens;
}

function telemetryPayload() {
  return {
    engine: 'mock',
    sampled_at: Date.now() / 1000,   // wall-clock epoch seconds
    first_seq: seq === 0 ? 1 : Math.max(1, seq - recent.length + 1),
    last_seq: seq,
    activity: { events: [] },        // no lifecycle event export (honest: none exists)
    recent,                          // newest first
    work: { active: 0, queued: 0, slots_effective: 1, slots: [] },
    rates: {
      answer_tok_s: null,
      answer_window_s: null,
      prefill_tok_s: null,
      output_tokens_server_counter: outCounter,
    },
    devices: [],                     // mock box has no GPU export
    ram: null,
    totals: { output_tokens: outCounter, prompt_tokens: promptCounter },
    model: { id: 'mock-model', loaded: true, context: 4096, vision: false },
  };
}

// ---- chat completions (streaming SSE, echoes the prompt with fake logprobs) --
async function readBody(req, cap = 1_000_000) {
  const chunks = [];
  let bytes = 0;
  for await (const c of req) {
    bytes += c.length;
    if (bytes > cap) return null;
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString('utf8');
}

// Break text into small display chunks (~3 chars), capped so tests stay fast.
function chunkText(text) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  const src = flat || 'mock reply';
  const out = [];
  for (let i = 0; i < src.length && out.length < 24; i += 3) out.push(src.slice(i, i + 3));
  return out;
}

async function handleChat(req, res) {
  const body = await readBody(req);
  if (body == null) { res.writeHead(413, { 'Content-Type': 'application/json' }); return res.end('{"error":"body too large"}'); }
  let parsed;
  try { parsed = JSON.parse(body); } catch {
    res.writeHead(400, { 'Content-Type': 'application/json' }); return res.end('{"error":"bad json"}');
  }
  // Tolerant of any extra fields the caller sends (logprobs, top_logprobs, stream, ...).
  const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
  const promptText = messages.map(m => (m && typeof m.content === 'string') ? m.content : '').join('\n');
  const toks = chunkText(promptText);
  const id = `chatcmpl-mock-${Date.now().toString(36)}-${seq.toString(36)}`;
  const created = Math.floor(Date.now() / 1000);
  const started = Date.now();

  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'Connection': 'keep-alive' });
  const send = obj => res.write(`data: ${JSON.stringify(obj)}\n\n`);
  const deltaChunk = (delta, extra) => send({
    id, object: 'chat.completion.chunk', created, model: 'mock-model',
    choices: [{ index: 0, delta, finish_reason: null, ...extra }],
  });

  // Emitting real-looking top-k entries so the bridge's recording path is buildable
  // (needs finite logprob + non-empty top_logprobs per entry, >=3 entries).
  for (let i = 0; i < toks.length; i++) {
    const tok = toks[i];
    const lp = -0.1 - i * 0.01; // finite, deterministic, decreasing
    deltaChunk({ content: tok }, {
      logprobs: { content: [{
        token: tok,
        logprob: lp,
        top_logprobs: [
          { token: tok, logprob: lp },
          { token: '▁the', logprob: lp - 1.6 },
          { token: '###', logprob: lp - 2.4 },
        ],
      }] },
    });
    await sleep(20); // realistic trickle; keeps flush delays honest
  }
  // Finish chunk carries finish_reason + usage (bridge preserves both into chat_end).
  send({
    id, object: 'chat.completion.chunk', created, model: 'mock-model',
    choices: [{ index: 0, delta: {}, finish_reason: 'stop', logprobs: null }],
    usage: { prompt_tokens: Math.max(1, promptText.length >> 2), completion_tokens: toks.length, total_tokens: Math.max(1, promptText.length >> 2) + toks.length },
  });
  res.write('data: [DONE]\n\n');
  res.end();
  recordRow(id, Math.max(1, promptText.length >> 2), toks.length, (Date.now() - started) / 1000);
}

// ---- routing ------------------------------------------------------------------
const server = http.createServer(async (req, res) => {
  res.on('error', () => {});
  let pathname;
  try { pathname = new URL(req.url, `http://${req.headers.host}`).pathname; } catch {
    res.writeHead(400, { 'Content-Type': 'application/json' }); return res.end('{"error":"bad url"}');
  }
  if (MOCK_API_KEY) {
    const auth = String(req.headers.authorization || '');
    if (!auth.startsWith('Bearer ') || auth.slice(7) !== MOCK_API_KEY) {
      res.writeHead(401, { 'Content-Type': 'application/json' }); return res.end('{"error":"mock engine: bad bearer"}');
    }
  }
  try {
    if (pathname === '/v1/chat/completions' && req.method === 'POST') return await handleChat(req, res);
    if (pathname === '/v1/telemetry' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify(telemetryPayload()));
    }
    if (pathname === '/props' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({
        model: 'mock-model', model_alias: 'mock-model', build_info: 'mock',
        n_ctx: 4096, vision: false, total_slots: 1, is_sleeping: false,
        default_generation_settings: { n_ctx: 4096 },
      }));
    }
    if (pathname === '/slots' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end('[]');
    }
    if (pathname === '/metrics' && req.method === 'GET') {
      const txt = [
        '# HELP prompt_tokens_total Prompt tokens processed.',
        '# TYPE prompt_tokens_total counter',
        `prompt_tokens_total ${promptCounter}`,
        '# HELP tokens_predicted_total Tokens generated.',
        '# TYPE tokens_predicted_total counter',
        `tokens_predicted_total ${outCounter}`,
        '# TYPE requests_deferred gauge',
        'requests_deferred 0',
        '# TYPE predicted_tokens_seconds gauge',
        'predicted_tokens_seconds 12.5',
        '# TYPE prompt_tokens_seconds gauge',
        'prompt_tokens_seconds 3.2',
        '',
      ].join('\n');
      res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4', 'Cache-Control': 'no-store' });
      return res.end(txt);
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    return res.end('{"error":"mock engine: no such route"}');
  } catch (e) {
    try { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end('{"error":"mock engine failure"}'); } catch {}
  }
});

server.listen(Number.isFinite(portArg) && portArg > 0 ? portArg : 0, HOST, () => {
  console.log(`MOCK_ENGINE_PORT=${server.address().port}`);
});
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { try { server.close(); } catch {} process.exit(0); });