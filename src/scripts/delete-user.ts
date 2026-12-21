/**
 * CLI: delete an account (and the documents it owns). PLAN §5.1 — accounts are
 * CLI-only. The user's docs are removed with it (their items cascade); any
 * session cookie the user holds stops working at once, because the API session
 * gate re-checks the user on every request.
 *
 *   npm run delete-user -- <username>
 */
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import * as store from '../server/db.js';
import { openDb } from '../server/db.js';
import { normalizeUsername } from '../server/auth.js';

const USAGE = 'usage: npm run delete-user -- <username>';

const main = (): void => {
  const args = process.argv.slice(2);
  const usernameArg = args.find((arg) => !arg.startsWith('--'));
  if (!usernameArg) {
    console.error(USAGE);
    process.exitCode = 1;
    return;
  }
  const username = normalizeUsername(usernameArg);
  if (!username) {
    console.error('username must not be empty');
    process.exitCode = 1;
    return;
  }

  const dbPath = process.env.NOTESY_DB ?? 'data/notesy.db';
  if (dbPath !== ':memory:') {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const db = openDb(dbPath);
  try {
    const existing = store.findUserByUsername(db, username);
    if (!existing) {
      console.error(`no user "${username}"`);
      process.exitCode = 1;
      return;
    }
    const { deletedDocs } = store.deleteUser(db, existing.id)!;
    console.log(
      `deleted user "${username}"` +
        (deletedDocs > 0
          ? ` (and ${deletedDocs} document${deletedDocs === 1 ? '' : 's'} they owned)`
          : ''),
    );
  } finally {
    db.close();
  }
};

main();