/**
 * Notesy perf probe (PLAN §14 / B7) — measures API round-trip latency so NAS
 * performance work is evidence-based, not guesswork. Dependency-free; run it
 * against any Notesy instance:
 *
 *   node scripts/perf-probe.mjs --base http://127.0.0.1:3717 \
 *     --user alice --pass secret [--n 15]
 *
 * Without --user/--pass the authenticated steps are skipped (health + static
 * only). Measures:
 *   - GET /api/health, GET /styles.css        (baseline + static path)
 *   - POST /api/login                          (one round; scrypt cost lives here)
 *   - GET /api/docs                            (doc list with count subqueries)
 *   - GET /api/docs/:id/items                  (item list)
 *   - item write cycle: POST + PATCH + DELETE  (the mutation path)
 *   - SSE echo latency: mutate, then time until the item.upsert event arrives
 *     (this is the number behind "every action feels laggy" — PLAN §14 issue 1)
 *
 * The probe creates one throwaway checklist doc and deletes it at the end.
 * Prints p50 / p95 / max per step. Exit 0 always (it is a measurement tool).
 */

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};

const BASE = arg('base', 'http://127.0.0.1:3717').replace(/\/$/, '');
const USER = arg('user', '');
const PASS = arg('pass', '');
const N = Number(arg('n', '15'));

const pct = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];

const summarize = (samples) => {
  const s = [...samples].sort((a, b) => a - b);
  return `p50 ${pct(s, 50).toFixed(0)} ms | p95 ${pct(s, 95).toFixed(0)} ms | max ${s[s.length - 1].toFixed(0)} ms (n=${s.length})`;
};

const timed = async (label, fn, samples) => {
  const t0 = performance.now();
  await fn();
  samples[label] ??= [];
  samples[label].push(performance.now() - t0);
};

const req = (path, init = {}) =>
  fetch(`${BASE}${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init.headers ?? {}) },
    redirect: 'manual',
  });

/** Minimal cookie jar — the probe is single-user, one session. */
let cookie = '';
const grabCookie = (res) => {
  const set = res.headers.getSetCookie?.() ?? [];
  const session = set.find((c) => c.startsWith('notesy_session='));
  if (session) cookie = session.split(';')[0];
};

const samples = {};

// --- 1. baseline: health + static asset ---
await timed('GET /api/health', async () => {
  const res = await req('/api/health');
  if (!res.ok) throw new Error(`health ${res.status}`);
}, samples);
for (let i = 1; i < N; i++) {
  await timed('GET /api/health', () => req('/api/health'), samples);
}
await timed('GET /styles.css', () => req('/styles.css'), samples);
for (let i = 1; i < N; i++) {
  await timed('GET /styles.css', () => req('/styles.css'), samples);
}

if (!USER || !PASS) {
  console.log(`\nProbe against ${BASE} (no credentials — authenticated steps skipped)`);
  for (const [label, s] of Object.entries(samples)) console.log(`  ${label.padEnd(28)} ${summarize(s)}`);
  process.exit(0);
}

// --- 2. login (cookie captured) ---
await timed('POST /api/login', async () => {
  const res = await req('/api/login', { method: 'POST', body: JSON.stringify({ username: USER, password: PASS }) });
  grabCookie(res);
  if (!res.ok) throw new Error(`login ${res.status} — probe needs valid creds`);
}, samples);
const auth = { headers: { cookie } };

// --- 3. throwaway checklist doc ---
let docId = '';
await timed('POST /api/docs (setup)', async () => {
  const res = await req('/api/docs', {
    method: 'POST',
    headers: auth.headers,
    body: JSON.stringify({ kind: 'checklist', title: 'perf-probe' }),
  });
  docId = (await res.json()).id;
}, samples);

// --- 4. reads ---
await timed('GET /api/docs', () => req('/api/docs', auth), samples);
for (let i = 1; i < N; i++) await timed('GET /api/docs', () => req('/api/docs', auth), samples);
await timed(`GET /api/docs/:id/items`, () => req(`/api/docs/${docId}/items`, auth), samples);
for (let i = 1; i < N; i++) {
  await timed('GET /api/docs/:id/items', () => req(`/api/docs/${docId}/items`, auth), samples);
}

// --- 5. write cycle: create + patch + delete one item ---
for (let i = 0; i < Math.ceil(N / 3); i++) {
  let itemId = '';
  await timed('POST item (create)', async () => {
    const res = await req(`/api/docs/${docId}/items`, {
      method: 'POST', headers: auth.headers, body: JSON.stringify({ text: `probe ${i}` }),
    });
    itemId = (await res.json()).id;
  }, samples);
  await timed('PATCH item (toggle)', () =>
    req(`/api/items/${itemId}`, { method: 'PATCH', headers: auth.headers, body: JSON.stringify({ done: true }) }), samples);
  await timed('DELETE item', () => req(`/api/items/${itemId}`, { method: 'DELETE', headers: auth.headers }), samples);
}

// --- 6. SSE echo latency: mutation -> event arrival (3 samples) ---
for (let i = 0; i < 3; i++) {
  await timed('SSE echo (mutate -> item.upsert)', async () => {
    const events = [];
    const controller = new AbortController();
    const readerRes = await fetch(`${BASE}/api/events`, { headers: auth.headers, signal: controller.signal });
    const reader = readerRes.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const pump = (async () => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buffer.indexOf('\n\n')) !== -1) {
          const chunk = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          const line = chunk.split('\n').find((l) => l.startsWith('data: '));
          if (line) events.push(JSON.parse(line.slice(6)));
        }
      }
    })().catch(() => {});

    const t0 = performance.now();
    const res = await req(`/api/docs/${docId}/items`, {
      method: 'POST', headers: auth.headers, body: JSON.stringify({ text: `echo ${i}` }),
    });
    const created = (await res.json()).id;
    const deadline = performance.now() + 10_000;
    while (performance.now() < deadline) {
      if (events.some((e) => e.type === 'item.upsert' && e.itemId === created)) break;
      await new Promise((r) => setTimeout(r, 5));
    }
    samples['SSE echo (mutate -> item.upsert)'] ??= [];
    samples['SSE echo (mutate -> item.upsert)'].push(performance.now() - t0);
    await req(`/api/items/${created}`, { method: 'DELETE', headers: auth.headers });
    controller.abort();
    await pump;
  }, samples);
}

// --- cleanup ---
await req(`/api/docs/${docId}`, { method: 'DELETE', headers: auth.headers });

console.log(`\nNotesy perf probe — ${BASE} (n=${N})`);
for (const [label, s] of Object.entries(samples)) console.log(`  ${label.padEnd(34)} ${summarize(s)}`);
console.log('\nRecord these in HANDOFF.md (B7) — interpret against PLAN §14 issue 1.');