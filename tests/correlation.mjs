// Integration regression for concurrent request attribution (issues #3/#6).
//
// The bridge correlates telemetry rows with the chats it proxied by the FULL
// upstream request id. This test interleaves three concurrent streams with
// deliberately reversed completion order and mixed public-id shapes
// (chatcmpl-… and msg_…), then asserts via /feed that each row keeps its own
// prompt preview and 'atlas' label — and that a row the bridge never proxied
// stays honestly 'external' with no preview.
//
// Successor to the test in closed PR #26: the correlation fix itself shipped
// in v1.1.0, but its regression test never landed. Run by tests/e2e.sh, so
// CI exercises it on the Node matrix without a workflow change.
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

const listen = (server, host = '127.0.0.1') => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, host, () => {
    server.removeListener('error', reject);
    resolve(server.address().port);
  });
});
const freePort = async () => {
  const server = net.createServer();
  const port = await listen(server);
  await new Promise(resolve => server.close(resolve));
  return port;
};
const waitFor = async (fn, timeoutMs = 10000) => {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try { if (await fn()) return; } catch { /* not up yet */ }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('timed out waiting for bridge startup');
};

// prompt -> upstream public id + completion delay (reversed vs start order)
const CASES = [
  { prompt: 'alpha prompt', id: 'chatcmpl-alpha-001', delayMs: 240 },
  { prompt: 'beta prompt', id: 'msg_01beta002', delayMs: 140 },
  { prompt: 'gamma prompt', id: 'chatcmpl-gamma-003', delayMs: 40 },
];
const EXTERNAL_ID = 'chatcmpl-external-999';

const rows = [{
  id: EXTERNAL_ID, time: Date.now() / 1000, prompt_tokens: 5,
  output_tokens: 1, duration_s: 0.1, finish: 'stop',
}];
const upstream = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/v1/telemetry') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({
      engine: 'strata', sampled_at: Date.now() / 1000,
      model: { id: 'fixture', loaded: true },
      work: { active: 0, queued: 0, slots_effective: 1, slots: [] },
      rates: { output_tokens_server_counter: 3 }, devices: [], ram: null,
      recent: [...rows], totals: {}, activity: { events: [] },
    }));
  }
  if (url.pathname === '/v1/chat/completions' && req.method === 'POST') {
    let body = '';
    for await (const chunk of req) body += chunk;
    const parsed = JSON.parse(body);
    const prompt = String(parsed.messages?.[0]?.content || '');
    const testCase = CASES.find(c => c.prompt === prompt);
    assert.ok(testCase, `unexpected prompt: ${prompt}`);
    rows.unshift({
      id: testCase.id, time: Date.now() / 1000, prompt_tokens: 10,
      output_tokens: 2, duration_s: 0.1, finish: 'stop',
    });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const chunk = text => 'data: ' + JSON.stringify({
      id: testCase.id,
      choices: [{ delta: { content: text }, logprobs: { content: [
        { token: text, logprob: -0.1, top_logprobs: [{ token: text, logprob: -0.1 }] },
      ] } }],
    }) + '\n\n';
    // Two chunks per stream, staggered so streams genuinely interleave.
    setTimeout(() => res.write(chunk('A')), Math.floor(testCase.delayMs / 2));
    setTimeout(() => { res.write(chunk('B')); res.write('data: [DONE]\n\n'); res.end(); }, testCase.delayMs);
    return;
  }
  res.writeHead(404); res.end();
});

const upstreamPort = await listen(upstream);
const bridgePort = await freePort();
const key = `corr-${randomUUID()}`; // runtime-generated, never a literal secret
const bridge = spawn(process.execPath, ['bridge.mjs'], {
  cwd: fileURLToPath(new URL('..', import.meta.url)),
  env: {
    ...process.env,
    DEMO: '',
    STRATA_URL: `http://127.0.0.1:${upstreamPort}`,
    BRIDGE_PORT: String(bridgePort),
    BRIDGE_BIND: '127.0.0.1',
    REALTIME_KEY: key,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let logs = '';
bridge.stdout.on('data', x => { logs += x; });
bridge.stderr.on('data', x => { logs += x; });
const base = `http://127.0.0.1:${bridgePort}`;

try {
  await waitFor(async () => (await fetch(base + '/health')).ok);
  const send = async content => {
    const response = await fetch(base + '/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-realtime-key': key },
      body: JSON.stringify({ messages: [{ role: 'user', content }], max_tokens: 8 }),
    });
    assert.equal(response.status, 200);
    await response.text();
  };
  await Promise.all(CASES.map(c => send(c.prompt)));

  const feedResponse = await fetch(base + '/feed', { headers: { 'x-realtime-key': key } });
  assert.equal(feedResponse.status, 200);
  const feed = await feedResponse.json();
  for (const testCase of CASES) {
    const row = feed.rows.find(r => r.id === testCase.id);
    assert.ok(row, `full request id ${testCase.id} should be retained in feed`);
    assert.equal(row.src, 'atlas', `${testCase.id} should be labelled atlas`);
    assert.equal(row.preview, testCase.prompt, `${testCase.id} kept another request's preview`);
  }
  const external = feed.rows.find(r => r.id === EXTERNAL_ID);
  assert.ok(external, 'external row should be present in feed');
  assert.equal(external.src, 'external');
  assert.equal(external.preview, undefined, 'external row must not inherit a preview');
  console.log('ok   request correlation (3 concurrent streams, full ids, exact previews, external unattributed)');
} catch (error) {
  console.error(logs);
  throw error;
} finally {
  bridge.kill('SIGTERM');
  await Promise.race([
    new Promise(resolve => bridge.once('exit', resolve)),
    new Promise(resolve => setTimeout(() => { bridge.kill('SIGKILL'); resolve(); }, 3000)),
  ]);
  upstream.closeAllConnections?.();
  await new Promise(resolve => upstream.close(resolve));
}
