/**
 * Notesy client — worked example slice.
 *
 * Patterns to copy: hash routing, typed api calls, declarative element
 * builders, debounced autosave. User data renders via textContent only —
 * NEVER innerHTML. Batch 3 adds SSE live updates; batch 4 completes the UI.
 */
import { api } from './api.js';
import { connectEvents, type EventStream } from './sse.js';
import type { Doc, Item, DocSummary, User } from '../shared/types.js';

const appRoot = document.querySelector<HTMLElement>('#app')!;
const statusEl = document.querySelector<HTMLElement>('#status')!;
const userArea = document.querySelector<HTMLElement>('#user-area')!;
const connEl = document.querySelector<HTMLElement>('#conn')!;

/** Session user, resolved at boot via GET /api/me (null -> login screen). */
let currentUser: User | null = null;

/** Live event stream (B3); only connected while signed in. */
let eventStream: EventStream | null = null;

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

const SVG_NS = 'http://www.w3.org/2000/svg';

/** Namespaced SVG builder — for static icon markup only, never user data. */
const svgEl = (tag: string, attrs: Record<string, string>): SVGElement => {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attrs)) el.setAttribute(name, value);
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
  if (!currentUser) return renderLogin();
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
      ...(doc.private
        ? [element('span', { class: 'badge badge-private', title: 'Private — only the owner sees this' }, '🔒')]
        : []),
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

  const toggle = privateToggle(doc);
  return element(
    'div',
    { class: 'view' },
    element('a', { class: 'btn btn-ghost', href: '#/' }, '← All documents'),
    element(
      'div',
      { class: 'title-row' },
      titleInput,
      ...(toggle ? [toggle] : []),
    ),
    doc.kind === 'note' ? noteEditor(doc) : await checklistView(doc),
  );
};

/** "Private — only me" toggle; owner only (server enforces the same rule). */
const privateToggle = (doc: Doc): HTMLElement | null => {
  if (doc.ownerId !== currentUser?.id) return null;
  const checkbox = element('input', { type: 'checkbox' });
  checkbox.checked = doc.private;
  checkbox.addEventListener('change', () => {
    void api
      .updateDoc(doc.id, { private: checkbox.checked })
      .then(() => setStatus('Saved'))
      .catch((err) => {
        checkbox.checked = !checkbox.checked;
        reportError('Update', err);
      });
  });
  return element(
    'label',
    { class: 'private-toggle' },
    checkbox,
    element('span', {}, 'Private — only me'),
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

// --- realtime (B3) ---------------------------------------------------------

type ConnState = 'off' | 'live' | 'down';

const renderConn = (state: ConnState): void => {
  connEl.textContent =
    state === 'live' ? '● live' : state === 'down' ? '○ reconnecting…' : '';
  connEl.className = state === 'off' ? 'conn' : `conn conn-${state}`;
};

/** Coalesce bursts of server events into one refetch of the current view. */
const resync = debounce(() => void render(), 120);

/** Connect (or reconnect) the SSE stream; called on login/boot only. */
const startEvents = (): void => {
  eventStream?.close();
  eventStream = connectEvents({
    onEvent: (event) => {
      const route = parseRoute();
      // Refetch only what the current view can show (PLAN §7).
      if (route.name === 'list') return resync();
      if (event.docId !== route.id) return;
      if (event.type === 'doc.delete') {
        location.hash = '#/'; // the doc went away — back to the list
        return;
      }
      resync();
    },
    onConnectionChange: (connected) => renderConn(connected ? 'live' : 'down'),
    onResync: resync,
  });
};

// --- session (B2) ---------------------------------------------------------

/** Simple person icon, shown left of the username. */
const profileIcon = (): SVGElement => {
  const svg = svgEl('svg', {
    class: 'user-icon',
    viewBox: '0 0 24 24',
    width: '18',
    height: '18',
    'aria-hidden': 'true',
    focusable: 'false',
  });
  svg.append(
    svgEl('circle', {
      cx: '12', cy: '7.5', r: '3.5',
      fill: 'none', stroke: 'currentColor', 'stroke-width': '2',
    }),
    svgEl('path', {
      d: 'M5 20c0-3.5 3-5.5 7-5.5c4 0 7 2 7 5.5',
      fill: 'none', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round',
    }),
  );
  return svg;
};

const renderUserArea = (): void => {
  userArea.replaceChildren();
  if (!currentUser) return;
  const logoutButton = element(
    'button',
    { class: 'btn btn-ghost', title: 'Log out' },
    'Log out',
  );
  logoutButton.addEventListener('click', () => {
    void api
      .logout()
      .then(() => {
        currentUser = null;
        eventStream?.close();
        eventStream = null;
        renderConn('off');
        renderUserArea();
        location.hash = '#/';
        void render();
      })
      .catch((err) => reportError('Log out', err));
  });
  userArea.append(
    element('span', { class: 'user-name' }, profileIcon(), currentUser.username),
    logoutButton,
  );
};

const loginView = (): HTMLElement => {
  const errorEl = element('p', { class: 'error login-error', role: 'alert' });
  const usernameInput = element('input', {
    class: 'add-input',
    placeholder: 'Username',
    'aria-label': 'Username',
    autocomplete: 'username',
    autocapitalize: 'none',
    spellcheck: 'false',
  });
  const passwordInput = element('input', {
    class: 'add-input',
    type: 'password',
    placeholder: 'Password',
    'aria-label': 'Password',
    autocomplete: 'current-password',
  });
  const form = element(
    'form',
    { class: 'login-form' },
    element('h2', { class: 'login-title' }, 'Sign in'),
    usernameInput,
    passwordInput,
    element('button', { class: 'btn btn-accent', type: 'submit' }, 'Log in'),
    errorEl,
  );
  form.addEventListener('submit', (ev) => {
    ev.preventDefault();
    errorEl.textContent = '';
    const username = usernameInput.value.trim();
    const password = passwordInput.value;
    if (!username || !password) {
      errorEl.textContent = 'Username and password are required.';
      return;
    }
    void api
      .login({ username, password })
      .then((result) => {
        currentUser = result.user;
        renderUserArea();
        startEvents();
        location.hash = '#/';
        void render();
      })
      .catch((err) => {
        errorEl.textContent = (err as Error).message;
      });
  });
  return element(
    'div',
    { class: 'login-view' },
    element('div', { class: 'login-card' }, form),
  );
};

const renderLogin = (): void => {
  appRoot.replaceChildren(loginView());
};

const boot = async (): Promise<void> => {
  try {
    currentUser = await api.me();
  } catch {
    currentUser = null;
  }
  renderUserArea();
  if (currentUser) {
    startEvents();
    void render();
  } else {
    renderLogin();
  }
};

window.addEventListener('hashchange', () => void render());
void boot();