// Shared qwen-atlas-v1 recording builder.
// REAL data in: generated token texts + top-k logprobs measured on strata.
// SYNTHETIC-DETERMINISTIC out: tensor internals (viewer needs 2*bytes/step;
// strata exposes none) filled with a seeded PRNG keyed on the real token text.
// Extracted from scripts/make-chat-recording.mjs so the bridge can build
// recordings of buffered turns on the fly. Zero dependencies, Node ESM.

// ---- deterministic pseudo-random -------------------------------------------
export const rng = seed => {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
export const fnv = str => {
  let h = 0x811c9dc5
  for (let i = 0; i < str.length; i++) h = Math.imul(h ^ str.charCodeAt(i), 0x01000193) >>> 0
  return h
}

// ---- fp16 packing (uint16 LE, sign bit top — matches decodeHalf) -----------
export const toHalf = x => {
  if (!Number.isFinite(x)) x = 0
  const sgn = x < 0 ? 0x8000 : 0
  const a = Math.abs(x)
  if (a === 0) return sgn
  if (a >= 65504) return sgn | 0x7bff // clamp to finite max
  if (a < 2 ** -14) {
    const m = Math.min(1023, Math.round(a * 2 ** 24)) // subnormal: m * 2^-24
    return sgn | m
  }
  const f = new Float32Array([x])
  const b = new Uint32Array(f.buffer)[0]
  const exp = ((b >>> 23) & 0xff) - 112 // fp32 bias 127 -> fp16 bias 15
  const frac = b & 0x7fffff
  if (exp > 30) return sgn | 0x7bff
  let mant = Math.round(frac / 8192) // 23-bit -> 10-bit, rounding
  if (mant === 1024) return exp + 1 > 30 ? sgn | 0x7bff : sgn | ((exp + 1) << 10) // carry
  return sgn | (exp << 10) | mant
}

// ---- model dims (repo data/config.json text_config) -------------------------
export const D = 2048
export const N = 40
export const E = 256
export const K = 8
export const VOCAB = 248320
// layer_types from repo data/config.json (verified): pattern LLLF repeating ->
// full_attention at 1-based layers 4,8,...,40 (sparse() in model.js reads this)
export const FULL = new Set([4, 8, 12, 16, 20, 24, 28, 32, 36, 40])

// trimmed: [{ id?: int|null, text: string, top: [[id|null, tokenText, p, logprob], ...<=10] }]
// prompt:  string shown in the viewer. Returns a qwen-atlas-v1 recording object.
export function buildRecording(trimmed, prompt) {
  if (!Array.isArray(trimmed) || trimmed.length < 1) throw new Error('need >=1 token step')

  // ---- per-step tensor block ------------------------------------------------
  // Authoritative per-step length from installRecording (src/model.js):
  //   4*D + N*(2D+8+1+2K+E+(K+1)*24+6) + 30*64 + 10*16*(i+1)
  // readPass assigns sparse(l) ? (index+1)*16 : 64 with sparse = FULL set;
  // the formula matches iff FULL has exactly 10 members. It does.
  const raw = []
  let expected = 0
  for (let i = 0; i < trimmed.length; i++) {
    expected += 4 * D + N * (2 * D + 8 + 1 + K * 2 + E + (K + 1) * 24 + 6) + 30 * 64 + 10 * 16 * (i + 1)
    const r = rng(fnv(`${trimmed[i].text}|${i}`))
    const noise = n => Array.from({ length: n }, () => (r() - 0.5) * 2)
    raw.push(...Array.from({ length: D }, () => r() * 2 - 1)) // embed
    for (let l = 1; l <= N; l++) {
      raw.push(...noise(D)) // attention delta
      raw.push(...noise(D)) // moe delta
      raw.push(...Array.from({ length: 4 }, () => r() * 0.5 + 0.25)) // injectA (gate)
      raw.push(...Array.from({ length: 4 }, () => r() * 0.5 + 0.25)) // injectM (gate)
      raw.push([r()]) // shared [0,1]
      const ids = new Set()
      while (ids.size < K) ids.add(Math.floor(r() * E))
      raw.push(...ids) // K distinct expert ids
      // Scores must survive fp16 round-trip with |sum-1| <= 0.003: use integer
      // composition of 2048 so every score is an exact multiple of 2^-11.
      const weights = Array.from({ length: K }, () => 1 + Math.floor(r() * 900))
      const wsum = weights.reduce((a, b) => a + b, 0)
      const ks = weights.map(w => Math.max(1, Math.round((w / wsum) * 2048)))
      let diff = 2048 - ks.reduce((a, b) => a + b, 0)
      ks[0] += diff // exact composition of 2048
      raw.push(...ks.map(k => k / 2048))
      raw.push(...Array.from({ length: E }, () => (r() - 0.5) * 4)) // router logits
      const memN = FULL.has(l) ? (i + 1) * 16 : 64
      raw.push(...Array.from({ length: memN }, () => r())) // memory [0,1]
      raw.push(...Array.from({ length: (K + 1) * 24 }, () => (r() - 0.5) * 2)) // samples
      raw.push(...Array.from({ length: 4 }, () => r() * 2 - 1)) // initial
      raw.push([(l & 1) ? 1 : 0]) // attnUpdate
      raw.push([(l % 3) ? 1 : 0]) // moeUpdate
    }
    raw.push(...noise(D)) // output
    raw.push(...noise(D)) // ple
    raw.push(...noise(D)) // winningRow
  }
  if (raw.length !== expected) throw new Error(`length ${raw.length} != ${expected}`)

  const halves = Buffer.alloc(expected * 2)
  for (let i = 0; i < expected; i++) halves.writeUInt16LE(toHalf(raw[i]), i * 2)
  // installRecording expects RAW interleaved fp16 base64 (no compression);
  // only the standalone build deflates into bin-* script tags.
  const values = halves.toString('base64')

  // ---- assemble recording ----------------------------------------------------
  let off = 0
  const recSteps = trimmed.map((s, i) => {
    const top = (s.top || []).slice(0, 10)
    while (top.length < 10) top.push([VOCAB - 1, '<pad>', 0, -20]) // validator needs exactly 10
    const step = {
      id: Number.isInteger(s.id) && s.id >= 0 && s.id < VOCAB ? s.id : fnv(String(s.text)) % VOCAB,
      text: String(s.text).slice(0, 512),
      choices: top.map(c => [
        Number.isInteger(c[0]) && c[0] >= 0 && c[0] < VOCAB ? c[0] : fnv(String(c[1])) % VOCAB,
        String(c[1]).slice(0, 512),
        Math.min(1, Math.max(0, c[2])),
        Number.isFinite(c[3]) ? c[3] : Math.log(Math.max(c[2], 1e-9)),
      ]),
      rows: Array.from({ length: 16 }, (_, j) => fnv(`${s.text}|row|${i}|${j}`) % 10001000),
      // Viewer computes prob_j(t) = exp((logit_j - logit_0)/t) / partition[t];
      // with logits = real logprobs, partition[t] = sum_j exp((lp_j - lp_0)/t)
      // makes each temperature show the true top-k softmax (sums to 1).
      partition: [0.5, 1, 1.5, 2].map(t =>
        Math.min(VOCAB, Math.max(1, top.reduce((a, c) => a + Math.exp((c[3] - top[0][3]) / t), 0))),
      ),
      offset: off,
    }
    off += 4 * D + N * (2 * D + 8 + 1 + K * 2 + E + (K + 1) * 24 + 6) + 30 * 64 + 10 * 16 * (i + 1)
    return step
  })
  return {
    format: 'qwen-atlas-v1',
    prompt: String(prompt || '').slice(0, 640),
    count: trimmed.length,
    steps: recSteps,
    values,
  }
}

// Convert raw strata logprob entries (stream or non-stream chunks) into the
// trimmed shape buildRecording wants. Keeps entries that carry top_logprobs.
export function trimStrataEntries(entries, maxTop = 10) {
  return (entries || [])
    .filter(e => (e.top_logprobs ?? []).length)
    .map(e => ({
      id: Number.isInteger(e.id) ? e.id : null,
      text: e.token ?? '',
      // Guard: non-finite logprob would yield NaN probabilities.
      top: e.top_logprobs.slice(0, maxTop).map(t => [null, t.token ?? '', Number.isFinite(t.logprob) ? Math.exp(t.logprob) : 0, t.logprob]),
    }))
}