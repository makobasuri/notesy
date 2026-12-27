/**
 * Notesy client (PLAN §6/§7). Batch 4 completes the UI: optimistic item adds
 * with reconciliation, toasts, autosave indicator, checklist UX (progress
 * row, clear-done, sticky add row, 44 px tap targets), safe-area insets, and
 * resync re-renders that preserve focus/selection. Batch 5 adds the PWA
 * layer (PLAN §8): service worker + manifest, install button, and an offline
 * outbox that queues mutations and replays them on reconnect. Batch B8
 * (PLAN §14.1) makes mutations cheap: self-echo suppression, in-place item
 * updates, parallel view fetches, and no refetch into the field being
 * edited. Batch T2 (v0.3, PLAN §15) adds the table document kind: setup
 * dialog, column/row management, URL cells, sums, mobile card layout. User
 * data renders via textContent only — NEVER innerHTML.
 */
import { api } from './api.js';
import { connectEvents, type EventStream } from './sse.js';
import { enqueueOutbox, flushOutbox, outboxCount } from './outbox.js';
import { attachItemDrag } from './dnd.js';
import type {
  CreateDocBody,
  Doc,
  Item,
  DocSummary,
  TableData,
  TableColumn,
  TableRow,
  User,
} from '../shared/types.js';

const appRoot = document.querySelector<HTMLElement>('#app')!;
const toastsEl = document.querySelector<HTMLElement>('#toasts')!;
const userArea = document.querySelector<HTMLElement>('#user-area')!;
const connEl = document.querySelector<HTMLElement>('#conn')!;

/** Session user, resolved at boot via GET /api/me (null -> login screen). */
let currentUser: User | null = null;
/** v0.4 A3 (PLAN §16.6): the doc currently open, for the burger menu's
 *  Sharing item + the access dialog's initial checklist. Reset at the top of
 *  every render() and in its catch; set in docView after a successful fetch. */
let currentDoc: Doc | null = null;
/** v0.4 A4 (PLAN §16.12): pin state of the open doc, for the burger menu's
 *  Pin/Unpin item. Reset alongside currentDoc; set in docView from
 *  GET /api/pins (rides the existing parallel fetch — no extra round-trip). */
let currentDocPinned = false;

/** Live event stream (B3); only connected while signed in. */
let eventStream: EventStream | null = null;

/**
 * In-flight optimistic item adds (B4): docId -> (tempId -> text). Module-level
 * so a resync rebuild of the view still shows them until the server echo
 * confirms them (PLAN §7 reconciliation).
 */
const pendingAdds = new Map<string, Map<string, string>>();

/**
 * v0.3 (§15.2): in-flight optimistic table-row adds — docId -> (tempId ->
 * true). Mirrors pendingAdds: module-level so a resync rebuild still shows
 * the temp row until the 201 swaps it for the real row (or the outbox
 * replays it offline — the post-flush resync is the truth).
 */
const pendingTableRows = new Map<string, Map<string, boolean>>();

/**
 * B8 self-echo suppression (PLAN §14.1, D6): ids of mutations THIS client
 * sent, keyed `item:<id>` / `doc:<id>` -> sent-at ms. SSE echoes of them are
 * skipped — the optimistic UI is already correct — and entries are consumed
 * on match or pruned after ECHO_SUPPRESS_MS. Trade-off: if the server mutated
 * something differently, the UI stays stale until the next event or
 * navigation — acceptable under the §7.1 LWW model.
 */
const ECHO_SUPPRESS_MS = 5000;
const ownMutations = new Map<string, number>();

const markOwnMutation = (key: string): void => {
  const now = Date.now();
  for (const [existing, sentAt] of ownMutations) {
    if (now - sentAt > ECHO_SUPPRESS_MS) ownMutations.delete(existing);
  }
  ownMutations.set(key, now);
};

const consumeOwnMutation = (key: string): boolean => {
  const sentAt = ownMutations.get(key);
  if (sentAt === undefined) return false;
  ownMutations.delete(key);
  return Date.now() - sentAt <= ECHO_SUPPRESS_MS;
};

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

/** Transient message (B4): toasts replace the old topbar status line. */
const toast = (message: string, tone: 'error' | 'info' = 'info'): void => {
  while (toastsEl.children.length >= 3) toastsEl.firstElementChild?.remove();
  const el = element('div', { class: `toast toast-${tone}` }, message);
  el.addEventListener('click', () => el.remove());
  toastsEl.append(el);
  window.setTimeout(() => el.remove(), 4000);
};

const reportError = (action: string, err: unknown): void =>
  toast(`${action} failed: ${(err as Error).message}`, 'error');

/**
 * Minimal in-app confirmation (user decision 2026-12-23): a themed <dialog>
 * modal instead of the native confirm() — the browser-chrome "alert" look is
 * what the user rejected. Resolves true on confirm, false on cancel, Escape,
 * or a backdrop click. showModal() gives the focus trap + top layer for free;
 * the browser returns focus to the invoker when the dialog closes.
 */
const confirmDialog = (
  message: string,
  labels: { confirm: string; cancel: string },
): Promise<boolean> =>
  new Promise((resolve) => {
    const dialog = element('dialog', { class: 'confirm-dialog' });
    const confirmButton = element(
      'button', { class: 'btn btn-accent', type: 'button' }, labels.confirm,
    );
    const cancelButton = element(
      'button', { class: 'btn btn-ghost', type: 'button' }, labels.cancel,
    );
    dialog.append(
      element(
        'div',
        { class: 'confirm-card' },
        element('p', { class: 'confirm-message' }, message),
        element('div', { class: 'confirm-actions' }, cancelButton, confirmButton),
      ),
    );
    const finish = (result: boolean): void => {
      dialog.close();
      dialog.remove();
      resolve(result);
    };
    confirmButton.addEventListener('click', () => finish(true));
    cancelButton.addEventListener('click', () => finish(false));
    // Escape fires the native 'cancel' event — route it through finish().
    dialog.addEventListener('cancel', (ev) => {
      ev.preventDefault();
      finish(false);
    });
    // A click landing on the dialog element itself is a backdrop click (the
    // card swallows everything inside it).
    dialog.addEventListener('click', (ev) => {
      if (ev.target === dialog) finish(false);
    });
    document.body.append(dialog);
    dialog.showModal();
    confirmButton.focus();
  });

/**
 * Offline gate (B5, PLAN §7): queue the mutation instead of sending when the
 * browser is offline; returns true when it was queued. navigator.onLine is
 * the best-effort signal (P6) — the airplane-mode device test is this path.
 */
const queueIfOffline = (
  method: 'POST' | 'PATCH' | 'DELETE' | 'PUT', // v0.4 A3: PUT — queued access changes (PLAN §16.6)
  path: string,
  body: unknown | null,
): boolean => {
  if (navigator.onLine) return false;
  enqueueOutbox(method, path, body);
  renderConn();
  return true;
};

// --- resync focus preservation (B4) -----------------------------------------

interface FieldSnapshot {
  className: string;
  value: string;
  start: number | null;
  end: number | null;
}

const isTextField = (el: Element): el is HTMLInputElement | HTMLTextAreaElement =>
  el instanceof HTMLTextAreaElement ||
  (el instanceof HTMLInputElement &&
    ['text', 'password', 'search', 'email', 'url', 'tel'].includes(el.type));

/** SSE resyncs rebuild the view; snapshot the focused field so typing survives. */
const captureFocus = (): FieldSnapshot | null => {
  const active = document.activeElement;
  if (!active || !isTextField(active) || !appRoot.contains(active)) return null;
  const { className } = active;
  if (!className || className.includes(' ')) return null;
  return { className, value: active.value, start: active.selectionStart, end: active.selectionEnd };
};

const restoreFocus = (snapshot: FieldSnapshot | null): void => {
  if (!snapshot) return;
  const el = appRoot.querySelector<HTMLElement>(`.${snapshot.className}`);
  if (!el || !isTextField(el)) return;
  el.value = snapshot.value;
  el.focus({ preventScroll: true });
  if (snapshot.start !== null) {
    el.setSelectionRange(
      snapshot.start,
      Math.min(snapshot.end ?? snapshot.start, el.value.length),
    );
  }
};

/**
 * B8: true while the user types in the current doc's title/textarea. SSE
 * resyncs are skipped in that state — refetching into the field being edited
 * is what made typing feel unresponsive (PLAN §14.1 B8); the debounced save
 * is the source of truth until blur. B12 extends the skip set to the inline
 * item-edit input (PLAN §14.4); v0.3 §15.5 extends it to the table cell
 * editor and column-title editor — a remote echo must not eat an open edit.
 */
const isEditingDocFields = (): boolean => {
  const active = document.activeElement;
  return (
    active instanceof HTMLElement &&
    appRoot.contains(active) &&
    (active.classList.contains('title-input') ||
      active.classList.contains('note-editor') ||
      active.classList.contains('item-edit') ||
      active.classList.contains('cell-edit') ||
      active.classList.contains('col-title-edit'))
  );
};

/** B8: blur on a doc field -> catch up on changes skipped while editing.
 *  Skipped when focus moved to another element inside the view: a view
 *  rebuild between mousedown and mouseup would swallow the click. */
const scheduleResyncAfterEdit = (ev: FocusEvent): void => {
  const to = ev.relatedTarget;
  if (to instanceof HTMLElement && appRoot.contains(to)) return;
  resync();
};

/** Autosave indicator (B4): queried live so view rebuilds don't strand it. */
const setSaveIndicator = (state: 'saving' | 'saved' | 'queued'): void => {
  const el = appRoot.querySelector<HTMLElement>('.save-indicator');
  if (!el) return;
  el.textContent =
    state === 'saving' ? 'Saving…' : state === 'saved' ? 'Saved ✓' : 'Will sync';
  el.dataset.state = state;
  if (state === 'saved') {
    window.setTimeout(() => {
      if (el.textContent === 'Saved ✓') {
        el.textContent = '';
        el.dataset.state = '';
      }
    }, 1600);
  }
};

/** Shared autosave path for title/content (PLAN §6): indicator + error toast. */
const saveDocField = (docId: string, field: 'title' | 'content', value: string): void => {
  if (
    queueIfOffline('PATCH', `/api/docs/${encodeURIComponent(docId)}`, { [field]: value })
  ) {
    setSaveIndicator('queued'); // replays on reconnect; indicator shows until then
    return;
  }
  markOwnMutation(`doc:${docId}`); // B8: suppress the echo — no rebuild mid-typing
  setSaveIndicator('saving');
  void api
    .updateDoc(docId, { [field]: value })
    .then(() => setSaveIndicator('saved'))
    .catch((err) => reportError('Save', err));
};

// --- rendering -----------------------------------------------------------

const render = async (): Promise<void> => {
  if (!currentUser) return renderLogin();
  currentDoc = null; // v0.4 A3: reset per render; docView sets it after a successful fetch
  currentDocPinned = false; // v0.4 A4: reset alongside currentDoc
  syncDocMenuItems();
  const route = parseRoute();
  try {
    const view =
      route.name === 'list' ? await listView() : await docView(route.id);
    const focus = captureFocus(); // after the fetch — the snapshot is fresh
    appRoot.replaceChildren();
    appRoot.append(view);
    restoreFocus(focus);
  } catch (err) {
    currentDoc = null; // v0.4 A3: a failed view is not "an owned doc is open"
    currentDocPinned = false; // v0.4 A4
    syncDocMenuItems();
    appRoot.replaceChildren(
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
    // v0.3 §15.2: appended after the other two; opens the setup dialog
    // (columns + titles) instead of creating immediately.
    element('button', { id: 'new-table', class: 'btn' }, '+ Table'),
  );
  toolbar.addEventListener('click', (ev) => {
    const buttonId = (ev.target as HTMLElement).id;
    if (buttonId === 'new-table') {
      tableSetupDialog(createTableDoc);
      return;
    }
    const kind = buttonId === 'new-note' ? 'note' : buttonId === 'new-checklist' ? 'checklist' : null;
    if (!kind) return;
    // explicit type: an un-annotated literal would widen `kind` back to string
    const body: CreateDocBody = { kind, title: kind === 'note' ? 'Untitled note' : 'Shopping' };
    if (queueIfOffline('POST', '/api/docs', body)) {
      // no server id offline — the doc appears after the outbox replays
      toast(`${kind === 'note' ? 'Note' : 'Checklist'} queued — syncs when online`);
      return;
    }
    void api
      .createDoc(body)
      .then((doc) => {
        location.hash = `#/doc/${doc.id}`;
      })
      .catch((err) => reportError('Create', err));
  });
  return toolbar;
};

/**
 * v0.3 §15.2: create a table doc from the setup dialog's column titles
 * (each trimmed server-side). Same queue/offline contract as the other
 * create buttons — offline the POST rides the outbox and the doc appears
 * after the replay resync.
 */
const createTableDoc = (columns: string[]): void => {
  const body: CreateDocBody = { kind: 'table', title: 'Untitled table', columns };
  if (queueIfOffline('POST', '/api/docs', body)) {
    toast('Table queued — syncs when online');
    return;
  }
  void api
    .createDoc(body)
    .then((doc) => {
      // B8/D6 echo suppression — found by the T3 e2e specs: without the
      // mark, the create's doc.upsert echo schedules a resync that fires
      // (debounced 120 ms) AFTER the navigation, rebuilding the fresh view
      // under an edit that just opened. Marking here kills the echo; an
      // echo that lands before this .then only resyncs the list (harmless).
      markOwnMutation(`doc:${doc.id}`);
      location.hash = `#/doc/${doc.id}`;
    })
    .catch((err) => reportError('Create', err));
};

const docCard = (doc: DocSummary): HTMLElement => {
  // v0.3 §15.2: table cards show the row count; the badge class follows the
  // kind automatically (`badge-table` gets its CSS tone in styles.css).
  const meta =
    doc.kind === 'checklist'
      ? `${doc.doneCount}/${doc.itemCount} done`
      : doc.kind === 'table'
        ? `${doc.rowCount} row${doc.rowCount === 1 ? '' : 's'}`
        : new Date(doc.updatedAt).toLocaleString();
  const card = element(
    'li',
    { class: 'card', tabindex: '0' },
    element('div', { class: 'card-title' }, doc.title || '(untitled)'),
    element(
      'div',
      { class: 'card-meta' },
      element('span', { class: `badge badge-${doc.kind}` }, doc.kind),
      // v0.4 §16.6/P-A8: 🔒 iff zero grants; no "shared with N" hint (cards
      // stay clean). v0.4 A4 §16.12/P-A11: 📌 when pinned — a doc can be both.
      ...(doc.accessCount === 0
        ? [element('span', { class: 'badge badge-private', title: 'Private — only you' }, '🔒')]
        : []),
      ...(doc.pinned
        ? [element('span', { class: 'badge badge-pin', title: 'Pinned' }, '📌')]
        : []),
      element('span', { class: 'card-author' }, `by ${doc.ownerName}`),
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
    // In-app confirmation (user decision 2026-12-23 — same dialog as
    // clear-done; D5's native confirm() is retired). showModal() makes the
    // dialog modal, so a second ✕ tap can't open a second dialog.
    void confirmDialog('Delete this document?', { confirm: 'Delete', cancel: 'Cancel' }).then(
      (confirmed) => {
        if (!confirmed) return;
        if (queueIfOffline('DELETE', `/api/docs/${encodeURIComponent(doc.id)}`, null)) {
          toast('Delete queued — syncs when online'); // card clears on the post-replay resync
          return;
        }
        markOwnMutation(`doc:${doc.id}`); // B8: suppress the echo; render() below is the truth
        void api
          .deleteDoc(doc.id)
          .then(render)
          .catch((err) => reportError('Delete', err));
      },
    );
  });
  return card;
};

const docView = async (id: string): Promise<HTMLElement> => {
  // B8: doc + items fetched in parallel — one round-trip before the view can
  // render (checklists need both; for notes the items call returns []).
  // v0.3 §15.5: table docs render from their table data. The kind is only
  // known after getDoc, so the table payload is a second fetch; the parallel
  // items call above returns [] for tables and goes unused (keeping it is
  // what preserves B8's parallel pair for notes/checklists).
  const [doc, items, pins] = await Promise.all([
    api.getDoc(id),
    api.listItems(id),
    api.listPins(), // v0.4 A4: rides the parallel fetch — no extra round-trip (§16.12)
  ]);
  currentDoc = doc; // v0.4 A3: the Sharing item + dialog read this (PLAN §16.6)
  currentDocPinned = pins.includes(doc.id); // v0.4 A4: the Pin item's label
  syncDocMenuItems();
  const saveField = (field: 'title' | 'content') =>
    debounce((value: string): void => saveDocField(doc.id, field, value), 500);

  const titleInput = element('input', {
    class: 'title-input',
    value: doc.title,
    placeholder: 'Title',
    'aria-label': 'Document title',
  });
  titleInput.addEventListener('input', () => saveField('title')(titleInput.value));
  // B8: SSE resyncs are skipped while a doc field is focused; catch up on
  // blur (see scheduleResyncAfterEdit).
  titleInput.addEventListener('blur', (ev) => scheduleResyncAfterEdit(ev));

  const body =
    doc.kind === 'table'
      ? tableView(doc, await api.getTable(doc.id))
      : doc.kind === 'note'
        ? noteEditor(doc)
        : checklistView(doc, items);
  return element(
    'div',
    { class: 'view' },
    element('a', { class: 'btn btn-ghost', href: '#/' }, '← All documents'),
    element(
      'div',
      { class: 'title-row' },
      titleInput,
      element('span', { class: 'save-indicator', 'aria-hidden': 'true' }),
    ),
    body,
  );
};

const noteEditor = (doc: Doc): HTMLElement => {
  const textarea = element('textarea', {
    class: 'note-editor',
    placeholder: 'Write here…',
    'aria-label': 'Note content',
  });
  textarea.value = doc.content;
  const save = debounce((value: string): void => saveDocField(doc.id, 'content', value), 500);
  textarea.addEventListener('input', () => save(textarea.value));
  textarea.addEventListener('blur', (ev) => scheduleResyncAfterEdit(ev)); // B8
  return textarea;
};

/** Progress row + "clear done" action (PLAN §6 checklist UX). */
const checklistHeader = (
  doneCount: number,
  total: number,
  onClearDone: () => void,
): HTMLElement => {
  const header = element(
    'div',
    { class: 'checklist-progress' },
    element('span', { class: 'progress-text' }, `${doneCount}/${total} done`),
    // Native <progress>: value/max are HTML attributes, not inline styles —
    // CSP `style-src 'self'` blocks style attributes (user finding, 2026-12-20).
    element('progress', {
      class: 'progress-track',
      value: String(doneCount),
      max: String(total),
      'aria-hidden': 'true', // the "n/m done" text is the accessible representation
    }),
  );
  if (doneCount > 0) {
    header.append(clearDoneButton(doneCount, onClearDone));
  }
  return header;
};

/** Temp row for an in-flight optimistic add. B8: the 201 response swaps it
 *  for the real row in place (data-temp-id finds it); a resync replaces it
 *  otherwise (PLAN §7). */
const optimisticRow = (tempId: string, text: string): HTMLElement =>
  element(
    'li',
    { class: 'item item-pending', 'data-temp-id': tempId },
    element('span', { class: 'item-check', 'aria-hidden': 'true' }),
    element('span', { class: 'item-text' }, text),
    element('span', { class: 'item-spacer', 'aria-hidden': 'true' }),
  );

/** "Clear done (n)" button — shared by the initial header render (B4) and
 *  the in-place chrome updates (B8). */
const clearDoneButton = (doneCount: number, onClearDone: () => void): HTMLElement => {
  const button = element(
    'button',
    { class: 'btn btn-ghost btn-clear-done' },
    `Clear done (${doneCount})`,
  );
  button.addEventListener('click', onClearDone);
  return button;
};

const checklistView = (doc: Doc, initialItems: Item[]): HTMLElement => {
  // B8: the local item array is the view's source of truth — toggles, adds
  // and deletes update it + the DOM in place instead of refetching.
  let items = initialItems;
  const listZone = element('div', { class: 'checklist-zone' });

  // Confirmation: the minimal in-app dialog (user decision 2026-12-23 — the
  // native confirm() was rejected as alert-like; doc delete uses it too).
  const clearDone = (): void => {
    const done = items.filter((item) => item.done);
    if (done.length === 0) return;
    void confirmDialog(`Clear ${done.length} done item${done.length === 1 ? '' : 's'}?`, {
      confirm: 'Clear',
      cancel: 'Keep',
    }).then((confirmed) => {
      if (!confirmed) return;
      if (!navigator.onLine) {
        done.forEach((item) =>
          enqueueOutbox('DELETE', `/api/items/${encodeURIComponent(item.id)}`, null),
        );
        renderConn();
        toast(
          `${done.length} delete${done.length === 1 ? '' : 's'} queued — syncs when online`,
        );
        return;
      }
      done.forEach((item) => markOwnMutation(`item:${item.id}`));
      void Promise.allSettled(done.map((item) => api.deleteItem(item.id))).then((results) => {
        const failure = results.find(
          (result): result is PromiseRejectedResult => result.status === 'rejected',
        );
        if (failure) {
          reportError('Clear done', failure.reason);
          resync(); // some deletes failed — the server is the truth again
          return;
        }
        if (!listZone.isConnected) {
          // the view was rebuilt while the dialog was open (unlike the native
          // confirm() this one doesn't block events) — refetch the truth
          resync();
          return;
        }
        const doneIds = new Set(done.map((item) => item.id));
        items = items.filter((item) => !doneIds.has(item.id));
        renderItems(); // local rebuild: done rows gone, no refetch (B8)
      });
    });
  };

  /** B8: update the progress chrome in place after an in-place toggle/delete
   *  — no refetch, no row rebuild. Structural cases (header appears or
   *  disappears) fall back to renderItems, which is local-only. */
  const updateChrome = (): void => {
    const doneCount = items.filter((item) => item.done).length;
    const total = items.length + (pendingAdds.get(doc.id)?.size ?? 0);
    const header = listZone.querySelector<HTMLElement>('.checklist-progress');
    if (!header || total === 0) {
      renderItems();
      return;
    }
    const progressText = header.querySelector<HTMLElement>('.progress-text');
    if (progressText) progressText.textContent = `${doneCount}/${total} done`;
    const track = header.querySelector<HTMLProgressElement>('.progress-track');
    if (track) {
      track.value = doneCount;
      track.max = total;
    }
    const button = header.querySelector<HTMLButtonElement>('.btn-clear-done');
    if (doneCount > 0) {
      if (button) button.textContent = `Clear done (${doneCount})`;
      else header.append(clearDoneButton(doneCount, clearDone));
    } else {
      button?.remove();
    }
  };

  const itemHandlers = {
    onToggled: (item: Item, done: boolean): void => {
      item.done = done; // keep the local model in sync for counts
      updateChrome();
    },
    onDeleted: (item: Item): void => {
      items = items.filter((candidate) => candidate.id !== item.id);
      listZone.querySelector(`[data-id="${item.id}"]`)?.remove();
      updateChrome();
    },
  };

  /** Server items first, then any in-flight optimistic adds (PLAN §7). */
  const renderItems = (): void => {
    const pending = pendingAdds.get(doc.id);
    const doneCount = items.filter((item) => item.done).length;
    const total = items.length + (pending?.size ?? 0);
    const rows: Node[] = [
      ...items.map((item) => itemRow(item, itemHandlers)),
      ...(pending
        ? [...pending.entries()].map(([tempId, text]) => optimisticRow(tempId, text))
        : []),
    ];
    listZone.replaceChildren(
      ...(total > 0 ? [checklistHeader(doneCount, total, clearDone)] : []),
      ...(rows.length > 0
        ? [element('ul', { class: 'item-list' }, ...rows)]
        : [element('p', { class: 'empty' }, 'No items yet — add the first one below.')]),
    );
  };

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
    element('button', { class: 'btn btn-accent btn-add', type: 'submit' }, 'Add'),
  );
  form.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const text = input.value.trim();
    if (!text) return;
    input.value = '';
    // Optimistic add: the temp row shows instantly. pendingAdds is module-level,
    // so a resync rebuild still shows it until the 201 swaps it for the real row.
    const tempId = `pending-${crypto.randomUUID()}`;
    const docPending = pendingAdds.get(doc.id) ?? new Map<string, string>();
    pendingAdds.set(doc.id, docPending);
    docPending.set(tempId, text);
    renderItems();
    if (queueIfOffline('POST', `/api/docs/${encodeURIComponent(doc.id)}/items`, { text })) {
      return; // temp row stays in pendingAdds; the post-flush resync replaces it
    }
    void api
      .createItem(doc.id, text)
      .then((item) => {
        docPending.delete(tempId);
        if (docPending.size === 0) pendingAdds.delete(doc.id);
        // B8: swap the temp row for the real row in place — no refetch.
        markOwnMutation(`item:${item.id}`);
        items.push(item);
        const tempRow = listZone.querySelector<HTMLElement>(`[data-temp-id="${tempId}"]`);
        if (tempRow) tempRow.replaceWith(itemRow(item, itemHandlers));
        else renderItems(); // temp row already gone — local rebuild keeps DOM/model in sync
      })
      .catch((err) => {
        docPending.delete(tempId);
        if (docPending.size === 0) pendingAdds.delete(doc.id);
        renderItems(); // revert: the temp row disappears
        reportError('Add', err);
      });
  });

  /** B14 (PLAN §14.5): a drag drop committed — reorder the local model to
   *  match the DOM (dnd.ts already moved the rows), then send the ONE bulk
   *  reorder PATCH (a single outbox entry when offline). On failure: restore
   *  the pre-drag order + toast (per PLAN). */
  const commitReorder = (ids: string[]): void => {
    const before = [...items]; // array-order snapshot for the revert path
    const byId = new Map(items.map((item) => [item.id, item]));
    const known = new Set(ids);
    items = [
      ...ids
        .map((id) => byId.get(id))
        .filter((item): item is Item => item !== undefined),
      ...before.filter((item) => !known.has(item.id)),
    ];
    const path = `/api/docs/${encodeURIComponent(doc.id)}/items/reorder`;
    if (queueIfOffline('PATCH', path, { ids })) {
      toast('Reorder queued — syncs when online');
      return; // order stays until the replay; the flush resyncs (server = truth)
    }
    // B8 echo suppression: the items.reorder event carries no itemId, so
    // onEvent keys it as `doc:<docId>` — mark that. Side effect: other
    // doc-level events on this doc inside ECHO_SUPPRESS_MS are suppressed
    // too (same trade-off class as D6).
    markOwnMutation(`doc:${doc.id}`);
    void api
      .reorderItems(doc.id, ids)
      .catch((err) => {
        items = before;
        renderItems(); // local rebuild: rows go back to the pre-drag order
        reportError('Reorder', err);
      });
  };

  // B14: long-press drag reordering. Delegated from the zone — the zone
  // outlives every renderItems() row rebuild.
  attachItemDrag(listZone, { onReorder: commitReorder });

  renderItems();
  return element('div', { class: 'view-col checklist-view' }, listZone, form);
};

/** One checklist row. B8: toggle/delete commit in place via `handlers` —
 *  the server echo is suppressed, so success costs no refetch. B12: tapping
 *  the text opens an inline editor (same in-place pattern, no refetch).
 *  B14: the ≡ handle enables long-press drag reordering (dnd.ts owns the
 *  pointer mechanics; the commit goes through checklistView's commitReorder). */
const itemRow = (
  item: Item,
  handlers: {
    onToggled: (item: Item, done: boolean) => void;
    onDeleted: (item: Item) => void;
  },
): HTMLElement => {
  const checkbox = element('input', { type: 'checkbox' });
  checkbox.checked = item.done;
  const label = element(
    'span',
    { class: item.done ? 'item-text done' : 'item-text' },
    item.text,
  );
  // The <label> wraps only the checkbox cell: that 44 px cell is the tap
  // target — tapping the text does not toggle the item.
  const row = element(
    'li',
    { class: 'item', 'data-id': item.id },
    element('label', { class: 'item-check', title: 'Toggle done' }, checkbox),
    label,
    // B14 (PLAN §14.5): ≡ drag handle left of the ✕ (user's suggestion);
    // hold 300 ms to lift, drag to reorder. dnd.ts delegates the pointer
    // events from the checklist zone — the button itself stays inert.
    element(
      'button',
      {
        class: 'btn btn-ghost btn-drag',
        type: 'button',
        'data-drag-handle': '',
        title: 'Drag to reorder',
        'aria-label': 'Drag to reorder',
      },
      '≡',
    ),
    element('button', { class: 'btn btn-ghost btn-delete', title: 'Delete item' }, '✕'),
  );
  checkbox.addEventListener('change', () => {
    const done = checkbox.checked;
    label.classList.toggle('done', done); // optimistic; reverted on error
    if (queueIfOffline('PATCH', `/api/items/${encodeURIComponent(item.id)}`, { done })) {
      return; // the flipped state stays until the replay + resync confirms it
    }
    markOwnMutation(`item:${item.id}`); // B8: suppress the echo
    void api
      .updateItem(item.id, { done })
      .then(() => handlers.onToggled(item, done))
      .catch((err) => {
        checkbox.checked = !done;
        label.classList.toggle('done', !done);
        reportError('Update', err);
      });
  });
  row.querySelector('.btn-delete')?.addEventListener('click', () => {
    if (queueIfOffline('DELETE', `/api/items/${encodeURIComponent(item.id)}`, null)) {
      toast('Delete queued — syncs when online'); // row clears on the post-replay resync
      return;
    }
    markOwnMutation(`item:${item.id}`); // B8: suppress the echo
    void api
      .deleteItem(item.id)
      .then(() => handlers.onDeleted(item))
      .catch((err) => reportError('Delete', err));
  });

  /** B12 (PLAN §14.4 D4): tap the text → inline edit. Enter/blur commits when
   *  the trimmed text is non-empty and changed (optimistic span + PATCH via
   *  the standard queueIfOffline path; revert + toast on error); Escape
   *  cancels; empty-after-trim cancels silently (server 400s — don't send).
   *  While the input is focused, the B8 skip-resync rule covers `.item-edit`.
   *  Known limit (documented, matches B8's trade-off class): a resync from a
   *  non-event path (outbox flush / SSE reconnect) still rebuilds the view and
   *  drops an open edit — rare, and the row's server state is the truth. */
  const startTextEdit = (): void => {
    if (row.querySelector('.item-edit')) return; // an edit is already open
    const original = item.text;
    const edit = element('input', {
      class: 'item-edit',
      type: 'text',
      value: original,
      'aria-label': 'Edit item text',
      autocomplete: 'off',
    });
    let settled = false;
    const finish = (draft: string | null): void => {
      if (settled) return; // Enter + blur would otherwise double-commit
      settled = true;
      edit.replaceWith(label); // same flex box — no layout shift
      if (draft === null) return; // Escape: cancel, no write
      const text = draft.trim();
      if (!text || text === original) return; // empty or unchanged: nothing to write
      label.textContent = text; // optimistic
      item.text = text; // keep the local model in sync (resync rebuilds from the server)
      if (queueIfOffline('PATCH', `/api/items/${encodeURIComponent(item.id)}`, { text })) {
        return; // the new text stays until the replay + resync confirms it
      }
      markOwnMutation(`item:${item.id}`); // B8: suppress the echo
      void api
        .updateItem(item.id, { text })
        .catch((err) => {
          label.textContent = original;
          item.text = original;
          reportError('Update', err);
        });
    };
    edit.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        finish(edit.value);
      } else if (ev.key === 'Escape') {
        ev.preventDefault();
        finish(null);
      }
    });
    edit.addEventListener('blur', () => finish(edit.value));
    label.replaceWith(edit);
    edit.focus();
  };
  label.addEventListener('click', startTextEdit);
  return row;
};

// --- table view (v0.3, PLAN §15) -------------------------------------------

/** Card-mode breakpoint (P-T3, confirmed 2026-12-25): ≤640 px AND >3
 *  columns → stacked cards. 640 px over the checklist's 480 px because
 *  tables get cramped earlier. */
const CARD_MODE_QUERY = '(max-width: 640px)';

/**
 * Viewport-update callback for the mounted table view (set by tableView).
 * One module-scope matchMedia listener instead of a per-view one — no leak;
 * the callback checks isConnected, so a stale one is a no-op.
 */
let tableViewportUpdate: (() => void) | null = null;
window.matchMedia(CARD_MODE_QUERY).addEventListener('change', () => tableViewportUpdate?.());

/** Pure helpers (§15.5) — the sum rule is P-T2 (confirmed 2026-12-25). */

/** Whole-cell URL match (P-T4): http(s) only; no mid-text linking, no
 *  bare `www.` prefixes. The server stores cell text either way — this is
 *  render-time detection only. */
const isUrlCell = (text: string): URL | null => {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
};

const isNumericText = (text: string): boolean => {
  const trimmed = text.trim();
  return trimmed !== '' && Number.isFinite(Number(trimmed));
};

/** P-T2: a column qualifies when at least one cell is numeric AND the
 *  numeric cells are a strict majority of the non-empty cells. Empty and
 *  non-numeric cells are ignored — they neither qualify nor contribute. */
const isNumericColumn = (rows: TableRow[], columnId: string): boolean => {
  const nonEmpty = rows
    .map((row) => row.cells[columnId] ?? '')
    .filter((value) => value.trim() !== '');
  const numeric = nonEmpty.filter(isNumericText).length;
  return numeric > 0 && numeric > nonEmpty.length / 2;
};

/** The sum adds up only the numeric cells (P-T2). */
const columnSum = (rows: TableRow[], columnId: string): number =>
  rows.reduce((sum, row) => {
    const value = (row.cells[columnId] ?? '').trim();
    return isNumericText(value) ? sum + Number(value) : sum;
  }, 0);

/** Kills float noise (0.1 + 0.2 → "0.3", not "0.30000000000000004"). */
const formatSum = (sum: number): string => String(Math.round(sum * 1e6) / 1e6);

/** Cell content (shared by table cells and card fields): URL → underlined
 *  link (the user asked for the underline explicitly), everything else
 *  plain text rendered via textContent. */
const cellContent = (text: string): Node => {
  const url = isUrlCell(text);
  return url
    ? element(
        'a',
        { class: 'cell-link', href: url.href, target: '_blank', rel: 'noopener noreferrer' },
        text,
      )
    : element('span', { class: 'cell-text' }, text);
};

/**
 * Table creation dialog (§15.2): a "Columns" number input (1..50, default
 * 3) + that many title inputs prefilled "Column 1..N". Changing the count
 *  syncs the list — already-typed titles are preserved, new ones append,
 *  trailing ones drop. Create hands the titles to `onCreate` (the server
 *  trims each). Themed <dialog> with the confirmDialog chrome — no native
 *  confirm, no inline styles.
 */
const tableSetupDialog = (onCreate: (columns: string[]) => void): void => {
  const dialog = element('dialog', { class: 'table-setup-dialog' });
  const titleInputs: HTMLInputElement[] = [];
  const titlesZone = element('div', { class: 'setup-titles' });

  const syncTitles = (count: number): void => {
    while (titleInputs.length < count) {
      const index = titleInputs.length;
      const input = element('input', {
        class: 'add-input setup-col-title',
        type: 'text',
        value: `Column ${index + 1}`,
        'aria-label': `Column ${index + 1} title`,
        autocomplete: 'off',
      });
      titleInputs.push(input);
      titlesZone.append(input);
    }
    while (titleInputs.length > count) titleInputs.pop()?.remove();
  };

  const countInput = element('input', {
    id: 'setup-columns',
    class: 'setup-count',
    type: 'number',
    min: '1',
    max: '50',
    value: '3',
    'aria-label': 'Number of columns',
  });
  countInput.addEventListener('input', () => {
    if (countInput.value === '') return; // mid-typing — wait for a valid value
    const parsed = Number(countInput.value);
    if (!Number.isInteger(parsed)) return;
    syncTitles(Math.min(50, Math.max(1, parsed)));
  });

  const closeDialog = (): void => {
    dialog.close();
    dialog.remove();
  };
  const createButton = element('button', { class: 'btn btn-accent', type: 'button' }, 'Create');
  createButton.addEventListener('click', () => {
    // re-sync from the field first — covers a value typed without an input
    // event landing (paste edge cases); then the titles ride as typed.
    if (countInput.value !== '') {
      const parsed = Number(countInput.value);
      if (Number.isInteger(parsed)) syncTitles(Math.min(50, Math.max(1, parsed)));
    }
    const titles = titleInputs.map((input) => input.value);
    closeDialog();
    onCreate(titles);
  });
  const cancelButton = element('button', { class: 'btn btn-ghost', type: 'button' }, 'Cancel');
  cancelButton.addEventListener('click', closeDialog);

  dialog.append(
    element(
      'div',
      { class: 'table-setup-card' },
      element('h2', { class: 'setup-heading' }, 'New table'),
      element(
        'div',
        { class: 'setup-row' },
        element('label', { for: 'setup-columns' }, 'Columns'),
        countInput,
      ),
      titlesZone,
      element('div', { class: 'setup-actions' }, cancelButton, createButton),
    ),
  );
  // Escape fires the native 'cancel' event; a click landing on the dialog
  // element itself is a backdrop click (the card swallows the inside) —
  // same wiring as confirmDialog.
  dialog.addEventListener('cancel', (ev) => {
    ev.preventDefault();
    closeDialog();
  });
  dialog.addEventListener('click', (ev) => {
    if (ev.target === dialog) closeDialog();
  });
  document.body.append(dialog);
  dialog.showModal();
  syncTitles(3);
  countInput.focus();
  countInput.select();
};

/**
 * Table doc view (§15.2/§15.5). The local `columns`/`rows` are the view's
 * source of truth (B8 pattern): every mutation updates the model + DOM and
 * goes through queueIfOffline → markOwnMutation → api; errors revert +
 * toast. Success costs no refetch (the doc.upsert echo is suppressed).
 *
 * Both layouts (table + cards) are always in the DOM; `.is-cards` on the
 * root switches which one shows (CSS display:none — also removes the hidden
 * mode from the a11y tree). The matchMedia listener re-renders on viewport
 * changes; column-count changes re-render anyway.
 *
 * Commits (cell edit, column rename) update in place instead of rebuilding —
 * the B12 lesson: a view rebuild between mousedown and mouseup swallows the
 * click that committed the edit.
 */
const tableView = (doc: Doc, initialData: TableData): HTMLElement => {
  let columns = initialData.columns;
  let rows = initialData.rows;

  const root = element('div', { class: 'table-view' });
  const bodyZone = element('div', { class: 'table-body' });

  tableViewportUpdate = () => {
    if (root.isConnected) renderTable();
  };

  const cardModeActive = (): boolean =>
    window.matchMedia(CARD_MODE_QUERY).matches && columns.length > 3;

  // --- in-place DOM updaters (no rebuild — gesture chains survive) --------

  /** Both layouts' containers for one cell (table cell / card field value). */
  const cellContainers = (rowId: string, columnId: string): HTMLElement[] => [
    ...root.querySelectorAll<HTMLElement>(
      `tr.table-row[data-row-id="${rowId}"] td.table-cell[data-cell="${columnId}"]`,
    ),
    ...root.querySelectorAll<HTMLElement>(
      `.table-card[data-row-id="${rowId}"] .table-card-field[data-cell="${columnId}"] .card-field-value`,
    ),
  ];

  const setCellDom = (rowId: string, columnId: string, text: string): void => {
    for (const container of cellContainers(rowId, columnId)) {
      container.querySelector('.cell-text, .cell-link, .cell-edit')?.remove();
      container.append(cellContent(text));
    }
  };

  const setColumnTitleDom = (columnId: string, title: string): void => {
    const display = title || '(untitled)';
    root.querySelectorAll<HTMLElement>(`.col-title[data-col="${columnId}"]`).forEach((el) => {
      el.textContent = display;
      el.classList.toggle('col-untitled', title === '');
    });
  };

  // --- mutations (§15.2; all: queueIfOffline → markOwnMutation → api) -----

  const addColumn = (): void => {
    const path = `/api/docs/${encodeURIComponent(doc.id)}/table/columns`;
    if (queueIfOffline('POST', path, { title: '' })) {
      toast('Column queued — syncs when online'); // no server id offline
      return;
    }
    markOwnMutation(`doc:${doc.id}`);
    void api
      .createColumn(doc.id, '')
      .then((column) => {
        columns = [...columns, column];
        renderTable();
      })
      .catch((err) => reportError('Add column', err));
  };

  /** §15.2: a move is an adjacent swap, committed as the full ordered id
   *  list via the bulk reorder endpoint (B13 pattern: optimistic local
   *  reorder + re-render, revert + toast on error). One mechanism for table
   *  AND card mode (P-T1 — no horizontal drag). */
  const moveColumn = (columnId: string, direction: -1 | 1): void => {
    const index = columns.findIndex((column) => column.id === columnId);
    const target = index + direction;
    if (index === -1 || target < 0 || target >= columns.length) return;
    const before = columns;
    const next = [...columns];
    [next[index], next[target]] = [next[target], next[index]];
    columns = next;
    renderTable(); // optimistic (B13)
    const ids = columns.map((column) => column.id);
    const path = `/api/docs/${encodeURIComponent(doc.id)}/table/columns/reorder`;
    if (queueIfOffline('PATCH', path, { ids })) {
      toast('Reorder queued — syncs when online');
      return; // order stays until the replay; the flush resyncs (server = truth)
    }
    // Echo suppression keys on the doc (the table mutations all publish
    // doc.upsert) — same trade-off class as B13/D6: other doc-level events
    // on this doc inside ECHO_SUPPRESS_MS are suppressed too.
    markOwnMutation(`doc:${doc.id}`);
    void api
      .reorderColumns(doc.id, ids)
      .catch((err) => {
        columns = before;
        renderTable(); // local rebuild: columns go back to the pre-move order
        reportError('Reorder', err);
      });
  };

  const deleteColumn = (column: TableColumn): void => {
    if (columns.length <= 1) return; // server 400s too; the ✕ is disabled in the UI
    const title = column.title || '(untitled)';
    // Column deletion destroys a whole column of data — it confirms (P-T6
    // class: in-app dialog, never native confirm).
    void confirmDialog(
      `Delete column "${title}" and its ${rows.length} value${rows.length === 1 ? '' : 's'}?`,
      { confirm: 'Delete', cancel: 'Cancel' },
    ).then((confirmed) => {
      if (!confirmed) return;
      const path = `/api/table-columns/${encodeURIComponent(column.id)}`;
      if (queueIfOffline('DELETE', path, null)) {
        toast('Delete queued — syncs when online'); // column stays until replay+resync
        return;
      }
      const before = columns;
      columns = columns.filter((candidate) => candidate.id !== column.id);
      renderTable(); // optimistic
      markOwnMutation(`doc:${doc.id}`);
      void api
        .deleteColumn(column.id)
        .catch((err) => {
          columns = before;
          renderTable();
          reportError('Delete column', err);
        });
    });
  };

  /** §15.2: optimistic temp row (the item-add pattern) — shown instantly,
   *  swapped for the real row on the 201. Offline it queues and the
   *  post-flush resync is the truth. */
  const addRow = (): void => {
    const tempId = `pending-${crypto.randomUUID()}`;
    const docPending = pendingTableRows.get(doc.id) ?? new Map<string, boolean>();
    pendingTableRows.set(doc.id, docPending);
    docPending.set(tempId, true);
    renderTable();
    const path = `/api/docs/${encodeURIComponent(doc.id)}/table/rows`;
    if (queueIfOffline('POST', path, null)) {
      return; // temp row stays in pendingTableRows until the replay resync
    }
    markOwnMutation(`doc:${doc.id}`);
    void api
      .createRow(doc.id)
      .then((row) => {
        docPending.delete(tempId);
        if (docPending.size === 0) pendingTableRows.delete(doc.id);
        rows = [...rows, row];
        renderTable(); // local rebuild: temp row → real row
      })
      .catch((err) => {
        docPending.delete(tempId);
        if (docPending.size === 0) pendingTableRows.delete(doc.id);
        renderTable(); // revert: the temp row disappears
        reportError('Add row', err);
      });
  };

  const deleteRow = (row: TableRow): void => {
    // Row delete confirms too (P-T6 revised 2026-12-25 — same dialog as
    // column delete; no native confirm anywhere).
    void confirmDialog('Delete this row?', { confirm: 'Delete', cancel: 'Cancel' }).then(
      (confirmed) => {
        if (!confirmed) return;
        const path = `/api/table-rows/${encodeURIComponent(row.id)}`;
        if (queueIfOffline('DELETE', path, null)) {
          toast('Delete queued — syncs when online'); // row stays until replay+resync
          return;
        }
        const before = rows;
        rows = rows.filter((candidate) => candidate.id !== row.id);
        renderTable(); // optimistic
        markOwnMutation(`doc:${doc.id}`);
        void api
          .deleteRow(row.id)
          .catch((err) => {
            rows = before;
            renderTable();
            reportError('Delete row', err);
          });
      },
    );
  };

  /** B12 pattern (§15.5): click/tap the column title → inline input
   *  (`.col-title-edit` — in the skip-resync set). Enter/blur commits
   *  (empty-after-trim allowed — a column may have an empty title, P-T8),
   *  Escape cancels, no-op when unchanged. In-place via setColumnTitleDom —
   *  a following click isn't swallowed. */
  const startColumnRename = (column: TableColumn, titleSpan: HTMLElement): void => {
    if (titleSpan.parentElement?.querySelector('.col-title-edit')) return;
    const original = column.title;
    const edit = element('input', {
      class: 'col-title-edit',
      type: 'text',
      value: original,
      'aria-label': 'Column title',
      autocomplete: 'off',
    });
    let settled = false;
    const finish = (draft: string | null): void => {
      if (settled) return; // Enter + blur would otherwise double-commit
      settled = true;
      edit.replaceWith(titleSpan);
      if (draft === null) return; // Escape: cancel, no write
      const title = draft.trim();
      if (title === original) return; // unchanged: nothing to write
      column.title = title; // optimistic
      setColumnTitleDom(column.id, title);
      const path = `/api/table-columns/${encodeURIComponent(column.id)}`;
      if (queueIfOffline('PATCH', path, { title })) {
        return; // the new title stays until the replay + resync confirms it
      }
      markOwnMutation(`doc:${doc.id}`);
      void api
        .updateColumn(column.id, title)
        .catch((err) => {
          column.title = original;
          setColumnTitleDom(column.id, original);
          reportError('Rename', err);
        });
    };
    edit.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        finish(edit.value);
      } else if (ev.key === 'Escape') {
        ev.preventDefault();
        finish(null);
      }
    });
    edit.addEventListener('blur', () => finish(edit.value));
    titleSpan.replaceWith(edit);
    edit.focus();
  };

  /** §15.2: click/tap a cell → inline text input (`.cell-edit` — in the
   *  skip-resync set). Enter/blur commits the draft verbatim (P-T8: no
   *  trim; '' clears), Escape cancels, no-op when unchanged. Optimistic
   *  model + DOM in BOTH layouts (setCellDom) + sums recompute; revert +
   *  toast on error. */
  const startCellEdit = (rowId: string, columnId: string): void => {
    if (root.querySelector('.cell-edit')) return; // an edit is already open
    const row = rows.find((candidate) => candidate.id === rowId);
    if (!row) return; // temp row (no server id yet) — nothing to edit
    const original = row.cells[columnId] ?? '';
    const edit = element('input', {
      class: 'cell-edit',
      type: 'text',
      value: original,
      'aria-label': 'Cell value',
      autocomplete: 'off',
    });
    let settled = false;
    const finish = (draft: string | null): void => {
      if (settled) return; // Enter + blur would otherwise double-commit
      settled = true;
      edit.remove();
      const text = draft === null ? original : draft; // Escape → restore display
      setCellDom(rowId, columnId, text);
      if (draft === null || draft === original) return; // cancel / unchanged
      row.cells[columnId] = draft; // optimistic, verbatim
      setCellDom(rowId, columnId, draft);
      renderSums(); // sums recompute on every local model change (§15.2)
      const path = `/api/table-rows/${encodeURIComponent(rowId)}`;
      if (queueIfOffline('PATCH', path, { cells: { [columnId]: draft } })) {
        return; // the new value stays until the replay + resync confirms it
      }
      markOwnMutation(`doc:${doc.id}`);
      void api
        .updateRowCells(rowId, { [columnId]: draft })
        .catch((err) => {
          row.cells[columnId] = original;
          setCellDom(rowId, columnId, original);
          renderSums();
          reportError('Update', err);
        });
    };
    edit.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        finish(edit.value);
      } else if (ev.key === 'Escape') {
        ev.preventDefault();
        finish(null);
      }
    });
    edit.addEventListener('blur', () => finish(edit.value));
    // The editor opens in the VISIBLE layout only; the hidden one keeps the
    // old text until the next renderTable (the matchMedia listener guarantees
    // a re-render before it can become visible).
    const visible = root.querySelector<HTMLElement>(
      cardModeActive()
        ? `.table-card[data-row-id="${rowId}"] .table-card-field[data-cell="${columnId}"] .card-field-value`
        : `tr.table-row[data-row-id="${rowId}"] td.table-cell[data-cell="${columnId}"]`,
    );
    visible?.querySelector('.cell-text, .cell-link')?.replaceWith(edit);
    edit.focus();
  };

  // --- sums (§15.2, P-T2) — pure derived data, recomputed on every change -

  /** Per column: the formatted total when it qualifies for the sum row,
   *  null otherwise. */
  const columnSums = (): Array<{ column: TableColumn; sum: string | null }> =>
    columns.map((column) => ({
      column,
      sum: isNumericColumn(rows, column.id) ? formatSum(columnSum(rows, column.id)) : null,
    }));

  const buildSumsFoot = (): HTMLElement | null => {
    const sums = columnSums();
    if (!sums.some((entry) => entry.sum !== null)) return null;
    return element(
      'tfoot',
      {},
      element(
        'tr',
        { class: 'table-sums' },
        // One cell per column — each total sits under its own column (the
        // old leading "Sum" label cell shifted every total one position
        // right, user 2026-12-26). Qualifying columns carry a small "sum"
        // hint over the total; a future dropdown could offer more
        // aggregates (multiplication, division, … — deferred, much later).
        // The trailing filler keeps the footer band across the row-delete
        // column, matching the thead filler.
        ...sums.map((entry) =>
          element(
            'td',
            {
              'data-col': entry.column.id,
              title: `Sum of "${entry.column.title || '(untitled)'}"`,
            },
            ...(entry.sum === null
              ? []
              : [
                  element('span', { class: 'sum-hint' }, 'sum'),
                  element('span', { class: 'sum-value' }, entry.sum),
                ]),
          ),
        ),
        element('td', { class: 'table-filler', 'aria-hidden': 'true' }),
      ),
    );
  };

  /** Card mode: sums render as a final "Sum" card (label + value per
   *  qualifying column). */
  const buildSumsCard = (): HTMLElement | null => {
    const qualifying = columnSums().filter((entry) => entry.sum !== null);
    if (qualifying.length === 0) return null;
    return element(
      'div',
      { class: 'table-sums-card' },
      ...qualifying.map((entry) =>
        element(
          'div',
          { class: 'table-sum-field', 'data-col': entry.column.id },
          element('span', { class: 'card-field-label' }, entry.column.title || '(untitled)'),
          element('span', { class: 'table-sum-value' }, entry.sum ?? ''),
        ),
      ),
    );
  };

  /** In-place sums update after a cell edit (no row rebuild). */
  const renderSums = (): void => {
    const table = root.querySelector<HTMLTableElement>('table.table-el');
    table?.querySelector('tfoot')?.remove();
    const foot = buildSumsFoot();
    if (foot && table) (table.querySelector('tbody') ?? table).after(foot);
    const cards = root.querySelector<HTMLElement>('.table-cards');
    cards?.querySelector('.table-sums-card')?.remove();
    const sumsCard = buildSumsCard();
    if (sumsCard && cards) cards.append(sumsCard);
  };

  // --- builders ------------------------------------------------------------

  const columnHead = (column: TableColumn, index: number): HTMLElement => {
    const titleSpan = element(
      'span',
      {
        class: `col-title${column.title === '' ? ' col-untitled' : ''}`,
        'data-col': column.id,
        title: 'Click to rename',
      },
      column.title || '(untitled)',
    );
    titleSpan.addEventListener('click', () => startColumnRename(column, titleSpan));
    const moveButton = (direction: -1 | 1, atEdge: boolean): HTMLElement => {
      const button = element(
        'button',
        {
          class: `btn btn-ghost ${direction === -1 ? 'btn-col-move-left' : 'btn-col-move-right'}`,
          type: 'button',
          'aria-label': `Move "${column.title || '(untitled)'}" ${direction === -1 ? 'left' : 'right'}`,
        },
        direction === -1 ? '‹' : '›',
      );
      if (atEdge) button.disabled = true; // first column's ‹ / last's ›
      button.addEventListener('click', () => moveColumn(column.id, direction));
      return button;
    };
    const deleteButton = element(
      'button',
      {
        class: 'btn btn-ghost btn-col-delete',
        type: 'button',
        title: 'Delete column',
        'aria-label': `Delete column "${column.title || '(untitled)'}"`,
      },
      '✕',
    );
    if (columns.length <= 1) deleteButton.disabled = true; // last column: server 400s
    deleteButton.addEventListener('click', () => deleteColumn(column));
    return element(
      'th',
      { class: 'table-col', 'data-col-id': column.id },
      titleSpan,
      element(
        'div',
        { class: 'col-actions' },
        moveButton(-1, index === 0),
        moveButton(1, index === columns.length - 1),
        deleteButton,
      ),
    );
  };

  const tableRowElement = (row: TableRow): HTMLElement => {
    const tr = element('tr', { class: 'table-row', 'data-row-id': row.id });
    for (const column of columns) {
      const td = element('td', { class: 'table-cell', 'data-cell': column.id });
      td.append(cellContent(row.cells[column.id] ?? ''));
      // Cell tap → inline edit; a link click navigates instead (P-T4).
      td.addEventListener('click', (ev) => {
        if ((ev.target as HTMLElement).closest('a')) return;
        startCellEdit(row.id, column.id);
      });
      tr.append(td);
    }
    const deleteButton = element(
      'button',
      { class: 'btn btn-ghost btn-row-delete', type: 'button', title: 'Delete row', 'aria-label': 'Delete row' },
      '✕',
    );
    deleteButton.addEventListener('click', () => deleteRow(row));
    tr.append(element('td', { class: 'table-cell-row-delete' }, deleteButton));
    return tr;
  };

  /** Card mode (§15.2): fields stacked vertically — label row (column title
   *  + small ‹ › move buttons, nothing else) over the value (tap → inline
   *  edit); a ✕ sits on the card. */
  const cardElement = (row: TableRow): HTMLElement => {
    const card = element('div', { class: 'table-card', 'data-row-id': row.id });
    columns.forEach((column, index) => {
      const titleSpan = element(
        'span',
        {
          class: `col-title${column.title === '' ? ' col-untitled' : ''}`,
          'data-col': column.id,
          title: 'Click to rename',
        },
        column.title || '(untitled)',
      );
      titleSpan.addEventListener('click', () => startColumnRename(column, titleSpan));
      const moveButton = (direction: -1 | 1, atEdge: boolean): HTMLElement => {
        const button = element(
          'button',
          {
            class: `btn btn-ghost ${direction === -1 ? 'card-field-move-left' : 'card-field-move-right'}`,
            type: 'button',
            'aria-label': `Move "${column.title || '(untitled)'}" ${direction === -1 ? 'left' : 'right'}`,
          },
          direction === -1 ? '‹' : '›',
        );
        if (atEdge) button.disabled = true;
        button.addEventListener('click', () => moveColumn(column.id, direction));
        return button;
      };
      const value = element('div', { class: 'card-field-value' });
      value.append(cellContent(row.cells[column.id] ?? ''));
      value.addEventListener('click', (ev) => {
        if ((ev.target as HTMLElement).closest('a')) return;
        startCellEdit(row.id, column.id);
      });
      card.append(
        element(
          'div',
          { class: 'table-card-field', 'data-cell': column.id },
          element(
            'div',
            { class: 'card-field-label' },
            titleSpan,
            moveButton(-1, index === 0),
            moveButton(1, index === columns.length - 1),
          ),
          value,
        ),
      );
    });
    const deleteButton = element(
      'button',
      { class: 'btn btn-ghost btn-row-delete', type: 'button', title: 'Delete row', 'aria-label': 'Delete row' },
      '✕',
    );
    deleteButton.addEventListener('click', () => deleteRow(row));
    card.append(deleteButton);
    return card;
  };

  /** Optimistic temp rows (data-temp-id — the 201 swap finds them; a resync
   *  replaces them otherwise). Inert: no server id yet, nothing to edit. */
  const tempTableRow = (tempId: string): HTMLElement =>
    element(
      'tr',
      { class: 'table-row table-row-pending', 'data-temp-id': tempId },
      ...columns.map((column) =>
        element('td', { class: 'table-cell', 'data-cell': column.id }, element('span', { class: 'cell-text' }, '')),
      ),
      element('td', { class: 'table-cell-row-delete' }, ''),
    );

  const tempCardRow = (tempId: string): HTMLElement =>
    element(
      'div',
      { class: 'table-card table-row-pending', 'data-temp-id': tempId },
      ...columns.map((column) =>
        element(
          'div',
          { class: 'table-card-field', 'data-cell': column.id },
          element(
            'div',
            { class: 'card-field-label' },
            element(
              'span',
              { class: `col-title${column.title === '' ? ' col-untitled' : ''}`, 'data-col': column.id },
              column.title || '(untitled)',
            ),
          ),
          element('div', { class: 'card-field-value' }, element('span', { class: 'cell-text' }, '')),
        ),
      ),
    );

  /** A real <table> for semantics/a11y (§15.2), wrapped for horizontal
   *  scroll when columns outgrow the viewport. The trailing filler <th> is
   *  empty — it lets the header band extend across the row-delete column
   *  (user 2026-12-26), same role as the tfoot filler cell. */
  const buildTable = (): HTMLElement => {
    const foot = buildSumsFoot();
    const pending = pendingTableRows.get(doc.id);
    return element(
      'div',
      { class: 'table-scroll' },
      element(
        'table',
        { class: 'table-el' },
        element(
          'thead',
          {},
          element(
            'tr',
            {},
            ...columns.map(columnHead),
            element('th', { class: 'table-filler', 'aria-hidden': 'true' }),
          ),
        ),
        element(
          'tbody',
          {},
          ...rows.map(tableRowElement),
          ...(pending ? [...pending.keys()].map(tempTableRow) : []),
        ),
        ...(foot ? [foot] : []),
      ),
    );
  };

  const buildCards = (): HTMLElement => {
    const pending = pendingTableRows.get(doc.id);
    const sumsCard = buildSumsCard();
    return element(
      'div',
      { class: 'table-cards' },
      ...rows.map(cardElement),
      ...(pending ? [...pending.keys()].map(tempCardRow) : []),
      ...(sumsCard ? [sumsCard] : []),
    );
  };

  /** Full local rebuild (both layouts + sums + empty state). Used for
   *  structural changes and viewport changes — NOT for commits (those stay
   *  in place; see the header comment). */
  const renderTable = (): void => {
    root.dataset.cols = String(columns.length);
    root.classList.toggle('is-cards', cardModeActive());
    const pending = pendingTableRows.get(doc.id);
    const hasRows = rows.length > 0 || (pending?.size ?? 0) > 0;
    bodyZone.replaceChildren(
      ...(hasRows ? [] : [element('p', { class: 'empty' }, 'No rows yet — add the first one.')]),
      buildTable(),
      buildCards(),
    );
  };

  const addRowButton = element(
    'button',
    { class: 'btn btn-accent btn-add-row', type: 'button' },
    '+ Row',
  );
  addRowButton.addEventListener('click', addRow);
  const addColumnButton = element(
    'button',
    { class: 'btn btn-ghost btn-add-column', type: 'button' },
    '+ Column',
  );
  addColumnButton.addEventListener('click', addColumn);

  renderTable();
  root.append(
    element('div', { class: 'table-toolbar' }, addRowButton, addColumnButton),
    bodyZone,
  );
  return root;
};

// --- offline outbox (B5) ------------------------------------------------------

let flushing = false;

/**
 * Replay the outbox when connectivity returns ('online' event, SSE reconnect).
 * Entries enqueued during the flush are picked up by the same pass (the
 * outbox re-reads storage each step); a broken network just leaves them queued.
 */
const flushQueued = async (): Promise<void> => {
  if (flushing || !navigator.onLine || outboxCount() === 0) return;
  flushing = true;
  try {
    const { synced, dropped, relogin } = await flushOutbox();
    if (relogin) {
      toast('Session expired — log in again to sync', 'error');
    }
    if (dropped.length > 0) {
      reportError('Sync offline changes', new Error(dropped.join('; ')));
    }
    if (synced > 0 || dropped.length > 0) {
      // server state is now authoritative for everything we queued — temp rows
      // from offline adds get replaced by the resync below
      pendingAdds.clear();
      pendingTableRows.clear(); // v0.3: same for optimistic table rows
      if (synced > 0) toast(`Synced ${synced} offline change${synced === 1 ? '' : 's'}`);
      resync();
    }
  } finally {
    flushing = false;
    renderConn();
  }
};

// --- realtime (B3) ---------------------------------------------------------

type ConnState = 'off' | 'live' | 'down';

let connState: ConnState = 'off';

/** 'down' since this time (epoch ms), 0 when not down — drives the reload hint. */
let downSince = 0;

/** After this long in 'down', the indicator hints at a reload (TASK 4). */
const RECONNECT_HINT_MS = 30_000;

/** Topbar indicator; offline wins over the SSE state and shows the queue count. */
const renderConn = (): void => {
  if (!navigator.onLine) {
    const queued = outboxCount();
    connEl.textContent = `○ offline${queued > 0 ? ` · ${queued} queued` : ''}`;
    connEl.className = 'conn conn-offline';
    return;
  }
  connEl.textContent =
    connState === 'live' ? '● live'
    : connState === 'down'
      ? `○ reconnecting…${Date.now() - downSince >= RECONNECT_HINT_MS ? ' — reload if this persists' : ''}`
      : '';
  connEl.className = connState === 'off' ? 'conn' : `conn conn-${connState}`;
};

/** Coalesce bursts of server events into one refetch of the current view.
 *  B8 guard at RENDER time, not just at event time: the 120 ms debounce can
 *  fire after an edit opened (the event arrived earlier — e.g. a create's
 *  echo lands before the 201), and a rebuild under an open editor eats the
 *  in-progress gesture (found by the T3 e2e specs: cell/title edits died
 *  mid-fill). Doc-field blurs catch up via scheduleResyncAfterEdit. */
const resync = debounce(() => {
  if (isEditingDocFields()) return;
  void render();
}, 120);

/** Connect (or reconnect) the SSE stream; called on login/boot only. */
const startEvents = (): void => {
  eventStream?.close();
  eventStream = connectEvents({
    onEvent: (event) => {
      // B8: skip echoes of our own recent mutations — the local UI is already
      // correct (PLAN §14.1 D6). Events from other devices still resync.
      const ownKey = 'itemId' in event ? `item:${event.itemId}` : `doc:${event.docId}`;
      if (consumeOwnMutation(ownKey)) return;
      const route = parseRoute();
      // Refetch only what the current view can show (PLAN §7).
      if (route.name === 'list') return resync();
      if (event.docId !== route.id) return;
      if (event.type === 'doc.delete') {
        location.hash = '#/'; // the doc went away — back to the list
        return;
      }
      // B8: don't refetch into the field being edited (see isEditingDocFields).
      if (isEditingDocFields()) return;
      resync();
    },
    onConnectionChange: (connected) => {
      connState = connected ? 'live' : 'down';
      downSince = connected ? 0 : Date.now();
      renderConn();
      // TASK 4 (post-B6 review, option a): EventSource does NOT auto-reconnect
      // after a non-200 (e.g. session expiry), so 'down' can stick forever.
      // Re-render after 30 s so the indicator grows a "reload if this
      // persists" hint — no 401 detection needed.
      if (!connected) {
        window.setTimeout(() => {
          if (connState === 'down') renderConn();
        }, RECONNECT_HINT_MS);
      }
      if (connected) void flushQueued(); // server reachable again — replay the outbox
    },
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

/** Burger icon (v0.4 A1, PLAN §16.6 / P-A9): three lines as inline SVG —
 *  the ☰ text glyph renders inconsistently across phones. The top/bottom
 *  lines morph into an X when the menu opens (user revision 2026-12-26;
 *  the transforms live in styles.css, keyed off .user-area.is-open). */
const burgerIcon = (): SVGElement => {
  const svg = svgEl('svg', {
    class: 'burger-icon',
    viewBox: '0 0 24 24',
    width: '18',
    height: '18',
    'aria-hidden': 'true',
    focusable: 'false',
  });
  const line = (cls: string, d: string): SVGElement =>
    svgEl('path', {
      class: cls,
      d,
      fill: 'none', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round',
    });
  svg.append(
    line('burger-line burger-line-top', 'M4 6h16'),
    line('burger-line burger-line-mid', 'M4 12h16'),
    line('burger-line burger-line-bot', 'M4 18h16'),
  );
  return svg;
};

/**
 * Burger menu open/close (v0.4 A1, user revision 2026-12-26): the menu lives
 * in the DOM from renderUserArea on — `.is-open` on .user-area drives the
 * slide/fade and the burger→X morph (CSS transitions, no JS animation). The
 * burger toggles it (clicking the X closes); Escape and an outside click
 * also close. The document listeners exist only while open. Focus goes to
 * the first item on open and back to the burger on close.
 */
const setMenuOpen = (open: boolean): void => {
  userArea.classList.toggle('is-open', open);
  userArea.querySelector('.btn-burger')?.setAttribute('aria-expanded', String(open));
  if (open) {
    document.addEventListener('click', onMenuOutsideClick);
    document.addEventListener('keydown', onMenuKeydown);
    // The menu became visible via .is-open in this same tick — wait one
    // frame, force the style recalc (a getComputedStyle read flushes it),
    // then move focus in: focus() on an element the browser still considers
    // visibility:hidden is a silent no-op.
    requestAnimationFrame(() => {
      if (!userArea.classList.contains('is-open')) return;
      const menu = userArea.querySelector<HTMLElement>('.burger-menu');
      if (menu) void getComputedStyle(menu).visibility;
      userArea.querySelector<HTMLElement>('.menu-item')?.focus();
    });
  } else {
    document.removeEventListener('click', onMenuOutsideClick);
    document.removeEventListener('keydown', onMenuKeydown);
    userArea.querySelector<HTMLElement>('.btn-burger')?.focus();
  }
};

const onMenuOutsideClick = (ev: MouseEvent): void => {
  const target = ev.target as Node;
  const menu = userArea.querySelector('.burger-menu');
  const burger = userArea.querySelector('.btn-burger');
  // Clicks inside the burger belong to the toggle handler (the click target
  // can be the icon SVG, not the button itself); clicks inside the menu are
  // the items' business.
  if (menu?.contains(target) || (burger && burger.contains(target))) return;
  setMenuOpen(false);
};

const onMenuKeydown = (ev: KeyboardEvent): void => {
  if (ev.key === 'Escape') setMenuOpen(false);
};

/**
 * Doc-context menu items (v0.4 A3/A4, PLAN §16.6/§16.12):
 * - **Sharing** (`.menu-item[data-action="sharing"]`) — only while an owned
 *   doc is open (P-A4: grantees never see it; the server 403 is the backstop).
 * - **Pin/Unpin** (`.menu-item[data-action="pin"]`) — for ANY accessible doc
 *   (pinning is personal organization, not a permission act), label from
 *   `currentDocPinned`. Order: Sharing, Pin, Log out.
 * The menu lives in the DOM from renderUserArea on (A1 revision), so the
 * items are synced in/out here whenever the doc context changes.
 */
const syncDocMenuItems = (): void => {
  const menu = userArea.querySelector('.burger-menu');
  if (!menu) return;
  menu
    .querySelectorAll('.menu-item[data-action="sharing"], .menu-item[data-action="pin"]')
    .forEach((el) => el.remove());
  const wanted: HTMLElement[] = [];
  const owned =
    !!currentUser && !!currentDoc && currentDoc.ownerId === currentUser.id;
  if (owned && currentDoc) {
    const sharingItem = element(
      'button',
      {
        class: 'menu-item', role: 'menuitem', type: 'button',
        'data-action': 'sharing',
      },
      'Sharing',
    );
    sharingItem.addEventListener('click', () => {
      setMenuOpen(false);
      void openAccessDialog();
    });
    wanted.push(sharingItem);
  }
  if (currentUser && currentDoc) {
    const pinItem = element(
      'button',
      {
        class: 'menu-item', role: 'menuitem', type: 'button', 'data-action': 'pin',
      },
      currentDocPinned ? 'Unpin' : 'Pin',
    );
    pinItem.addEventListener('click', () => {
      setMenuOpen(false);
      toggleDocPin();
    });
    wanted.push(pinItem);
  }
  // prepend in reverse → wanted order lands above the Log out item (§16.12).
  for (const el of wanted.reverse()) menu.prepend(el);
};

/**
 * Pin/Unpin the open doc (v0.4 A4, PLAN §16.12). Success flips
 * `currentDocPinned` with NO toast — the menu item's next-open label is the
 * feedback (the list badge refreshes on the next list render); error →
 * reportError, state unchanged. Offline: queued (the widened outbox replays
 * the POST/DELETE when online).
 */
const toggleDocPin = (): void => {
  const doc = currentDoc;
  if (!doc) return;
  const pinning = !currentDocPinned;
  if (
    queueIfOffline(
      pinning ? 'POST' : 'DELETE',
      `/api/docs/${encodeURIComponent(doc.id)}/pin`,
      null,
    )
  ) {
    toast(
      pinning
        ? 'Pin queued — syncs when online'
        : 'Unpin queued — syncs when online',
    );
    return;
  }
  void (pinning ? api.pinDoc(doc.id) : api.unpinDoc(doc.id))
    .then(() => {
      currentDocPinned = pinning;
    })
    .catch((err) => reportError(pinning ? 'Pin' : 'Unpin', err));
};

/**
 * Access dialog — "Sharing" (v0.4 A3, PLAN §16.6). Themed <dialog> +
 * showModal() like confirmDialog/tableSetupDialog (Escape + backdrop click =
 * cancel; focus trap for free). Checklist fed by GET /api/users, owner
 * excluded, pre-checked from doc.accessUserIds. P-A7: when the users fetch
 * fails the dialog does NOT open — an empty-but-rendered checklist with a
 * working Save would mass-revoke everyone.
 */
const openAccessDialog = async (): Promise<void> => {
  const doc = currentDoc;
  if (!doc) return;
  let users: User[];
  try {
    users = await api.listUsers();
  } catch (err) {
    reportError('Sharing', err); // toast + console; no dialog (P-A7)
    return;
  }
  const dialog = element('dialog', { class: 'access-dialog' });
  const list = element('div', { class: 'access-list' });
  const checks = new Map<string, HTMLInputElement>();
  for (const user of users) {
    if (user.id === doc.ownerId) continue; // the owner always has access (§16.2)
    const check = element('input', { class: 'access-check', type: 'checkbox' });
    check.checked = doc.accessUserIds.includes(user.id);
    checks.set(user.id, check);
    list.append(
      element(
        'label',
        { class: 'access-row', 'data-user-id': user.id },
        check,
        element('span', {}, user.username),
      ),
    );
  }
  const errorEl = element('p', { class: 'access-error', role: 'alert' });
  const saveButton = element(
    'button', { class: 'btn btn-accent btn-save', type: 'button' }, 'Save',
  );
  const cancelButton = element(
    'button', { class: 'btn btn-ghost btn-cancel', type: 'button' }, 'Cancel',
  );
  const close = (): void => {
    dialog.close();
    dialog.remove();
  };
  cancelButton.addEventListener('click', close);
  // Escape fires the native 'cancel' event; a click landing on the dialog
  // element itself is a backdrop click (the card swallows the inside).
  dialog.addEventListener('cancel', (ev) => {
    ev.preventDefault();
    close();
  });
  dialog.addEventListener('click', (ev) => {
    if (ev.target === dialog) close();
  });
  saveButton.addEventListener('click', () => {
    const userIds = [...checks]
      .filter(([, check]) => check.checked)
      .map(([id]) => id);
    const unchanged =
      userIds.length === doc.accessUserIds.length &&
      userIds.every((id) => doc.accessUserIds.includes(id));
    if (unchanged) {
      close(); // silent no-op (P-A7)
      return;
    }
    if (
      queueIfOffline('PUT', `/api/docs/${encodeURIComponent(doc.id)}/access`, {
        userIds,
      })
    ) {
      toast('Access queued — syncs when online');
      close();
      return;
    }
    markOwnMutation(`doc:${doc.id}`); // suppress the doc.upsert echo — no view rebuild under the dialog
    saveButton.disabled = true;
    void api
      .setDocAccess(doc.id, userIds)
      .then((updated) => {
        currentDoc = updated;
        toast('Access saved');
        close();
      })
      .catch((err) => {
        // Keep the dialog open (login-form precedent) — retry without redoing
        // the checklist. A stale-doc 404 lands here too; the next resync
        // clears currentDoc (§16.10).
        errorEl.textContent = (err as Error).message;
        saveButton.disabled = false;
      });
  });
  dialog.append(
    element(
      'div',
      { class: 'access-card' },
      element('h2', { class: 'access-title' }, 'Sharing'),
      element('p', { class: 'access-doc-title' }, doc.title),
      element(
        'p',
        { class: 'access-help' },
        'You always have access to this document. Choose who else can view and edit it.',
      ),
      list,
      errorEl,
      element('div', { class: 'access-actions' }, cancelButton, saveButton),
    ),
  );
  document.body.append(dialog);
  dialog.showModal();
  saveButton.focus();
};

/** The logout flow (B2), moved verbatim into the burger menu (A1). */
const runLogout = (): void => {
  void api
    .logout()
    .then(() => {
      currentUser = null;
      currentDoc = null; // v0.4 A3: no doc is open after logout
      currentDocPinned = false; // v0.4 A4
      eventStream?.close();
      eventStream = null;
      pendingAdds.clear();
      pendingTableRows.clear(); // v0.3
      // Clear the SW's cached API data so the next user on a shared device
      // is not served the previous user's data offline (best-effort).
      void navigator.serviceWorker?.ready
        .then((reg) => reg.active?.postMessage({ type: 'logout' }))
        .catch(() => {});
      connState = 'off';
      renderConn();
      renderUserArea();
      location.hash = '#/';
      void render();
    })
    .catch((err) => reportError('Log out', err));
};

const renderUserArea = (): void => {
  userArea.replaceChildren();
  userArea.classList.remove('is-open');
  if (!currentUser) return;
  const burger = element(
    'button',
    {
      class: 'btn btn-burger',
      type: 'button',
      'aria-label': 'Menu',
      'aria-haspopup': 'true',
      'aria-expanded': 'false',
    },
    burgerIcon(),
  );
  burger.addEventListener('click', () =>
    setMenuOpen(!userArea.classList.contains('is-open')),
  );
  const logoutItem = element(
    'button',
    {
      class: 'menu-item', role: 'menuitem', type: 'button', 'data-action': 'logout',
    },
    'Log out',
  );
  logoutItem.addEventListener('click', () => {
    setMenuOpen(false);
    runLogout();
  });
  // A3/A4: the doc-context items (Sharing, Pin/Unpin) go first — synced in
  // by syncDocMenuItems() whenever currentDoc changes.
  const menu = element('div', { class: 'burger-menu', role: 'menu' }, logoutItem);
  userArea.append(
    element('span', { class: 'user-name' }, profileIcon(), currentUser.username),
    burger,
    menu,
  );
  syncDocMenuItems();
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
  renderConn();
  if (currentUser) {
    startEvents();
    void render();
  } else {
    renderLogin();
  }
};

// --- PWA install + service worker (B5) ----------------------------------------

/** Chrome's BeforeInstallPromptEvent (not in lib.dom). */
interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
}

let deferredInstall: BeforeInstallPromptEvent | null = null;
const installSlot = document.querySelector<HTMLElement>('#install-slot')!;

const renderInstall = (): void => {
  installSlot.replaceChildren();
  if (!deferredInstall) return;
  const button = element(
    'button',
    { class: 'btn btn-ghost btn-install', title: 'Install Notesy on this device' },
    'Install',
  );
  button.addEventListener('click', () => {
    void deferredInstall?.prompt();
  });
  installSlot.append(button);
};

window.addEventListener('beforeinstallprompt', (ev) => {
  ev.preventDefault(); // we choose when to prompt — no surprise popups
  deferredInstall = ev as BeforeInstallPromptEvent;
  renderInstall();
});

window.addEventListener('appinstalled', () => {
  deferredInstall = null;
  renderInstall();
  toast('Notesy installed');
});

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker
      .register('/sw.js')
      .catch((err) => console.warn('SW registration failed:', err));
  });
}

window.addEventListener('hashchange', () => void render());
window.addEventListener('online', () => {
  renderConn();
  void flushQueued();
});
window.addEventListener('offline', () => renderConn());
void boot();