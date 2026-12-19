# Notesy

Simple, self-hosted notes + checklists with real-time sync. PWA-installable on
Android without an app store. Dark UI. Node + TypeScript, SQLite storage,
one database file to back up.

**Status:** design + scaffold (batch 1 of 6). See [PLAN.md](PLAN.md) for the
architecture and batch plan, [HANDOFF.md](HANDOFF.md) for the current state
and executor instructions.

## Quickstart

```sh
npm install
cp .env.example .env   # set NOTESY_PASSWORD
npm run dev            # watch mode: compiles on change, serves on :3717
# or:
npm run build && npm start
```

Open http://localhost:3717 (or http://\<host\>:3717 on your LAN).

## Scripts

| Command | What it does |
| --- | --- |
| `npm run check` | typecheck + build + tests (the gate; must exit 0) |
| `npm run dev` | tsc watch + server watch |
| `npm start` | run compiled server (build first) |
| `npm test` | run compiled tests in `dist/test/` |

## Layout

```
src/server/   Hono API + node:sqlite persistence (db.ts is the only DB module)
src/client/   vanilla TS SPA (compiled to dist/src/client, served at /assets)
src/shared/   types only — never runtime values (import type across the boundary)
public/       index.html, styles.css, (batch 5: manifest, sw.js, icons)
test/         node:test API contract tests
data/         SQLite DB + secret (gitignored)
```

## Conventions

- TypeScript strict, ESM (`NodeNext`), `.js` extensions in relative imports.
- Client renders user data with `textContent` only — never `innerHTML`.
- Runtime deps: `hono`, `@hono/node-server`. Keep it that way unless PLAN.md
  says otherwise.
- No secrets in the repo; `.env` is gitignored. See `.env.example`.