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
import type {
  CreateDocBody,
  UpdateDocBody,
  CreateItemBody,
  UpdateItemBody,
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

const readJsonBody = async <T>(c: Context): Promise<T | null> =>
  (await c.req.json().catch(() => null)) as T | null;

const notFound = (c: Context): Response => c.json({ error: 'not found' }, 404);

const isChecklistKind = (value: unknown): boolean =>
  value === 'note' || value === 'checklist';

const trimmedText = (value: unknown): string =>
  typeof value === 'string' ? value.trim() : '';

export function buildApp(deps: AppDeps): Hono<AppEnv> {
  const { db, secret } = deps;
  const lockout = deps.lockout ?? createLoginLockout();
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

  /** Resolve the session user for an item id (404 when missing or hidden). */
  const accessibleDocOfItem = (
    c: Context<AppEnv>,
    itemId: string,
  ): boolean => {
    const docId = store.getDocIdForItem(db, itemId);
    return docId !== null && canAccessDoc(store.getDoc(db, docId), c.get('user').id);
  };

  app.use('*', async (c, next) => {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
      c.header(name, value);
    }
    await next();
  });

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

  app.post('/api/logout', (c) => {
    deleteCookie(c, SESSION_COOKIE, { path: '/' });
    return c.body(null, 204);
  });

  // --- docs ---

  app.get('/api/docs', (c) => c.json(store.listDocs(db, c.get('user').id)));

  app.post('/api/docs', async (c) => {
    const body = await readJsonBody<CreateDocBody>(c);
    if (!body || !isChecklistKind(body.kind)) {
      return c.json({ error: 'kind must be "note" or "checklist"' }, 400);
    }
    const doc = store.createDoc(db, {
      kind: body.kind,
      title: typeof body.title === 'string' ? body.title : '',
      content: typeof body.content === 'string' ? body.content : '',
      ownerId: c.get('user').id,
      private: body.private === true,
    });
    return c.json(doc, 201);
  });

  app.get('/api/docs/:id', (c) => {
    const doc = store.getDoc(db, c.req.param('id'));
    return canAccessDoc(doc, c.get('user').id) ? c.json(doc) : notFound(c);
  });

  app.patch('/api/docs/:id', async (c) => {
    const user = c.get('user');
    const docId = c.req.param('id');
    const existing = store.getDoc(db, docId);
    if (!canAccessDoc(existing, user.id)) return notFound(c);
    const body = await readJsonBody<UpdateDocBody>(c);
    if (body?.private !== undefined && existing.ownerId !== user.id) {
      return c.json({ error: 'only the owner can change privacy' }, 403);
    }
    if (
      !body ||
      (body.title === undefined && body.content === undefined && body.private === undefined)
    ) {
      return c.json({ error: 'nothing to update' }, 400);
    }
    const doc = store.updateDoc(db, docId, {
      title: body.title,
      content: body.content,
      private: body.private,
    });
    return doc ? c.json(doc) : notFound(c);
  });

  app.delete('/api/docs/:id', (c) => {
    const docId = c.req.param('id');
    if (!canAccessDoc(store.getDoc(db, docId), c.get('user').id)) return notFound(c);
    return store.deleteDoc(db, docId) ? c.body(null, 204) : notFound(c);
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
    return item ? c.json(item, 201) : notFound(c);
  });

  app.patch('/api/items/:id', async (c) => {
    const itemId = c.req.param('id');
    if (!accessibleDocOfItem(c, itemId)) return notFound(c);
    const body = await readJsonBody<UpdateItemBody>(c);
    if (!body || (body.text === undefined && body.done === undefined)) {
      return c.json({ error: 'nothing to update' }, 400);
    }
    const item = store.updateItem(db, itemId, {
      text: body.text,
      done: body.done,
    });
    return item ? c.json(item) : notFound(c);
  });

  app.delete('/api/items/:id', (c) => {
    const itemId = c.req.param('id');
    if (!accessibleDocOfItem(c, itemId)) return notFound(c);
    return store.deleteItem(db, itemId) ? c.body(null, 204) : notFound(c);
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