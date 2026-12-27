/**
 * Typed fetch wrapper for the Notesy API. Pattern reference for all
 * client -> server calls. Throws Error with the server's message on failure.
 */
import type {
  Doc,
  Item,
  DocSummary,
  User,
  LoginBody,
  LoginResult,
  CreateDocBody,
  UpdateDocBody,
  UpdateItemBody,
  TableData,
  TableColumn,
  TableRow,
} from '../shared/types.js';

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init.headers ?? {}) },
  });
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      const body = (await res.json()) as { error?: string };
      if (body.error) msg = body.error;
    } catch {
      /* non-JSON error body; keep status message */
    }
    throw new Error(msg);
  }
  return res.status === 204 ? (undefined as T) : ((await res.json()) as T);
}

export const api = {
  login: (body: LoginBody) =>
    request<LoginResult>('/api/login', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  logout: () => request<void>('/api/logout', { method: 'POST' }),
  me: () => request<User>('/api/me'),
  listDocs: () => request<DocSummary[]>('/api/docs'),
  createDoc: (body: CreateDocBody) =>
    request<Doc>('/api/docs', { method: 'POST', body: JSON.stringify(body) }),
  getDoc: (id: string) => request<Doc>(`/api/docs/${encodeURIComponent(id)}`),
  updateDoc: (id: string, body: UpdateDocBody) =>
    request<Doc>(`/api/docs/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  deleteDoc: (id: string) =>
    request<void>(`/api/docs/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  listItems: (docId: string) =>
    request<Item[]>(`/api/docs/${encodeURIComponent(docId)}/items`),
  createItem: (docId: string, text: string) =>
    request<Item>(`/api/docs/${encodeURIComponent(docId)}/items`, {
      method: 'POST',
      body: JSON.stringify({ text }),
    }),
  updateItem: (id: string, body: UpdateItemBody) =>
    request<Item>(`/api/items/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  deleteItem: (id: string) =>
    request<void>(`/api/items/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  /** B13/B14: bulk reorder — one atomic PATCH with the full ordered id list. */
  reorderItems: (docId: string, ids: string[]) =>
    request<void>(`/api/docs/${encodeURIComponent(docId)}/items/reorder`, {
      method: 'PATCH',
      body: JSON.stringify({ ids }),
    }),
  // --- tables (v0.3, PLAN §15.4) — thin fetch wrappers, same pattern ---
  getTable: (docId: string) =>
    request<TableData>(`/api/docs/${encodeURIComponent(docId)}/table`),
  createColumn: (docId: string, title = '') =>
    request<TableColumn>(`/api/docs/${encodeURIComponent(docId)}/table/columns`, {
      method: 'POST',
      body: JSON.stringify({ title }),
    }),
  updateColumn: (columnId: string, title: string) =>
    request<TableColumn>(`/api/table-columns/${encodeURIComponent(columnId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ title }),
    }),
  deleteColumn: (columnId: string) =>
    request<void>(`/api/table-columns/${encodeURIComponent(columnId)}`, {
      method: 'DELETE',
    }),
  reorderColumns: (docId: string, ids: string[]) =>
    request<void>(`/api/docs/${encodeURIComponent(docId)}/table/columns/reorder`, {
      method: 'PATCH',
      body: JSON.stringify({ ids }),
    }),
  createRow: (docId: string) =>
    request<TableRow>(`/api/docs/${encodeURIComponent(docId)}/table/rows`, {
      method: 'POST',
    }),
  updateRowCells: (rowId: string, cells: Record<string, string>) =>
    request<TableRow>(`/api/table-rows/${encodeURIComponent(rowId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ cells }),
    }),
  deleteRow: (rowId: string) =>
    request<void>(`/api/table-rows/${encodeURIComponent(rowId)}`, {
      method: 'DELETE',
    }),
  // --- sharing (v0.4 A3, PLAN §16.6) — thin fetch wrappers, same pattern ---
  listUsers: () => request<User[]>('/api/users'),
  /** Full-replace of the grant set; owner-only (server 403 is the backstop). */
  setDocAccess: (docId: string, userIds: string[]) =>
    request<Doc>(`/api/docs/${encodeURIComponent(docId)}/access`, {
      method: 'PUT',
      body: JSON.stringify({ userIds }),
    }),
  // --- pins (v0.4 A4, PLAN §16.12) — per-user, no SSE; 204 both directions ---
  listPins: () => request<string[]>('/api/pins'),
  pinDoc: (docId: string) =>
    request<void>(`/api/docs/${encodeURIComponent(docId)}/pin`, {
      method: 'POST',
    }),
  unpinDoc: (docId: string) =>
    request<void>(`/api/docs/${encodeURIComponent(docId)}/pin`, {
      method: 'DELETE',
    }),
};