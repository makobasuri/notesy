/**
 * SSE tests (B3, PLAN §7): the stream requires a session, heartbeats keep
 * idle streams alive, every mutation publishes an event, and per-subscriber
 * filtering keeps private-doc events with the owner only. Streams are read
 * through the Response body reader; heartbeat frames are SSE comments and
 * never surface as events. The heartbeat interval is injected short so the
 * heartbeat test does not have to wait 25 s.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../src/server/app.js';
import { openDb, type Db } from '../src/server/db.js';
import * as store from '../src/server/db.js';
import { SESSION_COOKIE, hashPassword, newSalt } from '../src/server/auth.js';
import type { ServerEvent } from '../src/shared/types.js';

const USER_A = 'alice';
const USER_B = 'bob';
const PASSWORD = 'sse-password';

let db: Db;
let app: ReturnType<typeof buildApp>;

const loginCookie = async (username: string): Promise<string> => {
  const res = await app.request('/api/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password: PASSWORD }),
  });
  assert.equal(res.status, 200);
  const setCookie = res.headers
    .getSetCookie()
    .find((entry) => entry.startsWith(`${SESSION_COOKIE}=`));
  assert.ok(setCookie, 'expected a session cookie');
  return setCookie.split(';')[0];
};

interface Stream {
  /** Next server event, or null when none arrives within the timeout. */
  readEvent(timeoutMs: number): Promise<ServerEvent | null>;
  /** Next raw chunk text (heartbeat checks), or null on timeout. */
  readRaw(timeoutMs: number): Promise<string | null>;
  close(): Promise<void>;
}

const openStream = async (cookie: string): Promise<Stream> => {
  const res = await app.request('/api/events', { headers: { cookie } });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);
  assert.equal(res.headers.get('x-accel-buffering'), 'no');
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  const events: ServerEvent[] = [];
  const chunks: string[] = [];
  let buffer = '';
  let ended = false;

  const pump = (async (): Promise<void> => {
    while (!ended) {
      const chunk = await reader.read();
      if (chunk.done) break;
      const text = decoder.decode(chunk.value, { stream: true });
      chunks.push(text);
      buffer += text;
      let sep: number;
      while ((sep = buffer.indexOf('\n\n')) !== -1) {
        const frame = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        const data = frame
          .split('\n')
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trim())
          .join('');
        if (data) events.push(JSON.parse(data) as ServerEvent);
      }
    }
  })().catch(() => {});

  const waitUntil = async (timeoutMs: number, done: () => boolean): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!done() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };

  return {
    readEvent: async (timeoutMs) => {
      await waitUntil(timeoutMs, () => events.length > 0 || ended);
      return events.length > 0 ? events.shift()! : null;
    },
    readRaw: async (timeoutMs) => {
      await waitUntil(timeoutMs, () => chunks.length > 0 || ended);
      return chunks.shift() ?? null;
    },
    close: async () => {
      try {
        reader.cancel();
      } catch {
        /* already closed */
      }
      await pump;
    },
  };
};

const json = async (res: Response): Promise<Record<string, string>> =>
  (await res.json()) as Record<string, string>;

before(async () => {
  db = openDb(':memory:');
  app = buildApp({ db, secret: 'test-secret', sseHeartbeatMs: 40 });
  for (const username of [USER_A, USER_B]) {
    const salt = newSalt();
    store.createUser(db, {
      username,
      pwHash: hashPassword(PASSWORD, salt),
      pwSalt: salt,
    });
  }
});

after(() => db.close());

test('the events stream requires a session', async () => {
  const res = await app.request('/api/events');
  assert.equal(res.status, 401);
});

test('heartbeat frames keep an idle stream alive', { timeout: 10_000 }, async () => {
  const stream = await openStream(await loginCookie(USER_A));
  const raw = await stream.readRaw(2_000);
  assert.ok(
    raw?.includes(': heartbeat'),
    `expected a heartbeat comment frame, got: ${JSON.stringify(raw)}`,
  );
  await stream.close();
});

test('every mutation publishes; granted docs reach all subscribers', { timeout: 15_000 }, async () => {
  const aliceCookie = await loginCookie(USER_A);
  const bobCookie = await loginCookie(USER_B);
  const alice = await openStream(aliceCookie);
  const bob = await openStream(bobCookie);
  const both = async (expected: ServerEvent): Promise<void> => {
    assert.deepEqual(await alice.readEvent(2_000), expected, 'alice');
    assert.deepEqual(await bob.readEvent(2_000), expected, 'bob');
  };

  // doc created — v0.4: private on creation, so only alice gets the event
  const created = await app.request('/api/docs', {
    method: 'POST',
    headers: { cookie: aliceCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'checklist', title: 'Shared' }),
  });
  assert.equal(created.status, 201);
  const doc = await json(created);
  await alice.readEvent(2_000);
  assert.equal(await bob.readEvent(250), null, 'ungranted doc events stay with the owner');

  // grant bob (§16.7 rule: cross-user access is granted explicitly) — the
  // grant's doc.upsert reaches both, pinning the grant-flow filtering
  const bobId = store.findUserByUsername(db, USER_B)?.id;
  assert.ok(bobId);
  const grant = await app.request(`/api/docs/${doc.id}/access`, {
    method: 'PUT',
    headers: { cookie: aliceCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ userIds: [bobId] }),
  });
  assert.equal(grant.status, 200);
  await both({ type: 'doc.upsert', docId: doc.id });

  // doc updated
  await app.request(`/api/docs/${doc.id}`, {
    method: 'PATCH',
    headers: { cookie: bobCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Shared v2' }),
  });
  await both({ type: 'doc.upsert', docId: doc.id });

  // item created
  const itemRes = await app.request(`/api/docs/${doc.id}/items`, {
    method: 'POST',
    headers: { cookie: aliceCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'Milk' }),
  });
  assert.equal(itemRes.status, 201);
  const item = await json(itemRes);
  await both({ type: 'item.upsert', docId: doc.id, itemId: item.id });

  // item updated
  await app.request(`/api/items/${item.id}`, {
    method: 'PATCH',
    headers: { cookie: bobCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ done: true }),
  });
  await both({ type: 'item.upsert', docId: doc.id, itemId: item.id });

  // item deleted
  await app.request(`/api/items/${item.id}`, {
    method: 'DELETE',
    headers: { cookie: bobCookie },
  });
  await both({ type: 'item.delete', docId: doc.id, itemId: item.id });

  // doc deleted — the pre-delete publish reaches viewers who could see it
  await app.request(`/api/docs/${doc.id}`, {
    method: 'DELETE',
    headers: { cookie: aliceCookie },
  });
  await both({ type: 'doc.delete', docId: doc.id });

  await alice.close();
  await bob.close();
});

test('ungranted doc events stay with the owner; grants and revocation re-filter (§16.2)', { timeout: 15_000 }, async () => {
  const aliceCookie = await loginCookie(USER_A);
  const bobCookie = await loginCookie(USER_B);
  const alice = await openStream(aliceCookie);
  const bob = await openStream(bobCookie);

  // v0.4: docs are private on creation (zero grants) — no `private` body field
  const created = await app.request('/api/docs', {
    method: 'POST',
    headers: { cookie: aliceCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'note', title: 'Diary' }),
  });
  assert.equal(created.status, 201);
  const doc = await json(created);
  const setAccess = (userIds: string[]) =>
    app.request(`/api/docs/${doc.id}/access`, {
      method: 'PUT',
      headers: { cookie: aliceCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ userIds }),
    });

  assert.deepEqual(await alice.readEvent(2_000), { type: 'doc.upsert', docId: doc.id });
  assert.equal(await bob.readEvent(250), null, 'bob must not see ungranted-doc events');

  // items on the ungranted doc stay owner-only too
  const itemRes = await app.request(`/api/docs/${doc.id}/items`, {
    method: 'POST',
    headers: { cookie: aliceCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'secret' }),
  });
  const item = await json(itemRes);
  assert.deepEqual(await alice.readEvent(2_000), {
    type: 'item.upsert',
    docId: doc.id,
    itemId: item.id,
  });
  assert.equal(await bob.readEvent(250), null);

  // grant bob → his stream opens for this doc (grant-flow filtering)
  const bobId = store.findUserByUsername(db, USER_B)?.id;
  assert.ok(bobId);
  assert.equal((await setAccess([bobId])).status, 200);
  await alice.readEvent(2_000); // the grant's doc.upsert
  assert.deepEqual(await bob.readEvent(2_000), { type: 'doc.upsert', docId: doc.id });

  // owner edits now reach both
  await app.request(`/api/docs/${doc.id}`, {
    method: 'PATCH',
    headers: { cookie: aliceCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ content: 'deep secret' }),
  });
  await alice.readEvent(2_000);
  assert.deepEqual(await bob.readEvent(2_000), { type: 'doc.upsert', docId: doc.id });

  // revoke → the stream closes again: alice's next edit reaches her only
  assert.equal((await setAccess([])).status, 200);
  await alice.readEvent(2_000); // the revoke's doc.upsert
  await app.request(`/api/docs/${doc.id}`, {
    method: 'PATCH',
    headers: { cookie: aliceCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ content: 'secret again' }),
  });
  await alice.readEvent(2_000);
  assert.equal(await bob.readEvent(250), null, 'a revoked user must stop receiving events');

  // deletion too — the pre-delete publish reaches viewers who can still see it
  await app.request(`/api/docs/${doc.id}`, {
    method: 'DELETE',
    headers: { cookie: aliceCookie },
  });
  assert.deepEqual(await alice.readEvent(2_000), { type: 'doc.delete', docId: doc.id });
  assert.equal(await bob.readEvent(250), null);

  await alice.close();
  await bob.close();
});