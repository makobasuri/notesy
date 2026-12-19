/**
 * Notesy client — worked example slice.
 *
 * Shows the patterns to copy: hash router, typed api calls, DOM rendering
 * via textContent (NEVER innerHTML with user data), debounced autosave.
 * Batch 3 adds SSE live updates; batch 4 replaces this with the full UI.
 */
import { api } from './api.js';
import type { Doc, Item, DocSummary } from '../shared/types.js';

const root = document.querySelector<HTMLElement>('#app')!;
const statusEl = document.querySelector<HTMLElement>('#status')!;

type Route = { name: 'list' } | { name: 'doc'; id: string };

function parseRoute(): Route {
  const m = location.hash.match(/^#\/doc\/(.+)$/);
  return m ? { name: 'doc', id: decodeURIComponent(m[1]) } : { name: 'list' };
}

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string> = {},
  ...children: Array<Node | string>
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') el.className = v;
    else el.setAttribute(k, v);
  }
  for (const child of children) el.append(child);
  return el;
}

function setStatus(msg: string): void {
  statusEl.textContent = msg;
  if (msg) {
    window.setTimeout(() => {
      if (statusEl.textContent === msg) statusEl.textContent = '';
    }, 2500);
  }
}

async function render(): Promise<void> {
  const route = parseRoute();
  root.replaceChildren();
  try {
    if (route.name === 'list') await renderList();
    else await renderDoc(route.id);
  } catch (err) {
    root.append(
      h('p', { class: 'error' }, `Could not load: ${(err as Error).message}`),
    );
  }
}

async function renderList(): Promise<void> {
  const docs = await api.listDocs();

  const toolbar = h(
    'div',
    { class: 'toolbar' },
    h('button', { id: 'new-note', class: 'btn' }, '+ Note'),
    h('button', { id: 'new-checklist', class: 'btn btn-accent' }, '+ Checklist'),
  );
  toolbar.addEventListener('click', async (ev) => {
    const target = ev.target as HTMLElement;
    const kind =
      target.id === 'new-note' ? 'note' : target.id === 'new-checklist' ? 'checklist' : null;
    if (!kind) return;
    try {
      const doc = await api.createDoc({ kind, title: kind === 'note' ? 'Untitled note' : 'Shopping' });
      location.hash = `#/doc/${doc.id}`;
    } catch (err) {
      setStatus(`Create failed: ${(err as Error).message}`);
    }
  });

  root.append(toolbar);

  if (docs.length === 0) {
    root.append(h('p', { class: 'empty' }, 'No documents yet. Create a note or a checklist.'));
    return;
  }

  const list = h('ul', { class: 'doc-list' });
  for (const doc of docs) list.append(renderDocCard(doc));
  root.append(list);
}

function renderDocCard(doc: DocSummary): HTMLElement {
  const badge = h('span', { class: `badge badge-${doc.kind}` }, doc.kind);
  const meta =
    doc.kind === 'checklist'
      ? `${doc.doneCount}/${doc.itemCount} done`
      : new Date(doc.updatedAt).toLocaleString();
  const del = h('button', { class: 'btn btn-ghost btn-delete', title: 'Delete' }, '✕');
  del.addEventListener('click', async (ev) => {
    ev.stopPropagation();
    if (!confirm('Delete this document?')) return;
    try {
      await api.deleteDoc(doc.id);
      await render();
    } catch (err) {
      setStatus(`Delete failed: ${(err as Error).message}`);
    }
  });
  const card = h(
    'li',
    { class: 'card', tabindex: '0' },
    h('div', { class: 'card-title' }, doc.title || '(untitled)'),
    h('div', { class: 'card-meta' }, badge, h('span', {}, meta)),
    del,
  );
  card.addEventListener('click', () => {
    location.hash = `#/doc/${doc.id}`;
  });
  card.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') location.hash = `#/doc/${doc.id}`;
  });
  return card;
}

async function renderDoc(id: string): Promise<void> {
  const doc = await api.getDoc(id);
  const back = h('a', { class: 'btn btn-ghost', href: '#/' }, '← All documents');
  root.append(back);

  const titleInput = h('input', {
    class: 'title-input',
    value: doc.title,
    placeholder: 'Title',
    'aria-label': 'Document title',
  });
  let titleTimer: number | undefined;
  titleInput.addEventListener('input', () => {
    window.clearTimeout(titleTimer);
    titleTimer = window.setTimeout(async () => {
      try {
        await api.updateDoc(doc.id, { title: titleInput.value });
        setStatus('Saved');
      } catch (err) {
        setStatus(`Save failed: ${(err as Error).message}`);
      }
    }, 500);
  });
  root.append(titleInput);

  if (doc.kind === 'note') {
    const textarea = h('textarea', {
      class: 'note-editor',
      placeholder: 'Write here…',
      'aria-label': 'Note content',
    });
    textarea.value = doc.content;
    let timer: number | undefined;
    textarea.addEventListener('input', () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(async () => {
        try {
          await api.updateDoc(doc.id, { content: textarea.value });
          setStatus('Saved');
        } catch (err) {
          setStatus(`Save failed: ${(err as Error).message}`);
        }
      }, 500);
    });
    root.append(textarea);
  } else {
    await renderChecklist(doc);
  }
}

async function renderChecklist(doc: Doc): Promise<void> {
  const items = await api.listItems(doc.id);
  const ul = h('ul', { class: 'item-list' });

  for (const item of items) ul.append(renderItem(doc.id, item));

  const form = h('form', { class: 'add-form' });
  const input = h('input', {
    class: 'add-input',
    placeholder: 'Add item…',
    'aria-label': 'New item',
    autocomplete: 'off',
  });
  form.append(input, h('button', { class: 'btn btn-accent', type: 'submit' }, 'Add'));
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const text = input.value.trim();
    if (!text) return;
    input.value = '';
    try {
      const created = await api.createItem(doc.id, text);
      ul.append(renderItem(doc.id, created));
    } catch (err) {
      setStatus(`Add failed: ${(err as Error).message}`);
    }
  });

  root.append(ul, form);
}

function renderItem(docId: string, item: Item): HTMLElement {
  const checkbox = h('input', { type: 'checkbox' });
  checkbox.checked = item.done;
  checkbox.addEventListener('change', async () => {
    try {
      await api.updateItem(item.id, { done: checkbox.checked });
      label.classList.toggle('done', checkbox.checked);
    } catch (err) {
      checkbox.checked = !checkbox.checked;
      setStatus(`Update failed: ${(err as Error).message}`);
    }
  });
  const label = h('span', { class: item.done ? 'item-text done' : 'item-text' }, item.text);
  const del = h('button', { class: 'btn btn-ghost btn-delete', title: 'Delete item' }, '✕');
  del.addEventListener('click', async () => {
    try {
      await api.deleteItem(item.id);
      li.remove();
    } catch (err) {
      setStatus(`Delete failed: ${(err as Error).message}`);
    }
  });
  const li = h(
    'li',
    { class: 'item', 'data-id': docId },
    checkbox,
    label,
    del,
  );
  return li;
}

window.addEventListener('hashchange', () => void render());
void render();