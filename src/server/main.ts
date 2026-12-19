/**
 * Server entrypoint. Run from the project root: npm start
 * (static paths below are cwd-relative).
 */
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { serve } from '@hono/node-server';
import { buildApp } from './app.js';
import { openDb } from './db.js';

const PORT = Number(process.env.NOTESY_PORT ?? 3717);
const DB_PATH = process.env.NOTESY_DB ?? 'data/notesy.db';

const startServer = (): void => {
  if (DB_PATH !== ':memory:') {
    mkdirSync(dirname(DB_PATH), { recursive: true });
  }

  const db = openDb(DB_PATH);
  const app = buildApp({
    db,
    publicDir: 'public',
    clientDir: 'dist/src/client',
  });

  serve({ fetch: app.fetch, port: PORT }, (info) => {
    console.log(`notesy listening on http://localhost:${info.port}`);
  });

  const shutdown = (): void => {
    db.close();
    process.exit(0);
  };
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, shutdown);
  }
};

startServer();