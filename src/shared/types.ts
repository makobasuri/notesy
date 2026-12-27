/**
 * Shared DTOs between server and client.
 *
 * RULE: this module must stay TYPES-ONLY. Client code imports it with
 * `import type { ... }` so nothing is emitted at runtime and no runtime
 * import crosses the server/client bundle boundary. No runtime values here.
 */

export type DocKind = 'note' | 'checklist' | 'table';

export interface Doc {
  id: string;
  kind: DocKind;
  title: string;
  /** Free text for notes; unused for checklists. */
  content: string;
  /** Creator; always has access (and is the only one who can manage it). */
  ownerId: string;
  /** Users granted RW access (owner excluded). Empty = private. §16.2 (v0.4) */
  accessUserIds: string[];
  createdAt: number;
  updatedAt: number;
}

export interface Item {
  id: string;
  docId: string;
  text: string;
  done: boolean;
  position: number;
  createdAt: number;
  updatedAt: number;
}

/** Row shape for the doc list view (aggregates computed server-side). */
export interface DocSummary {
  id: string;
  kind: DocKind;
  title: string;
  /** Creator's username — shown as the "by …" badge on doc cards (B4). */
  ownerName: string;
  updatedAt: number;
  itemCount: number;
  doneCount: number;
  /** kind === 'table' only: row count (0 for notes/checklists). v0.3 §15. */
  rowCount: number;
  /** Grant count (owner excluded). 0 = private → 🔒 badge (§16.2, v0.4). */
  accessCount: number;
  /** Per viewer (P-A10, §16.12): true → 📌 badge + list order (pinned group first). */
  pinned: boolean;
}

// --- tables (v0.3, PLAN §15) ---

/** One column of a table doc. Titles may be empty (rendered muted). */
export interface TableColumn {
  id: string;
  docId: string;
  title: string;
  position: number;
  createdAt: number;
  updatedAt: number;
}

/**
 * One row of a table doc. All cells are plain text — never typed. `cells`
 * maps columnId -> text; a missing key means the cell is empty.
 */
export interface TableRow {
  id: string;
  docId: string;
  position: number;
  cells: Record<string, string>;
  createdAt: number;
  updatedAt: number;
}

/** One fetch of a whole table (GET /api/docs/:id/table) — doc view input. */
export interface TableData {
  columns: TableColumn[];
  rows: TableRow[];
}

// --- request bodies ---

export interface User {
  id: string;
  username: string;
}

export interface LoginBody {
  username: string;
  password: string;
}

/** Success shape of POST /api/login (failures are `{ error }` + 401/429). */
export interface LoginResult {
  ok: true;
  user: User;
}

export interface CreateDocBody {
  kind: DocKind;
  title?: string;
  content?: string;
  /**
   * kind === 'table' only (v0.3 §15.4): initial column titles, in order.
   * 1..MAX_TABLE_COLUMNS (50) strings; each is trimmed server-side, empty
   * titles are allowed. Absent → the server creates one empty-title column.
   */
  columns?: string[];
  // v0.4 §16.2.4: no privacy field — every new doc starts private (zero
  // grants); access is managed via PUT /api/docs/:id/access.
}

export interface UpdateDocBody {
  title?: string;
  content?: string;
}

/** PUT /api/docs/:id/access (v0.4 §16.3) — full replacement of the grant
 *  set; owner-only. Duplicates are deduped server-side (set semantics). */
export interface SetAccessBody {
  userIds: string[];
}

export interface CreateItemBody {
  text: string;
}

export interface UpdateItemBody {
  text?: string;
  done?: boolean;
}

/** B13 (PLAN §14.5): bulk reorder — a complete, ordered id list for a doc. */
export interface ReorderItemsBody {
  ids: string[];
}

// --- table request bodies (v0.3, PLAN §15.4) ---

/** POST /api/docs/:id/table/columns — append a column (title optional). */
export interface CreateColumnBody {
  title?: string;
}

/** PATCH /api/table-columns/:id — rename (trimmed server-side; '' allowed). */
export interface UpdateColumnBody {
  title: string;
}

/** PATCH /api/docs/:id/table/columns/reorder — exact permutation of the
 *  doc's column ids (same contract as ReorderItemsBody, B13). */
export interface ReorderColumnsBody {
  ids: string[];
}

/**
 * PATCH /api/table-rows/:id — partial cell upsert: each key is a column id
 * of this row's table (unknown key → 400), each value the new cell text
 * (stored verbatim; '' clears the cell). Keys absent from the object are
 * untouched. POST /api/docs/:id/table/rows takes no body.
 */
export interface UpdateRowCellsBody {
  cells: Record<string, string>;
}

// --- SSE event envelope (batch 3) ---
// Events carry ids only; clients refetch the affected doc (see PLAN.md §7).

export type ServerEvent =
  | { type: 'doc.upsert'; docId: string }
  | { type: 'doc.delete'; docId: string }
  | { type: 'item.upsert'; docId: string; itemId: string }
  | { type: 'item.delete'; docId: string; itemId: string }
  | { type: 'items.reorder'; docId: string };

export interface ApiError {
  error: string;
}