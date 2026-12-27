/**
 * Pin contract tests (v0.4 A4, PLAN §16.12) — feature-scoped per the
 * table.test.ts precedent: self-contained in-memory db, two users, no SSE
 * expectations (pins are viewer-local; the routes publish nothing).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, type Db } from '../src/server/db.js';
import * as store from '../src/server/db.js';
import { buildApp } from '../src/server/app.js';
import { SESSION_COOKIE, hashPassword, newSalt } from '../src/server/auth.js';
import type { DocSummary } from '../src/shared/types.js';

const PASSWORD = 'pin-password';
const JSON_HEADERS = { 'content-type': 'application/json' } as const;

const body = async (res: Response): Promise<unknown> =>
  res.status === 204 ? null : await res.json();

interface PinFixture {
  db: Db;
  app: ReturnType<typeof buildApp>;
  cookie: (username: string) => Promise<string>;
  userId: (username: string) => string;
}

const pinFixture = (): PinFixture => {
  const pdb = openDb(':memory:');
  const app = buildApp({ db: pdb, secret: 'test-secret', hub: {
    publish: () => {},
    subscribe: () => () => {},
  } });
  const cookie = async (username: string): Promise<string> => {
    const salt = newSalt();
    store.createUser(pdb, {
      username,
      pwHash: hashPassword(PASSWORD, salt),
      pwSalt: salt,
    });
    const res = await app.request('/api/login', {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ username, password: PASSWORD }),
    });
    assert.equal(res.status, 200);
    const setCookie = res.headers
      .getSetCookie()
      .find((entry) => entry.startsWith(`${SESSION_COOKIE}=`));
    assert.ok(setCookie);
    return setCookie.split(';')[0];
  };
  const userId = (username: string): string => {
    const user = store.listUsers(pdb).find((u) => u.username === username);
    assert.ok(user, `user ${username} exists`);
    return user.id;
  };
  return { db: pdb, app, cookie, userId };
};

/** Creates a note doc; returns its id. v0.4 rule: docs start private. */
const createNote = async (
  fixture: PinFixture,
  cookie: string,
  title: string,
): Promise<string> => {
  const res = await fixture.app.request('/api/docs', {
    method: 'POST',
    headers: { cookie, ...JSON_HEADERS },
    body: JSON.stringify({ kind: 'note', title }),
  });
  assert.equal(res.status, 201);
  return ((await body(res)) as { id: string }).id;
};

/** Deterministic updated_at (created-in-the-same-millisecond ties would make
 *  the order assertions flaky). */
const setUpdatedAt = (fixture: PinFixture, docId: string, ts: number): void => {
  fixture.db.raw.prepare('UPDATE docs SET updated_at = ? WHERE id = ?').run(ts, docId);
};

const listDocs = async (fixture: PinFixture, cookie: string): Promise<DocSummary[]> =>
  (await body(
    await fixture.app.request('/api/docs', { headers: { cookie } }),
  )) as DocSummary[];

const pin = async (fixture: PinFixture, cookie: string, docId: string): Promise<Response> =>
  fixture.app.request(`/api/docs/${docId}/pin`, {
    method: 'POST',
    headers: { cookie },
  });

const unpin = async (fixture: PinFixture, cookie: string, docId: string): Promise<Response> =>
  fixture.app.request(`/api/docs/${docId}/pin`, {
    method: 'DELETE',
    headers: { cookie },
  });

// --- ordering ---

test('pin floats a doc to the top; within-group order is updated_at DESC (P-A11)', async () => {
  const fixture = pinFixture();
  try {
    const alice = await fixture.cookie('alice');
    const a = await createNote(fixture, alice, 'A');
    const b = await createNote(fixture, alice, 'B');
    // B newer than A → default order [B, A]
    setUpdatedAt(fixture, a, 1000);
    setUpdatedAt(fixture, b, 2000);
    const before = await listDocs(fixture, alice);
    assert.deepEqual(before.map((d) => d.id), [b, a]);
    assert.equal(before.every((d) => d.pinned === false), true);

    const res = await pin(fixture, alice, a);
    assert.equal(res.status, 204);
    const after = await listDocs(fixture, alice);
    // A jumps to first even though B was updated more recently (§16.12)
    assert.deepEqual(after.map((d) => d.id), [a, b]);
    assert.equal(after[0].pinned, true);
    assert.equal(after[1].pinned, false);

    // Pin B too: both pinned → updated_at DESC within the group (B, then A)
    assert.equal((await pin(fixture, alice, b)).status, 204);
    assert.deepEqual((await listDocs(fixture, alice)).map((d) => d.id), [b, a]);
  } finally {
    fixture.db.close();
  }
});

test('pins are per-user: bob never sees alice\'s pins (P-A10)', async () => {
  const fixture = pinFixture();
  try {
    const alice = await fixture.cookie('alice');
    const bob = await fixture.cookie('bob');
    const a = await createNote(fixture, alice, 'A');
    const b = await createNote(fixture, alice, 'B');
    setUpdatedAt(fixture, a, 1000);
    setUpdatedAt(fixture, b, 2000);
    // Share both docs with bob so both lists contain them
    for (const id of [a, b]) {
      const res = await fixture.app.request(`/api/docs/${id}/access`, {
        method: 'PUT',
        headers: { cookie: alice, ...JSON_HEADERS },
        body: JSON.stringify({ userIds: [fixture.userId('bob')] }),
      });
      assert.equal(res.status, 200);
    }
    assert.equal((await pin(fixture, alice, a)).status, 204);

    // alice: A first, pinned. bob: untouched order, pinned false everywhere
    assert.deepEqual((await listDocs(fixture, alice)).map((d) => d.id), [a, b]);
    const bobList = await listDocs(fixture, bob);
    assert.deepEqual(bobList.map((d) => d.id), [b, a]);
    assert.equal(bobList.every((d) => d.pinned === false), true);
    assert.deepEqual(await body(await fixture.app.request('/api/pins', { headers: { cookie: bob } })), []);
  } finally {
    fixture.db.close();
  }
});

// --- idempotency + validation ---

test('double-pin is idempotent; unpin-when-unpinned is 204; GET /api/pins reflects state', async () => {
  const fixture = pinFixture();
  try {
    const alice = await fixture.cookie('alice');
    const a = await createNote(fixture, alice, 'A');

    assert.equal((await pin(fixture, alice, a)).status, 204);
    assert.equal((await pin(fixture, alice, a)).status, 204); // idempotent
    assert.deepEqual(
      await body(await fixture.app.request('/api/pins', { headers: { cookie: alice } })),
      [a],
    );

    assert.equal((await unpin(fixture, alice, a)).status, 204);
    assert.deepEqual(
      await body(await fixture.app.request('/api/pins', { headers: { cookie: alice } })),
      [],
    );
    assert.equal((await unpin(fixture, alice, a)).status, 204); // no-op
  } finally {
    fixture.db.close();
  }
});

test('pin/unpin an inaccessible doc → 404; no session → 401', async () => {
  const fixture = pinFixture();
  try {
    const alice = await fixture.cookie('alice');
    const bob = await fixture.cookie('bob');
    const a = await createNote(fixture, alice, 'A'); // private — bob cannot see it

    assert.equal((await pin(fixture, bob, a)).status, 404);
    assert.equal((await unpin(fixture, bob, a)).status, 404);
    assert.equal(
      (await fixture.app.request('/api/docs/nope/pin', {
        method: 'POST',
        headers: { cookie: alice },
      })).status,
      404,
    );

    // 401 without a session
    assert.equal((await fixture.app.request('/api/pins')).status, 401);
    assert.equal(
      (await fixture.app.request(`/api/docs/${a}/pin`, { method: 'POST' })).status,
      401,
    );
  } finally {
    fixture.db.close();
  }
});

test('a grantee can pin a shared doc (pinning is not a permission act)', async () => {
  const fixture = pinFixture();
  try {
    const alice = await fixture.cookie('alice');
    const bob = await fixture.cookie('bob');
    const a = await createNote(fixture, alice, 'A');
    const grant = await fixture.app.request(`/api/docs/${a}/access`, {
      method: 'PUT',
      headers: { cookie: alice, ...JSON_HEADERS },
      body: JSON.stringify({ userIds: [fixture.userId('bob')] }),
    });
    assert.equal(grant.status, 200);

    assert.equal((await pin(fixture, bob, a)).status, 204);
    const bobList = await listDocs(fixture, bob);
    assert.equal(bobList[0].pinned, true);
  } finally {
    fixture.db.close();
  }
});

// --- cascades ---

test('doc delete cascades its pin rows; deleteUser removes that user\'s pins', async () => {
  const fixture = pinFixture();
  try {
    const alice = await fixture.cookie('alice');
    const bob = await fixture.cookie('bob');
    const a = await createNote(fixture, alice, 'A');
    const c = await createNote(fixture, bob, 'C');
    assert.equal((await pin(fixture, alice, a)).status, 204);
    assert.equal((await pin(fixture, bob, c)).status, 204);
    assert.deepEqual(store.listPinnedDocIds(fixture.db, fixture.userId('alice')), [a]);

    // doc delete (owner) → the pin row is gone
    assert.equal(
      (
        await fixture.app.request(`/api/docs/${a}`, {
          method: 'DELETE',
          headers: { cookie: alice },
        })
      ).status,
      204,
    );
    assert.deepEqual(store.listPinnedDocIds(fixture.db, fixture.userId('alice')), []);
    // bob's pin survives alice's doc deletion
    assert.deepEqual(store.listPinnedDocIds(fixture.db, fixture.userId('bob')), [c]);

    // deleteUser → that user's pins are gone (FK cascade); others untouched
    const bobId = fixture.userId('bob');
    store.deleteUser(fixture.db, bobId);
    assert.deepEqual(store.listPinnedDocIds(fixture.db, bobId), []);
    assert.equal(store.findUserById(fixture.db, fixture.userId('alice')) !== null, true);
  } finally {
    fixture.db.close();
  }
});