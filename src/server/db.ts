/**
 * SQLite persistence layer. The ONLY module that touches node:sqlite.
 * All other code goes through these functions (swap-friendly boundary).
 */
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import type { Doc, Item, DocKind, DocSummary } from '../shared/types.js';

export interface Db {
  raw: DatabaseSync;
  close(): void;
}

interface DocRow {
  id: string;
  kind: string;
  title: string;
  content: string;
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

type SqlParam = string | number | null;

function toDoc(r: DocRow): Doc {
  return {
    id: r.id,
    kind: r.kind === 'checklist' ? 'checklist' : 'note',
    title: r.title,
    content: r.content,
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  };
}

function toItem(r: ItemRow): Item {
  return {
    id: r.id,
    docId: r.doc_id,
    text: r.text,
    done: r.done === 1,
    position: Number(r.position),
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  };
}

export function openDb(path = ':memory:'): Db {
  const raw = new DatabaseSync(path);
  raw.exec('PRAGMA journal_mode = WAL');
  raw.exec('PRAGMA foreign_keys = ON');
  raw.exec(`
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )
  `);
  raw.exec(`
    CREATE TABLE IF NOT EXISTS docs (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('note', 'checklist')),
      title TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `);
  raw.exec(`
    CREATE TABLE IF NOT EXISTS items (
      id TEXT PRIMARY KEY,
      doc_id TEXT NOT NULL REFERENCES docs(id) ON DELETE CASCADE,
      text TEXT NOT NULL,
      done INTEGER NOT NULL DEFAULT 0,
      position INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `);
  raw.exec('CREATE INDEX IF NOT EXISTS idx_items_doc ON items(doc_id, position)');
  return { raw, close: () => raw.close() };
}

// --- docs ---

export function listDocs(db: Db): DocSummary[] {
  const rows = db.raw
    .prepare(
      `SELECT d.id, d.kind, d.title, d.updated_at,
              (SELECT COUNT(*) FROM items i WHERE i.doc_id = d.id) AS item_count,
              (SELECT COUNT(*) FROM items i WHERE i.doc_id = d.id AND i.done = 1) AS done_count
       FROM docs d
       ORDER BY d.updated_at DESC`,
    )
    .all() as unknown as Array<{
    id: string;
    kind: string;
    title: string;
    updated_at: number;
    item_count: number;
    done_count: number;
  }>;
  return rows.map((r) => ({
    id: r.id,
    kind: r.kind === 'checklist' ? 'checklist' : 'note',
    title: r.title,
    updatedAt: Number(r.updated_at),
    itemCount: Number(r.item_count),
    doneCount: Number(r.done_count),
  }));
}

export function getDoc(db: Db, id: string): Doc | null {
  const row = db.raw.prepare('SELECT * FROM docs WHERE id = ?').get(id) as
    | unknown
    | undefined;
  return row ? toDoc(row as DocRow) : null;
}

export function createDoc(
  db: Db,
  input: { kind: DocKind; title?: string; content?: string },
): Doc {
  const id = randomUUID();
  const now = Date.now();
  db.raw
    .prepare(
      'INSERT INTO docs (id, kind, title, content, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    )
    .run(id, input.kind, input.title ?? '', input.content ?? '', now, now);
  return getDoc(db, id)!;
}

/** Partial update; returns null if the doc does not exist. */
export function updateDoc(
  db: Db,
  id: string,
  patch: { title?: string; content?: string },
): Doc | null {
  const sets: string[] = [];
  const vals: SqlParam[] = [];
  if (patch.title !== undefined) {
    sets.push('title = ?');
    vals.push(patch.title);
  }
  if (patch.content !== undefined) {
    sets.push('content = ?');
    vals.push(patch.content);
  }
  if (sets.length > 0) {
    sets.push('updated_at = ?');
    vals.push(Date.now());
    vals.push(id);
    db.raw.prepare(`UPDATE docs SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  }
  return getDoc(db, id);
}

export function deleteDoc(db: Db, id: string): boolean {
  const info = db.raw.prepare('DELETE FROM docs WHERE id = ?').run(id) as
    | { changes: number | bigint }
    | undefined;
  return Number(info?.changes ?? 0) > 0;
}

// --- items ---

export function listItems(db: Db, docId: string): Item[] {
  const rows = db.raw
    .prepare('SELECT * FROM items WHERE doc_id = ? ORDER BY position ASC, created_at ASC')
    .all(docId) as unknown as ItemRow[];
  return rows.map(toItem);
}

/** Returns null if the parent doc does not exist. */
export function createItem(db: Db, docId: string, text: string): Item | null {
  if (!getDoc(db, docId)) return null;
  const pos = db.raw
    .prepare(
      'SELECT COALESCE(MAX(position), -1) + 1 AS p FROM items WHERE doc_id = ?',
    )
    .get(docId) as unknown as { p: number } | undefined;
  const id = randomUUID();
  const now = Date.now();
  db.raw
    .prepare(
      'INSERT INTO items (id, doc_id, text, done, position, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?, ?)',
    )
    .run(id, docId, text, Number(pos?.p ?? -1) + 1, now, now);
  const row = db.raw.prepare('SELECT * FROM items WHERE id = ?').get(id) as
    | unknown
    | undefined;
  return row ? toItem(row as ItemRow) : null;
}

/** Returns null if the item does not exist. */
export function updateItem(
  db: Db,
  id: string,
  patch: { text?: string; done?: boolean },
): Item | null {
  const sets: string[] = [];
  const vals: SqlParam[] = [];
  if (patch.text !== undefined) {
    sets.push('text = ?');
    vals.push(patch.text);
  }
  if (patch.done !== undefined) {
    sets.push('done = ?');
    vals.push(patch.done ? 1 : 0);
  }
  if (sets.length > 0) {
    sets.push('updated_at = ?');
    vals.push(Date.now());
    vals.push(id);
    db.raw.prepare(`UPDATE items SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  }
  const row = db.raw.prepare('SELECT * FROM items WHERE id = ?').get(id) as
    | unknown
    | undefined;
  return row ? toItem(row as ItemRow) : null;
}

export function deleteItem(db: Db, id: string): boolean {
  const info = db.raw.prepare('DELETE FROM items WHERE id = ?').run(id) as
    | { changes: number | bigint }
    | undefined;
  return Number(info?.changes ?? 0) > 0;
}