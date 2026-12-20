# Notesy — HANDOFF

**Current state:** Batch 3 (realtime SSE) complete (2026-12-20): `GET
/api/events` (streamSSE, 25 s heartbeat, `X-Accel-Buffering: no`), in-process
pub/sub hub (`src/server/events.ts`) with per-subscriber visibility filtering
(private → owner only), publish after every mutation (ids only; clients
refetch — PLAN §7), client `src/client/sse.ts` (EventSource wrapper,
auto-reconnect + full resync on reconnect), topbar connection indicator
(`#conn`: ● live / ○ reconnecting…), stream closed on logout. 25 tests green
(4 SSE). Live two-user curl smoke verified delivery + private filtering
(<1 s). Gate G1 reviewed and PASSED 2026-12-20 (scope: API/sync contract,
auth posture, XSS rule; evidence: `npm run check` 24/24 + two-user curl SSE
smoke); the delete-permission question (non-owner deleting shared docs) was
resolved by user decision 2026-12-20 and is now pinned by a test. B2 + UI
design notes done earlier; logo finalised by the user
(small-caps "n" + smiley-with-pen as the "O", commit c38db49).
**Next:** B4 — client completion (optimistic UI, toasts, safe-area insets,
install button per PLAN §6/§7).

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

## What exists (B1 – B3)

- `src/server/db.ts` — schema + all queries (users, docs with `owner_id` +
  `private`, items, meta; visibility-aware `listDocs`). Only module importing
  `node:sqlite`.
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
  list view, note editor with debounced autosave, checklist add/toggle/
  delete; SSE events refetch the current view (doc.delete on the open doc
  → back to list). **Still a pattern reference, not the final UX** (B4
  completes it).
- `public/{index.html,styles.css}` — dark theme, design tokens in `:root`,
  login/session/private-toggle styles.
- `test/api.test.ts` (7) + `test/auth.test.ts` (14) + `test/sse.test.ts`
  (4) — via `app.request()` on an in-memory DB; lockout tests use an
  injectable clock, SSE tests an injected 40 ms heartbeat (no long sleeps).
- `.env.example`, README, PLAN.md, this file.

## Not built yet (see PLAN.md §10 for details)

- B4 client completion · B5 PWA install + offline outbox + icons ·
  B6 hardening/docs/tag.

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

**After B5 (PWA):** Android Chrome → menu → "Install app"; launch standalone;
airplane-mode test: shell + last data load, offline adds queue and sync.