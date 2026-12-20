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

// --- private-doc visibility (PLAN §5.3) ----------------------------------

test('private docs: owner sees and edits; non-owner gets 404 on read AND write', async () => {
  const aliceCookie = sessionCookieFrom(await login(app, 'alice'));
  const bobCookie = sessionCookieFrom(await login(app, 'bob'));

  const privateRes = await createDoc(aliceCookie, {
    kind: 'note',
    title: 'Alice private',
    private: true,
  });
  assert.equal(privateRes.status, 201);
  const privateDoc = (await privateRes.json()) as { id: string; ownerId: string; private: boolean };
  assert.equal(privateDoc.private, true);
  assert.equal(privateDoc.ownerId, userIds.alice);

  // owner: read works
  assert.equal(
    (await app.request(`/api/docs/${privateDoc.id}`, { headers: { cookie: aliceCookie } })).status,
    200,
  );
  // non-owner: read 404s
  assert.equal(
    (await app.request(`/api/docs/${privateDoc.id}`, { headers: { cookie: bobCookie } })).status,
    404,
  );
  // non-owner: write 404s (patch, delete, items)
  assert.equal(
    (
      await app.request(`/api/docs/${privateDoc.id}`, {
        method: 'PATCH',
        headers: { cookie: bobCookie, ...jsonHeaders },
        body: JSON.stringify({ title: 'hacked' }),
      })
    ).status,
    404,
  );
  assert.equal(
    (
      await app.request(`/api/docs/${privateDoc.id}`, { method: 'DELETE', headers: { cookie: bobCookie } })
    ).status,
    404,
  );
  assert.equal(
    (
      await app.request(`/api/docs/${privateDoc.id}/items`, {
        method: 'POST',
        headers: { cookie: bobCookie, ...jsonHeaders },
        body: JSON.stringify({ text: 'sneaky' }),
      })
    ).status,
    404,
  );
  assert.equal(
    (
      await app.request(`/api/docs/${privateDoc.id}/items`, { headers: { cookie: bobCookie } })
    ).status,
    404,
  );

  // items on a private doc are invisible/unwritable for the non-owner too
  const itemRes = await app.request(`/api/docs/${privateDoc.id}/items`, {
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

test('doc list filters private docs to their owner', async () => {
  const aliceCookie = sessionCookieFrom(await login(app, 'alice'));
  const bobCookie = sessionCookieFrom(await login(app, 'bob'));

  const privateDoc = (await (
    await createDoc(aliceCookie, { kind: 'note', title: 'Listed private', private: true })
  ).json()) as { id: string };
  const sharedDoc = (await (
    await createDoc(aliceCookie, { kind: 'note', title: 'Listed shared' })
  ).json()) as { id: string };

  const aliceList = (await (
    await app.request('/api/docs', { headers: { cookie: aliceCookie } })
  ).json()) as Array<{ id: string; private: boolean }>;
  const bobList = (await (
    await app.request('/api/docs', { headers: { cookie: bobCookie } })
  ).json()) as Array<{ id: string; private: boolean }>;

  assert.ok(aliceList.some((d) => d.id === privateDoc.id && d.private === true));
  assert.ok(aliceList.some((d) => d.id === sharedDoc.id && d.private === false));
  assert.equal(bobList.some((d) => d.id === privateDoc.id), false);
  assert.ok(bobList.some((d) => d.id === sharedDoc.id));
});

test('shared docs: anyone signed in can edit, but only the owner toggles privacy', async () => {
  const aliceCookie = sessionCookieFrom(await login(app, 'alice'));
  const bobCookie = sessionCookieFrom(await login(app, 'bob'));

  const doc = (await (
    await createDoc(aliceCookie, { kind: 'note', title: 'Shared', content: 'v1' })
  ).json()) as { id: string; private: boolean };
  assert.equal(doc.private, false);

  // bob can edit a shared doc
  const bobEdit = await app.request(`/api/docs/${doc.id}`, {
    method: 'PATCH',
    headers: { cookie: bobCookie, ...jsonHeaders },
    body: JSON.stringify({ content: 'v2 by bob' }),
  });
  assert.equal(bobEdit.status, 200);
  assert.equal(((await bobEdit.json()) as { content: string }).content, 'v2 by bob');

  // bob cannot make it private (owner-only)
  const privacyAttempt = await app.request(`/api/docs/${doc.id}`, {
    method: 'PATCH',
    headers: { cookie: bobCookie, ...jsonHeaders },
    body: JSON.stringify({ private: true }),
  });
  assert.equal(privacyAttempt.status, 403);

  // alice can toggle her own doc, and it disappears from bob's view
  const toggle = await app.request(`/api/docs/${doc.id}`, {
    method: 'PATCH',
    headers: { cookie: aliceCookie, ...jsonHeaders },
    body: JSON.stringify({ private: true }),
  });
  assert.equal(toggle.status, 200);
  assert.equal(((await toggle.json()) as { private: boolean }).private, true);
  assert.equal(
    (await app.request(`/api/docs/${doc.id}`, { headers: { cookie: bobCookie } })).status,
    404,
  );
});

test('delete rule: any signed-in user can delete a shared doc; private docs stay owner-only', async () => {
  const aliceCookie = sessionCookieFrom(await login(app, 'alice'));
  const bobCookie = sessionCookieFrom(await login(app, 'bob'));

  // shared doc: bob (non-owner) can delete it; it's then gone for alice too
  const sharedDoc = (await (
    await createDoc(aliceCookie, { kind: 'note', title: 'Deletable shared' })
  ).json()) as { id: string };
  assert.equal(
    (
      await app.request(`/api/docs/${sharedDoc.id}`, { method: 'DELETE', headers: { cookie: bobCookie } })
    ).status,
    204,
  );
  assert.equal(
    (await app.request(`/api/docs/${sharedDoc.id}`, { headers: { cookie: aliceCookie } })).status,
    404,
  );

  // private doc: bob gets 404 (no existence leak); only alice can delete it
  const privateDoc = (await (
    await createDoc(aliceCookie, { kind: 'note', title: 'Deletable private', private: true })
  ).json()) as { id: string };
  assert.equal(
    (
      await app.request(`/api/docs/${privateDoc.id}`, { method: 'DELETE', headers: { cookie: bobCookie } })
    ).status,
    404,
  );
  assert.equal(
    (
      await app.request(`/api/docs/${privateDoc.id}`, { method: 'DELETE', headers: { cookie: aliceCookie } })
    ).status,
    204,
  );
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