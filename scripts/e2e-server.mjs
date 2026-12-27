/**
 * Scratch server for Playwright e2e runs (PLAN §15.6). Started by
 * playwright.config.ts's webServer — do not run by hand.
 *
 * Differences from src/server/main.ts (the real entrypoint):
 *  - fresh scratch DB on every start (data/e2e.db + wal/shm removed first),
 *  - seeded users `e2e` (password `e2e-password`) and — v0.4 A5, PLAN §16.7
 *    — `e2e2` (`e2e2-password`), the second account the sharing/pin specs
 *    need for the two-user round-trips,
 *  - a throwaway in-code session secret (never touches data/secret).
 *
 * Requires `npm run build` first (imports the compiled dist/). The `e2e`
 * npm script chains build → playwright test.
 */
import { rmSync } from 'node:fs';
import { serve } from '@hono/node-server';
import { buildApp } from '../dist/src/server/app.js';
import { openDb, createUser, findUserByUsername } from '../dist/src/server/db.js';
import { newSalt, hashPassword } from '../dist/src/server/auth.js';

const PORT = Number(process.env.NOTESY_PORT ?? 3799);
const DB_PATH = process.env.NOTESY_DB ?? 'data/e2e.db';
// v0.4 A5 (PLAN §16.7): the sharing/pin specs need a second account.
const USERS = [
  { username: 'e2e', password: 'e2e-password' },
  { username: 'e2e2', password: 'e2e2-password' },
];

// Fresh scratch DB every run: a stale file would make tests non-deterministic.
for (const suffix of ['', '-wal', '-shm']) rmSync(`${DB_PATH}${suffix}`, { force: true });

const db = openDb(DB_PATH);
for (const { username, password } of USERS) {
  if (!findUserByUsername(db, username)) {
    const salt = newSalt();
    createUser(db, { username, pwHash: hashPassword(password, salt), pwSalt: salt });
  }
}

const app = buildApp({
  db,
  secret: 'e2e-only-secret-not-a-real-one',
  publicDir: 'public',
  clientDir: 'dist/src/client',
});

const server = serve({ fetch: app.fetch, port: PORT }, (info) => {
  console.log(`notesy e2e server on http://127.0.0.1:${info.port}`);
});

const shutdown = () => {
  server.close();
  db.close();
  process.exit(0);
};
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, shutdown);