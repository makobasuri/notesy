/**
 * API contract tests. Run against the COMPILED output (dist/test/*.test.js)
 * via `npm test`. The app is exercised through app.request() — no network
 * listener needed. Since B2 every /api route except health + login requires
 * a session cookie, so the suite logs in once in `before()` and reuses the
 * cookie. Auth-specific behaviour lives in auth.test.ts.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../src/server/app.js';
import { openDb, type Db } from '../src/server/db.js';
import * as store from '../src/server/db.js';
import { SESSION_COOKIE, hashPassword, newSalt } from '../src/server/auth.js';

const USERNAME = 'contract';
const PASSWORD = 'contract-password';

let db: Db;
let app: ReturnType<typeof buildApp>;
let sessionCookie = '';

const body = async (res: Response): Promise<unknown> =>
  res.status === 204 ? null : await res.json();

/** `name=value` part of the session Set-Cookie header. */
const sessionCookieFrom = (res: Response): string => {
  const setCookie = res.headers
    .getSetCookie()
    .find((entry) => entry.startsWith(`${SESSION_COOKIE}=`));
  assert.ok(setCookie, 'expected a session cookie');
  return setCookie.split(';')[0];
};

before(async () => {
  db = openDb(':memory:');
  app = buildApp({ db, secret: 'test-secret' });
  const salt = newSalt();
  store.createUser(db, {
    username: USERNAME,
    pwHash: hashPassword(PASSWORD, salt),
    pwSalt: salt,
  });
  const login = await app.request('/api/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: USERNAME, password: PASSWORD }),
  });
  assert.equal(login.status, 200);
  sessionCookie = sessionCookieFrom(login);
});

after(() => db.close());

test('health endpoint responds without a session', async () => {
  const res = await app.request('/api/health');
  assert.equal(res.status, 200);
  assert.deepEqual(await body(res), { ok: true, name: 'notesy', version: '0.1.0' });
});

test('creates a checklist and lists it with counts', async () => {
  const created = await app.request('/api/docs', {
    method: 'POST',
    headers: { cookie: sessionCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'checklist', title: 'Shopping' }),
  });
  assert.equal(created.status, 201);
  const doc = (await body(created)) as { id: string; kind: string; title: string; private: boolean };
  assert.equal(doc.kind, 'checklist');
  assert.equal(doc.title, 'Shopping');
  assert.equal(doc.private, false);

  await app.request(`/api/docs/${doc.id}/items`, {
    method: 'POST',
    headers: { cookie: sessionCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'Milk' }),
  });

  const list = await app.request('/api/docs', { headers: { cookie: sessionCookie } });
  assert.equal(list.status, 200);
  const docs = (await body(list)) as Array<{
    id: string;
    ownerName: string;
    itemCount: number;
    doneCount: number;
  }>;
  const entry = docs.find((d) => d.id === doc.id);
  assert.ok(entry);
  assert.equal(entry.ownerName, USERNAME);
  assert.equal(entry.itemCount, 1);
  assert.equal(entry.doneCount, 0);
});

test('rejects invalid kind', async () => {
  const res = await app.request('/api/docs', {
    method: 'POST',
    headers: { cookie: sessionCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'bogus' }),
  });
  assert.equal(res.status, 400);
});

test('full item lifecycle: add, toggle, delete', async () => {
  const docRes = await app.request('/api/docs', {
    method: 'POST',
    headers: { cookie: sessionCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'checklist', title: 'List' }),
  });
  const doc = (await body(docRes)) as { id: string };

  const itemRes = await app.request(`/api/docs/${doc.id}/items`, {
    method: 'POST',
    headers: { cookie: sessionCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'Bread' }),
  });
  assert.equal(itemRes.status, 201);
  const item = (await body(itemRes)) as { id: string; done: boolean };
  assert.equal(item.done, false);

  const toggle = await app.request(`/api/items/${item.id}`, {
    method: 'PATCH',
    headers: { cookie: sessionCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ done: true }),
  });
  assert.equal(toggle.status, 200);
  assert.equal(((await body(toggle)) as { done: boolean }).done, true);

  const del = await app.request(`/api/items/${item.id}`, {
    method: 'DELETE',
    headers: { cookie: sessionCookie },
  });
  assert.equal(del.status, 204);

  const after = await app.request(`/api/docs/${doc.id}/items`, {
    headers: { cookie: sessionCookie },
  });
  assert.deepEqual(await body(after), []);
});

test('item text edits via PATCH are trimmed; empty-after-trim is rejected (B12)', async () => {
  const docRes = await app.request('/api/docs', {
    method: 'POST',
    headers: { cookie: sessionCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'checklist', title: 'Edit list' }),
  });
  const doc = (await body(docRes)) as { id: string };
  const itemRes = await app.request(`/api/docs/${doc.id}/items`, {
    method: 'POST',
    headers: { cookie: sessionCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'Bread' }),
  });
  const item = (await body(itemRes)) as { id: string; text: string };

  const patch = await app.request(`/api/items/${item.id}`, {
    method: 'PATCH',
    headers: { cookie: sessionCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ text: '  Rye bread  ' }),
  });
  assert.equal(patch.status, 200);
  assert.equal(((await body(patch)) as { text: string }).text, 'Rye bread');

  // whitespace-only → 400, item unchanged
  const empty = await app.request(`/api/items/${item.id}`, {
    method: 'PATCH',
    headers: { cookie: sessionCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ text: '   ' }),
  });
  assert.equal(empty.status, 400);

  const after = await app.request(`/api/docs/${doc.id}/items`, {
    headers: { cookie: sessionCookie },
  });
  const items = (await body(after)) as Array<{ text: string }>;
  assert.deepEqual(items.map((entry) => entry.text), ['Rye bread']);
});

test('note content round-trips', async () => {
  const docRes = await app.request('/api/docs', {
    method: 'POST',
    headers: { cookie: sessionCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'note', title: 'Ideas', content: 'first' }),
  });
  const doc = (await body(docRes)) as { id: string };

  const patch = await app.request(`/api/docs/${doc.id}`, {
    method: 'PATCH',
    headers: { cookie: sessionCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ content: 'updated text' }),
  });
  assert.equal(((await body(patch)) as { content: string }).content, 'updated text');
});

test('404s for missing docs and items', async () => {
  const cookie = { cookie: sessionCookie };
  assert.equal((await app.request('/api/docs/nope', { headers: cookie })).status, 404);
  assert.equal((await app.request('/api/docs/nope/items', { headers: cookie })).status, 404);
  assert.equal(
    (await app.request('/api/items/nope', { method: 'DELETE', headers: cookie })).status,
    404,
  );
  assert.equal(
    (
      await app.request('/api/docs/nope/items', {
        method: 'POST',
        headers: { ...cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'x' }),
      })
    ).status,
    404,
  );
});

test('deleting a doc cascades to its items', async () => {
  const docRes = await app.request('/api/docs', {
    method: 'POST',
    headers: { cookie: sessionCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'checklist', title: 'Temp' }),
  });
  const doc = (await body(docRes)) as { id: string };
  await app.request(`/api/docs/${doc.id}/items`, {
    method: 'POST',
    headers: { cookie: sessionCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'orphan me' }),
  });

  assert.equal(
    (await app.request(`/api/docs/${doc.id}`, { method: 'DELETE', headers: { cookie: sessionCookie } }))
      .status,
    204,
  );

  // items table must be empty for the deleted doc (FK cascade)
  const count = db.raw
    .prepare('SELECT COUNT(*) AS n FROM items WHERE doc_id = ?')
    .get(doc.id) as unknown as { n: number };
  assert.equal(Number(count.n), 0);
});

test('JSON routes require application/json content type (PLAN §5.5)', async () => {
  const countDocs = (): number =>
    Number((db.raw.prepare('SELECT COUNT(*) AS n FROM docs').get() as { n: number }).n);
  const before = countDocs();

  // wrong content type, otherwise-valid JSON body → rejected, nothing created
  const wrongType = await app.request('/api/docs', {
    method: 'POST',
    headers: { cookie: sessionCookie, 'content-type': 'text/plain' },
    body: JSON.stringify({ kind: 'note', title: 'csrf attempt' }),
  });
  assert.equal(wrongType.status, 400);

  // missing content type → rejected too
  const missing = await app.request('/api/docs', {
    method: 'POST',
    headers: { cookie: sessionCookie },
    body: JSON.stringify({ kind: 'note', title: 'csrf attempt' }),
  });
  assert.equal(missing.status, 400);

  assert.equal(countDocs(), before);
});

test('JSON request bodies are capped at 64 KB (PLAN §5.6)', async () => {
  const res = await app.request('/api/docs', {
    method: 'POST',
    headers: { cookie: sessionCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'note', title: 'x'.repeat(70 * 1024) }),
  });
  assert.equal(res.status, 413);
});

test('content-type parameters are accepted (charset etc.)', async () => {
  const res = await app.request('/api/docs', {
    method: 'POST',
    headers: {
      cookie: sessionCookie,
      'content-type': 'application/json; charset=utf-8',
    },
    body: JSON.stringify({ kind: 'note', title: 'params ok' }),
  });
  assert.equal(res.status, 201);
});