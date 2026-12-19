# Notesy — HANDOFF

**Current state:** Batch 1 (scaffold + worked slice) complete; style pass
applied. PLAN.md updated after G0 review (2026-12-19): per-user accounts +
private notes, progressive login lockout, Tailscale hosting, unit-tests-only.
Awaiting user approval to start B2 (gate G0).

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

## What exists (B1)

- `src/server/db.ts` — schema + all queries (docs, items, meta). Only module
  importing `node:sqlite`.
- `src/server/app.ts` — `buildApp({db, publicDir?, clientDir?})`: health,
  docs CRUD, items CRUD, JSON errors, optional static + SPA fallback.
- `src/server/main.ts` — entry (env: NOTESY_PORT/DB), listen, signals.
- `src/client/{api,main}.ts` — worked-example slice: hash router, list view,
  note editor with debounced autosave, checklist add/toggle/delete.
  **This is a pattern reference, not the final UX** (B4 completes it).
- `public/{index.html,styles.css}` — dark theme, design tokens in `:root`.
- `test/api.test.ts` — 7 contract tests via `app.request()` on in-memory DB.
- `.env.example`, README, PLAN.md, this file.

## Not built yet (see PLAN.md §10 for details)

- B2 accounts/sessions/private notes + lockout + login UI · B3 SSE realtime
  (per-subscriber filtering) · B4 client completion · B5 PWA install +
  offline outbox + icons · B6 hardening/docs/tag.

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

**After B3 (sync):** open two browser tabs (or phone + laptop), add/check
items in one, confirm the other updates <1 s; throttle/offline one tab,
confirm indicator flips and resync happens on reconnect.

**After B5 (PWA):** Android Chrome → menu → "Install app"; launch standalone;
airplane-mode test: shell + last data load, offline adds queue and sync.