/**
 * CLI: list every account (username + creation date). PLAN §5.1 — accounts are
 * CLI-only. Password material is never read or printed.
 *
 *   npm run list-users
 */
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import * as store from '../server/db.js';
import { openDb } from '../server/db.js';

const main = (): void => {
  const dbPath = process.env.NOTESY_DB ?? 'data/notesy.db';
  if (dbPath !== ':memory:') {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const db = openDb(dbPath);
  try {
    const users = store.listUsers(db);
    if (users.length === 0) {
      console.log('no users yet — create one with: npm run add-user -- <username>');
      return;
    }
    for (const user of users) {
      const created = new Date(user.createdAt).toISOString().slice(0, 10);
      console.log(`${user.username} (created ${created})`);
    }
    console.log(`${users.length} user${users.length === 1 ? '' : 's'}`);
  } finally {
    db.close();
  }
};

main();