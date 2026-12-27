# Notesy — HANDOFF

**Current state:** Batch 6 (hardening + docs) complete (2026-12-20), tagged
`v0.1.0`. The security checklist pass (§5 below) found the two transport
promises that were documented but NOT enforced — fixed + pinned by tests:
JSON routes now require `content-type: application/json` (mismatch → the
existing 400 path; body-less logout unaffected) and bodies over 64 KB get
413 via hono's `bodyLimit` (content-length AND chunked-safe). README
rewritten to reality (quickstart, PWA install, Tailscale HTTPS, backup,
troubleshooting); `.env.example` finalized. **Gate G2 PASSED 2026-12-20** —
user tested the installed PWA on a real Android device over `tailscale
serve` ("everything seems to be working fine"). 28 tests green.

Post-v0.1.0 (2026-12-20): Docker packaging — `Dockerfile` (multi-stage,
node:24-slim, non-root uid 1000, HEALTHCHECK on /api/health; the build stage
runs the test suite to validate node:sqlite on the base image),
`compose.yaml` (bind-mounts ./data, loopback-only :3717 for `tailscale
serve`, NOTESY_SECURE_COOKIES=1), `.dockerignore`, README "Running with
Docker". **Not build-tested locally** — this sandbox cannot reach the Docker
daemon (socket EACCES despite group membership); the first `docker compose
up --build` happens on the NAS. User code review of v0.1.0: "looks fine";
follow-up notes deferred by the user (`prompts/b6-review-followups-coder.md`,
untracked).

Batch 5 (PWA + offline basics) complete (2026-12-20):
`public/manifest.webmanifest` + `public/sw.js` (precache app shell; every
same-origin GET is network-first with a last-known-cache fallback, so the app
opens offline with the latest data; mutations and the SSE stream are never
cached), install button (`beforeinstallprompt` → topbar "Install", hidden
until the prompt fires), offline indicator with queue count ("○ offline · n
queued"), and the offline outbox (`src/client/outbox.ts`: localStorage FIFO,
replayed on `online` / SSE reconnect; 4xx entries dropped with a notice,
network errors + 5xx kept for retry). Every mutation call site queues via
`queueIfOffline`; optimistic-add temp rows reconcile on the post-replay
resync. Icons: `scripts/gen-icons.mjs` — dependency-free deterministic PNG
writer (note + checkmark glyph in the logo palette), committed output in
`public/icons/` (192 / 512 / maskable-512; user-swappable per P8 — the
smiley+pen logo is a drop-in replacement if wanted). 25 tests green — no new
automated tests (PLAN §9: UI/PWA stay manual). Earlier: Batch 4 (client
completion), gate G1 PASSED 2026-12-20 (evidence: `npm run check` 24/24 +
two-user curl SSE smoke; the delete-permission question was resolved by user
decision 2026-12-20 and is pinned by a test). B2 + UI design notes done
earlier; logo finalised by the user (small-caps "n" + smiley-with-pen as the
"O", commit c38db49).
**Next:** v0.2 plan — **PLAN.md §14** (2026-12-22): NAS performance
(diagnosis B7 + client fixes B8), remove clear-done confirm (B10), logo SVG
responsive sizing (B11), item text editing (B12), item reordering (B13 API +
B14 drag UI). Gates: user go after each issue. First executor prompt:
`prompts/b7-perf-diagnosis-coder.md`. Scaffold for B7 (`scripts/perf-probe.mjs`)
is committed and verified locally. G3 (README walkthrough) is superseded by
the v0.2 gate cycle unless the user wants it separately.

## v0.3 — Table documents + Playwright e2e (planned 2026-12-25)

**Status: T1–T3 implemented (PLAN.md §15); gate GT3 (reviewer + user) is
what's left.** New doc
kind `table`: column create/rename/reorder/delete, rows, URL cells →
underlined links, auto-sums for numeric columns, mobile card layout (>3
cols ≤ 640 px), Playwright e2e for this feature only. Batches T1 (server +
migration + API tests) → T2 (client UI) → T3 (e2e specs + docs wrap-up);
gates GT1 reviewer / GT2 user / GT3 reviewer+user (§15.8). **User review
2026-12-25:** P-T1/T3/T4/T5 confirmed; P-T2 revised + confirmed (sums:
strict-majority numeric of non-empty cells, empty/text ignored, sum only
numeric cells); P-T6 revised + confirmed (row delete also confirms via
confirmDialog); P-T7/T8 stay provisional (no objection). T1 clarifications
answered: migration = docs.kind CHECK rebuild (SQLite can't ALTER a CHECK;
transactional → atomic/retry-safe); routes = 1 existing extension + 8 new,
1:1 with requested ops. Permissions (twice-hit SQLITE_READONLY quirk)
hardened in §15.3: dry-run on a byte-copy of the live DB is a T1 acceptance
criterion; one-uid-per-start-cycle rule. T1 got the user go 2026-12-25 and
is **implemented** (section below); **GT1 signed off 2026-12-26** (user:
"already reviewed"). T2 (client UI) got the user go the same day
("continue with T2") and is **implemented** (section below); **GT2 user
verdict 2026-12-26: "its fine"** — user looked at it directly; CSS tweaks
deferred to the user. T3 (e2e specs + docs wrap-up) is **implemented
2026-12-26** (section below): `npm run e2e` 9/9 twice consecutively,
`npm run check` 58/58. **GT3 (reviewer + user acceptance on device) is the
remaining gate.**
T0 scaffold (this commit): `src/shared/types.ts` table types (complete
contract), additive `table_columns/rows/cells` schema + `DocSummary.rowCount`
in `db.ts`, and the verified Playwright harness (`playwright.config.ts`,
`scripts/e2e-server.mjs` scratch server + seeded `e2e` user,
`e2e/fixtures.ts` force-online fixture — headless Chromium reports
`onLine:false` in restricted containers, `e2e/smoke.spec.ts` worked example).
Verified 2026-12-25: `npm run check` 38/38, `npm run e2e` 1/1. Sandbox note:
browser CDNs are proxy-blocked here; Chromium placed manually into
`~/.cache/ms-playwright/` (§15.6) — elsewhere `npm run e2e:install` works.

## T1 — table server model + API + migration (v0.3, PLAN §15.7)

**Status: implemented 2026-12-25; gate GT1 signed off 2026-12-26 (user:
"already reviewed").**

Per PLAN §15.4 (1 existing route extension + 8 new) and §15.3 (migration):

- `src/server/db.ts` —
  - **v1→v2 migration** in `openDb`: the `docs.kind` CHECK is rebuilt to
    allow `'table'` (SQLite can't ALTER a CHECK), following the standard
    SQLite table-rebuild procedure — `PRAGMA foreign_keys=OFF` *around* the
    transaction (probed 2026-12-25: with FKs ON, `DROP TABLE docs`
    cascade-deletes every dependent `items` row), then re-enable +
    `PRAGMA foreign_key_check` (throws on violations). DDL is transactional:
    a mid-way SQLITE_READONLY (the mixed-uid quirk) rolls the whole thing
    back — the DB stays exactly at v1, retry-safe. `meta.schema_version`
    stamped 2; fresh DBs land at v2 through the same path (SCHEMA_SQL keeps
    the v1 docs definition — idempotent either way, §15.3).
  - Table function set: `listTable`, `createColumn`, `updateColumn`,
    `deleteColumn`, `reorderColumns` (mirror of B13 `reorderItems`: exact
    permutation or nothing written), `createRow`, `updateRowCells` (partial
    upsert via `ON CONFLICT`, values verbatim), `deleteRow`,
    `getDocIdForColumn`/`getDocIdForRow`; `createDoc` extended with
    `columns` — created in the same transaction as the doc; absent → one
    empty-title column.
- `src/server/app.ts` — kind validation accepts `'table'`;
  `POST /api/docs` validates `columns` (1..50 strings, table kinds only —
  present on another kind → 400; trimmed). 8 new routes per §15.4:
  `GET /api/docs/:id/table`, `POST /api/docs/:id/table/columns` (50-cap),
  `PATCH /api/table-columns/:id` (title required, trimmed, `''` allowed),
  `DELETE /api/table-columns/:id` (last-column → 400),
  `PATCH /api/docs/:id/table/columns/reorder` (B13 mirror: permutation or
  400, ≤500 ids), `POST /api/docs/:id/table/rows`,
  `PATCH /api/table-rows/:id` (cell keys must be columns of the row's
  table; non-string values → 400; `''` clears), `DELETE /api/table-rows/:id`.
  Visibility 404-never-403 via the parent doc (§5.3); wrong kind → 400
  'doc is not a table'; every table mutation publishes `doc.upsert` — no
  new event types, `sse.ts` untouched.
- `test/table.test.ts` — 20 new tests (58 total). Every route's happy +
  primary error paths (validation 400s, visibility 404s incl. private docs
  to non-owners, reorder permutations, 50-column cap, last-column guard,
  rowCount, cascade on doc/row/column delete, the §5.5 content-type rule on
  the JSON-body table routes) + the migration test: a raw-SQL v1 fixture db
  (note + checklist + 2 items; its CHECK demonstrably rejects 'table')
  survives `openDb` with docs/items intact, `foreign_key_check` clean,
  `kind='table'` accepted — and reopening the migrated file is a no-op
  (idempotent).

**Dry-run (§15.3 acceptance, done 2026-12-25):** the live `data/notesy.db`
was byte-copied to a scratch dir (the live file was never opened —
one-uid rule) and `openDb` ran against the copy. Pre-image: genuinely v1
(CHECK without 'table', no schema_version row; 2 docs / 4 items / 1 user).
Post-migration: schema_version=2, docs/items/users identical to the
pre-image, 0 FK violations, a `kind='table'` doc with 2 columns created and
removed cleanly. Scratch removed; live DB untouched (md5
`5033d59b5bb47d21af17b2a924856d7e`, no `-wal`/`-shm` created).

**Deployment note:** back up `data/notesy.db` before the first v0.3 server
start — the docs rebuild is the riskiest operation of the release
(§15.3/§15.9; mitigated by the transaction + the tests above). The live DB
migrates automatically (v1→v2) on that first start.

Verify: `npm run check` exit 0 — 58/58 tests (38 existing + 20 new).

## T2 — table client UI (v0.3, PLAN §15.7)

**Status: implemented 2026-12-25; gate GT2 user verdict passed 2026-12-26
("its fine" — user looked at it; CSS tweaks deferred to the user).** User go
for T2 while GT1's reviewer sign-off was still open (user instruction
"continue with T2").

Per PLAN §15.5/§15.2 — all table UI in `src/client/main.ts` (checklistView
precedent), one commit = one revert:

- `src/client/api.ts` — 8 thin table wrappers (getTable, createColumn,
  updateColumn, deleteColumn, reorderColumns, createRow, updateRowCells,
  deleteRow), same fetch pattern as the rest.
- `src/client/main.ts` — new `// --- table view (v0.3, PLAN §15) ---`
  section:
  - `tableSetupDialog(onCreate)` (§15.2): "Columns" count input (1..50,
    default 3) + prefilled "Column 1..N" title inputs; count changes sync
    the list preserving typed titles; themed `<dialog>` (Cancel/Create,
    Escape/backdrop dismiss) with the confirmDialog chrome.
  - `tableView(doc, data)`: local columns/rows model = source of truth (B8
    pattern); every mutation queueIfOffline → `markOwnMutation('doc:<id>')`
    → api, revert + toast on error; success costs no refetch (echo
    suppressed). Both layouts (table + cards) always in the DOM; `.is-cards`
    on `.table-view` switches which shows (matchMedia ≤640 px AND >3 cols,
    P-T3); ONE module-scope matchMedia listener, callback checks
    isConnected (no per-view leak).
  - Columns: click title → inline `.col-title-edit` (Enter/blur commits —
    empty allowed per P-T8, Escape cancels, no-op unchanged; in-place, so a
    following click isn't swallowed — the B12 lesson); ‹ › adjacent swap →
    bulk reorder PATCH (B13 pattern: optimistic + revert; first/last edge
    buttons disabled); ✕ → confirmDialog `Delete column "X" and its N
    value(s)?` (last-column ✕ disabled; optimistic + revert).
  - Rows: `[+ Row]` optimistic temp row (`pendingTableRows` module map —
    resync rebuilds keep it until the 201 swap; offline it queues and the
    post-flush resync is the truth); ✕ → confirmDialog "Delete this row?"
    (P-T6), optimistic + revert.
  - Cells: click → `.cell-edit` inline input (Enter/blur commits verbatim
    per P-T8, `''` clears, Escape cancels, no-op unchanged; link clicks
    navigate instead of editing); `.cell-edit` + `.col-title-edit` joined
    the B8 skip-resync set (`isEditingDocFields`). Commits update BOTH
    layouts in place (`setCellDom`) + recompute sums — no rebuild.
  - URL cells (P-T4): whole-cell http(s) match via `new URL()` → underlined
    `a.cell-link` (target=_blank, rel=noopener noreferrer); pure helpers
    `isUrlCell`/`isNumericText`/`isNumericColumn`/`columnSum`/`formatSum`.
  - Sums (P-T2 confirmed): strict-majority-numeric-of-non-empty rule;
    `<tfoot> tr.table-sums` = "Sum" label cell + one cell per column
    (qualifying → `Math.round(sum*1e6)/1e6` total with a `title` naming the
    column — the leading label cell shifts the row one position right of the
    columns, per the §15.2 wording; `data-col` attributes make the totals
    locatable regardless); card mode: `.table-sums-card` (label + value per
    qualifying column). Recomputed on every local model change.
  - Integration: `docView` table branch (table payload fetched after the
    kind probe — the parallel items call returns [] for tables and goes
    unused; keeping it preserves B8's parallel pair for notes/checklists,
    a deliberate deviation from §15.5's "items call is not made" wording —
    flag for GT1/GT2 review); `docCard` meta `N row(s)` + `badge-table`;
    toolbar `+ Table` → setup dialog; logout + outbox flush clear
    `pendingTableRows`.
- `public/styles.css` — table/card/setup-dialog/badge styles from the
  existing `:root` tokens only (no inline styles, CSP-safe); 44 px touch
  targets ≤640 px mirroring the checklist; disabled-button hover guard.
- `public/sw.js` — CACHE `notesy-shell-v5` (shell changed).

**Verified 2026-12-25:** `npm run check` 58/58; `npm run e2e` smoke 1/1.
Plus a throwaway Playwright probe (NOT committed — T3 owns the specs;
script at /tmp/opencode/t2-probe.mjs, screenshot t2-sums-table.png) driving
the real UI against the e2e scratch server — all §15.2 surface green:
setup dialog (count sync, custom titles), create → 4-col view + empty
state, row adds (temp → 201 swap), cell edits, URL cell → underlined
computed link, sums (3 of [1,2,abc], recompute after delete, persist
across reload), column reorder/rename/add/delete (confirm messages
verified), row delete (confirm), card mode at 390 px (is-cards, labels,
‹ ›, card edit, sums card), ≤3 cols stays table at 390 px, offline queue
(row + column entries in the outbox, correct method/path/body) → replay →
resync shows the truth.

## T3 — e2e table specs + docs wrap-up (v0.3, PLAN §15.7)

**Status: implemented 2026-12-26; gate GT3 pending (reviewer + user).**

- `e2e/helpers.ts` — the shared gestures (login, createTable via the setup
  dialog, addRow, setCell, confirmDelete), wired to the §15.5 DOM contract;
  the specs keep the assertions (expect auto-retries, no sleeps anywhere).
- `e2e/table.spec.ts` — the 8 scenarios of the T3 acceptance row, in order:
  (1) setup dialog mechanics (default 3 titles, count sync preserves typed
  titles, Cancel) → create with N titled columns + empty state; (2) column
  rename (Enter commits, Escape cancels), add, delete via confirm (message
  verified), last-column ✕ disabled; (3) reorder › persists across reload +
  edge buttons disabled; (4) rows + cell edits persist across reload;
  (5) URL cell → `a.cell-link` (href/target/rel + computed
  `text-decoration-line: underline` read via `evaluate` — Playwright has no
  computed-style matcher), non-http(s) scheme stays plain text; (6) sums:
  strict-majority [1,2,abc] → 3, all-text column → empty total cell, float
  noise 1+2+0.1 → "3.1", no qualifying column → no tfoot at all; (7) 390 px:
  4 cols → `.is-cards` (cards visible, scroll hidden), desktop → table,
  3 cols never card; (8) row delete: Cancel keeps, Delete removes (confirm
  message verified). Scoping note: both layouts are always in the DOM —
  selectors are scoped per layout (`th.table-col …` vs `.table-card …`) and
  real rows use `[data-row-id]` (temp rows carry `[data-temp-id]`).
- `e2e/smoke.spec.ts` — behaviour unchanged; its inline login moved to the
  helper (single source of truth).

**Two app fixes the specs found (B8-class stray-resync race, both in
`src/client/main.ts`).** Symptom: an inline edit (cell or column title)
could be killed mid-gesture — the input detached between fill and press.
Cause: the server publishes a create's `doc.upsert` *before* the 201; the
client (still on the list view) processes the echo and schedules
`resync()`; the 120 ms-debounced `render()` then fires *after* the
navigation and rebuilds the fresh view under an edit that just opened. The
`isEditingDocFields` guard ran only at event time — stale by render time.
Fixes:

1. `resync` re-checks `isEditingDocFields()` **at render time** (the actual
   fix; the blur catch-up via `scheduleResyncAfterEdit` is unchanged). This
   protects every edit type — notes/checklists included.
2. `createTableDoc` marks the created doc (`markOwnMutation`) before
   navigating — B8/D6 echo suppression for the create path (it was missing).
   The note/checklist create path still lacks the mark; with fix 1 that is
   harmless (a stray rebuild can no longer eat an edit) — noted for
   consistency, deliberately not changed (outside table scope).

**Docs wrap-up:** README — "Tables (v0.3)" feature section, `npm run e2e` /
`e2e:install` in Scripts, the pre-v0.3 migration backup note (Backup
section), `e2e/` in Layout. HANDOFF — gate verdicts recorded (GT1 signed
off, GT2 user verdict), this section.

**Verified 2026-12-26:** `npm run e2e` 9/9 (smoke + 8 table specs) — twice
consecutively, ~10 s per run; `npm run check` 58/58, fail 0. Suite note:
`reuseExistingServer` means a stale manual server on :3799 would be reused
with leftover docs — Playwright manages its own scratch server (fresh DB per
start); kill strays by port PID before a run.

## Table view polish (user requests, 2026-12-26)

**Status: implemented; `npm run check` + `npm run e2e` green.** Post-T3
polish on the table view (built on the user's own styling adjustments —
thead background, row/cell borders — which are committed with this change):

1. **Filler column** — thead gains an empty `th.table-filler` after the
   column headers (tfoot a matching `td.table-filler`): the header/footer
   background now extends across the row-delete column instead of stopping
   one cell short. `aria-hidden`, no min-width (the shared column sizing
   comes from the delete column itself).
2. **Sums without the "Sum" label column** — the leading `td.sum-label`
   ("Sum") is gone: it shifted every total one position right (the last
   column's total landed under the delete column). Each qualifying column's
   footer cell now holds a small muted `.sum-hint` ("sum") over the
   `.sum-value` total — totals stay under their own columns. Non-qualifying
   cells stay empty. e2e spec 6 updated to the new DOM (and pins the
   filler); PLAN §15.5 DOM contract updated.

**Deferred idea (user, 2026-12-26 — much later session, not planned):**
the "sum" hint could become a dropdown offering other Excel-like aggregates
per column (multiplication, division, …). The `.sum-hint`/`.sum-value`
split and the per-column footer cells are shaped for it; nothing built.

## B7 — perf diagnosis (v0.2, PLAN §14.1)

**Status: COMPLETE (2026-12-23).** Local sanity run + both NAS probe runs
recorded; verdict written below. Outstanding (for the record only, does not
change the verdict): the user's one-liner on which actions feel laggiest on
the phone.

### Local sanity run (sandbox, throwaway server + scratch DB, 2026-12-22, n=15)

```
Notesy perf probe — http://127.0.0.1:3799 (n=15)
  GET /api/health                    p50 1 ms | p95 29 ms | max 29 ms (n=15)
  GET /styles.css                    p50 0 ms | p95 1 ms | max 1 ms (n=15)
  POST /api/login                    p50 34 ms | p95 34 ms | max 34 ms (n=1)
  POST /api/docs (setup)             p50 2 ms | p95 2 ms | max 2 ms (n=1)
  GET /api/docs                      p50 0 ms | p95 1 ms | max 1 ms (n=15)
  GET /api/docs/:id/items            p50 0 ms | p95 1 ms | max 1 ms (n=15)
  POST item (create)                 p50 1 ms | p95 1 ms | max 1 ms (n=5)
  PATCH item (toggle)                p50 1 ms | p95 1 ms | max 1 ms (n=5)
  DELETE item                        p50 1 ms | p95 1 ms | max 1 ms (n=5)
  SSE echo (mutate -> item.upsert)   p50 7 ms | p95 11 ms | max 11 ms (n=6)
```

Probe exited 0. Matches the PLAN §14.8 baseline (reads ~1 ms, SSE echo p50
~9 ms → 7 ms here). The login 34 ms is the one-time scrypt cost, not a
per-action cost. The probe creates one throwaway checklist doc and deletes
it; the scratch server/DB were deleted afterwards.

### NAS runs (user-provided 2026-12-23)

Baseline run on the NAS itself against `http://127.0.0.1:3717`; tailscale
path from another machine on the tailnet (not the phone — phone-side RTTs
may differ).

**NAS baseline (server at idle):**

```
Notesy perf probe — http://127.0.0.1:3717 (n=15)
  GET /api/health                    p50 2 ms | p95 60 ms | max 60 ms (n=15)
  GET /styles.css                    p50 1 ms | p95 2 ms | max 2 ms (n=15)
  POST /api/login                    p50 68 ms | p95 68 ms | max 68 ms (n=1)
  POST /api/docs (setup)             p50 7 ms | p95 7 ms | max 7 ms (n=1)
  GET /api/docs                      p50 2 ms | p95 3 ms | max 3 ms (n=15)
  GET /api/docs/:id/items            p50 2 ms | p95 2 ms | max 2 ms (n=15)
  POST item (create)                 p50 4 ms | p95 4 ms | max 4 ms (n=5)
  PATCH item (toggle)                p50 4 ms | p95 4 ms | max 4 ms (n=5)
  DELETE item                        p50 3 ms | p95 4 ms | max 4 ms (n=5)
  SSE echo (mutate -> item.upsert)   p50 10 ms | p95 19 ms | max 19 ms (n=6)
```

**Tailscale-serve path (`https://debianas.tailc2b902.ts.net:7443`):**

```
Notesy perf probe — https://debianas.tailc2b902.ts.net:7443 (n=15)
  GET /api/health                    p50 7 ms | p95 152 ms | max 152 ms (n=15)
  GET /styles.css                    p50 5 ms | p95 13 ms | max 13 ms (n=15)
  POST /api/login                    p50 76 ms | p95 76 ms | max 76 ms (n=1)
  POST /api/docs (setup)             p50 11 ms | p95 11 ms | max 11 ms (n=1)
  GET /api/docs                      p50 6 ms | p95 95 ms | max 95 ms (n=15)
  GET /api/docs/:id/items            p50 5 ms | p95 13 ms | max 13 ms (n=15)
  POST item (create)                 p50 8 ms | p95 9 ms | max 9 ms (n=5)
  PATCH item (toggle)                p50 8 ms | p95 8 ms | max 8 ms (n=5)
  DELETE item                        p50 6 ms | p95 7 ms | max 7 ms (n=5)
  SSE echo (mutate -> item.upsert)   p50 9 ms | p95 24 ms | max 24 ms (n=6)
```

**Phone-feel line: PENDING** — asked the user which actions feel laggiest;
not yet provided.

### Verdict — client-bound (not server-bound); B8 is the fix; D1 confirmed

Decision rule (PLAN §14.1): server-bound only if item writes or reads exceed
**100 ms p95 on the NAS baseline at idle**. Measured: reads p95 ≤ 3 ms, item
writes p95 ≤ 4 ms, SSE echo p95 19 ms — over an order of magnitude below the
threshold.

- **Server:** fast at idle on the NAS (reads 2 ms, writes 3–4 ms p50). The
  lone 60 ms health sample (p50 2 ms) is a one-off hiccup (GC/WAL/container),
  not a trend.
- **Network:** per-action cost over tailscale is single-digit ms at the
  median (writes p50 6–8 ms, SSE echo p50 9 ms — essentially the same as on
  the NAS), so the wire is not the dominant cost either. There are occasional
  tail spikes (health p95 152 ms, docs list p95 95 ms) — the tailscale-serve
  path stalls sometimes, but not per action; worth watching, not the lever.
- **Client:** matches the PLAN §14.1 analysis — the lag is the interaction
  pattern: every mutation costs 2+ round-trips (mutation + self-echo →
  full-view refetch → `replaceChildren` rebuild), typing refetches into the
  field being edited, and checklist toggles rebuild the whole view. These are
  exactly what B8 fixes (self-echo suppression, in-place updates, parallel
  fetches, skip-refetch-while-editing).

**D1 (no Rust/redb rewrite) confirmed by these numbers** — a backend swap
would replace the cheap part; the expensive part (client interaction design)
stays. **B9 is cancelled** per §14.1 (only runs if the verdict is
server-bound).

Next: B8 — user gave the go 2026-12-23 (see below).

## B8 — client responsiveness (v0.2, PLAN §14.1)

**Status: implemented 2026-12-23; gate G4 PASSED 2026-12-23** — user on the
phone: "yes, its much better".
All changes in `src/client/main.ts` (PLAN allowed `api.ts` "if a helper is
cleaner" — none was needed).

What changed, per PLAN §14.1 B8:

- **Self-echo suppression** — `ECHO_SUPPRESS_MS = 5000`; module-level
  `ownMutations` map (`item:<id>` / `doc:<id>` → sent-at ms). Marked at every
  online mutation send site (item toggle/delete, item add on the 201 response,
  clear-done deletes, doc autosave, private toggle, doc delete); the SSE
  `onEvent` handler consumes and skips the resync on a match; stale entries
  are pruned on each mark. Events from other devices still resync. The D6
  trade-off (stale-until-next-event if the server diverged) is documented in
  the code.
- **In-place item updates, no refetch** — toggle flips the row's `done` class
  and updates the progress chrome in place (`updateChrome`: progress text,
  `<progress>` value/max, clear-done button text/appear/disappear; structural
  cases fall back to `renderItems`, which is local-only). Delete removes the
  row node + updates counts in place. Add swaps the temp row for the 201's
  real row in place via `data-temp-id` (the API already returns the `Item`).
  `resync()` remains only for other-device events, outbox flushes, SSE
  reconnects, and clear-done failure paths (server divergence → refetch is
  the truth).
- **Parallel view fetches** — `docView` fetches doc + items with
  `Promise.all`: one round-trip before the view renders (for notes the items
  call returns `[]` — one wasted request, zero added latency).
- **Don't refetch into the field you're editing** — `onEvent` skips the resync
  while `.title-input` or `.note-editor` is focused; blur triggers a catch-up
  resync (`scheduleResyncAfterEdit`) unless focus moved to another element
  inside the view (a rebuild between mousedown and mouseup would swallow the
  click). `doc.delete` events still navigate regardless of focus.

Verify: `npm run check` exit 0 (33/33 tests). Manual acceptance (user — phone
or devtools throttling; no browser automation per P9): toggling an item costs
exactly one network request (the PATCH) and zero full-view rebuilds; deleting
likewise; typing in a note produces no view rebuild between saves; a second
browser tab still updates live.

## Logo adoption (user-directed, 2026-12-23)

The user's Inkscape edit of `scripts/logo.svg` (larger outlined face circle
r≈14.94, deeper smile) is now the single logo: committed alongside
`scripts/logo_old.svg` (byte-identical backup of the previous logo), inlined
into `public/index.html` (topbar mark — previously the no-outline variant;
the two were unified), and rasterised into the PWA icons on a dark #0d1017
background (user decision; earlier icons were transparent). `gen-icons.mjs`
now strips Inkscape editor metadata (sodipodi/inkscape namespaces — rsvg
rejects the undeclared prefixes) and paints the background rect. SW cache
bumped to `notesy-shell-v2` (shell + icons changed). Icons verified: corners
opaque #0d1017, face #7c9cff, byte-identical across two runs. B11 (responsive
logo sizing) still pending its gate — the svg `width`/`height` attrs are
untouched.

## B10 — clear-done confirmation (v0.2, PLAN §14.2, revised by user)

**Status: implemented 2026-12-23 (two commits); gate G5 PASSED 2026-12-23** —
user: "all good" + go for B11; D3 confirmed the same day (native pointer
events, no dragula).
G4 passing accepted issue 1, which unblocked issue 2 per the §14 gate model.
PLAN §14.2 said to delete the clear-done `confirm()` entirely — the user then
revised (2026-12-23): they *do* want confirmation, "but no alert" — a minimal
yes/no dialog that feels in-app. Shipped: `confirmDialog()` in
`src/client/main.ts` — a themed `<dialog>` modal (`showModal()`: focus trap +
top layer; Escape / backdrop click / cancel → false; confirm → true; subtle
entry animation gated on `prefers-reduced-motion`; styles in
`public/styles.css`, no inline styles per the user rule; 44 px buttons).
`clearDone()` asks through it ("Clear N done item(s)?" — Clear/Keep); the
offline queue path, toasts, `Promise.allSettled` + error toast, and B8's
in-place rebuild are unchanged, plus a stale-view guard: unlike the blocking
native confirm(), the in-app dialog lets events arrive while open — if the
view was rebuilt meanwhile, clear-done refetches instead of touching detached
nodes. PLAN §6 had no confirmation mention (grepped). The *document* delete
`confirm()` on the list view is still native (D5); the user was asked whether
to switch it to the in-app dialog too — pending their answer. Verify:
`npm run check` exit 0 + manual click.
**Revision 2 (2026-12-23):** the user asked for the same dialog on doc
delete — the list-view `✕` now confirms through `confirmDialog()` ("Delete
this document?" — Delete/Cancel) instead of the native `confirm()`. D5 is
therefore fully retired: no native confirm/alert left in the client (grepped).
showModal() modality prevents stacked dialogs. Verify: `npm run check` +
manual click on a doc card.

## B11 — responsive logo sizing (v0.2, PLAN §14.3)

**Status: implemented 2026-12-23; gate G6 pending** — user confirms on the
offending Android phone; also worth the 320 px viewport + 150 % font check
(one line, no horizontal overflow, mark on the baseline).

Per PLAN §14.3: dropped the fixed `width="23" height="22"` attrs from the
inline logo SVG (`public/index.html`; viewBox kept); `.logo-mark` in
`public/styles.css` is now sized in em (`height: 1.05em; width: auto;`,
`vertical-align: -0.12em`) instead of `transform: scale(1.4)` + `-3.5px`,
so the mark tracks the word at any font scale. Defensive header rules:
`.logo { white-space: nowrap; }` and `.topbar { flex-wrap: wrap; row-gap:
4px; }` — worst case wraps *between* topbar groups instead of shattering
the word. SW cache bumped to `notesy-shell-v3` (shell changed). Verify:
`npm run check` exit 0 (33/33 tests, 2026-12-23). No browser automation per
P9 — visual confirmation is the user's at G6. Note for G6: with the layout
box now the full viewBox, the pen sits slightly higher relative to the
baseline and the visual gap to "tesy" is a touch wider than under the old
scale(1.4) rendering; the knobs are `vertical-align` and `margin-right` on
`.logo-mark` if the user wants them tuned. **Follow-up (2026-12-23):** the
 user tested on a *good* phone and tuned the mark themselves (commit
 `8780b7c` — margins dropped, `vertical-align: -0.25em`). G6 deferred by the
 user until the offending phone is at hand.

## B12 — item text editing (v0.2, PLAN §14.4)

**Status: implemented 2026-12-23; gate PASSED 2026-12-23** — user ran the
edit-text flow and confirmed it works ("B12 works"), then gave the go for B13.

Client (`src/client/main.ts` + `public/styles.css`), per PLAN §14.4 / D4:
tapping `.item-text` swaps the span for an `<input class="item-edit">` in
place (autofocus; same flex box → no layout shift; borderless until focused,
≥ 44 px; `cursor: text` affordance on the span). Enter or blur commits when
the trimmed text is non-empty and changed: optimistic span + local-model
update, then `PATCH /api/items/:id` via the standard `queueIfOffline` path
with `markOwnMutation` echo suppression (success costs no refetch); error
reverts + toast. Escape cancels; empty-after-trim cancels silently (never
sent — the server 400s on empty). `.item-edit` joined B8's skip-resync set
(`isEditingDocFields`) so a remote echo can't eat an open edit. Known limit
(documented in code): a resync from a non-event path (outbox flush / SSE
reconnect) still rebuilds the view and drops an open edit — rare, same
trade-off class as B8's.

**Server hardening (flagged deviation):** PLAN §14.4 stated the server
already rejected empty text with 400 — in fact only POST did;
`PATCH /api/items/:id` accepted `''`/whitespace. Hardened the PATCH route to
trim text (consistent with create) and reject empty-after-trim with 400, per
the B6 "documented but not enforced" precedent. Pinned by a new
`test/api.test.ts` test ("item text edits via PATCH are trimmed;
empty-after-trim is rejected (B12)"). Client behaviour per PLAN is unchanged
(it never sends empty); if the user objects to the server change it is a
small revert.

Verify: `npm run check` exit 0 — 34/34 tests (33 + 1 new). Manual protocol
(user, phone or devtools): edit works online; offline queues (optimistic
text stays until replay + resync); error reverts + toast; the checkbox still
toggles; an edit commit causes no full-view rebuild; a second tab still
updates live.

## B13 — reorder API (v0.2, PLAN §14.5)

**Status: implemented 2026-12-23; gate passed — user gave the B13→B14 go
2026-12-23 (D2 shape signed off).** Server-only; the drag UI is B14.

Per PLAN §14.5 / decision D2 (one atomic bulk endpoint; per-item position
PATCHes were rejected — N round-trips on a slow link, no atomicity, racy
positions):

- `src/shared/types.ts` — `ReorderItemsBody { ids: string[] }` and the SSE
  event variant `{ type: 'items.reorder'; docId: string }` (types-only rule
  unchanged).
- `src/server/db.ts` — `reorderItems(db, docId, ids)`: checks `ids` is an
  exact permutation of the doc's current item ids (length, set membership, no
  duplicates), then assigns `position = index` to each inside one
  `BEGIN`/`COMMIT` transaction (`raw.exec`), bumping `updated_at` like every
  other item write. Returns `false` — writing nothing — on a non-permutation,
  so a reorder is all-or-nothing (no partial writes).
- `src/server/app.ts` — `PATCH /api/docs/:id/items/reorder`: session gate +
  `canAccessDoc` (404, never 403); body validation (`ids` a non-empty array of
  strings, ≤ 500 → else 400); publishes `items.reorder` and returns 204 on
  success. Sits in the items block; no route conflict (distinct path shape
  from `/api/docs/:id` and `/api/items/:id`).
- `test/api.test.ts` — 4 new tests on a self-contained fixture (own in-memory
  db + app with a recording hub + two users): permutation success (positions
  0..n-1 + the `items.reorder` event), non-permutation set (missing / foreign
  / duplicate id → 400, order unchanged), empty array → 400, and another user
  reordering a private doc → 404 (§5.3).

Verify: `npm run check` exit 0 — 38/38 tests (34 + 4 new). D2 shipped as
specified; reviewer/user sign-off on the API shape is the remaining B13 gate
(per §14.6 it is "free" — no phone test needed before B14). B14 note: the
`items.reorder` event flows through the existing `onEvent` docId filter →
resync automatically, so `sse.ts` needs no change; the client will call this
endpoint from the drag UI.

## B14 — reorder drag UI (v0.2, PLAN §14.5)

**Status: implemented 2026-12-23; gate G7 pending (user phone test).**

Per PLAN §14.5 / D3 (native Pointer Events, no dragula, no new deps):

- New `src/client/dnd.ts` (~190 lines, zero deps): delegated pointerdown on
  `[data-drag-handle]` from the checklist zone; touch/pen hold 300 ms (move
  > 10 px before the hold elapses = cancel — scrolling, not holding) → lift
  (`.item-lifted` + `navigator.vibrate(30)` when available); **mouse lifts
  immediately on press** (follow-up fix 2026-12-23: the hold+10 px tolerance
  cancelled every natural press-and-drag on desktop — "doesnt seem to work
  with the mouse"; desktop convention is press-drag, no hold);
  `setPointerCapture` on the handle so the drag survives the finger leaving
  the row; pointermove reorders live by comparing the pointer Y against
  sibling midpoints (DOM `insertBefore`); pointerup commits only when the id
  order actually changed (released hold or a row ending back at its start =
  no-op, no PATCH/event); pointercancel restores the pre-drag DOM from a
  snapshot. A view rebuild mid-drag (remote resync) aborts silently via
  isConnected guards — no commit.
- `itemRow`: ≡ handle button (44 px, `data-drag-handle`, title/aria-label
  "Drag to reorder") left of the ✕. `checklistView`: `commitReorder(ids)`
  reorders the local model to match the DOM, then sends the ONE bulk
  `PATCH /api/docs/:id/items/reorder` via `queueIfOffline` (a single outbox
  entry offline; a replay 400 — list changed meanwhile — is dropped by the
  outbox with a report, and the post-flush resync is the server truth).
  Failure → pre-drag order restored + toast (per PLAN). Echo suppression
  marks `doc:<docId>` (items.reorder carries no itemId → onEvent keys it as
  a doc event; same trade-off class as D6).
- `styles.css`: `.btn-drag` (44 px, `touch-action: none`, grab cursor, accent
  hover — not the ✕ danger red) + `.item-lifted` (panel-2 bg, accent outline,
  shadow). No inline styles.
- `sw.js`: CACHE → `notesy-shell-v4`; SHELL += `/assets/dnd.js` (verified in
  the build output).

Verify: `npm run check` exit 0 — 38/38 tests; UI stays manual per §9/P9 (no
new automated tests). G7 manual protocol (user, phone): hold-lift-drag-drop
reorders; order persists across reload; a failed reorder reverts + toasts;
the list still scrolls normally when not dragging; checkbox/delete/edit taps
unaffected. Known gaps (documented in dnd.ts): no edge auto-scroll, no
cross-doc drag, no keyboard reordering (a11y follow-up candidate); a second
finger during a drag is ignored.

## v0.4 A1 — Burger menu + logout move (PLAN §16.6)

**Status: implemented 2026-12-26; gate GA1 pending (reviewer).** First v0.4
batch, client-only. The standalone topbar "Log out" button is replaced by a
burger menu:

- `src/client/main.ts` — `renderUserArea` now shows `[profile icon +
  username] [burger]`; the burger (`.btn-burger`, 44 px, aria-haspopup/
  expanded, inline-SVG three-lines icon per P-A9) opens a `.burger-menu`
  (`role="menu"`) built fresh on every click inside `.user-area`
  (`position: relative`), holding the single "Log out" item
  (`.menu-item[data-action="logout"]`; A3 prepends "Sharing"). Closes on item
  click / Escape / outside click (document listeners added on open, removed
  on close); first item focused on open, focus returns to the burger on
  close. The logout flow moved **verbatim** (api.logout → clear
  currentUser/stream/pending maps → SW cache-clear message → connState →
  `#/` → render; error path keeps `reportError('Log out', err)`).
- `public/styles.css` — `.btn-burger` / `.burger-menu` / `.menu-item` from
  the existing `:root` tokens only; menu absolute `top: calc(100% + 8px);
  right: 0`, min-width 180 px, panel-2 + border + radius + shadow, z-index 40
  (dialogs use showModal → top layer). No animation (§16.6).
- `public/sw.js` — CACHE `notesy-shell-v6` (shell changed).

Verify: `npm run check` green; `npm run e2e` green (smoke + table specs don't
touch the topbar — verified); manual phone-width protocol per the A1 prompt.

**Revision (user, 2026-12-26 — after the first go):** the first version was
"very lacking". Reworked per the user's direction, superseding §16.6's
"built fresh on every click / no animation" wording:

- The menu **stays in the DOM** (created by `renderUserArea`); opening/closing
  toggles `.is-open` on `.user-area` — no node creation/removal.
- The burger **morphs into an X** when open (three SVG lines; the outer two
  translate to the centre and cross, the middle fades — `transform-box:
  fill-box` + per-line transforms in CSS). Clicking the burger again (now the
  X) closes it; Escape / outside click still close.
- The menu **slides in/out while fading** (150 ms ease-in-out CSS transitions
  on opacity/transform; parked 8px up when closed). The closed state is
  `visibility: hidden` (items leave the tab order); the visibility flip is
  instant on open and delayed past the fade-out on close — a visibility
  *transition* would report hidden at progress 0 and swallow the open focus.
  Motion is gated on `prefers-reduced-motion: no-preference`, the codebase's
  dialog convention. Open focus lands on the first item via one rAF + a
  forced style flush (same tick-0 style staleness makes a bare `focus()` a
  silent no-op).
- Logout flow still runs verbatim (`runLogout`); document listeners are added
  on open and removed on close, as before.

## v0.4 A2 — Access model: ACL + migration + API (PLAN §16.2–§16.5, §16.8)

**Status: implemented 2026-12-26; gate GA2 pending (reviewer — security-critical).**
User go: "proceed to A2" (2026-12-26).

Per PLAN §16.8 row A2 — the `private` column is replaced by the `doc_access`
ACL ("private" = zero grants; RW is one notion; management is owner-only):

- `src/shared/types.ts` (§16.5 exact) — `Doc.private` → `Doc.accessUserIds:
  string[]`; `DocSummary.private` → `DocSummary.accessCount: number`;
  `CreateDocBody`/`UpdateDocBody` drop `private`; new `SetAccessBody`.
- `src/server/db.ts` (§16.4) — `doc_access(doc_id, user_id, created_at)` +
  `idx_doc_access_user` in `SCHEMA_SQL` (docs baseline stays v1 shape; fresh
  DBs run the chain). **`migrateV2ToV3`**: backfill while `private` still
  exists (shared docs → grant for every non-owner user, P-A1), then the docs
  rebuild without `private` (FKs-OFF-around-transaction, same pattern as
  V1ToV2; transactional DDL → SQLITE_READONLY-safe, §15.3); `openDb` runs
  V1ToV2 then V2ToV3 — fresh DBs land on v3. `getDoc` now carries
  `accessUserIds` (grantees, owner excluded, sorted by username);
  `LIST_DOCS_SQL` is ACL-aware (`owner OR EXISTS grant`) + `access_count`;
  `createDoc`/`DocPatch`/`updateDoc` drop `private`; new `setDocAccess`
  (transactional delete-then-insert; does NOT bump `docs.updated_at`, P-A5);
  `deleteUser` unchanged — the FK cascades grants (§16.2.6, pinned by test).
- `src/server/auth.ts` — `canAccessDoc`: owner OR grantee (§16.2.2).
- `src/server/app.ts` (§16.3) — **GET /api/users** (session-gated;
  `{id, username}` only, ordered); **PUT /api/docs/:id/access** (404
  inaccessible — never 403; 403 non-owner `only the owner can change access`;
  validation: array of strings ≤ `MAX_ACCESS_USERS` (50), duplicates deduped,
  unknown id → 400, owner in list → 400 `the owner always has access`;
  publishes `doc.upsert`; no `updated_at` bump); POST /api/docs + PATCH
  /api/docs/:id drop `private` (a stale queued body carrying it hits the 400
  "nothing to update" path → outbox drops it with a notice, §16.10).
- `src/client/main.ts` — `privateToggle` + its docView usage **deleted**;
  `docCard` 🔒 iff `accessCount === 0` (title "Private — only you", P-A8).
  The dead `.private-toggle` CSS rules were left in place (styles.css is not
  in the A2 file list — cleanup candidate for A5).
- `public/sw.js` — CACHE `notesy-shell-v7`.

**Tests (§16.7):** new `test/migration.test.ts` (2) — hand-built v2 fixture:
version 3, `private` column gone, docs/items/table content intact, backfill
exact (private → 0 grants; shared → every non-owner), idempotent reopen,
fresh `:memory:` lands on v3 with `doc_access` + a create→grant→access cycle.
`test/auth.test.ts` — the private-doc section rewritten: private-on-creation
404s (read/write/delete/items), grant flow (PUT → RW → revoke → 404; P-A5
updatedAt check), endpoint validation (404-vs-403 order, grantee 403, unknown
id, owner-in-list, non-array, >50, dedupe), grantees MAY delete (P-A2) +
grants cascade with the doc, GET /api/users (401 / shape / ordering / no
password material), list ACL + accessCount, `store.deleteUser` cascade.
`test/api.test.ts` + `test/table.test.ts` — `private` option dropped from the
create helpers; inaccessibility tests create ungranted (the new default); the
v1 migration test now asserts the chain lands on v3. `test/sse.test.ts` —
"shared by default" rework: ungranted events stay owner-only; an explicit
grant opens bob's stream; revocation closes it again (grant-flow filtering
pinned).

**Dry-run (§15.3 acceptance, done 2026-12-26):** the live `data/notesy.db`
trio was byte-copied to `/tmp/opencode/a2-dryrun/` (the live file was never
opened — one-uid rule). Pre-image: genuinely v2 (schema_version=2, 1 user,
3 docs — 1 private + 2 shared, 4 items, 0 FK violations). Post-migration:
schema_version=3, `private` column gone, docs/items/users identical to the
pre-image, per-doc backfill asserted (the live DB has a single user — its
owner — so both shared docs correctly end with zero grants; the two-user
backfill case is pinned by the migration.test.ts fixture), 0 FK violations,
idempotent reopen (no duplicate grants). Scratch removed; live DB untouched
(md5 `cb58564aece99edfa7fa2faaaad585b3` before and after, no `-wal`/`-shm`
created by the run).

**Manual curl flow (§16.8 acceptance, 2026-12-26, scratch server on :3801 +
throwaway secret):** create → `accessUserIds: []` → grant bob → bob GET 200 +
PATCH 200 (edit landed) + bob PUT access → 403 `only the owner can change
access` → revoke → bob GET 404. All as specified.

Verify: `npm run check` exit 0 — **63/63** tests (58 existing, 3 rewritten
net-new in auth, 2 new migration); `npm run e2e` exit 0 — 9/9.

**Deployment note:** back up `data/notesy.db` before the first v0.4 server
start — the v2→v3 rebuild drops the `private` column, so **old code cannot
run on a migrated DB**; a code rollback requires restoring that backup
(§16.10). The live DB migrates automatically (v2→v3) on that first start;
the dry-run above is the evidence it is safe.

## v0.4 A3 — Sharing dialog (client) (PLAN §16.6, §16.8)

**Status: implemented 2026-12-27; gate GA3 passed 2026-12-27 (user: "ok,
looks fine" — the phone round-trip detail folds into the A5 device
acceptance).** User go: "can you go on with A3" (2026-12-27). Client-only
batch on A1's menu machinery + A2's access API:

- `src/client/main.ts` —
  - `currentDoc: Doc | null` module state: reset at the top of every
    `render()` and in its catch, set in `docView` after a successful fetch,
    cleared in `runLogout` (§16.6 current-doc state).
  - `syncSharingMenuItem()` — the burger menu's **Sharing** item
    (`.menu-item[data-action="sharing"]`) exists only while an owned doc is
    open (P-A4: grantees never see it; server 403 is the backstop). The menu
    is persistent DOM (A1 revision), so the item is synced in/out on every
    `currentDoc` change and **prepended** (goes first, §16.6).
  - `openAccessDialog()` — themed `<dialog>` + `showModal()` copied from
    `confirmDialog` (Escape/backdrop cancel, focus trap, Save focused on
    open). Title "Sharing" + muted doc-title line + helper text; checklist
    from `GET /api/users` excluding the owner, one `.access-row` checkbox per
    user pre-checked from `doc.accessUserIds`, scrollable (`max-height: 50vh`
    via CSS). **P-A7:** a failed users fetch → `reportError` only, the dialog
    never opens (an empty-but-working checklist would mass-revoke). Save:
    unchanged set → silent close; offline → `queueIfOffline('PUT', …)` +
    toast "Access queued — syncs when online"; online →
    `markOwnMutation('doc:<id>')` (echo suppressed — no view rebuild under
    the dialog) → `api.setDocAccess` → `currentDoc` updated from the
    response, toast "Access saved", close. Server error → the message lands
    in `.access-error` (`role="alert"`) and **the dialog stays open**
    (login-form precedent — retry without redoing the checklist; a stale-doc
    404 self-heals on the next resync, §16.10). DOM contract per §16.6.
- `src/client/api.ts` — `listUsers()` + `setDocAccess(docId, userIds)`
  (PUT `/api/docs/:id/access`), same thin-wrapper pattern.
- `src/client/outbox.ts` + `queueIfOffline` — method union widened with
  `'PUT'` (P-A6); `flushOutbox` is method-generic, existing entries
  unaffected.
- `public/styles.css` — `.access-dialog`/`.access-card`/`.access-list`/
  `.access-row`/`.access-check`/`.access-error`/`.access-actions` from the
  existing `:root` tokens (same chrome + `confirm-in` animation as the
  confirm dialog); 44 px rows/buttons; no inline styles.
- `public/sw.js` — CACHE `notesy-shell-v8` (shell changed).

Verify: `npm run check` exit 0 — 63/63 tests (no test changes: A3 is
client-only, UI stays manual per §9/P9); `npm run e2e` exit 0 — 9/9 (access
e2e lands in A5 per §16.7). Manual GA3 protocol (user, phone): owner doc →
burger → Sharing → checklist pre-checked → Save → toast; unchanged set
closes silently; non-owners/list view show no Sharing item; Escape/backdrop
cancel writes nothing; 390 px usable; two-browser save/revoke round-trip.

## v0.4 A4 — Pinned documents (full stack) (PLAN §16.12, §16.8)

**Status: implemented 2026-12-27; gate GA4 passed 2026-12-27 (user: "ok,
looks good, lets go with A5").** User go for A4:
"ok, looks fine, can we go do A4" (2026-12-27). Per-user pins (P-A10), viewer-local, no SSE:

- `src/shared/types.ts` — `DocSummary.pinned: boolean` (per viewer). `Doc`
  unchanged (pin state rides on the list + `GET /api/pins`).
- `src/server/db.ts` — `user_pins(user_id, doc_id, created_at)` in
  `SCHEMA_SQL` (`IF NOT EXISTS`, doc_id index; PK prefix covers delete-user).
  **Additive — no migration, no version bump, v3 stays v3** (same precedent
  as the v0.3 tables); existing DBs pick the table up on the next `openDb`.
  `pinDoc` (INSERT OR IGNORE), `unpinDoc` (changed-rows), `listPinnedDocIds`;
  `listDocs`: `LEFT JOIN user_pins` for the `pinned` flag +
  `ORDER BY (pinned ? 0 : 1), updated_at DESC` — pinned group first,
  `updated_at DESC` within both groups (P-A11).
- `src/server/app.ts` — **GET /api/pins** (`string[]`); **POST/DELETE
  /api/docs/:id/pin** (204 both ways; idempotent; inaccessible/missing → 404
  per §5.3 — the route gate is `canAccessDoc`, so grantees can pin too:
  pinning is personal organization, not a permission act). No `hub.publish`.
- `src/client/main.ts` — `currentDocPinned` state (reset with `currentDoc`
  in `render()` + catch + logout; set in `docView` from `api.listPins()`
  added to the existing `Promise.all` — no extra round-trip). The Sharing
  sync became `syncDocMenuItems()`: **Pin/Unpin** item
  (`.menu-item[data-action="pin"]`, label from `currentDocPinned`) for ANY
  accessible doc, between Sharing and Log out. Click →
  `queueIfOffline('POST'|'DELETE', …/pin)` offline → toast "Pin/Unpin queued
  — syncs when online"; online → flip state on success, **no toast** (the
  next-open label is the feedback, §16.12), error → `reportError`, state
  unchanged. `docCard`: 📌 `badge-pin` (title "Pinned") when `doc.pinned`,
  alongside 🔒 (a doc can be both, P-A11).
- `src/client/api.ts` — `listPins()`, `pinDoc(docId)`, `unpinDoc(docId)`.
- `public/styles.css` — `.badge-pin` (same borderless-glyph treatment as
  `.badge-private`).
- `public/sw.js` — CACHE `notesy-shell-v9` (shell changed).

**Tests:** new `test/pin.test.ts` (6) — pin floats a doc ahead of a more
recently updated one + within-group `updated_at DESC` (deterministic via
direct `updated_at` writes — creation-time ties would be flaky); per-user
isolation (alice's pin invisible to bob's list + flags + `/api/pins`);
double-pin idempotent; unpin-when-unpinned 204; inaccessible → 404 both
directions; no session → 401; grantee can pin a shared doc; doc-delete and
`deleteUser` cascades. Mechanical ripple: none — no test asserted the exact
`DocSummary` shape.

Verify: `npm run check` exit 0 — **69/69** tests (63 + 6 pin); `npm run e2e`
exit 0 — 9/9 (pin e2e `e2e/pin.spec.ts` lands in A5 per §16.12).

## v0.4 A5 — e2e + docs wrap-up (PLAN §16.7, §16.8)

**Status: implemented 2026-12-27; gate GA5 pending (reviewer + user device
acceptance).** The v0.4 client batches A1–A4 are done; this closes the loop
with two-user e2e coverage and the README rewrite:

- `scripts/e2e-server.mjs` — seeds a SECOND account `e2e2` /
  `e2e2-password` (USERS array; the two-user specs need it).
- `e2e/fixtures.ts` — the forced-online init script is a shared const
  (`forceOnlineScript`) so `page` and `page2` can't drift; new **`page2`
  fixture**: a second browser context (own cookies → second signed-in user)
  with the same script, closed after use.
- `e2e/helpers.ts` — `login(page, {username, password})` parameterized
  (default `e2e` — existing callers unchanged); `openSharing(page)` (burger
  → Sharing item); `saveAccess(page, username, grant)` (check/uncheck the
  user's row in the open dialog → Save → wait the "Access saved" toast —
  `.last()`, because a previous Save's toast may still be on screen).
- **NEW `e2e/access.spec.ts`** (5 tests, §16.7 list): private-on-creation
  (🔒 badge + invisible to e2e2 + direct `#/doc/<id>` → error view,
  404-never-403); grant → grantee sees the doc, adds a checklist item,
  persists across reload; revoke → grantee loses the doc (list + direct URL);
  grantee's burger has NO Sharing item (P-A4) but keeps Log out; Log out
  lives in the burger (A1).
- **NEW `e2e/pin.spec.ts`** (2 tests, §16.12 cases): pin floats a doc ahead
  of a newer one + 📌 badge + reload persistence + unpin restores the order
  (menu label flips Pin → Unpin); per-user isolation (P-A10) — a doc shared
  with e2e2 keeps e2e2's list order AND badge-free state while e2e pins it.
  Spec docs are name-filtered (`PinA|PinB`, `IsoA|IsoC`) because the scratch
  server is shared across specs in a run.
- **Test-only hardening of the table gesture helpers** (pre-existing race,
  not an A5 regression — proven by failing smoke+table runs WITHOUT the new
  specs): `addRow` retries a SWALLOWED click, detected via the NETWORK
  (`waitForResponse` POST `…/table/rows`) — a landed click always fires the
  POST even when rendering stalls, so no double-create; non-OK responses
  throw immediately; 15 s count wait. `setCell` retries a swallowed cell tap
  (the editor opens locally; the app's single-editor guard makes the retry a
  no-op if it races). Earlier DOM-based detection (temp-row visibility) was
  abandoned: under host memory pressure a landed click's temp row can be
  missed → retry → duplicate rows.
- `playwright.config.ts` — header comment only (policy now tables + access +
  pin).
- `README.md` — status line → v0.4; new **Sharing (v0.4)** section (private
  on creation, grant/revoke via burger → Sharing, owner-only, household
  RW trust, offline queuing, pre-v0.4 docs stay shared after migration);
  new **Pinned documents (v0.4)** section; **back-up-before-upgrade** notes
  for v0.3 (kept) and v0.4 (`doc_acl`/`user_pins` added, old `private`
  column dropped — old code can't run on a migrated DB); Scripts + Layout
  rows updated.
- `PLAN.md` — untouched: §16.11 decisions all confirmed already; P-A11
  (badge + within-group order) shipped provisionally without objection.

**Verification:** `npm run check` exit 0 — 69/69; `npm run e2e` exit 0 —
**16/16** (multiple green runs at ~25 s). CAVEAT: the sandbox host ran under
memory pressure (~28.3/31.9 GB used by processes outside this sandbox) during
A5 verification; under that pressure the table specs intermittently exceeded
their 30 s test timeouts (gestures stretched, runs 1.0–1.8 min) — the same
known §15.9 "e2e flakiness (timing)" class, environmental, and it also hit
runs WITHOUT the A5 specs. Green on a calm host; if a future run fails only
table specs with timeout-shaped errors, check host load before suspecting
the code.

## Read first

1. `PLAN.md` — architecture, API contract, batch plan, decision status (§13).
2. This file — status, conventions, environment quirks.
3. `prompts/` — ready-to-paste handoff prompts per batch (e.g.
   `prompts/b2-coder.md` for the next coder session).

## Run it

```sh
npm install
npm run check     # gate: typecheck + build + tests — must exit 0
npm run dev       # dev loop (tsc watch + server watch) → http://localhost:3717
```

## What exists (B1 – B6)

- `src/server/db.ts` — schema + all queries (users, docs with `owner_id` +
  `private`, items, meta; visibility-aware `listDocs` with `ownerName`). Only
  module importing `node:sqlite`.
- `src/server/auth.ts` — scrypt hashing (N=16384/r=8/p=1), HMAC session
  cookie sign/verify (`userId.exp.sig`, 7 d, sliding refresh < 24 h before
  expiry), secret resolution (env → `data/secret`, 0600), progressive
  lockout factory (injectable clock), `canAccessDoc` visibility rule.
- `src/server/app.ts` — `buildApp({db, secret, secureCookies?, lockout?,
  hub?, sseHeartbeatMs?, publicDir?, clientDir?})`: public health + login,
  session gate on all other `/api/*`, docs/items CRUD with
  404-for-inaccessible visibility, owner-only privacy toggle (403
  otherwise), CSP + nosniff headers, 64 KB body cap (hono `bodyLimit` → 413)
  and `content-type: application/json` required on JSON routes (PLAN
  §5.5/§5.6, pinned by tests), `GET /api/events` SSE stream with a
  publish after every mutation.
- `src/server/events.ts` — in-process pub/sub hub; subscribers carry a
  `canSee(docId)` filter (private docs → owner only).
- `src/server/main.ts` — entry (env: NOTESY_PORT/DB/SECRET/SECURE_COOKIES),
  listen, signals.
- `src/scripts/add-user.ts` — `npm run add-user -- <name> [--reset-password]`;
  hidden password prompt (piped input works; hand-rolled byte prompt because
  readline's question() races on piped multi-line input).
- `src/client/{api,main,sse,outbox}.ts` — login screen, topbar username +
  logout, private toggle (owner only), 🔒 badge, connection indicator
  (offline state wins, shows queue count); hash router, list view with author
  badges, note editor with debounced autosave + indicator, checklist with
  optimistic adds (reconciled on refetch), progress row, clear-done, sticky
  add-row, empty states; toasts for transient messages; SSE events refetch
  the current view with focus/selection preserved (doc.delete on the open
  doc → back to list). `outbox.ts`: offline mutation queue (localStorage
  FIFO; replay drops 4xx, keeps entries on network error / 5xx). PWA wiring
  in `main.ts`: SW registration, install button, online/offline listeners.
- `public/{index.html,styles.css}` — dark theme, design tokens in `:root`,
  login/session/private-toggle styles. Plus `public/manifest.webmanifest`,
  `public/sw.js`, `public/icons/*` (B5).
- `scripts/gen-icons.mjs` — deterministic dependency-free PNG icon generator
  (run `node scripts/gen-icons.mjs` after changing the glyph; output is
  committed). `scripts/dev.mjs` — dev loop.
- `test/api.test.ts` (10) + `test/auth.test.ts` (14) + `test/sse.test.ts`
  (4) — via `app.request()` on an in-memory DB; lockout tests use an
  injectable clock, SSE tests an injected 40 ms heartbeat (no long sleeps).
- `.env.example`, README, PLAN.md, this file.

## Not built yet

Nothing — all PLAN §10 batches are complete. G3 is the final acceptance
gate (reviewer + user README walkthrough), not a build batch.

## Security checklist pass (B6, 2026-12-20)

PLAN §5 audited item-by-item against the code:

- §5.1 accounts CLI + scrypt (N=16384/r=8/p=1) ✓ · §5.2 session cookie
  (timingSafeEqual, HttpOnly/SameSite=Lax/Path/maxAge, +Secure via
  NOTESY_SECURE_COOKIES, 7 d sliding) ✓ · §5.3 404-never-403 visibility +
  owner-only private toggle + delete=access rule ✓ (pinned by tests, G1) ·
  §5.4 progressive lockout (429 from failure #4) ✓ · §5.7 textContent-only
  rendering ✓ (only `innerHTML` hit in the tree is a comment) · §5.8
  transport now documented in the README.
- §5.5 content-type requirement: **was documented but not enforced** →
  fixed in B6: `readJsonBody` rejects non-`application/json` (params like
  `charset=utf-8` allowed) → existing 400 path. Pinned by test.
- §5.6 body cap ~64 KB: **was missing** → fixed in B6: hono `bodyLimit`
  middleware on `/api/*` → 413 JSON; handles chunked bodies too (re-feeds
  the buffered stream). Pinned by test.
- Accepted caveats (documented, not fixed): known-username lockout DoS
  (tailnet-limited, §5.4); offline note-body conflicts resolve to the
  replayed write (P6 best-effort); outbox bodies sit in localStorage under
  the same same-device trust model as the session cookie (P6).

## Conventions (hard rules)

- TS strict, ESM NodeNext; relative imports carry `.js` extensions.
- **Functional style** (workspace agent convention): arrow-const functions,
  descriptive names, `map`/`filter`/declarative builders over imperative
  mutation — where it reads clearer. The scaffold code is the reference.
- `src/shared/types.ts` is **types-only**; client uses `import type`.
- Render user data with `textContent` only — never `innerHTML`.
- Runtime deps stay `hono` + `@hono/node-server` unless PLAN.md says otherwise.
- One batch per commit; keep `npm run check` green at every commit.
- No secrets in repo; `.env` gitignored.

## Environment quirks (this sandbox)

- Git: the sandbox's global git config is unreadable → run git with
  `GIT_CONFIG_GLOBAL=/dev/null` (and `-c safe.directory='*'`) if you hit
  config/ownership errors. Repo-local
  `safe.directory=*` and user.name/email are already set.
- Node 26 + npm available; `node:sqlite` works without flags.
- Harness/root-mapped files show up as `nobody:nobody` with ACL masks capping
  `agent`/`nai` to read → server 500s with `SQLITE_READONLY` on writes.
  **Recurred 2026-12-23** (user's B12 edit-text test) — refined picture: the
  user's server process runs as **`nobody`** (only that uid can read
  `data/secret` — 0600 + `mask::---` — and their run booted + authenticated,
  so it must be the owner; root is ruled out because root can't hit
  SQLITE_READONLY). Agent sessions run as `agent` (in group `nobody`).
  `nobody`-owned 644 files are read-only to agent; `agent`-owned `-wal`/`-shm`
  are read-only to `nobody` — and SQLite **recreates them 0644 on every
  connection cycle** (a clean close deletes them), so chmods on them don't
  stick across restarts. First write txn dies with SQLITE_READONLY even when
  the main DB is owner-writable. Fix applied 2026-12-23: old DB set moved
  aside (`*.pre-permfix2`; byte-copy backup at
  `/tmp/opencode/notesy-db-backup-20261223.db`, md5-verified), content
  restored as a fresh `agent`-owned `data/notesy.db` **chmod 664** (group
  `nobody` via the setgid dir → both uids write), `-wal`/`-shm` deleted so
  the user's server recreates them under its own uid. `data/secret` left
  alone (the user's uid owns and can read it → sessions survive). **If
  SQLITE_READONLY recurs:** `ls -la data/` + `getfacl`, then re-chmod the
  trio 664 as owner, or move the DB set aside + restore a copy. Ideally one
  uid owns a run cycle — mixed-uid restarts flip `-wal`/`-shm` ownership.
  An agent-side boot test needs `NOTESY_SECRET=<throwaway>` (agent can't
  read `data/secret`).

## Manual checklists

**After B2 (done via curl, 2026-12-20):** unauthenticated `/api/*` → 401;
`add-user` ×2; alice creates private + shared doc; bob (non-owner) gets 404
on alice's private doc (read AND write) but sees the shared doc; lockout
(3 free → 429). Browser spot-check of the login screen + private toggle is
still worth doing once.

**After B3 (done via curl, 2026-12-20):** two live streams received every
mutation (doc/item upsert + delete) in <1 s; private-doc events stayed with
the owner on both streams — satisfies G1's manual 2-tab sync test (G1 passed
2026-12-20). Still worth doing in a browser (user item): indicator flips on
sleep/wake and resync on reconnect (no browser automation in this env).

**After B4 (user item — browser/phone, no browser automation in this env):**
phone-width (≤480px) checklist: one-handed add/toggle/delete + clear-done;
add-row sticks to the bottom; safe-area insets on notch devices. Two users:
edit a note in tab A while typing in tab B → B keeps focus + text across the
resync rebuild. Offline (devtools → Network offline): add an item → temp row
reverts + error toast; back online → the real item appears. Error paths
(e.g. mutating a doc another user deleted) surface as toasts.
→ **Covered by the user's 2026-12-20 device test** ("everything seems to be
working fine") — no outstanding complaints.

**G2 (user gate — real Android device): PASSED 2026-12-20.** User installed
the PWA over `tailscale serve` and reported "i just tried everything, its
great" (install, offline queue/replay, multi-device). Checklist kept for
reference:

**After B5 (PWA — user gate G2, real Android device):**
- Install: Android Chrome over HTTPS (`tailscale serve 3717` → `*.ts.net`
  cert, PLAN §8; localhost counts too) → topbar "Install" button (or Chrome
  menu → "Install app"); launches standalone. First online load is required
  (the SW precaches the shell then).
- Home-screen icon: generated note+checkmark glyph. Prefer the smiley+pen
  logo? Swap `public/icons/*.png` freely (P8) — or ask to extend
  `scripts/gen-icons.mjs` to rasterise it.
- Airplane mode: app opens with shell + last-known data; indicator shows
  "○ offline · n queued"; edits queue per action (item adds keep their temp
  rows, saves show "Will sync"); back online → "Synced n offline changes",
  temp rows reconcile to real items, queued deletes/toggles apply.
- G2 core test: two devices shopping the same list concurrently, one
  offline, both come back online → consistent state, no duplicates.
- Known best-effort limits (PLAN §7/P6, documented not fixed): queueing keys
  off `navigator.onLine` (airplane mode is the reliable path); offline
  deletes keep the row visible until replay+resync; note-body conflicts
  resolve to the replayed write.

**B6 executor walkthrough (clean clone, 2026-12-20):** `git clone` → `npm
install` (5 packages) → `npm run build` → `npm run add-user -- alice`
(piped password) → `NOTESY_PORT=3723 npm start` → health/login/doc-create/
doc-list all OK, SPA + manifest served (200), zero server errors, no `.env`
needed. Satisfies the B6 gate "README walkthrough works from clean clone"
(executor side); the user-side README walkthrough is part of G3.