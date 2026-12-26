# Coder prompt — A1: Burger menu + logout move (PLAN §16.8, v0.4)

Usage: paste the block below into a **fresh coder session** in the notesy
repo. This is batch A1 of the v0.4 plan (PLAN.md §16) — the first batch after
the user's plan approval. Prompts for A2–A4 are written as their gates pass
(§14.6 convention). Do not start A2 in this session.

---

```
You are executing batch A1 of the Notesy v0.4 plan (PLAN.md §16) in the
notesy repo (current working directory). A1 is a CLIENT-ONLY batch: replace
the standalone "Log out" button in the topbar with a burger menu that holds
"Log out". A later batch (A3) will add a "Sharing" item to the same menu —
build the menu so that item slots in cleanly, but do NOT implement Sharing
now (no access-dialog, no currentDoc state, no API changes in this batch).

FIRST, read:
1. PLAN.md §16.6 ("Burger menu" + reference sketch), §16.8 (batch table,
   A1 row), §16.10 (risks). Do not reopen any decision (P-A3/P-A9 etc. are
   settled — "Sharing" and the ☰ SVG icon are the agreed names/shapes).
2. HANDOFF.md — current state + environment quirks (git safe.directory,
   data/ permission rules — you won't touch data/ in this batch).
3. src/client/main.ts — renderUserArea (~line 1849), the logout flow inside
   it (move it VERBATIM), element()/svgEl() helpers, confirmDialog (~line
   145) for dialog/DOM conventions.
4. public/styles.css — .topbar, .user-area (~line 125), .btn/.btn-ghost
   (~line 195), :root tokens. No inline styles, ever (CSP style-src 'self').

TASK — implement, exactly per PLAN §16.6:

1. renderUserArea: keep [profile icon + username], replace the logout button
   with a burger button:
   - class "btn btn-burger", aria-label="Menu", aria-haspopup="true",
     aria-expanded="false", 44px minimum touch target (match the .btn rules).
   - icon: inline SVG, three horizontal lines (☰ shape), ~18px,
     currentColor, aria-hidden + focusable="false" — copy the svgEl() usage
     from profileIcon(). Do NOT use the ☰ text character (P-A9).
2. On burger click, build a fresh menu (the reference sketch in §16.6 is the
   starting point — adapt, don't redesign):
   - .burger-menu div, role="menu", appended INSIDE .user-area (add
     position: relative to .user-area in CSS); .menu-item buttons,
     role="menuitem", class "menu-item", data-action="logout", label
     "Log out". (A3 will prepend the sharing item — structure for it.)
   - the logout item runs the EXISTING logout flow verbatim (api.logout() →
     currentUser = null → close stream → clear pendingAdds/pendingTableRows
     → SW {type:'logout'} message → connState/renderConn/renderUserArea →
     '#/' → render). Keep the error path (reportError('Log out', err)).
   - close on: item click, Escape, click outside menu+burger (document
     listeners added on open, removed on close). Focus first item on open;
     focus returns to the burger on close. Toggle aria-expanded.
   - no animation.
3. public/styles.css: .btn-burger + .burger-menu + .menu-item styles using
   only the existing :root tokens (--panel-2, --border, --radius, --accent,
   --muted, ...). Menu: position absolute, top calc(100% + 8px), right 0,
   min-width 180px, panel background + border + radius + subtle shadow,
   z-index above page content but below dialogs (dialogs use showModal →
   top layer, so any sane z-index works; pick 40 and comment it). Menu items:
   full-width, text-left, 44px min-height, ghost-like hover (use the
   .btn-ghost hover convention). Check the 360px viewport: menu must not
   overflow (right:0 anchoring keeps it inside).
4. public/sw.js: CACHE = 'notesy-shell-v6' with a comment in the v5 style
   (shell changed — burger menu, 2026-12-26 or the actual commit date).

HARD RULES (unchanged, §10/§14/§15.7):
- One commit for this batch; never push.
- npm run check green at the commit; npm run e2e green (smoke + table specs
  must not regress — verified: they don't touch the topbar).
- User data via textContent only; no inline styles; no new deps; functional
  style (arrow consts).
- git: run as git -c safe.directory='*' ... (sandbox quirk, HANDOFF).
- Do NOT touch src/server/**, src/shared/**, test/**, e2e/** in this batch.

VERIFY (report actual output, no fabrication):
- npm run check -> exit 0 (paste the test count line)
- npm run e2e -> exit 0 (paste the summary line)
- Manual protocol at a 360px viewport (devtools): log in -> topbar shows
  [icon username] [burger]; open menu -> Escape closes and refocuses the
  burger; outside-click closes; Log out item -> login screen returns, SW
  cache-clear message sent (existing behavior); re-login works.
- One commit: "feat(v0.4): A1 — burger menu in topbar, logout moved into it
  (PLAN §16.6)" + HANDOFF status line update in the same commit.
```