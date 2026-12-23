/**
 * B14 (PLAN §14.5, D3): dependency-free long-press drag reordering built on
 * native Pointer Events — pointer events ship in every target browser
 * (Chrome Android), so no drag library. Touch/pen: hold the ≡ handle for
 * HOLD_MS to "lift" a row (scroll safety + a deliberate-lift affordance);
 * mouse: the row lifts immediately on press — the desktop convention is
 * press-and-drag. Then move it among siblings by comparing the pointer's Y
 * against row midpoints. The DOM is live during the drag; on drop the
 * caller receives the final id order (already applied to the DOM) and
 * commits it with ONE bulk reorder PATCH.
 *
 * Scope limits (per PLAN §14.5, documented as required):
 * - No auto-scroll near viewport edges (household lists are short).
 * - No cross-doc drag.
 * - Concurrent edits on two devices resolve last-write-wins per §7.1
 *   (a reorder is a whole-list snapshot).
 * - Keyboard reordering not in v1 (known a11y gap, follow-up candidate).
 * - A view rebuild mid-drag (remote resync) aborts the drag silently —
 *   no commit; the next render shows the server truth.
 */

/** Hold duration before a row lifts (PLAN §14.5). */
const HOLD_MS = 300;

/** Pointer travel (px) that cancels the touch/pen hold — scrolling, not holding.
 *  Mice lift immediately on press, so this never applies to them. */
const HOLD_CANCEL_PX = 10;

/** Drag-handle hook — itemRow marks its ≡ button with this attribute. */
const HANDLE_SELECTOR = '[data-drag-handle]';

export interface ItemDragCallbacks {
  /**
   * Fired on drop when the id order actually changed. The DOM already holds
   * the new order; `previousIds` is the order at drag start (the caller may
   * use it to revert on failure).
   */
  onReorder: (ids: string[], previousIds: string[]) => void;
}

interface DragState {
  row: HTMLLIElement;
  handle: HTMLElement;
  pointerId: number;
  startX: number;
  startY: number;
  /** All list rows at drag start — restored on pointercancel. */
  snapshot: HTMLElement[];
  previousIds: string[];
  lifted: boolean;
}

/** Ids of the list's real rows in DOM order (temp rows carry no data-id). */
const idsInDom = (ul: HTMLUListElement): string[] =>
  [...ul.querySelectorAll<HTMLElement>('li.item')]
    .map((row) => row.dataset.id ?? '')
    .filter((id) => id !== '');

export const attachItemDrag = (zone: HTMLElement, callbacks: ItemDragCallbacks): void => {
  let drag: DragState | null = null;
  let holdTimer: number | undefined;

  const list = (): HTMLUListElement | null =>
    zone.querySelector<HTMLUListElement>('ul.item-list');

  const endDrag = (): void => {
    if (holdTimer !== undefined) window.clearTimeout(holdTimer);
    holdTimer = undefined;
    if (drag) drag.row.classList.remove('item-lifted');
    drag = null;
  };

  /** Hold completed: elevate the row + haptic tick (when the device has one). */
  const lift = (): void => {
    if (!drag) return;
    if (!drag.row.isConnected) {
      endDrag(); // view rebuilt during the hold — nothing to lift
      return;
    }
    drag.lifted = true;
    drag.row.classList.add('item-lifted');
    if (typeof navigator.vibrate === 'function') navigator.vibrate(30);
  };

  const onMove = (ev: PointerEvent): void => {
    if (!drag || ev.pointerId !== drag.pointerId) return;
    if (!drag.row.isConnected) {
      endDrag(); // view rebuilt mid-drag: abort, no commit
      return;
    }
    if (!drag.lifted) {
      // Moved past the tolerance before the hold elapsed → not a long-press.
      if (
        Math.abs(ev.clientX - drag.startX) > HOLD_CANCEL_PX ||
        Math.abs(ev.clientY - drag.startY) > HOLD_CANCEL_PX
      ) {
        endDrag();
      }
      return;
    }
    const ul = list();
    if (!ul) return;
    const row = drag.row;
    // Reorder live: insert the dragged row before the first sibling whose
    // midpoint is below the pointer (append when past the last midpoint).
    const others = [...ul.querySelectorAll<HTMLElement>('li.item')].filter(
      (el) => el !== row,
    );
    let ref: HTMLElement | null = null;
    for (const other of others) {
      const box = other.getBoundingClientRect();
      if (ev.clientY < box.top + box.height / 2) {
        ref = other;
        break;
      }
    }
    if (ref) {
      if (row.nextElementSibling !== ref) ul.insertBefore(row, ref);
    } else if (ul.lastElementChild !== row) {
      ul.append(row);
    }
  };

  const onUp = (ev: PointerEvent): void => {
    if (!drag || ev.pointerId !== drag.pointerId) return;
    const { lifted, row, previousIds } = drag;
    const ul = list();
    const ids = ul && row.isConnected ? idsInDom(ul) : null;
    endDrag();
    // Commit only a real lift whose order changed: a released hold or a row
    // that ended back at its start position is a no-op (no PATCH, no event).
    if (!lifted || !ids) return;
    if (ids.join('\u0000') === previousIds.join('\u0000')) return;
    callbacks.onReorder(ids, previousIds);
  };

  const onCancel = (ev: PointerEvent): void => {
    if (!drag || ev.pointerId !== drag.pointerId) return;
    // The browser took the pointer back (system gesture, scroll takeover):
    // restore the pre-drag DOM order. The model was never touched, so there
    // is nothing to revert on the data side.
    const { snapshot } = drag;
    const ul = list();
    endDrag();
    if (!ul) return;
    snapshot.forEach((el, index) => {
      if (!el.isConnected) return; // replaced mid-drag (e.g. a 201 swap)
      const current = ul.children[index];
      if (current === el) return;
      ul.insertBefore(el, current ?? null);
    });
  };

  const onDown = (ev: PointerEvent): void => {
    if (drag) return; // one drag at a time — a second finger is ignored
    const target =
      ev.target instanceof HTMLElement ? ev.target.closest(HANDLE_SELECTOR) : null;
    if (!(target instanceof HTMLElement)) return;
    const row = target.closest('li.item');
    if (!(row instanceof HTMLLIElement) || !row.dataset.id) return; // temp rows aren't draggable
    ev.preventDefault(); // no text selection / click emulation / focus churn
    const ul = list();
    if (!ul) return;
    drag = {
      row,
      handle: target,
      pointerId: ev.pointerId,
      startX: ev.clientX,
      startY: ev.clientY,
      snapshot: [...ul.children] as HTMLElement[],
      previousIds: idsInDom(ul),
      lifted: false,
    };
    // Capture on the handle: every later event for this pointer is retargeted
    // there and bubbles into the zone listeners below, so the drag survives
    // the finger leaving the handle (or the row).
    try {
      target.setPointerCapture(ev.pointerId);
    } catch {
      /* pointer already gone — this drag simply never lifts */
    }
    // Mouse: press-and-drag is the desktop convention — lift now, no hold.
    // Touch/pen keep the hold (scroll safety + deliberate-lift affordance).
    if (ev.pointerType === 'mouse') {
      lift();
    } else {
      holdTimer = window.setTimeout(lift, HOLD_MS);
    }
  };

  // Delegated on the zone: it outlives every renderItems() row rebuild, and
  // the capture retargets move/up/cancel back into it.
  zone.addEventListener('pointerdown', onDown);
  zone.addEventListener('pointermove', onMove);
  zone.addEventListener('pointerup', onUp);
  zone.addEventListener('pointercancel', onCancel);
};