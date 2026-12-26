/**
 * Auth & security primitives (PLAN §5). Pure functions and small factories —
 * no global state; the lockout instance and server secret are injected by
 * buildApp/main so tests stay deterministic.
 */
import {
  createHmac,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Doc } from '../shared/types.js';

export const SESSION_COOKIE = 'notesy_session';

const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Sliding refresh: re-issue the cookie only when < 1 day of lifetime is left. */
const SESSION_REFRESH_THRESHOLD_MS = 24 * 60 * 60 * 1000;
const FREE_FAILURES = 3;
const LOCK_MS = 5 * 60 * 1000;
const SCRYPT_KEYLEN = 64;
/** PLAN §5.1: N=16384, r=8, p=1. */
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1 } as const;

export interface SessionUser {
  id: string;
  username: string;
}

export interface SessionPayload {
  userId: string;
  expiresAt: number;
}

export const normalizeUsername = (value: string): string =>
  value.trim().toLowerCase();

// --- passwords (scrypt, per-user salt) ---

export const newSalt = (): string => randomBytes(16).toString('hex');

export const hashPassword = (password: string, saltHex: string): string =>
  scryptSync(password, saltHex, SCRYPT_KEYLEN, SCRYPT_PARAMS).toString('hex');

export const verifyPassword = (
  password: string,
  saltHex: string,
  expectedHex: string,
): boolean => {
  const actual = Buffer.from(hashPassword(password, saltHex), 'hex');
  const expected = Buffer.from(expectedHex, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
};

// --- sessions: cookie value is `userId.exp.signature` (HMAC-SHA256, hex) ---

const hmacHex = (secret: string, data: string): string =>
  createHmac('sha256', secret).update(data).digest('hex');

export const signSession = (
  secret: string,
  userId: string,
  now: number = Date.now(),
): string => {
  const expiresAt = now + SESSION_TTL_MS;
  return `${userId}.${expiresAt}.${hmacHex(secret, `${userId}.${expiresAt}`)}`;
};

export const verifySessionCookie = (
  secret: string,
  cookieValue: string | undefined,
  now: number = Date.now(),
): SessionPayload | null => {
  if (!cookieValue) return null;
  const parts = cookieValue.split('.');
  if (parts.length !== 3) return null;
  const [userId, expiresAtRaw, signature] = parts;
  if (!userId || !expiresAtRaw || !signature) return null;
  const expiresAt = Number(expiresAtRaw);
  if (!Number.isInteger(expiresAt)) return null;

  const actual = Buffer.from(signature, 'hex');
  const expected = Buffer.from(hmacHex(secret, `${userId}.${expiresAtRaw}`), 'hex');
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    return null;
  }
  if (expiresAt <= now) return null;
  return { userId, expiresAt };
};

/** True when the session is close enough to expiry that we should re-issue it. */
export const needsSessionRefresh = (
  payload: SessionPayload,
  now: number = Date.now(),
): boolean => payload.expiresAt - now < SESSION_REFRESH_THRESHOLD_MS;

/**
 * Server secret: env `NOTESY_SECRET`, else auto-generated into a 0600 file
 * (PLAN §5.2). Never logs the secret.
 */
export const resolveServerSecret = (opts: {
  envSecret?: string;
  secretFilePath: string;
}): string => {
  const fromEnv = opts.envSecret?.trim();
  if (fromEnv) return fromEnv;
  try {
    const fromFile = readFileSync(opts.secretFilePath, 'utf8').trim();
    if (fromFile) return fromFile;
  } catch {
    /* first run: generate below */
  }
  const secret = randomBytes(32).toString('hex');
  mkdirSync(dirname(opts.secretFilePath), { recursive: true });
  writeFileSync(opts.secretFilePath, `${secret}\n`, { mode: 0o600 });
  chmodSync(opts.secretFilePath, 0o600); // writeFileSync's mode is umask-masked
  return secret;
};

// --- progressive login lockout (PLAN §5.4, in-memory) ---

export interface LoginLockout {
  isLocked(username: string): boolean;
  recordFailure(username: string): void;
  recordSuccess(username: string): void;
}

/**
 * Failures 1–3 are free; every failure from #4 on sets (and keeps pushing
 * out) a `lockMs` lock. `now`/`lockMs` are injectable for tests.
 */
export const createLoginLockout = (
  opts: { now?: () => number; lockMs?: number } = {},
): LoginLockout => {
  const now = opts.now ?? Date.now;
  const lockMs = opts.lockMs ?? LOCK_MS;
  const state = new Map<string, { failures: number; lockUntil: number }>();
  return {
    isLocked: (username) => {
      const entry = state.get(username);
      return entry !== undefined && entry.lockUntil > now();
    },
    recordFailure: (username) => {
      const failures = (state.get(username)?.failures ?? 0) + 1;
      const lockUntil =
        failures > FREE_FAILURES ? now() + lockMs : state.get(username)?.lockUntil ?? 0;
      state.set(username, { failures, lockUntil });
    },
    recordSuccess: (username) => {
      state.delete(username);
    },
  };
};

// --- visibility rule (PLAN §5.3, revised by v0.4 §16.2) ---

/**
 * A doc is accessible iff the viewer owns it OR carries a doc_access grant
 * (v0.4 ACL: "private" = zero grants). RW is one notion (§16.2.2): grantees
 * may read, edit, and delete — only access MANAGEMENT is owner-only (§16.2.3,
 * enforced on the PUT /api/docs/:id/access route).
 */
export const canAccessDoc = (
  doc: Doc | null,
  userId: string | undefined,
): doc is Doc =>
  doc !== null &&
  userId !== undefined &&
  (doc.ownerId === userId || doc.accessUserIds.includes(userId));