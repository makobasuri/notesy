# Notesy — HANDOFF

**Current state:** Batch 2 (accounts, sessions, private notes) complete and
manually tested by the user (2026-12-20): users + scrypt, HMAC session
cookies, login/logout/me, progressive lockout, private-doc visibility (404
for non-owners), CSP/nosniff headers, `add-user` CLI, login UI + topbar user
+ private toggle + 🔒 badge. 20 tests green. The four queued UI design
notes (PLAN §6.1: Molang smiley logo, profile icon + logout spacing, private
toggle on the title line, flat checklist rows) are implemented — awaiting
the user's visual check.
**Next:** B3 (realtime SSE); gate G1 review after B3.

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

## What exists (B1 + B2)

- `src/server/db.ts` — schema + all queries (users, docs with `owner_id` +
  `private`, items, meta; visibility-aware `listDocs`). Only module importing
  `node:sqlite`.
- `src/server/auth.ts` — scrypt hashing (N=16384/r=8/p=1), HMAC session
  cookie sign/verify (`userId.exp.sig`, 7 d, sliding refresh < 24 h before
  expiry), secret resolution (env → `data/secret`, 0600), progressive
  lockout factory (injectable clock), `canAccessDoc` visibility rule.
- `src/server/app.ts` — `buildApp({db, secret, secureCookies?, lockout?,
  publicDir?, clientDir?})`: public health + login, session gate on all
  other `/api/*`, docs/items CRUD with 404-for-inaccessible visibility,
  owner-only privacy toggle (403 otherwise), CSP + nosniff headers.
- `src/server/main.ts` — entry (env: NOTESY_PORT/DB/SECRET/SECURE_COOKIES),
  listen, signals.
- `src/scripts/add-user.ts` — `npm run add-user -- <name> [--reset-password]`;
  hidden password prompt (piped input works; hand-rolled byte prompt because
  readline's question() races on piped multi-line input).
- `src/client/{api,main}.ts` — login screen, topbar username + logout,
  private toggle (owner only), 🔒 badge; hash router, list view, note editor
  with debounced autosave, checklist add/toggle/delete. **Still a pattern
  reference, not the final UX** (B4 completes it).
- `public/{index.html,styles.css}` — dark theme, design tokens in `:root`,
  login/session/private-toggle styles.
- `test/api.test.ts` (7) + `test/auth.test.ts` (13) — via `app.request()` on
  an in-memory DB; lockout tests use an injectable clock (no sleeps).
- `.env.example`, README, PLAN.md, this file.

## Not built yet (see PLAN.md §10 for details)

- B3 SSE realtime (per-subscriber filtering) · B4 client completion ·
  B5 PWA install + offline outbox + icons · B6 hardening/docs/tag.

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

**After B3 (sync):** open two browser tabs (or phone + laptop), add/check
items in one, confirm the other updates <1 s; throttle/offline one tab,
confirm indicator flips and resync happens on reconnect.

**After B5 (PWA):** Android Chrome → menu → "Install app"; launch standalone;
airplane-mode test: shell + last data load, offline adds queue and sync.