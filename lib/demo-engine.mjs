// lib/demo-engine.mjs — zero-dependency synthetic OpenAI-compatible engine.
//
// Two callers share this one implementation so demo and tests can never drift:
//   - bridge.mjs demo mode (issue #35): label 'demo', model 'demo-model'.
//     Booted in-process on an ephemeral loopback port; every payload it emits
//     is synthetic and labelled as such by the bridge/UI.
//   - tests/mock-engine.mjs (e2e): label 'mock', model 'mock-model'.
//
// Surface: POST /v1/chat/completions (streaming SSE + top-k logprobs),
// GET /v1/telemetry, GET /props, GET /slots, GET /metrics.
// Optional apiKey makes /v1/* require a matching 'Authorization: Bearer <k>'.
import http from 'node:http';

const sleep = ms => new Promise(r => setTimeout(r, ms));

export function createDemoEngine({ label = 'demo', model = 'demo-model', apiKey = '' } = {}) {
  let seq = 0;               // monotonic telemetry sequence (never reused)
  let eventSeq = 0;          // monotonic lifecycle-event sequence
  const recent = [];         // finished rows, newest first, capped at 50
  const events = [];         // lifecycle events, oldest first, capped at 50
  const active = new Map();  // id -> started-at epoch seconds
  let outCounter = 0;        // cumulative generated tokens
  let promptCounter = 0;     // cumulative prompt tokens

  function pushEvent(event, requestId, outcome) {
    eventSeq += 1;
    events.push({ seq: eventSeq, event, request_id: requestId, ...(outcome ? { outcome } : {}) });
    while (events.length > 50) events.shift();
  }

  function recordRow(id, promptTokens, outTokens, durationS) {
    seq += 1;
    recent.unshift({
      id, seq,
      time: Date.now() / 1000,
      duration_s: +durationS.toFixed(2),
      finish: 'finished',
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
      engine: label,
      sampled_at: Date.now() / 1000,
      first_seq: seq === 0 ? 1 : Math.max(1, seq - recent.length + 1),
      last_seq: seq,
      activity: { events: [...events] },
      recent,
      work: {
        active: active.size, queued: 0, slots_effective: 1,
        slots: [...active.keys()].map(id => ({ id })),
      },
      rates: {
        answer_tok_s: null,
        answer_window_s: null,
        prefill_tok_s: null,
        output_tokens_server_counter: outCounter,
      },
      devices: [],                   // synthetic engine: no GPU export (honest)
      ram: null,
      totals: { output_tokens: outCounter, prompt_tokens: promptCounter },
      model: { id: model, loaded: true, context: 4096, vision: false },
    };
  }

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

  // Break text into small display chunks (~3 chars), capped so demos/tests stay fast.
  function chunkText(text) {
    const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
    const src = flat || `${label} reply`;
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
    const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
    const promptText = messages.map(m => (m && typeof m.content === 'string') ? m.content : '').join('\n');
    const toks = chunkText(promptText);
    const id = `chatcmpl-${label}-${Date.now().toString(36)}-${seq.toString(36)}`;
    const created = Math.floor(Date.now() / 1000);
    const started = Date.now();
    active.set(id, started / 1000);
    pushEvent('queued', id);
    pushEvent('admitted', id);

    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'Connection': 'keep-alive' });
    const send = obj => res.write(`data: ${JSON.stringify(obj)}\n\n`);
    const deltaChunk = (delta, extra) => send({
      id, object: 'chat.completion.chunk', created, model,
      choices: [{ index: 0, delta, finish_reason: null, ...extra }],
    });

    // Real-looking top-k entries so the bridge's recording path is buildable
    // (needs finite logprob + non-empty top_logprobs per entry, >=3 entries).
    for (let i = 0; i < toks.length; i++) {
      if (i === 0) pushEvent('first_token', id);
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
    const promptTokens = Math.max(1, promptText.length >> 2);
    send({
      id, object: 'chat.completion.chunk', created, model,
      choices: [{ index: 0, delta: {}, finish_reason: 'stop', logprobs: null }],
      usage: { prompt_tokens: promptTokens, completion_tokens: toks.length, total_tokens: promptTokens + toks.length },
    });
    res.write('data: [DONE]\n\n');
    res.end();
    active.delete(id);
    recordRow(id, promptTokens, toks.length, (Date.now() - started) / 1000);
    pushEvent('finished', id, 'finished');
  }

  const server = http.createServer(async (req, res) => {
    res.on('error', () => {});
    let pathname;
    try { pathname = new URL(req.url, `http://${req.headers.host}`).pathname; } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' }); return res.end('{"error":"bad url"}');
    }
    if (apiKey) {
      const auth = String(req.headers.authorization || '');
      if (!auth.startsWith('Bearer ') || auth.slice(7) !== apiKey) {
        res.writeHead(401, { 'Content-Type': 'application/json' }); return res.end(`{"error":"${label} engine: bad bearer"}`);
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
          model, model_alias: model, build_info: label,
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
      return res.end(`{"error":"${label} engine: no such route"}`);
    } catch {
      try { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(`{"error":"${label} engine failure"}`); } catch {}
    }
  });
  return server;
}
