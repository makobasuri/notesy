/**
 * Auth & visibility tests (PLAN §5). Runs against the compiled output via
 * `npm test`. Lockout timing is deterministic: the lockout factory takes an
 * injectable clock, so tests never sleep.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../src/server/app.js';
import { openDb, type Db } from '../src/server/db.js';
import * as store from '../src/server/db.js';
import {
  SESSION_COOKIE,
  createLoginLockout,
  hashPassword,
  newSalt,
  signSession,
} from '../src/server/auth.js';

const SECRET = 'test-secret';
const PASSWORD = 'correct horse battery staple';
const DAY_MS = 24 * 60 * 60 * 1000;
const jsonHeaders = { 'content-type': 'application/json' };

let db: Db;
let app: ReturnType<typeof buildApp>;
/** userIds of the two fixture users. */
const userIds = { alice: '', bob: '' };

const createUser = (username: string, password: string = PASSWORD): string => {
  const salt = newSalt();
  return store.createUser(db, {
    username,
    pwHash: hashPassword(password, salt),
    pwSalt: salt,
  }).id;
};

const sessionCookieFrom = (res: Response): string => {
  const setCookie = res.headers
    .getSetCookie()
    .find((entry) => entry.startsWith(`${SESSION_COOKIE}=`));
  assert.ok(setCookie, 'expected a session cookie');
  return setCookie.split(';')[0];
};

const login = async (
  targetApp: ReturnType<typeof buildApp>,
  username: string,
  password: string = PASSWORD,
): Promise<Response> =>
  targetApp.request('/api/login', {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({ username, password }),
  });

const authed = (cookie: string, init: RequestInit = {}): RequestInit => ({
  ...init,
  headers: { cookie, ...(init.headers as Record<string, string> | undefined) },
});

const createDoc = async (
  cookie: string,
  body: Record<string, unknown>,
): Promise<Response> =>
  app.request('/api/docs', {
    method: 'POST',
    headers: { cookie, ...jsonHeaders },
    body: JSON.stringify(body),
  });

before(() => {
  db = openDb(':memory:');
  app = buildApp({ db, secret: SECRET });
  userIds.alice = createUser('alice');
  userIds.bob = createUser('bob');
});

after(() => db.close());

// --- session gate ---------------------------------------------------------

test('health is public; everything else under /api 401s without a session', async () => {
  assert.equal((await app.request('/api/health')).status, 200);
  assert.equal((await app.request('/api/me')).status, 401);
  assert.equal((await app.request('/api/users')).status, 401);
  assert.equal((await app.request('/api/docs')).status, 401);
  assert.equal((await app.request('/api/docs/whatever')).status, 401);
  assert.equal(
    (
      await app.request('/api/docs', {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ kind: 'note' }),
      })
    ).status,
    401,
  );
  assert.equal((await app.request('/api/docs/whatever/items')).status, 401);
  assert.equal((await app.request('/api/items/whatever', { method: 'DELETE' })).status, 401);
  assert.equal((await app.request('/api/logout', { method: 'POST' })).status, 401);
});

test('security headers are present (CSP + nosniff)', async () => {
  const res = await app.request('/api/health');
  assert.match(res.headers.get('content-security-policy') ?? '', /default-src 'self'/);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
});

test('login sets an HttpOnly SameSite=Lax 7-day cookie; /api/me round-trips', async () => {
  const res = await login(app, 'alice');
  assert.equal(res.status, 200);
  const payload = (await res.json()) as { ok: boolean; user: { id: string; username: string } };
  assert.equal(payload.ok, true);
  assert.equal(payload.user.username, 'alice');
  assert.equal(payload.user.id, userIds.alice);

  const setCookie = res.headers
    .getSetCookie()
    .find((entry) => entry.startsWith(`${SESSION_COOKIE}=`)) ?? '';
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=Lax/);
  assert.match(setCookie, /Path=\//);
  assert.match(setCookie, /Max-Age=604800/); // 7 days
  assert.doesNotMatch(setCookie, /Secure/i); // not behind HTTPS in tests

  const me = await app.request('/api/me', {
    headers: { cookie: sessionCookieFrom(res) },
  });
  assert.equal(me.status, 200);
  assert.deepEqual(await me.json(), { id: userIds.alice, username: 'alice' });
});

test('login rejects wrong passwords and unknown users identically', async () => {
  createUser('frank');
  const wrongPassword = await login(app, 'frank', 'nope');
  const unknownUser = await login(app, 'ghost', PASSWORD);
  assert.equal(wrongPassword.status, 401);
  assert.equal(unknownUser.status, 401);
  assert.deepEqual(await wrongPassword.json(), { error: 'invalid username or password' });
  assert.deepEqual(await unknownUser.json(), { error: 'invalid username or password' });
});

test('tampered and expired session cookies are rejected', async () => {
  const aliceCookie = sessionCookieFrom(await login(app, 'alice'));
  const [userId, expiresAt, signature] = aliceCookie.split('=')[1].split('.');

  const tampered = await app.request('/api/me', {
    headers: { cookie: `${SESSION_COOKIE}=${userId}.${expiresAt}.deadbeef` },
  });
  assert.equal(tampered.status, 401);

  const expired = signSession(SECRET, userIds.alice, Date.now() - 8 * DAY_MS);
  const expiredRes = await app.request('/api/me', {
    headers: { cookie: `${SESSION_COOKIE}=${expired}` },
  });
  assert.equal(expiredRes.status, 401);

  // valid signature but no such user (deleted account)
  const ghost = signSession(SECRET, 'no-such-user');
  const ghostRes = await app.request('/api/me', {
    headers: { cookie: `${SESSION_COOKIE}=${ghost}` },
  });
  assert.equal(ghostRes.status, 401);
});

test('sessions slide: a cookie near expiry is re-issued, a fresh one is not', async () => {
  const nearExpiry = signSession(SECRET, userIds.alice, Date.now() - 6.5 * DAY_MS);
  const refreshed = await app.request('/api/me', {
    headers: { cookie: `${SESSION_COOKIE}=${nearExpiry}` },
  });
  assert.equal(refreshed.status, 200);
  assert.ok(
    refreshed.headers.getSetCookie().some((entry) => entry.startsWith(`${SESSION_COOKIE}=`)),
    'expected a refreshed session cookie',
  );

  const freshCookie = sessionCookieFrom(await login(app, 'bob'));
  const noRefresh = await app.request('/api/me', { headers: { cookie: freshCookie } });
  assert.equal(noRefresh.status, 200);
  assert.equal(
    noRefresh.headers.getSetCookie().some((entry) => entry.startsWith(`${SESSION_COOKIE}=`)),
    false,
    'fresh sessions must not be re-issued on every request',
  );
});

test('logout clears the cookie', async () => {
  const cookie = sessionCookieFrom(await login(app, 'alice'));
  const res = await app.request('/api/logout', { method: 'POST', headers: { cookie } });
  assert.equal(res.status, 204);
  const cleared = res.headers
    .getSetCookie()
    .find((entry) => entry.startsWith(`${SESSION_COOKIE}=`));
  assert.ok(cleared, 'expected a clearing cookie');
  assert.match(cleared, /Max-Age=0|Expires=Thu, 01 Jan 1970/);
});

// --- per-user login -------------------------------------------------------

test('per-user sessions: /api/me reflects the cookie owner', async () => {
  const aliceCookie = sessionCookieFrom(await login(app, 'alice'));
  const bobCookie = sessionCookieFrom(await login(app, 'bob'));
  const aliceMe = (await app.request('/api/me', { headers: { cookie: aliceCookie } })) as Response;
  const bobMe = (await app.request('/api/me', { headers: { cookie: bobCookie } })) as Response;
  assert.deepEqual(await aliceMe.json(), { id: userIds.alice, username: 'alice' });
  assert.deepEqual(await bobMe.json(), { id: userIds.bob, username: 'bob' });
});

// --- access control (v0.4, PLAN §16.2/§16.3) ------------------------------

test('docs are private on creation; non-owners get 404 on read AND write', async () => {
  const aliceCookie = sessionCookieFrom(await login(app, 'alice'));
  const bobCookie = sessionCookieFrom(await login(app, 'bob'));

  const created = await createDoc(aliceCookie, { kind: 'note', title: 'Alice private' });
  assert.equal(created.status, 201);
  const doc = (await created.json()) as {
    id: string;
    ownerId: string;
    accessUserIds: string[];
  };
  // §16.2.4: every new doc starts with zero grants — private by default.
  assert.deepEqual(doc.accessUserIds, []);
  assert.equal(doc.ownerId, userIds.alice);

  // owner: read works
  assert.equal(
    (await app.request(`/api/docs/${doc.id}`, { headers: { cookie: aliceCookie } })).status,
    200,
  );
  // non-owner: read 404s
  assert.equal(
    (await app.request(`/api/docs/${doc.id}`, { headers: { cookie: bobCookie } })).status,
    404,
  );
  // non-owner: write 404s (patch, delete, items)
  assert.equal(
    (
      await app.request(`/api/docs/${doc.id}`, {
        method: 'PATCH',
        headers: { cookie: bobCookie, ...jsonHeaders },
        body: JSON.stringify({ title: 'hacked' }),
      })
    ).status,
    404,
  );
  assert.equal(
    (
      await app.request(`/api/docs/${doc.id}`, { method: 'DELETE', headers: { cookie: bobCookie } })
    ).status,
    404,
  );
  assert.equal(
    (
      await app.request(`/api/docs/${doc.id}/items`, {
        method: 'POST',
        headers: { cookie: bobCookie, ...jsonHeaders },
        body: JSON.stringify({ text: 'sneaky' }),
      })
    ).status,
    404,
  );
  assert.equal(
    (
      await app.request(`/api/docs/${doc.id}/items`, { headers: { cookie: bobCookie } })
    ).status,
    404,
  );

  // items on a private doc are invisible/unwritable for the non-owner too
  const itemRes = await app.request(`/api/docs/${doc.id}/items`, {
    method: 'POST',
    headers: { cookie: aliceCookie, ...jsonHeaders },
    body: JSON.stringify({ text: 'mine' }),
  });
  assert.equal(itemRes.status, 201);
  const item = (await itemRes.json()) as { id: string };
  assert.equal(
    (
      await app.request(`/api/items/${item.id}`, {
        method: 'PATCH',
        headers: { cookie: bobCookie, ...jsonHeaders },
        body: JSON.stringify({ done: true }),
      })
    ).status,
    404,
  );
  assert.equal(
    (
      await app.request(`/api/items/${item.id}`, { method: 'DELETE', headers: { cookie: bobCookie } })
    ).status,
    404,
  );
});

test('grant flow: PUT access grants RW; revoke takes it back', async () => {
  const aliceCookie = sessionCookieFrom(await login(app, 'alice'));
  const bobCookie = sessionCookieFrom(await login(app, 'bob'));

  const doc = (await (
    await createDoc(aliceCookie, { kind: 'note', title: 'Grantable', content: 'v1' })
  ).json()) as { id: string };
  assert.equal(
    (await app.request(`/api/docs/${doc.id}`, { headers: { cookie: bobCookie } })).status,
    404,
  );

  // grant bob → bob can read AND write (RW is one notion, §16.2.2)
  const granted = await app.request(`/api/docs/${doc.id}/access`, {
    method: 'PUT',
    headers: { cookie: aliceCookie, ...jsonHeaders },
    body: JSON.stringify({ userIds: [userIds.bob] }),
  });
  assert.equal(granted.status, 200);
  const grantedDoc = (await granted.json()) as { accessUserIds: string[] };
  assert.deepEqual(grantedDoc.accessUserIds, [userIds.bob]);

  assert.equal(
    (await app.request(`/api/docs/${doc.id}`, { headers: { cookie: bobCookie } })).status,
    200,
  );
  const bobEdit = await app.request(`/api/docs/${doc.id}`, {
    method: 'PATCH',
    headers: { cookie: bobCookie, ...jsonHeaders },
    body: JSON.stringify({ content: 'v2 by bob' }),
  });
  assert.equal(bobEdit.status, 200);
  assert.equal(((await bobEdit.json()) as { content: string }).content, 'v2 by bob');
  const bobItem = await app.request(`/api/docs/${doc.id}/items`, {
    method: 'POST',
    headers: { cookie: bobCookie, ...jsonHeaders },
    body: JSON.stringify({ text: 'grantee item' }),
  });
  assert.equal(bobItem.status, 201);

  // revoke (empty set) → bob is invisible again
  const afterEdit = (await (
    await app.request(`/api/docs/${doc.id}`, { headers: { cookie: aliceCookie } })
  ).json()) as { updatedAt: number };
  const revoked = await app.request(`/api/docs/${doc.id}/access`, {
    method: 'PUT',
    headers: { cookie: aliceCookie, ...jsonHeaders },
    body: JSON.stringify({ userIds: [] }),
  });
  assert.equal(revoked.status, 200);
  assert.deepEqual(((await revoked.json()) as { accessUserIds: string[] }).accessUserIds, []);
  // an access change does NOT bump docs.updated_at (P-A5 — no list jump)
  const afterRevoke = (await (
    await app.request(`/api/docs/${doc.id}`, { headers: { cookie: aliceCookie } })
  ).json()) as { updatedAt: number };
  assert.equal(afterRevoke.updatedAt, afterEdit.updatedAt);
  assert.equal(
    (await app.request(`/api/docs/${doc.id}`, { headers: { cookie: bobCookie } })).status,
    404,
  );
});

test('access endpoint: owner-only management + validation (§16.3)', async () => {
  const aliceCookie = sessionCookieFrom(await login(app, 'alice'));
  const bobCookie = sessionCookieFrom(await login(app, 'bob'));

  const doc = (await (
    await createDoc(aliceCookie, { kind: 'note', title: 'Managed' })
  ).json()) as { id: string; ownerId: string };

  // inaccessible doc → 404, never 403 (§5.3): bob cannot even probe it
  assert.equal(
    (
      await app.request(`/api/docs/${doc.id}/access`, {
        method: 'PUT',
        headers: { cookie: bobCookie, ...jsonHeaders },
        body: JSON.stringify({ userIds: [] }),
      })
    ).status,
    404,
  );

  // grant bob, then bob (a grantee) gets 403 — management is owner-only
  await app.request(`/api/docs/${doc.id}/access`, {
    method: 'PUT',
    headers: { cookie: aliceCookie, ...jsonHeaders },
    body: JSON.stringify({ userIds: [userIds.bob] }),
  });
  const granteeAttempt = await app.request(`/api/docs/${doc.id}/access`, {
    method: 'PUT',
    headers: { cookie: bobCookie, ...jsonHeaders },
    body: JSON.stringify({ userIds: [] }),
  });
  assert.equal(granteeAttempt.status, 403);
  assert.equal(((await granteeAttempt.json()) as { error: string }).error,
    'only the owner can change access');

  // validation: unknown id, owner in list, non-array, >50 — all 400
  const put = (body: unknown) =>
    app.request(`/api/docs/${doc.id}/access`, {
      method: 'PUT',
      headers: { cookie: aliceCookie, ...jsonHeaders },
      body: JSON.stringify(body),
    });
  const unknown = await put({ userIds: ['no-such-user'] });
  assert.equal(unknown.status, 400);
  assert.equal(((await unknown.json()) as { error: string }).error, 'unknown user id');
  const ownerInList = await put({ userIds: [userIds.bob, doc.ownerId] });
  assert.equal(ownerInList.status, 400);
  assert.equal(((await ownerInList.json()) as { error: string }).error,
    'the owner always has access');
  const notArray = await put({ userIds: 'bob' });
  assert.equal(notArray.status, 400);
  const tooMany = await put({ userIds: Array.from({ length: 51 }, (_, i) => i) });
  assert.equal(tooMany.status, 400);

  // duplicates are silently deduped (set semantics)
  const duped = await put({ userIds: [userIds.bob, userIds.bob] });
  assert.equal(duped.status, 200);
  assert.deepEqual(((await duped.json()) as { accessUserIds: string[] }).accessUserIds,
    [userIds.bob]);
});

test('grantees may delete the doc (P-A2, §16.2.2)', async () => {
  const aliceCookie = sessionCookieFrom(await login(app, 'alice'));
  const bobCookie = sessionCookieFrom(await login(app, 'bob'));

  const doc = (await (
    await createDoc(aliceCookie, { kind: 'note', title: 'Deletable by grantee' })
  ).json()) as { id: string };
  await app.request(`/api/docs/${doc.id}/access`, {
    method: 'PUT',
    headers: { cookie: aliceCookie, ...jsonHeaders },
    body: JSON.stringify({ userIds: [userIds.bob] }),
  });
  assert.equal(
    (
      await app.request(`/api/docs/${doc.id}`, { method: 'DELETE', headers: { cookie: bobCookie } })
    ).status,
    204,
  );
  // gone for the owner too; the grants cascaded away with it (§16.2.6)
  assert.equal(
    (await app.request(`/api/docs/${doc.id}`, { headers: { cookie: aliceCookie } })).status,
    404,
  );
  const grants = (
    db.raw.prepare('SELECT COUNT(*) AS n FROM doc_access WHERE doc_id = ?').get(doc.id) as {
      n: number;
    }
  ).n;
  assert.equal(Number(grants), 0);
});

test('GET /api/users: session-gated; {id, username} only, ordered', async () => {
  assert.equal((await app.request('/api/users')).status, 401);
  const aliceCookie = sessionCookieFrom(await login(app, 'alice'));
  const res = await app.request('/api/users', { headers: { cookie: aliceCookie } });
  assert.equal(res.status, 200);
  const users = (await res.json()) as Array<{ id: string; username: string }>;
  // other tests in this file have created extra users (frank) — assert the
  // shape + membership, not an exact roster (§16.7: lists all users)
  const usernames = users.map((user) => user.username);
  assert.ok(usernames.includes('alice') && usernames.includes('bob'));
  assert.deepEqual(usernames, [...usernames].sort()); // ORDER BY username
  // no password material ever leaves the server
  for (const user of users) {
    assert.deepEqual(Object.keys(user).sort(), ['id', 'username']);
  }
  assert.ok(users.some((user) => user.id === userIds.alice && user.username === 'alice'));
  assert.ok(users.some((user) => user.id === userIds.bob && user.username === 'bob'));
});

test('doc list filters by ACL; accessCount drives the 🔒 badge (§16.2)', async () => {
  const aliceCookie = sessionCookieFrom(await login(app, 'alice'));
  const bobCookie = sessionCookieFrom(await login(app, 'bob'));

  const privateDoc = (await (
    await createDoc(aliceCookie, { kind: 'note', title: 'Listed private' })
  ).json()) as { id: string };
  const sharedDoc = (await (
    await createDoc(aliceCookie, { kind: 'note', title: 'Listed shared' })
  ).json()) as { id: string };
  await app.request(`/api/docs/${sharedDoc.id}/access`, {
    method: 'PUT',
    headers: { cookie: aliceCookie, ...jsonHeaders },
    body: JSON.stringify({ userIds: [userIds.bob] }),
  });

  const aliceList = (await (
    await app.request('/api/docs', { headers: { cookie: aliceCookie } })
  ).json()) as Array<{ id: string; accessCount: number }>;
  const bobList = (await (
    await app.request('/api/docs', { headers: { cookie: bobCookie } })
  ).json()) as Array<{ id: string; accessCount: number }>;

  const alicePrivate = aliceList.find((d) => d.id === privateDoc.id);
  const aliceShared = aliceList.find((d) => d.id === sharedDoc.id);
  assert.ok(alicePrivate, 'owner sees her private doc');
  assert.equal(alicePrivate?.accessCount, 0); // 0 → 🔒 badge
  assert.ok(aliceShared, 'owner sees her shared doc');
  assert.equal(aliceShared?.accessCount, 1);
  // bob sees only the granted doc
  assert.equal(bobList.some((d) => d.id === privateDoc.id), false);
  assert.equal(bobList.some((d) => d.id === sharedDoc.id && d.accessCount === 1), true);
});

test('store.deleteUser cascades doc_access grants (§16.2.6)', async () => {
  const aliceCookie = sessionCookieFrom(await login(app, 'alice'));
  const erinId = createUser('erin');

  const doc = (await (
    await createDoc(aliceCookie, { kind: 'note', title: 'Grant cascades' })
  ).json()) as { id: string };
  store.setDocAccess(db, doc.id, [erinId]);
  assert.deepEqual(store.getDoc(db, doc.id)?.accessUserIds, [erinId]);

  store.deleteUser(db, erinId);
  // the doc stays with its owner; the grant to the deleted user is gone
  const remaining = store.getDoc(db, doc.id);
  assert.equal(remaining?.ownerId, userIds.alice);
  assert.deepEqual(remaining?.accessUserIds, []);
  assert.deepEqual(db.raw.prepare('PRAGMA foreign_key_check').all(), []);
});

// --- progressive lockout (PLAN §5.4) --------------------------------------

test('lockout: 3 free failures, 4th locks 5 min, 429 during lock, success resets', async () => {
  let now = Date.now();
  const lockout = createLoginLockout({ now: () => now, lockMs: 5 * 60 * 1000 });
  const lockApp = buildApp({ db, secret: SECRET, lockout });
  createUser('carol');
  const attempt = (password: string): Promise<Response> => login(lockApp, 'carol', password);

  // failures 1–3: plain 401s, no lock yet
  for (let i = 0; i < 3; i++) assert.equal((await attempt('wrong')).status, 401);
  assert.equal(lockout.isLocked('carol'), false);

  // failure #4: still 401, but the lock starts
  assert.equal((await attempt('wrong')).status, 401);
  assert.equal(lockout.isLocked('carol'), true);

  // during the lock even the CORRECT password is refused with 429
  assert.equal((await attempt(PASSWORD)).status, 429);

  // after 5 minutes the lock lifts; a success resets the counter
  now += 5 * 60 * 1000 + 1;
  assert.equal((await attempt(PASSWORD)).status, 200);
  assert.equal(lockout.isLocked('carol'), false);

  // counter is reset: three more failures are free again, the 4th locks
  for (let i = 0; i < 3; i++) assert.equal((await attempt('wrong')).status, 401);
  assert.equal((await attempt('wrong')).status, 401);
  assert.equal(lockout.isLocked('carol'), true);
});

test('lockout is per username and also applies to unknown usernames', async () => {
  let now = Date.now();
  const lockout = createLoginLockout({ now: () => now, lockMs: 5 * 60 * 1000 });
  const lockApp = buildApp({ db, secret: SECRET, lockout });
  createUser('dave');

  // four failures for "dave" (a real user) …
  for (let i = 0; i < 4; i++) await login(lockApp, 'dave', 'wrong');
  assert.equal(lockout.isLocked('dave'), true);
  // … do not lock other usernames
  assert.equal(lockout.isLocked('alice'), false);
  assert.equal(lockout.isLocked('nobody-heard-of'), false);

  // unknown usernames accumulate their own counter
  for (let i = 0; i < 4; i++) await login(lockApp, 'ghost-user', 'wrong');
  assert.equal(lockout.isLocked('ghost-user'), true);
  const ghostDuringLock = await login(lockApp, 'ghost-user', PASSWORD);
  assert.equal(ghostDuringLock.status, 429);

  // dave's own lock: 429 even with the correct password
  assert.equal((await login(lockApp, 'dave', PASSWORD)).status, 429);
});