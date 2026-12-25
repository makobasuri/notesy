/**
 * SQLite persistence layer — the ONLY module that touches node:sqlite.
 * Everything else goes through these exported functions (swap-friendly
 * boundary). Style: pure arrow functions over the connection, no exported
 * mutable state.
 */
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import type { Doc, Item, DocKind, DocSummary } from '../shared/types.js';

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
  private: number;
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
  private: number;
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

const toDoc = (row: DocRow): Doc => ({
  id: row.id,
  kind: toKind(row.kind),
  title: row.title,
  content: row.content,
  ownerId: row.owner_id,
  private: row.private === 1,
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
`;

export const openDb = (path = ':memory:'): Db => {
  const raw = new DatabaseSync(path);
  raw.exec('PRAGMA journal_mode = WAL');
  raw.exec('PRAGMA foreign_keys = ON');
  raw.exec(SCHEMA_SQL);
  return { raw, close: () => raw.close() };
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
 * Delete a user and everything they own: their docs go first (the items
 * cascade via the FK), then the user row. Returns null when the user does not
 * exist. Their session cookies stop working immediately — the API session gate
 * re-checks findUserById on every request.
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
 * Docs visible to `viewerId`: everything shared, plus private docs the viewer
 * owns (PLAN §5.3 — enforced here so no route can forget it).
 */
const LIST_DOCS_SQL = `
  SELECT d.id, d.kind, d.title, d.updated_at, d.private, u.username AS owner_name,
         (SELECT COUNT(*) FROM items i WHERE i.doc_id = d.id) AS item_count,
         (SELECT COUNT(*) FROM items i WHERE i.doc_id = d.id AND i.done = 1) AS done_count,
         (SELECT COUNT(*) FROM table_rows r WHERE r.doc_id = d.id) AS row_count
  FROM docs d
  JOIN users u ON u.id = d.owner_id
  WHERE d.private = 0 OR d.owner_id = ?
  ORDER BY d.updated_at DESC
`;

export const listDocs = (db: Db, viewerId: string): DocSummary[] =>
  (db.raw.prepare(LIST_DOCS_SQL).all(viewerId) as unknown as DocListRow[]).map(
    (row) => ({
      id: row.id,
      kind: toKind(row.kind),
      title: row.title,
      ownerName: row.owner_name,
      updatedAt: Number(row.updated_at),
      itemCount: Number(row.item_count),
      doneCount: Number(row.done_count),
      rowCount: Number(row.row_count),
      private: row.private === 1,
    }),
  );

export const getDoc = (db: Db, id: string): Doc | null => {
  const row = oneRow<DocRow>(db.raw.prepare('SELECT * FROM docs WHERE id = ?').get(id));
  return row ? toDoc(row) : null;
};

export const createDoc = (
  db: Db,
  input: { kind: DocKind; title?: string; content?: string; ownerId: string; private?: boolean },
): Doc => {
  const id = randomUUID();
  const now = Date.now();
  db.raw
    .prepare(
      'INSERT INTO docs (id, owner_id, private, kind, title, content, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    )
    .run(
      id,
      input.ownerId,
      input.private === true ? 1 : 0,
      input.kind,
      input.title ?? '',
      input.content ?? '',
      now,
      now,
    );
  return getDoc(db, id)!;
};

type DocPatch = { title?: string; content?: string; private?: boolean };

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
  table: 'docs' | 'items',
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
      private: patch.private === undefined ? undefined : patch.private ? 1 : 0,
    }),
  );
  return getDoc(db, id);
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

/** Parent doc id of an item — item routes enforce visibility via this. */
export const getDocIdForItem = (db: Db, itemId: string): string | null =>
  oneRow<{ doc_id: string }>(
    db.raw.prepare('SELECT doc_id FROM items WHERE id = ?').get(itemId),
  )?.doc_id ?? null;