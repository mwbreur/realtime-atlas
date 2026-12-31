// Integration regression for concurrent request attribution and public request IDs.
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import net from 'node:net';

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
    try { if (await fn()) return; } catch {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('timed out waiting for bridge startup');
};

const rows = [];
const upstream = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/v1/telemetry') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({
      engine: 'strata', sampled_at: Date.now() / 1000,
      model: { id: 'fixture', loaded: true }, work: { active: 0, queued: 0, slots_effective: 1, slots: [] },
      rates: { output_tokens_server_counter: 2 }, devices: [], ram: null,
      recent: [...rows], totals: {}, activity: { events: [] },
    }));
  }
  if (url.pathname === '/v1/chat/completions' && req.method === 'POST') {
    let body = '';
    for await (const chunk of req) body += chunk;
    const parsed = JSON.parse(body);
    const prompt = String(parsed.messages?.[0]?.content || '');
    const first = prompt.includes('first');
    const id = first ? 'chatcmpl-first-001' : 'chatcmpl-second-002';
    rows.unshift({ id, time: Date.now() / 1000, prompt_tokens: 10, output_tokens: 1, duration_s: 0.1, finish: 'stop' });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = () => {
      const chunk = { id, choices: [{ delta: { content: first ? 'A' : 'B' }, logprobs: { content: [
        { token: first ? 'A' : 'B', logprob: -0.1, top_logprobs: [{ token: first ? 'A' : 'B', logprob: -0.1 }] },
      ] } }] };
      res.write('data: ' + JSON.stringify(chunk) + '\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
    };
    // Deliberately reverse completion order to exercise interleaved request state.
    setTimeout(send, first ? 120 : 20);
    return;
  }
  res.writeHead(404); res.end();
});

const upstreamPort = await listen(upstream);
const bridgePort = await freePort();
const bridge = spawn(process.execPath, ['bridge.mjs'], {
  cwd: new URL('..', import.meta.url),
  env: {
    ...process.env,
    STRATA_URL: `http://127.0.0.1:${upstreamPort}`,
    BRIDGE_PORT: String(bridgePort),
    BRIDGE_BIND: '127.0.0.1',
    REALTIME_KEY: 'correlation-test-key',
    STRATA_LAUNCH: '',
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
      headers: { 'content-type': 'application/json', 'x-realtime-key': 'correlation-test-key' },
      body: JSON.stringify({ messages: [{ role: 'user', content }], max_tokens: 8 }),
    });
    assert.equal(response.status, 200);
    await response.text();
  };
  await Promise.all([send('first prompt'), send('second prompt')]);

  const feedResponse = await fetch(base + '/feed');
  assert.equal(feedResponse.status, 200);
  const feed = await feedResponse.json();
  const first = feed.rows.find(row => row.id === 'chatcmpl-first-001');
  const second = feed.rows.find(row => row.id === 'chatcmpl-second-002');
  assert.ok(first, 'first full request ID should be retained in feed');
  assert.ok(second, 'second full request ID should be retained in feed');
  assert.equal(first.src, 'atlas');
  assert.equal(second.src, 'atlas');
  assert.equal(first.preview, 'first prompt');
  assert.equal(second.preview, 'second prompt');
  console.log('request correlation OK (concurrent streams, full IDs, correct previews)');
} catch (error) {
  console.error(logs);
  throw error;
} finally {
  bridge.kill('SIGTERM');
  await new Promise(resolve => {
    if (bridge.exitCode !== null) return resolve();
    bridge.once('exit', resolve);
    setTimeout(resolve, 2000);
  });
  await new Promise(resolve => upstream.close(resolve));
}
