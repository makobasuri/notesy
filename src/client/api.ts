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
};