/**
 * Shared DTOs between server and client.
 *
 * RULE: this module must stay TYPES-ONLY. Client code imports it with
 * `import type { ... }` so nothing is emitted at runtime and no runtime
 * import crosses the server/client bundle boundary. No runtime values here.
 */

export type DocKind = 'note' | 'checklist';

export interface Doc {
  id: string;
  kind: DocKind;
  title: string;
  /** Free text for notes; unused for checklists. */
  content: string;
  /** Creator; drives the private rule (only the owner may toggle it). */
  ownerId: string;
  /** true = only the owner sees/edits this doc. */
  private: boolean;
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
  /** Drives the 🔒 badge; the server already filters private docs to owners. */
  private: boolean;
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
  /** 1 = only the owner sees/edits this doc. Owner-only to toggle (B2). */
  private?: boolean;
}

export interface UpdateDocBody {
  title?: string;
  content?: string;
  private?: boolean;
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