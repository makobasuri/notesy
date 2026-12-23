/**
 * Notesy client (PLAN §6/§7). Batch 4 completes the UI: optimistic item adds
 * with reconciliation, toasts, autosave indicator, checklist UX (progress
 * row, clear-done, sticky add row, 44 px tap targets), safe-area insets, and
 * resync re-renders that preserve focus/selection. Batch 5 adds the PWA
 * layer (PLAN §8): service worker + manifest, install button, and an offline
 * outbox that queues mutations and replays them on reconnect. Batch B8
 * (PLAN §14.1) makes mutations cheap: self-echo suppression, in-place item
 * updates, parallel view fetches, and no refetch into the field being
 * edited. User data renders via textContent only — NEVER innerHTML.
 */
import { api } from './api.js';
import { connectEvents, type EventStream } from './sse.js';
import { enqueueOutbox, flushOutbox, outboxCount } from './outbox.js';
import { attachItemDrag } from './dnd.js';
import type { CreateDocBody, Doc, Item, DocSummary, User } from '../shared/types.js';

const appRoot = document.querySelector<HTMLElement>('#app')!;
const toastsEl = document.querySelector<HTMLElement>('#toasts')!;
const userArea = document.querySelector<HTMLElement>('#user-area')!;
const connEl = document.querySelector<HTMLElement>('#conn')!;

/** Session user, resolved at boot via GET /api/me (null -> login screen). */
let currentUser: User | null = null;

/** Live event stream (B3); only connected while signed in. */
let eventStream: EventStream | null = null;

/**
 * In-flight optimistic item adds (B4): docId -> (tempId -> text). Module-level
 * so a resync rebuild of the view still shows them until the server echo
 * confirms them (PLAN §7 reconciliation).
 */
const pendingAdds = new Map<string, Map<string, string>>();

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
  method: 'POST' | 'PATCH' | 'DELETE',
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
 * item-edit input (PLAN §14.4) — a remote echo must not eat an open edit.
 */
const isEditingDocFields = (): boolean => {
  const active = document.activeElement;
  return (
    active instanceof HTMLElement &&
    appRoot.contains(active) &&
    (active.classList.contains('title-input') ||
      active.classList.contains('note-editor') ||
      active.classList.contains('item-edit'))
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
  const route = parseRoute();
  try {
    const view =
      route.name === 'list' ? await listView() : await docView(route.id);
    const focus = captureFocus(); // after the fetch — the snapshot is fresh
    appRoot.replaceChildren();
    appRoot.append(view);
    restoreFocus(focus);
  } catch (err) {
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
  );
  toolbar.addEventListener('click', (ev) => {
    const buttonId = (ev.target as HTMLElement).id;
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
  const [doc, items] = await Promise.all([api.getDoc(id), api.listItems(id)]);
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

  const toggle = privateToggle(doc);
  return element(
    'div',
    { class: 'view' },
    element('a', { class: 'btn btn-ghost', href: '#/' }, '← All documents'),
    element(
      'div',
      { class: 'title-row' },
      titleInput,
      element('span', { class: 'save-indicator', 'aria-hidden': 'true' }),
      ...(toggle ? [toggle] : []),
    ),
    doc.kind === 'note' ? noteEditor(doc) : checklistView(doc, items),
  );
};

/** "Private — only me" toggle; owner only (server enforces the same rule). */
const privateToggle = (doc: Doc): HTMLElement | null => {
  if (doc.ownerId !== currentUser?.id) return null;
  const checkbox = element('input', { type: 'checkbox' });
  checkbox.checked = doc.private;
  checkbox.addEventListener('change', () => {
    // The checkbox state itself is the feedback; errors revert it.
    if (
      queueIfOffline('PATCH', `/api/docs/${encodeURIComponent(doc.id)}`, {
        private: checkbox.checked,
      })
    ) {
      return;
    }
    markOwnMutation(`doc:${doc.id}`); // B8: the checkbox state is the feedback
    void api
      .updateDoc(doc.id, { private: checkbox.checked })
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

/** Coalesce bursts of server events into one refetch of the current view. */
const resync = debounce(() => void render(), 120);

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
        pendingAdds.clear();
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