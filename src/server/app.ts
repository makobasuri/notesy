/**
 * HTTP API (Hono). Dependency-injected so tests run against an in-memory
 * DB with no network listener.
 *
 * buildApp({ db, secret })            -> pure API (used by tests)
 * buildApp({ db, secret, publicDir, clientDir }) -> API + static files +
 *                                                    SPA fallback (main.ts)
 *
 * Auth: everything under /api except health + login requires a session
 * (middleware below); private-doc visibility is enforced per route via
 * auth.canAccessDoc — inaccessible docs 404, never 403 (PLAN §5.3).
 */
import { Hono } from 'hono';
import type { Context } from 'hono';
import { streamSSE } from 'hono/streaming';
import { bodyLimit } from 'hono/body-limit';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { serveStatic } from '@hono/node-server/serve-static';
import * as store from './db.js';
import type { Db } from './db.js';
import {
  SESSION_COOKIE,
  canAccessDoc,
  createLoginLockout,
  needsSessionRefresh,
  normalizeUsername,
  signSession,
  verifyPassword,
  verifySessionCookie,
} from './auth.js';
import type { LoginLockout, SessionUser } from './auth.js';
import { createEventHub, type EventHub } from './events.js';
import type {
  CreateDocBody,
  UpdateDocBody,
  SetAccessBody,
  CreateItemBody,
  UpdateItemBody,
  ReorderItemsBody,
  CreateColumnBody,
  UpdateColumnBody,
  ReorderColumnsBody,
  UpdateRowCellsBody,
  LoginBody,
} from '../shared/types.js';

export interface AppDeps {
  db: Db;
  /** HMAC key for session cookies (see auth.resolveServerSecret). */
  secret: string;
  /** Set the Secure flag on the session cookie (NOTESY_SECURE_COOKIES=1). */
  secureCookies?: boolean;
  /** Injectable for deterministic lockout tests; defaults to a fresh instance. */
  lockout?: LoginLockout;
  /** SSE pub/sub hub; defaults to a fresh instance (single-process app). */
  hub?: EventHub;
  /** SSE heartbeat interval (ms). PLAN §4: 25 s; injectable for tests. */
  sseHeartbeatMs?: number;
  /** Directory with index.html, styles.css, manifest, icons (default: none). */
  publicDir?: string;
  /** Directory with compiled client JS (mounted at /assets). */
  clientDir?: string;
}

export interface AppEnv {
  Variables: { user: SessionUser };
}

const APP_VERSION = '0.1.0';
const SESSION_MAX_AGE_S = 7 * 24 * 60 * 60;

/** PLAN §5.6. */
const SECURITY_HEADERS: Record<string, string> = {
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; manifest-src 'self'",
  'X-Content-Type-Options': 'nosniff',
};

/** PLAN §5.6: body size cap on JSON routes. */
const MAX_JSON_BODY_BYTES = 64 * 1024;

/** B13 (PLAN §14.5): cap on ids in a single reorder call. */
const MAX_REORDER_IDS = 500;

/** v0.3 (PLAN §15.4): cap on columns per table doc. */
const MAX_TABLE_COLUMNS = 50;

/** v0.4 (PLAN §16.3): cap on grantees per doc (PUT /api/docs/:id/access). */
const MAX_ACCESS_USERS = 50;

/**
 * PLAN §5.5: JSON bodies must arrive as `application/json` — a cross-origin
 * page cannot send that as a simple request (it would need a CORS preflight,
 * which we never allow), so this blocks form/text-plain CSRF from reaching
 * the JSON parser. Anything else parses as null → the route's existing 400
 * path. Body-less routes (logout) never call this, so they are unaffected.
 */
const readJsonBody = async <T>(c: Context): Promise<T | null> => {
  const contentType = (c.req.header('content-type') ?? '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  if (contentType !== 'application/json') return null;
  return (await c.req.json().catch(() => null)) as T | null;
};

const notFound = (c: Context): Response => c.json({ error: 'not found' }, 404);

const isDocKind = (value: unknown): boolean =>
  value === 'note' || value === 'checklist' || value === 'table';

const trimmedText = (value: unknown): string =>
  typeof value === 'string' ? value.trim() : '';

export function buildApp(deps: AppDeps): Hono<AppEnv> {
  const { db, secret } = deps;
  const lockout = deps.lockout ?? createLoginLockout();
  const hub = deps.hub ?? createEventHub();
  const heartbeatMs = deps.sseHeartbeatMs ?? 25_000;
  const app = new Hono<AppEnv>();

  const sessionCookieOptions = deps.secureCookies
    ? {
        httpOnly: true,
        sameSite: 'Lax' as const,
        path: '/',
        maxAge: SESSION_MAX_AGE_S,
        secure: true,
      }
    : {
        httpOnly: true,
        sameSite: 'Lax' as const,
        path: '/',
        maxAge: SESSION_MAX_AGE_S,
      };

  /** Resolve an item's parent doc id (null when missing or hidden). */
  const accessibleDocIdOfItem = (
    c: Context<AppEnv>,
    itemId: string,
  ): string | null => {
    const docId = store.getDocIdForItem(db, itemId);
    return docId !== null && canAccessDoc(store.getDoc(db, docId), c.get('user').id)
      ? docId
      : null;
  };

  /** Resolve a table column's parent doc id (null when missing or hidden). */
  const accessibleDocIdOfColumn = (
    c: Context<AppEnv>,
    columnId: string,
  ): string | null => {
    const docId = store.getDocIdForColumn(db, columnId);
    return docId !== null && canAccessDoc(store.getDoc(db, docId), c.get('user').id)
      ? docId
      : null;
  };

  /** Resolve a table row's parent doc id (null when missing or hidden). */
  const accessibleDocIdOfRow = (
    c: Context<AppEnv>,
    rowId: string,
  ): string | null => {
    const docId = store.getDocIdForRow(db, rowId);
    return docId !== null && canAccessDoc(store.getDoc(db, docId), c.get('user').id)
      ? docId
      : null;
  };

  /**
   * Shared gate for table routes (PLAN §15.4): inaccessible/missing doc →
   * 404 (never 403, §5.3); accessible but wrong kind → 400 (a wrong-kind doc
   * is not an access question — it exists).
   */
  const tableDocGate = (
    c: Context<AppEnv>,
    docId: string,
  ): { ok: true; docId: string } | { ok: false; response: Response } => {
    const doc = store.getDoc(db, docId);
    if (!canAccessDoc(doc, c.get('user').id)) return { ok: false, response: notFound(c) };
    if (doc.kind !== 'table') {
      return { ok: false, response: c.json({ error: 'doc is not a table' }, 400) };
    }
    return { ok: true, docId };
  };

  app.use('*', async (c, next) => {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
      c.header(name, value);
    }
    await next();
  });

  // PLAN §5.6: cap request bodies on API routes (413 when exceeded). GETs
  // carry no body and pass straight through.
  app.use(
    '/api/*',
    bodyLimit({
      maxSize: MAX_JSON_BODY_BYTES,
      onError: (c) => c.json({ error: 'payload too large' }, 413),
    }),
  );

  app.onError((err, c) => {
    console.error('[notesy] unhandled error:', err);
    return c.json({ error: 'internal error' }, 500);
  });

  // --- public routes (registered before the session gate on /api/*) ---

  app.get('/api/health', (c) =>
    c.json({ ok: true, name: 'notesy', version: APP_VERSION }),
  );

  app.post('/api/login', async (c) => {
    const body = await readJsonBody<LoginBody>(c);
    const username = normalizeUsername(
      typeof body?.username === 'string' ? body.username : '',
    );
    const password = typeof body?.password === 'string' ? body.password : '';
    if (!username || !password) {
      return c.json({ error: 'username and password are required' }, 400);
    }
    if (lockout.isLocked(username)) {
      return c.json({ error: 'too many failed attempts; try again later' }, 429);
    }
    const user = store.findUserByUsername(db, username);
    if (!user || !verifyPassword(password, user.pwSalt, user.pwHash)) {
      lockout.recordFailure(username);
      return c.json({ error: 'invalid username or password' }, 401);
    }
    lockout.recordSuccess(username);
    setCookie(c, SESSION_COOKIE, signSession(secret, user.id), sessionCookieOptions);
    return c.json({ ok: true, user: { id: user.id, username: user.username } });
  });

  // --- session gate: every other /api route requires a valid session ---

  app.use('/api/*', async (c, next) => {
    const payload = verifySessionCookie(secret, getCookie(c, SESSION_COOKIE));
    const user = payload ? store.findUserById(db, payload.userId) : null;
    if (!payload || !user) return c.json({ error: 'authentication required' }, 401);
    c.set('user', { id: user.id, username: user.username });
    if (needsSessionRefresh(payload)) {
      setCookie(c, SESSION_COOKIE, signSession(secret, user.id), sessionCookieOptions);
    }
    await next();
  });

  app.get('/api/me', (c) => {
    const user = c.get('user');
    return c.json({ id: user.id, username: user.username });
  });

  // v0.4 §16.2.5: the user list is public to signed-in users (the Sharing
  // dialog checklist is fed by this). {id, username} only — never password
  // material; ORDER BY username via store.listUsers.
  app.get('/api/users', (c) =>
    c.json(store.listUsers(db).map(({ id, username }) => ({ id, username }))),
  );

  app.post('/api/logout', (c) => {
    deleteCookie(c, SESSION_COOKIE, { path: '/' });
    return c.body(null, 204);
  });

  // --- realtime (B3, PLAN §7) ---

  /** Per-subscriber visibility filter: private docs → owner only. */
  const viewerCanSee =
    (userId: string) =>
    (docId: string): boolean =>
      canAccessDoc(store.getDoc(db, docId), userId);

  app.get('/api/events', (c) => {
    const user = c.get('user');
    c.header('X-Accel-Buffering', 'no'); // proxy safety (PLAN §5.6)
    return streamSSE(c, async (stream) => {
      let resolveAbort: () => void = () => {};
      const aborted = new Promise<void>((resolve) => {
        resolveAbort = resolve;
      });

      const unsubscribe = hub.subscribe({
        send: (event) => {
          try {
            void stream.writeSSE({ data: JSON.stringify(event) }).catch(() => {});
          } catch {
            /* client vanished mid-write */
          }
        },
        canSee: viewerCanSee(user.id),
      });

      const heartbeat = setInterval(() => {
        try {
          void stream.write(': heartbeat\n\n').catch(() => {});
        } catch {
          /* stream already gone */
        }
      }, heartbeatMs);
      heartbeat.unref(); // never keep a test run (or the process) alive

      stream.onAbort(() => {
        clearInterval(heartbeat);
        unsubscribe();
        resolveAbort();
      });

      await aborted; // keep the stream open until the client disconnects
    });
  });

  // --- docs ---

  app.get('/api/docs', (c) => c.json(store.listDocs(db, c.get('user').id)));

  app.post('/api/docs', async (c) => {
    const body = await readJsonBody<CreateDocBody>(c);
    if (!body || !isDocKind(body.kind)) {
      return c.json({ error: 'kind must be "note", "checklist" or "table"' }, 400);
    }
    // v0.3 §15.4: columns ride along with table creation only, and must be
    // 1..50 strings (trimmed below; empty titles allowed). Absent → the
    // store creates one empty-title column.
    if (body.columns !== undefined) {
      if (
        body.kind !== 'table' ||
        !Array.isArray(body.columns) ||
        body.columns.length < 1 ||
        body.columns.length > MAX_TABLE_COLUMNS ||
        !body.columns.every((title) => typeof title === 'string')
      ) {
        return c.json(
          { error: 'columns must be an array of 1..50 strings (table docs only)' },
          400,
        );
      }
    }
    const doc = store.createDoc(db, {
      kind: body.kind,
      title: typeof body.title === 'string' ? body.title : '',
      content: typeof body.content === 'string' ? body.content : '',
      ownerId: c.get('user').id,
      columns: body.columns?.map((title) => title.trim()),
    });
    hub.publish({ type: 'doc.upsert', docId: doc.id });
    return c.json(doc, 201);
  });

  app.get('/api/docs/:id', (c) => {
    const doc = store.getDoc(db, c.req.param('id'));
    return canAccessDoc(doc, c.get('user').id) ? c.json(doc) : notFound(c);
  });

  app.patch('/api/docs/:id', async (c) => {
    const user = c.get('user');
    const docId = c.req.param('id');
    if (!canAccessDoc(store.getDoc(db, docId), user.id)) return notFound(c);
    const body = await readJsonBody<UpdateDocBody>(c);
    // v0.4 §16.3: title/content only — the old owner-only-privacy block is
    // gone with the `private` field. A stale queued body carrying `private`
    // hits this 400 path and the outbox drops it with a notice (self-healing).
    if (!body || (body.title === undefined && body.content === undefined)) {
      return c.json({ error: 'nothing to update' }, 400);
    }
    const doc = store.updateDoc(db, docId, {
      title: body.title,
      content: body.content,
    });
    if (!doc) return notFound(c);
    hub.publish({ type: 'doc.upsert', docId });
    return c.json(doc);
  });

  // v0.4 §16.3 (PUT /api/docs/:id/access): full replacement of the grant set.
  // Inaccessible/missing → 404 (§5.3); accessible but not the owner → 403
  // (the private-toggle 403 precedent, §16.2.3). Does NOT bump
  // docs.updated_at (P-A5). Publishes doc.upsert like every doc mutation.
  app.put('/api/docs/:id/access', async (c) => {
    const user = c.get('user');
    const docId = c.req.param('id');
    const doc = store.getDoc(db, docId);
    if (!canAccessDoc(doc, user.id)) return notFound(c);
    if (doc.ownerId !== user.id) {
      return c.json({ error: 'only the owner can change access' }, 403);
    }
    const body = await readJsonBody<SetAccessBody>(c);
    const userIds = body?.userIds;
    if (!Array.isArray(userIds) || !userIds.every((id) => typeof id === 'string')) {
      return c.json({ error: 'userIds must be an array of strings' }, 400);
    }
    if (userIds.length > MAX_ACCESS_USERS) {
      return c.json({ error: `at most ${MAX_ACCESS_USERS} users can be granted access` }, 400);
    }
    // Set semantics: duplicates are silently deduped (§16.3).
    const uniqueIds = [...new Set(userIds)];
    const knownIds = new Set(store.listUsers(db).map((existing) => existing.id));
    if (!uniqueIds.every((id) => knownIds.has(id))) {
      return c.json({ error: 'unknown user id' }, 400);
    }
    if (uniqueIds.includes(doc.ownerId)) {
      return c.json({ error: 'the owner always has access' }, 400);
    }
    const updated = store.setDocAccess(db, docId, uniqueIds);
    if (!updated) return notFound(c);
    hub.publish({ type: 'doc.upsert', docId });
    return c.json(updated);
  });

  app.delete('/api/docs/:id', (c) => {
    const docId = c.req.param('id');
    if (!canAccessDoc(store.getDoc(db, docId), c.get('user').id)) return notFound(c);
    // Publish before the delete: per-subscriber filtering checks current
    // visibility, and the doc is gone afterwards. Clients refetch (the truth),
    // so a phantom event on a failed delete is self-healing.
    hub.publish({ type: 'doc.delete', docId });
    return store.deleteDoc(db, docId) ? c.body(null, 204) : notFound(c);
  });

  // v0.4 A4 (PLAN §16.12): pins — per-user viewer-local state (P-A10). No
  // SSE publish; pinning is personal organization, not a permission act:
  // any accessible doc (owner or grantee) can be pinned; inaccessible → 404.
  app.get('/api/pins', (c) =>
    c.json(store.listPinnedDocIds(db, c.get('user').id)),
  );

  app.post('/api/docs/:id/pin', (c) => {
    const docId = c.req.param('id');
    if (!canAccessDoc(store.getDoc(db, docId), c.get('user').id)) return notFound(c);
    store.pinDoc(db, docId, c.get('user').id); // idempotent (INSERT OR IGNORE)
    return c.body(null, 204);
  });

  app.delete('/api/docs/:id/pin', (c) => {
    const docId = c.req.param('id');
    if (!canAccessDoc(store.getDoc(db, docId), c.get('user').id)) return notFound(c);
    store.unpinDoc(db, docId, c.get('user').id); // 204 even when not pinned
    return c.body(null, 204);
  });

  // --- items (visibility via the parent doc) ---

  app.get('/api/docs/:id/items', (c) => {
    const docId = c.req.param('id');
    return canAccessDoc(store.getDoc(db, docId), c.get('user').id)
      ? c.json(store.listItems(db, docId))
      : notFound(c);
  });

  app.post('/api/docs/:id/items', async (c) => {
    const docId = c.req.param('id');
    if (!canAccessDoc(store.getDoc(db, docId), c.get('user').id)) return notFound(c);
    const body = await readJsonBody<CreateItemBody>(c);
    const text = trimmedText(body?.text);
    if (!text) return c.json({ error: 'text is required' }, 400);
    const item = store.createItem(db, docId, text);
    if (!item) return notFound(c);
    hub.publish({ type: 'item.upsert', docId, itemId: item.id });
    return c.json(item, 201);
  });

  // B13 (PLAN §14.5): bulk reorder — one atomic PATCH carrying the full ordered
  // id list (decision D2: per-item position PATCHes were rejected — N round-trips
  // on a slow link, no atomicity, racy positions).
  app.patch('/api/docs/:id/items/reorder', async (c) => {
    const docId = c.req.param('id');
    if (!canAccessDoc(store.getDoc(db, docId), c.get('user').id)) return notFound(c);
    const body = await readJsonBody<ReorderItemsBody>(c);
    const ids = body?.ids;
    if (
      !Array.isArray(ids) ||
      ids.length === 0 ||
      ids.length > MAX_REORDER_IDS ||
      !ids.every((id) => typeof id === 'string')
    ) {
      return c.json({ error: 'ids must be a non-empty array of strings (max 500)' }, 400);
    }
    if (!store.reorderItems(db, docId, ids)) {
      return c.json({ error: 'ids must be an exact permutation of the doc items' }, 400);
    }
    hub.publish({ type: 'items.reorder', docId });
    return c.body(null, 204);
  });

  app.patch('/api/items/:id', async (c) => {
    const itemId = c.req.param('id');
    const docId = accessibleDocIdOfItem(c, itemId);
    if (!docId) return notFound(c);
    const body = await readJsonBody<UpdateItemBody>(c);
    if (!body || (body.text === undefined && body.done === undefined)) {
      return c.json({ error: 'nothing to update' }, 400);
    }
    // B12 (PLAN §14.4): text is trimmed like on create, and an empty-after-trim
    // value is rejected — an item can never end up without text. (PLAN stated
    // the server already did this; it didn't — only POST did. Hardened here
    // per the B6 "documented but not enforced" precedent; pinned by a test.)
    const text = body.text === undefined ? undefined : trimmedText(body.text);
    if (body.text !== undefined && !text) {
      return c.json({ error: 'text is required' }, 400);
    }
    const item = store.updateItem(db, itemId, {
      text,
      done: body.done,
    });
    if (!item) return notFound(c);
    hub.publish({ type: 'item.upsert', docId, itemId });
    return c.json(item);
  });

  app.delete('/api/items/:id', (c) => {
    const itemId = c.req.param('id');
    const docId = accessibleDocIdOfItem(c, itemId);
    if (!docId) return notFound(c);
    if (!store.deleteItem(db, itemId)) return notFound(c);
    hub.publish({ type: 'item.delete', docId, itemId });
    return c.body(null, 204);
  });

  // --- tables (v0.3, PLAN §15.4) ---
  // Visibility: 404 never 403 via the parent doc, same as items (§5.3).
  // Every mutation publishes `doc.upsert` — no new event types; clients
  // refetch the view (the existing §7 pattern).

  app.get('/api/docs/:id/table', (c) => {
    const gate = tableDocGate(c, c.req.param('id'));
    return gate.ok ? c.json(store.listTable(db, gate.docId)) : gate.response;
  });

  app.post('/api/docs/:id/table/columns', async (c) => {
    const gate = tableDocGate(c, c.req.param('id'));
    if (!gate.ok) return gate.response;
    if (store.listTable(db, gate.docId).columns.length >= MAX_TABLE_COLUMNS) {
      return c.json({ error: `a table holds at most ${MAX_TABLE_COLUMNS} columns` }, 400);
    }
    // title optional: a missing/wrong body creates an empty-title column
    // (cross-site POSTs are already blocked by SameSite=Lax, §5.5).
    const body = await readJsonBody<CreateColumnBody>(c);
    const column = store.createColumn(db, gate.docId, trimmedText(body?.title));
    if (!column) return notFound(c);
    hub.publish({ type: 'doc.upsert', docId: gate.docId });
    return c.json(column, 201);
  });

  app.patch('/api/table-columns/:id', async (c) => {
    const columnId = c.req.param('id');
    const docId = accessibleDocIdOfColumn(c, columnId);
    if (!docId) return notFound(c);
    const gate = tableDocGate(c, docId);
    if (!gate.ok) return gate.response;
    const body = await readJsonBody<UpdateColumnBody>(c);
    if (!body || typeof body.title !== 'string') {
      return c.json({ error: 'title is required (may be empty)' }, 400);
    }
    const column = store.updateColumn(db, columnId, body.title.trim());
    if (!column) return notFound(c);
    hub.publish({ type: 'doc.upsert', docId });
    return c.json(column);
  });

  app.delete('/api/table-columns/:id', (c) => {
    const columnId = c.req.param('id');
    const docId = accessibleDocIdOfColumn(c, columnId);
    if (!docId) return notFound(c);
    const gate = tableDocGate(c, docId);
    if (!gate.ok) return gate.response;
    if (store.listTable(db, docId).columns.length <= 1) {
      return c.json({ error: 'cannot delete the last column' }, 400);
    }
    if (!store.deleteColumn(db, columnId)) return notFound(c);
    hub.publish({ type: 'doc.upsert', docId });
    return c.body(null, 204);
  });

  // Mirror of the B13 items reorder: one atomic PATCH carrying the full
  // ordered id list; not an exact permutation → 400, nothing written.
  app.patch('/api/docs/:id/table/columns/reorder', async (c) => {
    const gate = tableDocGate(c, c.req.param('id'));
    if (!gate.ok) return gate.response;
    const body = await readJsonBody<ReorderColumnsBody>(c);
    const ids = body?.ids;
    if (
      !Array.isArray(ids) ||
      ids.length === 0 ||
      ids.length > MAX_REORDER_IDS ||
      !ids.every((id) => typeof id === 'string')
    ) {
      return c.json({ error: 'ids must be a non-empty array of strings (max 500)' }, 400);
    }
    if (!store.reorderColumns(db, gate.docId, ids)) {
      return c.json({ error: 'ids must be an exact permutation of the table columns' }, 400);
    }
    hub.publish({ type: 'doc.upsert', docId: gate.docId });
    return c.body(null, 204);
  });

  app.post('/api/docs/:id/table/rows', (c) => {
    const gate = tableDocGate(c, c.req.param('id'));
    if (!gate.ok) return gate.response;
    const row = store.createRow(db, gate.docId);
    if (!row) return notFound(c);
    hub.publish({ type: 'doc.upsert', docId: gate.docId });
    return c.json(row, 201);
  });

  app.patch('/api/table-rows/:id', async (c) => {
    const rowId = c.req.param('id');
    const docId = accessibleDocIdOfRow(c, rowId);
    if (!docId) return notFound(c);
    const gate = tableDocGate(c, docId);
    if (!gate.ok) return gate.response;
    const body = await readJsonBody<UpdateRowCellsBody>(c);
    const cells = body?.cells;
    if (!cells || typeof cells !== 'object' || Array.isArray(cells)) {
      return c.json({ error: 'cells must be an object mapping column ids to text' }, 400);
    }
    const columnIds = new Set(store.listTable(db, docId).columns.map((column) => column.id));
    for (const [columnId, value] of Object.entries(cells)) {
      if (!columnIds.has(columnId)) {
        return c.json({ error: 'cells may only reference columns of this table' }, 400);
      }
      if (typeof value !== 'string') {
        return c.json({ error: 'cell values must be strings' }, 400);
      }
    }
    // Values are stored verbatim (P-T8: no trim on cells; '' clears).
    const row = store.updateRowCells(db, rowId, cells);
    if (!row) return notFound(c);
    hub.publish({ type: 'doc.upsert', docId });
    return c.json(row);
  });

  app.delete('/api/table-rows/:id', (c) => {
    const rowId = c.req.param('id');
    const docId = accessibleDocIdOfRow(c, rowId);
    if (!docId) return notFound(c);
    const gate = tableDocGate(c, docId);
    if (!gate.ok) return gate.response;
    if (!store.deleteRow(db, rowId)) return notFound(c);
    hub.publish({ type: 'doc.upsert', docId });
    return c.body(null, 204);
  });

  // --- static + SPA fallback (production wiring only) ---

  if (deps.publicDir && deps.clientDir) {
    const publicDir = resolve(deps.publicDir);
    const clientDir = resolve(deps.clientDir);
    const indexHtml = readFileSync(join(publicDir, 'index.html'), 'utf8');

    app.use(
      '/assets/*',
      serveStatic({
        root: clientDir,
        rewriteRequestPath: (p) => p.replace(/^\/assets\//, '/'),
      }),
    );
    app.use(serveStatic({ root: publicDir }));
    app.get('*', (c) =>
      c.req.path.startsWith('/api/') || c.req.path.startsWith('/assets/')
        ? notFound(c)
        : c.html(indexHtml),
    );
  } else {
    app.notFound((c) => notFound(c));
  }

  return app;
}