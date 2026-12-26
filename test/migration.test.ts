/**
 * v2→v3 migration tests (v0.4, PLAN §16.4/§16.7).
 *
 * The fixture is a hand-built true v2 database (temp file, raw SQL — the only
 * way to get a pre-v0.4 file, since openDb migrates on open; the v1→v2 test
 * in table.test.ts is the precedent). Assertions per §16.7: schema_version
 * 3; private docs → zero grants; shared docs → a grant for every non-owner
 * user (P-A1); all content intact; reopening is a no-op (idempotent); a
 * fresh :memory: DB lands directly on v3 with doc_access present.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/server/db.js';
import * as store from '../src/server/db.js';

const SCHEMA_V2_SQL = `
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  INSERT INTO meta (key, value) VALUES ('schema_version', '2');
  CREATE TABLE users (
    id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE,
    pw_hash TEXT NOT NULL, pw_salt TEXT NOT NULL, created_at INTEGER NOT NULL
  );
  CREATE TABLE docs (
    id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES users(id),
    private INTEGER NOT NULL DEFAULT 0,
    kind TEXT NOT NULL CHECK (kind IN ('note', 'checklist', 'table')),
    title TEXT NOT NULL DEFAULT '', content TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
  CREATE TABLE items (
    id TEXT PRIMARY KEY, doc_id TEXT NOT NULL REFERENCES docs(id) ON DELETE CASCADE,
    text TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0, position INTEGER NOT NULL,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
  CREATE INDEX idx_items_doc ON items(doc_id, position);
  CREATE TABLE table_columns (
    id TEXT PRIMARY KEY, doc_id TEXT NOT NULL REFERENCES docs(id) ON DELETE CASCADE,
    title TEXT NOT NULL DEFAULT '', position INTEGER NOT NULL,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
  CREATE INDEX idx_table_columns_doc ON table_columns(doc_id, position);
  CREATE TABLE table_rows (
    id TEXT PRIMARY KEY, doc_id TEXT NOT NULL REFERENCES docs(id) ON DELETE CASCADE,
    position INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
  CREATE INDEX idx_table_rows_doc ON table_rows(doc_id, position);
  CREATE TABLE table_cells (
    row_id TEXT NOT NULL REFERENCES table_rows(id) ON DELETE CASCADE,
    column_id TEXT NOT NULL REFERENCES table_columns(id) ON DELETE CASCADE,
    value TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (row_id, column_id)
  );
`;

/** Seeds a genuine v2 db: alice's private note, alice's shared checklist
 *  (with items), bob's shared table (with columns + one filled row). */
const seedV2Db = (path: string): void => {
  const seed = new DatabaseSync(path);
  seed.exec(SCHEMA_V2_SQL);
  const now = Date.now();
  // users first — node:sqlite enforces FK constraints by default
  seed
    .prepare('INSERT INTO users (id, username, pw_hash, pw_salt, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('u-alice', 'alice', 'hash', 'salt', now);
  seed
    .prepare('INSERT INTO users (id, username, pw_hash, pw_salt, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('u-bob', 'bob', 'hash', 'salt', now);
  const insertDoc = seed.prepare(
    'INSERT INTO docs (id, owner_id, private, kind, title, content, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  );
  insertDoc.run('d-private', 'u-alice', 1, 'note', 'Diary', 'top secret', now, now);
  insertDoc.run('d-shared', 'u-alice', 0, 'checklist', 'List', '', now, now);
  insertDoc.run('d-table', 'u-bob', 0, 'table', 'Grid', '', now, now);
  seed
    .prepare(
      'INSERT INTO items (id, doc_id, text, done, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
    .run('i1', 'd-shared', 'Milk', 0, 0, now, now);
  seed
    .prepare(
      'INSERT INTO items (id, doc_id, text, done, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
    .run('i2', 'd-shared', 'Bread', 1, 1, now, now);
  seed
    .prepare(
      'INSERT INTO table_columns (id, doc_id, title, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    )
    .run('c1', 'd-table', 'A', 0, now, now);
  seed
    .prepare(
      'INSERT INTO table_columns (id, doc_id, title, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    )
    .run('c2', 'd-table', 'B', 1, now, now);
  seed
    .prepare(
      'INSERT INTO table_rows (id, doc_id, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    )
    .run('r1', 'd-table', 0, now, now);
  seed
    .prepare('INSERT INTO table_cells (row_id, column_id, value) VALUES (?, ?, ?)')
    .run('r1', 'c1', 'x');
  seed
    .prepare('INSERT INTO table_cells (row_id, column_id, value) VALUES (?, ?, ?)')
    .run('r1', 'c2', 'y');
  seed.close();
};

const versionOf = (db: ReturnType<typeof openDb>): string =>
  (
    db.raw
      .prepare("SELECT value FROM meta WHERE key = 'schema_version'")
      .get() as { value: string }
  ).value;

const countOf = (db: ReturnType<typeof openDb>, sql: string): number =>
  Number((db.raw.prepare(sql).get() as { n: number }).n);

test('migration v2→v3: backfill, private-column removal, content intact (§16.4)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'notesy-a2-'));
  const path = join(dir, 'v2.db');
  try {
    seedV2Db(path);

    const migrated = openDb(path);
    try {
      // stamped to v3
      assert.equal(versionOf(migrated), '3');

      // the private column is gone (v3 docs shape)
      const columns = (
        migrated.raw.prepare('PRAGMA table_info(docs)').all() as Array<{ name: string }>
      ).map((column) => column.name);
      assert.equal(columns.includes('private'), false);

      // all docs intact (kinds, titles, contents)
      const docs = (
        migrated.raw
          .prepare('SELECT id, kind, title, content FROM docs ORDER BY id')
          .all() as Array<{ id: string; kind: string; title: string; content: string }>
      ).map((doc) => ({ ...doc }));
      assert.deepEqual(docs, [
        { id: 'd-private', kind: 'note', title: 'Diary', content: 'top secret' },
        { id: 'd-shared', kind: 'checklist', title: 'List', content: '' },
        { id: 'd-table', kind: 'table', title: 'Grid', content: '' },
      ]);

      // items + table content intact (the FK-cascade trap — DROP TABLE docs
      // with FKs ON would have wiped them; the migration runs FKs OFF)
      assert.equal(countOf(migrated, 'SELECT COUNT(*) AS n FROM items'), 2);
      assert.equal(countOf(migrated, 'SELECT COUNT(*) AS n FROM table_columns'), 2);
      assert.equal(countOf(migrated, 'SELECT COUNT(*) AS n FROM table_cells'), 2);

      // backfill (P-A1): shared docs grant every non-owner user; private
      // docs stay private (zero grants)
      const grants = (
        migrated.raw
          .prepare('SELECT doc_id, user_id FROM doc_access ORDER BY doc_id, user_id')
          .all() as Array<{ doc_id: string; user_id: string }>
      ).map((row) => ({ ...row }));
      assert.deepEqual(grants, [
        { doc_id: 'd-shared', user_id: 'u-bob' },
        { doc_id: 'd-table', user_id: 'u-alice' },
      ]);
      assert.equal(countOf(migrated, "SELECT COUNT(*) AS n FROM doc_access WHERE doc_id = 'd-private'"), 0);

      // the store sees the same ACL
      assert.deepEqual(store.getDoc(migrated, 'd-shared')?.accessUserIds, ['u-bob']);
      assert.deepEqual(store.getDoc(migrated, 'd-private')?.accessUserIds, []);
      assert.deepEqual(store.getDoc(migrated, 'd-table')?.accessUserIds, ['u-alice']);

      assert.deepEqual(migrated.raw.prepare('PRAGMA foreign_key_check').all(), []);
    } finally {
      migrated.close();
    }

    // idempotent: reopening the migrated file is a no-op — no duplicate
    // grants, everything survives
    const reopened = openDb(path);
    try {
      assert.equal(versionOf(reopened), '3');
      assert.equal(countOf(reopened, 'SELECT COUNT(*) AS n FROM docs'), 3);
      assert.equal(countOf(reopened, 'SELECT COUNT(*) AS n FROM doc_access'), 2);
      assert.equal(countOf(reopened, 'SELECT COUNT(*) AS n FROM items'), 2);
      assert.deepEqual(reopened.raw.prepare('PRAGMA foreign_key_check').all(), []);
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a fresh :memory: db lands directly on v3 with doc_access present', () => {
  const db = openDb(':memory:');
  try {
    assert.equal(versionOf(db), '3');
    const tables = (
      db.raw
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'doc_access'")
        .all() as Array<{ name: string }>
    ).map((row) => row.name);
    assert.deepEqual(tables, ['doc_access']);
    // and the v3 docs shape works end to end: create → grant → access set
    const salt = 'salt';
    const owner = store.createUser(db, { username: 'fresh', pwHash: 'h', pwSalt: salt });
    const grantee = store.createUser(db, { username: 'other', pwHash: 'h', pwSalt: salt });
    const doc = store.createDoc(db, { kind: 'note', title: 'Fresh', ownerId: owner.id });
    assert.deepEqual(doc.accessUserIds, []);
    const updated = store.setDocAccess(db, doc.id, [grantee.id]);
    assert.deepEqual(updated?.accessUserIds, [grantee.id]);
    assert.deepEqual(db.raw.prepare('PRAGMA foreign_key_check').all(), []);
  } finally {
    db.close();
  }
});