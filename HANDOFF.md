# Notesy — HANDOFF

**Current state:** Batch 4 (client completion) complete (2026-12-20):
optimistic checklist adds with reconciliation (module-level pending map, so
temp rows survive resync rebuilds; errors revert + toast), toasts replace the
topbar status line, autosave indicator on the title row, checklist UX
(progress row + bar, "clear done", empty state, 48 px rows / 44 px tap
targets, sticky bottom add-row), safe-area insets, and resync re-renders now
preserve focus + text (no disruptive rebuilds). Doc cards show the author
("by <user>" — additive `DocSummary.ownerName`, JOIN in listDocs, pinned by
a test). Install button stays in B5 (§10/§8 — `beforeinstallprompt` needs
the manifest + SW). 25 tests green. Earlier: Batch 3 (realtime SSE: `GET
/api/events` + heartbeat, in-process pub/sub hub with per-subscriber
visibility filtering, client indicator) and gate G1 PASSED 2026-12-20
(evidence: `npm run check` 24/24 + two-user curl SSE smoke; the
delete-permission question was resolved by user decision 2026-12-20 and is
now pinned by a test). B2 + UI design notes done earlier; logo finalised by
the user (small-caps "n" + smiley-with-pen as the "O", commit c38db49).
**Next:** B5 — PWA + offline basics (manifest, icons, service worker, install
button, offline outbox) per PLAN §8/§10.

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

## What exists (B1 – B4)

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
  otherwise), CSP + nosniff headers, `GET /api/events` SSE stream with a
  publish after every mutation.
- `src/server/events.ts` — in-process pub/sub hub; subscribers carry a
  `canSee(docId)` filter (private docs → owner only).
- `src/server/main.ts` — entry (env: NOTESY_PORT/DB/SECRET/SECURE_COOKIES),
  listen, signals.
- `src/scripts/add-user.ts` — `npm run add-user -- <name> [--reset-password]`;
  hidden password prompt (piped input works; hand-rolled byte prompt because
  readline's question() races on piped multi-line input).
- `src/client/{api,main,sse}.ts` — login screen, topbar username + logout,
  private toggle (owner only), 🔒 badge, connection indicator; hash router,
  list view with author badges, note editor with debounced autosave +
  indicator, checklist with optimistic adds (reconciled on refetch), progress
  row, clear-done, sticky add-row, empty states; toasts for transient
  messages; SSE events refetch the current view with focus/selection
  preserved (doc.delete on the open doc → back to list).
- `public/{index.html,styles.css}` — dark theme, design tokens in `:root`,
  login/session/private-toggle styles.
- `test/api.test.ts` (7) + `test/auth.test.ts` (14) + `test/sse.test.ts`
  (4) — via `app.request()` on an in-memory DB; lockout tests use an
  injectable clock, SSE tests an injected 40 ms heartbeat (no long sleeps).
- `.env.example`, README, PLAN.md, this file.

## Not built yet (see PLAN.md §10 for details)

- B5 PWA install + offline outbox + icons · B6 hardening/docs/tag.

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
  `agent`/`nai` to read → server 500s with `SQLITE_READONLY` on writes; move
  `data/notesy.db*` + `data/secret` aside (or chown) so the server user owns
  fresh files (hit 2026-12-20; old files kept as `*.pre-permfix`).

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

**After B5 (PWA):** Android Chrome → menu → "Install app"; launch standalone;
airplane-mode test: shell + last data load, offline adds queue and sync.