/**
 * HTTP API (Hono). Dependency-injected so tests run against an in-memory
 * DB with no network listener.
 *
 * buildApp({ db })            -> pure API (used by tests)
 * buildApp({ db, staticDir }) -> API + static files + SPA fallback (main.ts)
 */
import { Hono } from 'hono';
import type { Context } from 'hono';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { serveStatic } from '@hono/node-server/serve-static';
import * as store from './db.js';
import type { Db } from './db.js';
import type {
  CreateDocBody,
  UpdateDocBody,
  CreateItemBody,
  UpdateItemBody,
} from '../shared/types.js';

export interface AppDeps {
  db: Db;
  /** Directory with index.html, styles.css, manifest, icons (default: none). */
  publicDir?: string;
  /** Directory with compiled client JS (mounted at /assets). */
  clientDir?: string;
}

const APP_VERSION = '0.1.0';

const readJsonBody = async <T>(c: Context): Promise<T | null> =>
  (await c.req.json().catch(() => null)) as T | null;

const notFound = (c: Context): Response => c.json({ error: 'not found' }, 404);

const isChecklistKind = (value: unknown): boolean =>
  value === 'note' || value === 'checklist';

const trimmedText = (value: unknown): string =>
  typeof value === 'string' ? value.trim() : '';

export function buildApp(deps: AppDeps): Hono {
  const { db } = deps;
  const app = new Hono();

  app.onError((err, c) => {
    console.error('[notesy] unhandled error:', err);
    return c.json({ error: 'internal error' }, 500);
  });

  app.get('/api/health', (c) =>
    c.json({ ok: true, name: 'notesy', version: APP_VERSION }),
  );

  // --- docs ---

  app.get('/api/docs', (c) => c.json(store.listDocs(db)));

  app.post('/api/docs', async (c) => {
    const body = await readJsonBody<CreateDocBody>(c);
    if (!body || !isChecklistKind(body.kind)) {
      return c.json({ error: 'kind must be "note" or "checklist"' }, 400);
    }
    const doc = store.createDoc(db, {
      kind: body.kind,
      title: typeof body.title === 'string' ? body.title : '',
      content: typeof body.content === 'string' ? body.content : '',
    });
    return c.json(doc, 201);
  });

  app.get('/api/docs/:id', (c) => {
    const doc = store.getDoc(db, c.req.param('id'));
    return doc ? c.json(doc) : notFound(c);
  });

  app.patch('/api/docs/:id', async (c) => {
    const body = await readJsonBody<UpdateDocBody>(c);
    if (!body || (body.title === undefined && body.content === undefined)) {
      return c.json({ error: 'nothing to update' }, 400);
    }
    const doc = store.updateDoc(db, c.req.param('id'), {
      title: body.title,
      content: body.content,
    });
    return doc ? c.json(doc) : notFound(c);
  });

  app.delete('/api/docs/:id', (c) =>
    store.deleteDoc(db, c.req.param('id')) ? c.body(null, 204) : notFound(c),
  );

  // --- items ---

  app.get('/api/docs/:id/items', (c) => {
    const docId = c.req.param('id');
    return store.getDoc(db, docId)
      ? c.json(store.listItems(db, docId))
      : notFound(c);
  });

  app.post('/api/docs/:id/items', async (c) => {
    const body = await readJsonBody<CreateItemBody>(c);
    const text = trimmedText(body?.text);
    if (!text) return c.json({ error: 'text is required' }, 400);
    const item = store.createItem(db, c.req.param('id'), text);
    return item ? c.json(item, 201) : notFound(c);
  });

  app.patch('/api/items/:id', async (c) => {
    const body = await readJsonBody<UpdateItemBody>(c);
    if (!body || (body.text === undefined && body.done === undefined)) {
      return c.json({ error: 'nothing to update' }, 400);
    }
    const item = store.updateItem(db, c.req.param('id'), {
      text: body.text,
      done: body.done,
    });
    return item ? c.json(item) : notFound(c);
  });

  app.delete('/api/items/:id', (c) =>
    store.deleteItem(db, c.req.param('id')) ? c.body(null, 204) : notFound(c),
  );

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