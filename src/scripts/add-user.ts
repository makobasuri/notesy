/**
 * CLI: create a user or reset their password (PLAN §5.1 — accounts are
 * CLI-only, no signup endpoint).
 *
 *   npm run add-user -- <username>
 *   npm run add-user -- <username> --reset-password
 *
 * Passwords are prompted twice (hidden input) and stored only as scrypt
 * hashes with a per-user salt.
 */
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import * as store from '../server/db.js';
import { openDb } from '../server/db.js';
import { hashPassword, newSalt, normalizeUsername } from '../server/auth.js';

const USAGE = 'usage: npm run add-user -- <username> [--reset-password]';

/**
 * Bytes not yet consumed by a password prompt. Piped or pasted input can
 * deliver several lines in one chunk; the remainder is carried over to the
 * next prompt instead of being dropped (readline's question() races and
 * loses it — hence the hand-rolled prompt below).
 */
let carriedBytes: number[] = [];

/**
 * Prompt for a password without echoing it: raw mode on a TTY, plain byte
 * collection when stdin is piped (nothing to echo there).
 */
const promptPasswordHidden = (promptText: string): Promise<string> => {
  process.stdout.write(promptText);
  return new Promise<string>((resolve) => {
    const stdin = process.stdin;
    const isTty = stdin.isTTY === true;
    if (isTty) stdin.setRawMode(true);
    stdin.resume();
    const collected: number[] = [];

    const detach = (): void => {
      stdin.removeListener('data', onData);
      stdin.removeListener('end', onEnd);
      if (isTty) stdin.setRawMode(false);
    };
    const finish = (): void => {
      detach();
      process.stdout.write('\n');
      resolve(Buffer.from(collected).toString('utf8'));
    };
    const consume = (): void => {
      while (carriedBytes.length > 0) {
        const byte = carriedBytes.shift() as number;
        if (byte === 3) {
          // Ctrl-C
          carriedBytes = [];
          detach();
          process.stdout.write('\n');
          process.exit(130);
        }
        if (byte === 13 || byte === 10) {
          finish();
          return;
        }
        if (byte === 8 || byte === 127) collected.pop();
        else collected.push(byte);
      }
    };
    const onData = (chunk: Buffer): void => {
      carriedBytes.push(...chunk);
      consume();
    };
    // EOF (piped input exhausted): resolve with whatever was typed.
    const onEnd = (): void => finish();

    stdin.on('data', onData);
    stdin.on('end', onEnd);
    consume(); // bytes carried over from a previous prompt
  });
};

const promptNewPassword = async (): Promise<string | null> => {
  const password = await promptPasswordHidden('Password: ');
  const confirmation = await promptPasswordHidden('Repeat password: ');
  if (!password) {
    console.error('password must not be empty');
    return null;
  }
  if (password !== confirmation) {
    console.error('passwords do not match');
    return null;
  }
  return password;
};

const main = async (): Promise<void> => {
  const args = process.argv.slice(2);
  const resetPassword = args.includes('--reset-password');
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
    if (resetPassword && !existing) {
      console.error(`no user "${username}" — create it without --reset-password`);
      process.exitCode = 1;
      return;
    }
    if (!resetPassword && existing) {
      console.error(`user "${username}" already exists — use --reset-password`);
      process.exitCode = 1;
      return;
    }

    const password = await promptNewPassword();
    if (password === null) {
      process.exitCode = 1;
      return;
    }
    const salt = newSalt();
    const pwHash = hashPassword(password, salt);
    if (existing) {
      store.updateUserPassword(db, existing.id, pwHash, salt);
      console.log(`password reset for "${username}"`);
    } else {
      store.createUser(db, { username, pwHash, pwSalt: salt });
      console.log(`user "${username}" created`);
    }
  } finally {
    db.close();
  }
};

void main();