/**
 * Server entrypoint. Run from the project root: npm start
 * (static paths below are cwd-relative).
 */
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { serve } from '@hono/node-server';
import { buildApp } from './app.js';
import { openDb } from './db.js';

const port = Number(process.env.NOTESY_PORT ?? 3717);
const dbPath = process.env.NOTESY_DB ?? 'data/notesy.db';

if (dbPath !== ':memory:') {
  mkdirSync(dirname(dbPath), { recursive: true });
}

const db = openDb(dbPath);
const app = buildApp({
  db,
  publicDir: 'public',
  clientDir: 'dist/src/client',
});

serve({ fetch: app.fetch, port }, (info) => {
  console.log(`notesy listening on http://localhost:${info.port}`);
});

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    db.close();
    process.exit(0);
  });
}