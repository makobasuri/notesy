/**
 * Server entrypoint. Run from the project root: npm start
 * (static paths below are cwd-relative).
 */
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { serve } from '@hono/node-server';
import { buildApp } from './app.js';
import { openDb } from './db.js';
import { resolveServerSecret } from './auth.js';

const PORT = Number(process.env.NOTESY_PORT ?? 3717);
const DB_PATH = process.env.NOTESY_DB ?? 'data/notesy.db';
/** Auto-generated session-signing secret lives here (0600, gitignored). */
const SECRET_PATH = 'data/secret';

const startServer = (): void => {
  if (DB_PATH !== ':memory:') {
    mkdirSync(dirname(DB_PATH), { recursive: true });
  }

  const db = openDb(DB_PATH);
  const app = buildApp({
    db,
    secret: resolveServerSecret({
      envSecret: process.env.NOTESY_SECRET,
      secretFilePath: SECRET_PATH,
    }),
    secureCookies: process.env.NOTESY_SECURE_COOKIES === '1',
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