// tests/mock-engine.mjs — standalone wrapper around lib/demo-engine.mjs
// (label 'mock') for tests/e2e.sh and the CI mock-engine sanity step.
// The same synthetic engine powers `node bridge.mjs --demo` (label 'demo'),
// so the demo a visitor sees is exactly what e2e verifies.
// Usage: node tests/mock-engine.mjs [port]   (omitted/0 = ephemeral; prints MOCK_ENGINE_PORT=<p>)
// Optional: MOCK_API_KEY=<k> makes /v1/* require a matching 'Authorization: Bearer <k>'.
import { createDemoEngine } from '../lib/demo-engine.mjs';

const portArg = Number(process.argv[2] || 0);
const server = createDemoEngine({
  label: 'mock',
  model: 'mock-model',
  apiKey: process.env.MOCK_API_KEY || '',
});
server.listen(Number.isFinite(portArg) && portArg > 0 ? portArg : 0, '127.0.0.1', () => {
  console.log(`MOCK_ENGINE_PORT=${server.address().port}`);
});
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { try { server.close(); } catch {} process.exit(0); });
