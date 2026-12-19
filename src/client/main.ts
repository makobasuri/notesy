/**
 * Notesy client — worked example slice.
 *
 * Patterns to copy: hash routing, typed api calls, declarative element
 * builders, debounced autosave. User data renders via textContent only —
 * NEVER innerHTML. Batch 3 adds SSE live updates; batch 4 completes the UI.
 */
import { api } from './api.js';
import type { Doc, Item, DocSummary } from '../shared/types.js';

const appRoot = document.querySelector<HTMLElement>('#app')!;
const statusEl = document.querySelector<HTMLElement>('#status')!;

// --- small utilities -----------------------------------------------------

type Route = { name: 'list' } | { name: 'doc'; id: string };

const parseRoute = (): Route => {
  const match = location.hash.match(/^#\/doc\/(.+)$/);
  return match
    ? { name: 'doc', id: decodeURIComponent(match[1]) }
    : { name: 'list' };
};

const element = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string> = {},
  ...children: Array<Node | string>
): HTMLElementTagNameMap[K] => {
  const el = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) {
    if (name === 'class') el.className = value;
    else el.setAttribute(name, value);
  }
  el.append(...children);
  return el;
};

const debounce = <Args extends unknown[]>(
  fn: (...args: Args) => void,
  waitMs: number,
): ((...args: Args) => void) => {
  let timer: number | undefined;
  return (...args: Args): void => {
    clearTimeout(timer);
    timer = window.setTimeout(() => fn(...args), waitMs);
  };
};

const setStatus = (message: string): void => {
  statusEl.textContent = message;
  if (!message) return;
  window.setTimeout(() => {
    if (statusEl.textContent === message) statusEl.textContent = '';
  }, 2500);
};

const reportError = (action: string, err: unknown): void =>
  setStatus(`${action} failed: ${(err as Error).message}`);

// --- rendering -----------------------------------------------------------

const render = async (): Promise<void> => {
  const route = parseRoute();
  appRoot.replaceChildren();
  try {
    const view =
      route.name === 'list' ? await listView() : await docView(route.id);
    appRoot.append(view);
  } catch (err) {
    appRoot.append(
      element('p', { class: 'error' }, `Could not load: ${(err as Error).message}`),
    );
  }
};

const listView = async (): Promise<HTMLElement> => {
  const docs = await api.listDocs();
  return element(
    'div',
    { class: 'view' },
    newDocToolbar(),
    docs.length === 0
      ? element('p', { class: 'empty' }, 'No documents yet. Create a note or a checklist.')
      : element('ul', { class: 'doc-list' }, ...docs.map(docCard)),
  );
};

const newDocToolbar = (): HTMLElement => {
  const toolbar = element(
    'div',
    { class: 'toolbar' },
    element('button', { id: 'new-note', class: 'btn' }, '+ Note'),
    element('button', { id: 'new-checklist', class: 'btn btn-accent' }, '+ Checklist'),
  );
  toolbar.addEventListener('click', (ev) => {
    const buttonId = (ev.target as HTMLElement).id;
    const kind = buttonId === 'new-note' ? 'note' : buttonId === 'new-checklist' ? 'checklist' : null;
    if (!kind) return;
    void api
      .createDoc({ kind, title: kind === 'note' ? 'Untitled note' : 'Shopping' })
      .then((doc) => {
        location.hash = `#/doc/${doc.id}`;
      })
      .catch((err) => reportError('Create', err));
  });
  return toolbar;
};

const docCard = (doc: DocSummary): HTMLElement => {
  const meta =
    doc.kind === 'checklist'
      ? `${doc.doneCount}/${doc.itemCount} done`
      : new Date(doc.updatedAt).toLocaleString();
  const card = element(
    'li',
    { class: 'card', tabindex: '0' },
    element('div', { class: 'card-title' }, doc.title || '(untitled)'),
    element(
      'div',
      { class: 'card-meta' },
      element('span', { class: `badge badge-${doc.kind}` }, doc.kind),
      element('span', {}, meta),
    ),
    element('button', { class: 'btn btn-ghost btn-delete', title: 'Delete' }, '✕'),
  );
  const open = (): void => {
    location.hash = `#/doc/${doc.id}`;
  };
  card.addEventListener('click', open);
  card.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') open();
  });
  card.querySelector('.btn-delete')?.addEventListener('click', (ev) => {
    ev.stopPropagation();
    if (!confirm('Delete this document?')) return;
    void api.deleteDoc(doc.id).then(render).catch((err) => reportError('Delete', err));
  });
  return card;
};

const docView = async (id: string): Promise<HTMLElement> => {
  const doc = await api.getDoc(id);
  const saveField = (field: 'title' | 'content') =>
    debounce((value: string): void => {
      void api
        .updateDoc(doc.id, { [field]: value })
        .then(() => setStatus('Saved'))
        .catch((err) => reportError('Save', err));
    }, 500);

  const titleInput = element('input', {
    class: 'title-input',
    value: doc.title,
    placeholder: 'Title',
    'aria-label': 'Document title',
  });
  titleInput.addEventListener('input', () => saveField('title')(titleInput.value));

  return element(
    'div',
    { class: 'view' },
    element('a', { class: 'btn btn-ghost', href: '#/' }, '← All documents'),
    titleInput,
    doc.kind === 'note' ? noteEditor(doc) : await checklistView(doc),
  );
};

const noteEditor = (doc: Doc): HTMLElement => {
  const textarea = element('textarea', {
    class: 'note-editor',
    placeholder: 'Write here…',
    'aria-label': 'Note content',
  });
  textarea.value = doc.content;
  const save = debounce((value: string): void => {
    void api
      .updateDoc(doc.id, { content: value })
      .then(() => setStatus('Saved'))
      .catch((err) => reportError('Save', err));
  }, 500);
  textarea.addEventListener('input', () => save(textarea.value));
  return textarea;
};

const checklistView = async (doc: Doc): Promise<HTMLElement> => {
  const items = await api.listItems(doc.id);
  const list = element('ul', { class: 'item-list' }, ...items.map((item) => itemRow(doc.id, item)));

  const input = element('input', {
    class: 'add-input',
    placeholder: 'Add item…',
    'aria-label': 'New item',
    autocomplete: 'off',
  });
  const form = element(
    'form',
    { class: 'add-form' },
    input,
    element('button', { class: 'btn btn-accent', type: 'submit' }, 'Add'),
  );
  form.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const text = input.value.trim();
    if (!text) return;
    input.value = '';
    void api
      .createItem(doc.id, text)
      .then((created) => list.append(itemRow(doc.id, created)))
      .catch((err) => reportError('Add', err));
  });

  return element('div', { class: 'view-col' }, list, form);
};

const itemRow = (docId: string, item: Item): HTMLElement => {
  const checkbox = element('input', { type: 'checkbox' });
  checkbox.checked = item.done;
  const label = element(
    'span',
    { class: item.done ? 'item-text done' : 'item-text' },
    item.text,
  );
  const row = element(
    'li',
    { class: 'item', 'data-id': docId },
    checkbox,
    label,
    element('button', { class: 'btn btn-ghost btn-delete', title: 'Delete item' }, '✕'),
  );
  checkbox.addEventListener('change', () => {
    void api
      .updateItem(item.id, { done: checkbox.checked })
      .then(() => label.classList.toggle('done', checkbox.checked))
      .catch((err) => {
        checkbox.checked = !checkbox.checked;
        reportError('Update', err);
      });
  });
  row.querySelector('.btn-delete')?.addEventListener('click', () => {
    void api.deleteItem(item.id).then(() => row.remove()).catch((err) => reportError('Delete', err));
  });
  return row;
};

window.addEventListener('hashchange', () => void render());
void render();