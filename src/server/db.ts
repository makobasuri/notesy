/**
 * SQLite persistence layer — the ONLY module that touches node:sqlite.
 * Everything else goes through these exported functions (swap-friendly
 * boundary). Style: pure arrow functions over the connection, no exported
 * mutable state.
 */
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import type {
  Doc,
  Item,
  DocKind,
  DocSummary,
  TableColumn,
  TableRow,
  TableData,
} from '../shared/types.js';

export interface Db {
  raw: DatabaseSync;
  close(): void;
}

type SqlParam = string | number | null;

interface DocRow {
  id: string;
  kind: string;
  title: string;
  content: string;
  owner_id: string;
  created_at: number;
  updated_at: number;
}

interface ItemRow {
  id: string;
  doc_id: string;
  text: string;
  done: number;
  position: number;
  created_at: number;
  updated_at: number;
}

interface DocListRow {
  id: string;
  kind: string;
  title: string;
  updated_at: number;
  owner_name: string;
  item_count: number;
  done_count: number;
  row_count: number;
  access_count: number;
  pinned: number;
}

/**
 * Internal user row — password material never leaves the server; the shared
 * `User` type ({id, username}) is the public shape.
 */
export interface StoredUser {
  id: string;
  username: string;
  pwHash: string;
  pwSalt: string;
  createdAt: number;
}

interface UserRow {
  id: string;
  username: string;
  pw_hash: string;
  pw_salt: string;
  created_at: number;
}

const toKind = (value: string): DocKind =>
  value === 'checklist' ? 'checklist' : value === 'table' ? 'table' : 'note';

const toDoc = (row: DocRow, accessUserIds: string[]): Doc => ({
  id: row.id,
  kind: toKind(row.kind),
  title: row.title,
  content: row.content,
  ownerId: row.owner_id,
  accessUserIds,
  createdAt: Number(row.created_at),
  updatedAt: Number(row.updated_at),
});

const toStoredUser = (row: UserRow): StoredUser => ({
  id: row.id,
  username: row.username,
  pwHash: row.pw_hash,
  pwSalt: row.pw_salt,
  createdAt: Number(row.created_at),
});

const toItem = (row: ItemRow): Item => ({
  id: row.id,
  docId: row.doc_id,
  text: row.text,
  done: row.done === 1,
  position: Number(row.position),
  createdAt: Number(row.created_at),
  updatedAt: Number(row.updated_at),
});

interface TableColumnRow {
  id: string;
  doc_id: string;
  title: string;
  position: number;
  created_at: number;
  updated_at: number;
}

interface TableRowRow {
  id: string;
  doc_id: string;
  position: number;
  created_at: number;
  updated_at: number;
}

interface TableCellRow {
  row_id: string;
  column_id: string;
  value: string;
}

const toTableColumn = (row: TableColumnRow): TableColumn => ({
  id: row.id,
  docId: row.doc_id,
  title: row.title,
  position: Number(row.position),
  createdAt: Number(row.created_at),
  updatedAt: Number(row.updated_at),
});

const toTableRow = (row: TableRowRow): TableRow => ({
  id: row.id,
  docId: row.doc_id,
  position: Number(row.position),
  cells: {}, // filled from table_cells by listTable / getRowWithCells
  createdAt: Number(row.created_at),
  updatedAt: Number(row.updated_at),
});

const oneRow = <T>(row: unknown): T | null => (row ? (row as T) : null);

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE,
    pw_hash TEXT NOT NULL,
    pw_salt TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS docs (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL REFERENCES users(id),
    private INTEGER NOT NULL DEFAULT 0,
    -- v1 CHECK; migrateV1ToV2 below rebuilds the table to also allow 'table'.
    -- Kept at the v1 definition so fresh DBs go through the same migration
    -- path as old ones (PLAN §15.3: idempotent either way).
    kind TEXT NOT NULL CHECK (kind IN ('note', 'checklist')),
    title TEXT NOT NULL DEFAULT '',
    content TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS items (
    id TEXT PRIMARY KEY,
    doc_id TEXT NOT NULL REFERENCES docs(id) ON DELETE CASCADE,
    text TEXT NOT NULL,
    done INTEGER NOT NULL DEFAULT 0,
    position INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_items_doc ON items(doc_id, position);
  -- v0.3 tables (PLAN §15.3). Additive; the docs.kind CHECK rebuild migration
  -- (batch T1) is what actually enables kind='table' docs.
  CREATE TABLE IF NOT EXISTS table_columns (
    id TEXT PRIMARY KEY,
    doc_id TEXT NOT NULL REFERENCES docs(id) ON DELETE CASCADE,
    title TEXT NOT NULL DEFAULT '',
    position INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_table_columns_doc ON table_columns(doc_id, position);
  CREATE TABLE IF NOT EXISTS table_rows (
    id TEXT PRIMARY KEY,
    doc_id TEXT NOT NULL REFERENCES docs(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_table_rows_doc ON table_rows(doc_id, position);
  CREATE TABLE IF NOT EXISTS table_cells (
    row_id TEXT NOT NULL REFERENCES table_rows(id) ON DELETE CASCADE,
    column_id TEXT NOT NULL REFERENCES table_columns(id) ON DELETE CASCADE,
    value TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (row_id, column_id)
  );
  -- v0.4 ACL (PLAN §16.4): a grant = one row; "private" = zero grants.
  -- The user_id index keeps the delete-user FK cascade a lookup, not a scan.
  CREATE TABLE IF NOT EXISTS doc_access (
    doc_id TEXT NOT NULL REFERENCES docs(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (doc_id, user_id)
  );
  CREATE INDEX IF NOT EXISTS idx_doc_access_user ON doc_access(user_id);
  -- v0.4 pins (PLAN §16.12, batch A4): per-user, viewer-local organization.
  -- Additive — NO migration, v3 stays v3 (same precedent as the v0.3 tables).
  -- The doc_id index keeps the delete-doc FK cascade a lookup; the PK prefix
  -- covers delete-user.
  CREATE TABLE IF NOT EXISTS user_pins (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    doc_id TEXT NOT NULL REFERENCES docs(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, doc_id)
  );
  CREATE INDEX IF NOT EXISTS idx_user_pins_doc ON user_pins(doc_id);
`;

/**
 * v1→v2 migration (PLAN §15.3) — the first real migration in this project.
 * The v1 `docs.kind` CHECK only allows 'note'/'checklist' and SQLite cannot
 * ALTER a CHECK constraint, so the table is rebuilt with the v2 definition
 * (`kind IN ('note','checklist','table')`).
 *
 * Follows the standard SQLite table-rebuild procedure (foreignkeys.html §4.4):
 * foreign-key enforcement is OFF *around* the transaction (the pragma is a
 * no-op inside one) — with FKs ON, `DROP TABLE docs` cascade-deletes every
 * dependent `items` row (probed 2026-12-25: children wiped). DDL is
 * transactional, so a mid-way failure (e.g. SQLITE_READONLY on the mixed-uid
 * data/ quirk) rolls the whole thing back — the DB stays exactly at v1 and a
 * retry after fixing ownership is safe. `docs` has no indexes of its own
 * (idx_items_doc lives on `items`), so there is nothing to recreate.
 */
const DOCS_V2_REBUILD_SQL = `
  CREATE TABLE docs_v2 (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL REFERENCES users(id),
    private INTEGER NOT NULL DEFAULT 0,
    kind TEXT NOT NULL CHECK (kind IN ('note', 'checklist', 'table')),
    title TEXT NOT NULL DEFAULT '',
    content TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  INSERT INTO docs_v2 (id, owner_id, private, kind, title, content, created_at, updated_at)
    SELECT id, owner_id, private, kind, title, content, created_at, updated_at FROM docs;
  DROP TABLE docs;
  ALTER TABLE docs_v2 RENAME TO docs;
`;

const schemaVersion = (db: Db): number => {
  const row = oneRow<{ value: string }>(
    db.raw.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get(),
  );
  return Number(row?.value ?? 1); // absent → v1 (pre-versioning DBs)
};

const migrateV1ToV2 = (db: Db): void => {
  if (schemaVersion(db) >= 2) return;
  db.raw.exec('PRAGMA foreign_keys = OFF');
  db.raw.exec('BEGIN');
  try {
    db.raw.exec(DOCS_V2_REBUILD_SQL);
    db.raw.exec('COMMIT');
  } catch (err) {
    db.raw.exec('ROLLBACK');
    throw err;
  }
  db.raw.exec('PRAGMA foreign_keys = ON');
  const violations = db.raw.prepare('PRAGMA foreign_key_check').all();
  if (violations.length > 0) {
    throw new Error(`migration v1→v2: ${violations.length} foreign key violation(s)`);
  }
  db.raw
    .prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', '2')")
    .run();
};

/**
 * v2→v3 migration (v0.4 §16.4): the `private` column is replaced by the
 * doc_access ACL. Backfill runs WHILE `private` still exists: shared docs
 * (private = 0) get a grant for every user except the owner — today's
 * "visible to everyone" is preserved (P-A1); private docs stay private
 * (zero grants). Then `docs` is rebuilt without `private` (standard SQLite
 * §4.4 procedure). Same FKs-OFF-around-the-transaction pattern as V1ToV2:
 * with FKs ON, `DROP TABLE docs` cascade-deletes items AND doc_access (the
 * probed 2026-12-25 lesson). DDL is transactional — a mid-way failure
 * (SQLITE_READONLY, §15.3) rolls the whole thing back, retry-safe. NOT
 * backward-compatible: old code cannot run on a migrated DB (§16.10 —
 * restore the pre-upgrade backup for a code rollback).
 */
const DOCS_V3_REBUILD_SQL = `
  CREATE TABLE docs_v3 (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL REFERENCES users(id),
    kind TEXT NOT NULL CHECK (kind IN ('note', 'checklist', 'table')),
    title TEXT NOT NULL DEFAULT '',
    content TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  INSERT INTO docs_v3 (id, owner_id, kind, title, content, created_at, updated_at)
    SELECT id, owner_id, kind, title, content, created_at, updated_at FROM docs;
  DROP TABLE docs;
  ALTER TABLE docs_v3 RENAME TO docs;
`;

const migrateV2ToV3 = (db: Db): void => {
  if (schemaVersion(db) >= 3) return;
  db.raw.exec('PRAGMA foreign_keys = OFF');
  db.raw.exec('BEGIN');
  try {
    db.raw
      .prepare(
        `INSERT INTO doc_access (doc_id, user_id, created_at)
         SELECT d.id, u.id, ? FROM docs d CROSS JOIN users u
         WHERE d.private = 0 AND u.id <> d.owner_id`,
      )
      .run(Date.now());
    db.raw.exec(DOCS_V3_REBUILD_SQL);
    db.raw.exec('COMMIT');
  } catch (err) {
    db.raw.exec('ROLLBACK');
    throw err;
  }
  db.raw.exec('PRAGMA foreign_keys = ON');
  const violations = db.raw.prepare('PRAGMA foreign_key_check').all();
  if (violations.length > 0) {
    throw new Error(`migration v2→v3: ${violations.length} foreign key violation(s)`);
  }
  db.raw
    .prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', '3')")
    .run();
};

export const openDb = (path = ':memory:'): Db => {
  const raw = new DatabaseSync(path);
  raw.exec('PRAGMA journal_mode = WAL');
  raw.exec('PRAGMA foreign_keys = ON');
  raw.exec(SCHEMA_SQL);
  const db: Db = { raw, close: () => raw.close() };
  // The migration chain: fresh DBs converge on v3 exactly as old ones do.
  migrateV1ToV2(db); // no-op on v2+ DBs; v1 docs rebuilt to the v2 shape
  migrateV2ToV3(db); // no-op on v3 DBs; v2 docs rebuilt without `private`
  return db;
};

const changedRows = (info: unknown): number =>
  Number((info as { changes?: number | bigint } | undefined)?.changes ?? 0);

// --- users ---

export const createUser = (
  db: Db,
  input: { username: string; pwHash: string; pwSalt: string },
): StoredUser => {
  const id = randomUUID();
  db.raw
    .prepare(
      'INSERT INTO users (id, username, pw_hash, pw_salt, created_at) VALUES (?, ?, ?, ?, ?)',
    )
    .run(id, input.username, input.pwHash, input.pwSalt, Date.now());
  return findUserById(db, id)!;
};

export const findUserById = (db: Db, id: string): StoredUser | null => {
  const row = oneRow<UserRow>(db.raw.prepare('SELECT * FROM users WHERE id = ?').get(id));
  return row ? toStoredUser(row) : null;
};

export const findUserByUsername = (db: Db, username: string): StoredUser | null => {
  const row = oneRow<UserRow>(db.raw.prepare('SELECT * FROM users WHERE username = ?').get(username));
  return row ? toStoredUser(row) : null;
};

export const updateUserPassword = (
  db: Db,
  id: string,
  pwHash: string,
  pwSalt: string,
): boolean =>
  changedRows(
    db.raw.prepare('UPDATE users SET pw_hash = ?, pw_salt = ? WHERE id = ?').run(pwHash, pwSalt, id),
  ) > 0;

export const listUsers = (db: Db): StoredUser[] =>
  (db.raw
    .prepare('SELECT * FROM users ORDER BY username ASC')
    .all() as unknown as UserRow[]).map(toStoredUser);

/**
 * Delete a user and everything they own: their docs go first (the items and
 * any doc_access rows they own cascade via the FK), then the user row —
 * grants they received on OTHER users' docs cascade away too (v0.4 §16.2.6;
 * the docs themselves stay with their owners). Returns null when the user
 * does not exist. Their session cookies stop working immediately — the API
 * session gate re-checks findUserById on every request.
 */
export const deleteUser = (db: Db, id: string): { deletedDocs: number } | null => {
  if (!findUserById(db, id)) return null;
  const deletedDocs = changedRows(
    db.raw.prepare('DELETE FROM docs WHERE owner_id = ?').run(id),
  );
  db.raw.prepare('DELETE FROM users WHERE id = ?').run(id);
  return { deletedDocs };
};

// --- docs ---

/**
 * Docs visible to `viewerId` (v0.4 §16.2 ACL): owned docs plus docs with a
 * doc_access grant for the viewer. Enforced here so no route can forget it
 * (404-never-403, §5.3). `access_count` drives the 🔒 badge (0 = private).
 * v0.4 A4 (§16.12): the user_pins LEFT JOIN carries the per-viewer `pinned`
 * flag; the pinned group floats first, `updated_at DESC` within both groups
 * (P-A11).
 */
const LIST_DOCS_SQL = `
  SELECT d.id, d.kind, d.title, d.updated_at, u.username AS owner_name,
         (SELECT COUNT(*) FROM items i WHERE i.doc_id = d.id) AS item_count,
         (SELECT COUNT(*) FROM items i WHERE i.doc_id = d.id AND i.done = 1) AS done_count,
         (SELECT COUNT(*) FROM table_rows r WHERE r.doc_id = d.id) AS row_count,
         (SELECT COUNT(*) FROM doc_access da WHERE da.doc_id = d.id) AS access_count,
         (CASE WHEN p.user_id IS NOT NULL THEN 1 ELSE 0 END) AS pinned
  FROM docs d
  JOIN users u ON u.id = d.owner_id
  LEFT JOIN user_pins p ON p.doc_id = d.id AND p.user_id = ?
  WHERE d.owner_id = ?
     OR EXISTS (SELECT 1 FROM doc_access da WHERE da.doc_id = d.id AND da.user_id = ?)
  ORDER BY (CASE WHEN p.user_id IS NOT NULL THEN 0 ELSE 1 END), d.updated_at DESC
`;

export const listDocs = (db: Db, viewerId: string): DocSummary[] =>
  (
    db.raw
      .prepare(LIST_DOCS_SQL)
      .all(viewerId, viewerId, viewerId) as unknown as DocListRow[]
  ).map((row) => ({
    id: row.id,
    kind: toKind(row.kind),
    title: row.title,
    ownerName: row.owner_name,
    updatedAt: Number(row.updated_at),
    itemCount: Number(row.item_count),
    doneCount: Number(row.done_count),
    rowCount: Number(row.row_count),
    accessCount: Number(row.access_count),
    pinned: Number(row.pinned) === 1,
  }));

// --- pins (v0.4 A4, PLAN §16.12) ---

/**
 * Pin a doc for `userId`. Per-user personal organization (P-A10): no SSE
 * publish — the client updates optimistically and the list refetches on the
 * next render(). Idempotent (INSERT OR IGNORE); access is the route's gate
 * (404-never-403), not this function's.
 */
export const pinDoc = (db: Db, docId: string, userId: string): void => {
  db.raw
    .prepare(
      'INSERT OR IGNORE INTO user_pins (user_id, doc_id, created_at) VALUES (?, ?, ?)',
    )
    .run(userId, docId, Date.now());
};

/** Unpin; false when the doc was not pinned (the route returns 204 either way). */
export const unpinDoc = (db: Db, docId: string, userId: string): boolean =>
  changedRows(
    db.raw
      .prepare('DELETE FROM user_pins WHERE doc_id = ? AND user_id = ?')
      .run(docId, userId),
  ) > 0;

/** The viewer's pinned doc ids (every pin row; harmless staleness per §16.12). */
export const listPinnedDocIds = (db: Db, userId: string): string[] =>
  (
    db.raw
      .prepare('SELECT doc_id FROM user_pins WHERE user_id = ?')
      .all(userId) as unknown as Array<{ doc_id: string }>
  ).map((row) => row.doc_id);

/**
 * Grantee ids of a doc, owner excluded (the owner never carries a grant row —
 * both write paths enforce that), sorted by username for determinism (§16.3).
 */
const listDocAccessIds = (db: Db, docId: string): string[] =>
  (
    db.raw
      .prepare(
        `SELECT u.id FROM doc_access da JOIN users u ON u.id = da.user_id
         WHERE da.doc_id = ? ORDER BY u.username ASC`,
      )
      .all(docId) as unknown as Array<{ id: string }>
  ).map((row) => row.id);

export const getDoc = (db: Db, id: string): Doc | null => {
  const row = oneRow<DocRow>(db.raw.prepare('SELECT * FROM docs WHERE id = ?').get(id));
  return row ? toDoc(row, listDocAccessIds(db, id)) : null;
};

export const createDoc = (
  db: Db,
  input: {
    kind: DocKind;
    title?: string;
    content?: string;
    ownerId: string;
    /**
     * kind === 'table' only (PLAN §15.4): initial column titles, in order.
     * Absent → one empty-title column. Titles are stored as given — the
     * routes trim them (item precedent). Created in the same transaction as
     * the doc, so a table never exists without its columns.
     */
    columns?: string[];
    // v0.4 §16.2.4: no privacy input — docs start private (zero grants).
  },
): Doc => {
  const id = randomUUID();
  const now = Date.now();
  db.raw.exec('BEGIN');
  try {
    db.raw
      .prepare(
        'INSERT INTO docs (id, owner_id, kind, title, content, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(id, input.ownerId, input.kind, input.title ?? '', input.content ?? '', now, now);
    if (input.kind === 'table') {
      const titles = input.columns ?? [''];
      const insertColumn = db.raw.prepare(
        'INSERT INTO table_columns (id, doc_id, title, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      );
      titles.forEach((title, position) =>
        insertColumn.run(randomUUID(), id, title, position, now, now),
      );
    }
    db.raw.exec('COMMIT');
  } catch (err) {
    db.raw.exec('ROLLBACK');
    throw err;
  }
  return getDoc(db, id)!;
};

type DocPatch = { title?: string; content?: string };

/**
 * Declarative patch application: defined patch fields become SET clauses,
 * `updated_at` is always bumped. Column names come from a fixed union — no
 * user-controlled SQL fragments.
 */
const patchClauses = <T extends object>(
  patch: T,
): Array<{ column: string; value: SqlParam }> =>
  Object.entries(patch)
    .filter(([, value]) => value !== undefined)
    .map(([column, value]) => ({ column, value: value as SqlParam }));

const applyPatch = (
  db: Db,
  table: 'docs' | 'items' | 'table_columns',
  id: string,
  clauses: Array<{ column: string; value: SqlParam }>,
): void => {
  if (clauses.length === 0) return;
  const assignments = [...clauses.map(({ column }) => `${column} = ?`), 'updated_at = ?'].join(', ');
  const values = [...clauses.map(({ value }) => value), Date.now(), id];
  db.raw.prepare(`UPDATE ${table} SET ${assignments} WHERE id = ?`).run(...values);
};

export const updateDoc = (db: Db, id: string, patch: DocPatch): Doc | null => {
  applyPatch(
    db,
    'docs',
    id,
    patchClauses({
      title: patch.title,
      content: patch.content,
    }),
  );
  return getDoc(db, id);
};

/**
 * v0.4 §16.3 (PUT /api/docs/:id/access): full replacement of the grant set
 * in one transaction (delete-then-insert). Does NOT bump `docs.updated_at`
 * (P-A5 — an access change shouldn't jump the list). The route validates
 * ownership and the id set first; this assumes the ids are verified to exist.
 * Returns null when the doc is missing.
 */
export const setDocAccess = (db: Db, docId: string, userIds: string[]): Doc | null => {
  if (!getDoc(db, docId)) return null;
  const now = Date.now();
  db.raw.exec('BEGIN');
  try {
    db.raw.prepare('DELETE FROM doc_access WHERE doc_id = ?').run(docId);
    const insert = db.raw.prepare(
      'INSERT INTO doc_access (doc_id, user_id, created_at) VALUES (?, ?, ?)',
    );
    userIds.forEach((userId) => insert.run(docId, userId, now));
    db.raw.exec('COMMIT');
  } catch (err) {
    db.raw.exec('ROLLBACK');
    throw err;
  }
  return getDoc(db, docId);
};

export const deleteDoc = (db: Db, id: string): boolean =>
  changedRows(db.raw.prepare('DELETE FROM docs WHERE id = ?').run(id)) > 0;

// --- items ---

export const listItems = (db: Db, docId: string): Item[] =>
  (db.raw
    .prepare('SELECT * FROM items WHERE doc_id = ? ORDER BY position ASC, created_at ASC')
    .all(docId) as unknown as ItemRow[]).map(toItem);

const nextItemPosition = (db: Db, docId: string): number => {
  const row = oneRow<{ max: number }>(
    db.raw
      .prepare('SELECT COALESCE(MAX(position), -1) AS max FROM items WHERE doc_id = ?')
      .get(docId),
  );
  return Number(row?.max ?? -1) + 1;
};

/** Returns null if the parent doc does not exist. */
export const createItem = (db: Db, docId: string, text: string): Item | null => {
  if (!getDoc(db, docId)) return null;
  const id = randomUUID();
  const now = Date.now();
  db.raw
    .prepare(
      'INSERT INTO items (id, doc_id, text, done, position, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?, ?)',
    )
    .run(id, docId, text, nextItemPosition(db, docId), now, now);
  const row = oneRow<ItemRow>(db.raw.prepare('SELECT * FROM items WHERE id = ?').get(id));
  return row ? toItem(row) : null;
};

type ItemPatch = { text?: string; done?: boolean };

export const updateItem = (db: Db, id: string, patch: ItemPatch): Item | null => {
  applyPatch(
    db,
    'items',
    id,
    patchClauses({
      text: patch.text,
      done: patch.done === undefined ? undefined : patch.done ? 1 : 0,
    }),
  );
  const row = oneRow<ItemRow>(db.raw.prepare('SELECT * FROM items WHERE id = ?').get(id));
  return row ? toItem(row) : null;
};

export const deleteItem = (db: Db, id: string): boolean =>
  changedRows(db.raw.prepare('DELETE FROM items WHERE id = ?').run(id)) > 0;

/**
 * B13 (PLAN §14.5): bulk reorder. Assigns `position = index` to each id inside
 * one transaction. Returns false — writing nothing — when `ids` is not an exact
 * permutation of the doc's current item ids, so a reorder is all-or-nothing
 * (no partial writes). `updated_at` is bumped like every other item write
 * (the applyPatch convention).
 */
export const reorderItems = (db: Db, docId: string, ids: string[]): boolean => {
  const currentIds = (
    db.raw
      .prepare('SELECT id FROM items WHERE doc_id = ?')
      .all(docId) as unknown as Array<{ id: string }>
  ).map((row) => row.id);
  if (ids.length !== currentIds.length) return false;
  const current = new Set(currentIds);
  const seen = new Set<string>();
  for (const id of ids) {
    if (!current.has(id) || seen.has(id)) return false; // foreign id or duplicate
    seen.add(id);
  }
  const now = Date.now();
  const step = db.raw.prepare(
    'UPDATE items SET position = ?, updated_at = ? WHERE id = ? AND doc_id = ?',
  );
  db.raw.exec('BEGIN');
  try {
    ids.forEach((id, position) => step.run(position, now, id, docId));
    db.raw.exec('COMMIT');
  } catch (err) {
    db.raw.exec('ROLLBACK');
    throw err;
  }
  return true;
};

// --- tables (v0.3, PLAN §15.4) ---

const nextColumnPosition = (db: Db, docId: string): number => {
  const row = oneRow<{ max: number }>(
    db.raw
      .prepare('SELECT COALESCE(MAX(position), -1) AS max FROM table_columns WHERE doc_id = ?')
      .get(docId),
  );
  return Number(row?.max ?? -1) + 1;
};

const nextRowPosition = (db: Db, docId: string): number => {
  const row = oneRow<{ max: number }>(
    db.raw
      .prepare('SELECT COALESCE(MAX(position), -1) AS max FROM table_rows WHERE doc_id = ?')
      .get(docId),
  );
  return Number(row?.max ?? -1) + 1;
};

const getColumn = (db: Db, columnId: string): TableColumn | null => {
  const row = oneRow<TableColumnRow>(
    db.raw.prepare('SELECT * FROM table_columns WHERE id = ?').get(columnId),
  );
  return row ? toTableColumn(row) : null;
};

const getRow = (db: Db, rowId: string): TableRow | null => {
  const row = oneRow<TableRowRow>(db.raw.prepare('SELECT * FROM table_rows WHERE id = ?').get(rowId));
  return row ? toTableRow(row) : null;
};

/** Row + its cells in one shape (missing keys stay absent = empty). */
const getRowWithCells = (db: Db, rowId: string): TableRow | null => {
  const row = getRow(db, rowId);
  if (!row) return null;
  const cellRows = (
    db.raw
      .prepare('SELECT column_id, value FROM table_cells WHERE row_id = ?')
      .all(rowId) as unknown as Array<{ column_id: string; value: string }>
  );
  row.cells = Object.fromEntries(cellRows.map((cell) => [cell.column_id, cell.value]));
  return row;
};

/**
 * Whole-table fetch for GET /api/docs/:id/table: columns by position, rows
 * by position, cells as Record<colId, text> (missing key = empty).
 */
export const listTable = (db: Db, docId: string): TableData => {
  const columns = (
    db.raw
      .prepare('SELECT * FROM table_columns WHERE doc_id = ? ORDER BY position ASC, created_at ASC')
      .all(docId) as unknown as TableColumnRow[]
  ).map(toTableColumn);
  const rows = (
    db.raw
      .prepare('SELECT * FROM table_rows WHERE doc_id = ? ORDER BY position ASC, created_at ASC')
      .all(docId) as unknown as TableRowRow[]
  ).map(toTableRow);

  const cellsByRow = new Map<string, Record<string, string>>();
  if (rows.length > 0) {
    const placeholders = rows.map(() => '?').join(', ');
    const cellRows = (
      db.raw
        .prepare(
          `SELECT row_id, column_id, value FROM table_cells WHERE row_id IN (${placeholders})`,
        )
        .all(...rows.map((row) => row.id)) as unknown as TableCellRow[]
    );
    for (const cell of cellRows) {
      const cells = cellsByRow.get(cell.row_id) ?? {};
      cells[cell.column_id] = cell.value;
      cellsByRow.set(cell.row_id, cells);
    }
  }
  return { columns, rows: rows.map((row) => ({ ...row, cells: cellsByRow.get(row.id) ?? {} })) };
};

/** Returns null if the parent doc does not exist. */
export const createColumn = (db: Db, docId: string, title: string): TableColumn | null => {
  if (!getDoc(db, docId)) return null;
  const id = randomUUID();
  const now = Date.now();
  db.raw
    .prepare(
      'INSERT INTO table_columns (id, doc_id, title, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    )
    .run(id, docId, title, nextColumnPosition(db, docId), now, now);
  return getColumn(db, id);
};

export const updateColumn = (db: Db, columnId: string, title: string): TableColumn | null => {
  applyPatch(db, 'table_columns', columnId, [{ column: 'title', value: title }]);
  return getColumn(db, columnId);
};

/** Cells of the column cascade away via the FK (ON DELETE CASCADE). */
export const deleteColumn = (db: Db, columnId: string): boolean =>
  changedRows(db.raw.prepare('DELETE FROM table_columns WHERE id = ?').run(columnId)) > 0;

/**
 * Mirror of reorderItems (B13): `ids` must be an exact permutation of the
 * doc's current column ids, or nothing is written.
 */
export const reorderColumns = (db: Db, docId: string, ids: string[]): boolean => {
  const currentIds = (
    db.raw
      .prepare('SELECT id FROM table_columns WHERE doc_id = ?')
      .all(docId) as unknown as Array<{ id: string }>
  ).map((row) => row.id);
  if (ids.length !== currentIds.length) return false;
  const current = new Set(currentIds);
  const seen = new Set<string>();
  for (const id of ids) {
    if (!current.has(id) || seen.has(id)) return false; // foreign id or duplicate
    seen.add(id);
  }
  const now = Date.now();
  const step = db.raw.prepare(
    'UPDATE table_columns SET position = ?, updated_at = ? WHERE id = ? AND doc_id = ?',
  );
  db.raw.exec('BEGIN');
  try {
    ids.forEach((id, position) => step.run(position, now, id, docId));
    db.raw.exec('COMMIT');
  } catch (err) {
    db.raw.exec('ROLLBACK');
    throw err;
  }
  return true;
};

/** Returns null if the parent doc does not exist. */
export const createRow = (db: Db, docId: string): TableRow | null => {
  if (!getDoc(db, docId)) return null;
  const id = randomUUID();
  const now = Date.now();
  db.raw
    .prepare(
      'INSERT INTO table_rows (id, doc_id, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    )
    .run(id, docId, nextRowPosition(db, docId), now, now);
  return getRow(db, id);
};

/**
 * Partial cell upsert: only the given keys are written (values verbatim —
 * '' clears a cell); keys of other columns/rows are untouched. The route
 * validates that every key is a column of this row's table first.
 */
export const updateRowCells = (
  db: Db,
  rowId: string,
  cells: Record<string, string>,
): TableRow | null => {
  if (!getRow(db, rowId)) return null;
  const now = Date.now();
  const upsert = db.raw.prepare(`
    INSERT INTO table_cells (row_id, column_id, value) VALUES (?, ?, ?)
    ON CONFLICT (row_id, column_id) DO UPDATE SET value = excluded.value
  `);
  db.raw.exec('BEGIN');
  try {
    for (const [columnId, value] of Object.entries(cells)) {
      upsert.run(rowId, columnId, value);
    }
    db.raw.prepare('UPDATE table_rows SET updated_at = ? WHERE id = ?').run(now, rowId);
    db.raw.exec('COMMIT');
  } catch (err) {
    db.raw.exec('ROLLBACK');
    throw err;
  }
  return getRowWithCells(db, rowId);
};

/** Cells of the row cascade away via the FK (ON DELETE CASCADE). */
export const deleteRow = (db: Db, rowId: string): boolean =>
  changedRows(db.raw.prepare('DELETE FROM table_rows WHERE id = ?').run(rowId)) > 0;

/** Parent doc id of an item — item routes enforce visibility via this. */
export const getDocIdForItem = (db: Db, itemId: string): string | null =>
  oneRow<{ doc_id: string }>(
    db.raw.prepare('SELECT doc_id FROM items WHERE id = ?').get(itemId),
  )?.doc_id ?? null;

/** Parent doc id of a table column — column routes enforce visibility via this. */
export const getDocIdForColumn = (db: Db, columnId: string): string | null =>
  oneRow<{ doc_id: string }>(
    db.raw.prepare('SELECT doc_id FROM table_columns WHERE id = ?').get(columnId),
  )?.doc_id ?? null;

/** Parent doc id of a table row — row routes enforce visibility via this. */
export const getDocIdForRow = (db: Db, rowId: string): string | null =>
  oneRow<{ doc_id: string }>(
    db.raw.prepare('SELECT doc_id FROM table_rows WHERE id = ?').get(rowId),
  )?.doc_id ?? null;