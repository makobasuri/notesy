/**
 * API contract tests. Run against the COMPILED output (dist/test/*.test.js)
 * via `npm test`. The app is exercised through app.request() — no network
 * listener needed.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../src/server/app.js';
import { openDb, type Db } from '../src/server/db.js';

let db: Db;
let app: ReturnType<typeof buildApp>;

before(() => {
  db = openDb(':memory:');
  app = buildApp({ db });
});

after(() => db.close());

async function body(res: Response): Promise<unknown> {
  return res.status === 204 ? null : await res.json();
}

test('health endpoint responds', async () => {
  const res = await app.request('/api/health');
  assert.equal(res.status, 200);
  assert.deepEqual(await body(res), { ok: true, name: 'notesy', version: '0.1.0' });
});

test('creates a checklist and lists it with counts', async () => {
  const created = await app.request('/api/docs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'checklist', title: 'Shopping' }),
  });
  assert.equal(created.status, 201);
  const doc = (await body(created)) as { id: string; kind: string; title: string };
  assert.equal(doc.kind, 'checklist');
  assert.equal(doc.title, 'Shopping');

  await app.request(`/api/docs/${doc.id}/items`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'Milk' }),
  });

  const list = await app.request('/api/docs');
  assert.equal(list.status, 200);
  const docs = (await body(list)) as Array<{ id: string; itemCount: number; doneCount: number }>;
  const entry = docs.find((d) => d.id === doc.id);
  assert.ok(entry);
  assert.equal(entry.itemCount, 1);
  assert.equal(entry.doneCount, 0);
});

test('rejects invalid kind', async () => {
  const res = await app.request('/api/docs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'bogus' }),
  });
  assert.equal(res.status, 400);
});

test('full item lifecycle: add, toggle, delete', async () => {
  const docRes = await app.request('/api/docs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'checklist', title: 'List' }),
  });
  const doc = (await body(docRes)) as { id: string };

  const itemRes = await app.request(`/api/docs/${doc.id}/items`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'Bread' }),
  });
  assert.equal(itemRes.status, 201);
  const item = (await body(itemRes)) as { id: string; done: boolean };
  assert.equal(item.done, false);

  const toggle = await app.request(`/api/items/${item.id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ done: true }),
  });
  assert.equal(toggle.status, 200);
  assert.equal(((await body(toggle)) as { done: boolean }).done, true);

  const del = await app.request(`/api/items/${item.id}`, { method: 'DELETE' });
  assert.equal(del.status, 204);

  const after = await app.request(`/api/docs/${doc.id}/items`);
  assert.deepEqual(await body(after), []);
});

test('note content round-trips', async () => {
  const docRes = await app.request('/api/docs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'note', title: 'Ideas', content: 'first' }),
  });
  const doc = (await body(docRes)) as { id: string };

  const patch = await app.request(`/api/docs/${doc.id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: 'updated text' }),
  });
  assert.equal(((await body(patch)) as { content: string }).content, 'updated text');
});

test('404s for missing docs and items', async () => {
  assert.equal((await app.request('/api/docs/nope')).status, 404);
  assert.equal((await app.request('/api/docs/nope/items')).status, 404);
  assert.equal((await app.request('/api/items/nope', { method: 'DELETE' })).status, 404);
  assert.equal(
    (
      await app.request('/api/docs/nope/items', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'x' }),
      })
    ).status,
    404,
  );
});

test('deleting a doc cascades to its items', async () => {
  const docRes = await app.request('/api/docs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'checklist', title: 'Temp' }),
  });
  const doc = (await body(docRes)) as { id: string };
  await app.request(`/api/docs/${doc.id}/items`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'orphan me' }),
  });

  assert.equal((await app.request(`/api/docs/${doc.id}`, { method: 'DELETE' })).status, 204);

  // items table must be empty for the deleted doc (FK cascade)
  const count = db.raw
    .prepare('SELECT COUNT(*) AS n FROM items WHERE doc_id = ?')
    .get(doc.id) as unknown as { n: number };
  assert.equal(Number(count.n), 0);
});