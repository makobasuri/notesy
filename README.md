# Notesy

Simple, self-hosted notes, checklists + tables with real-time sync across devices.
PWA-installable on Android without an app store. Dark UI. Node + TypeScript,
SQLite storage — the whole app state is one database file.

**Status:** v0.4 — per-document access control (Sharing), pinned documents,
tables, real-time sync. See [PLAN.md](PLAN.md) for the architecture and batch
history, [HANDOFF.md](HANDOFF.md) for current state.

## Quickstart

Requires Node ≥ 24 (uses the built-in `node:sqlite`).

```sh
npm install
npm run build
npm run add-user -- alice   # creates the first account (asks for a password twice)
npm start                   # → http://localhost:3717
```

Open http://localhost:3717 and log in. Accounts are CLI-only (household trust
model — there is no signup endpoint): create more with `npm run add-user --
<username>`, reset a password with `npm run add-user -- <username>
--reset-password`.

For development: `npm run dev` (watch mode). The gate that combines
typecheck + build + tests: `npm run check` (must exit 0).

## Tables (v0.3)

Documents aren't just notes and checklists — they can be **tables**: a set
of columns (1–50, your titles) and rows.

- Create with **+ Table**: pick the column count and titles up front.
- Cells hold plain text; a whole-cell `http(s)://` URL renders as an
  underlined link that opens in a new tab.
- Columns whose values are mostly numeric get an automatic **Sum** row
  (float noise rounded; empty/text cells are ignored, never summed).
- Columns: rename by clicking the title, reorder with ‹ ›, delete with ✕
  (the last column can't be deleted; destructive actions confirm).
- On phones (≤640 px wide) tables with more than 3 columns switch to
  stacked **cards** — one card per row, each field labelled.
- Works offline like the rest: mutations queue and replay in order.

## Sharing (v0.4)

Every new document is **private to its owner** — the 🔒 badge on a list card
means just you. Accounts are CLI-created (household trust model), and each
person only ever sees the documents they own or were granted.

- **Grant access:** open the document → burger menu (☰, top right) →
  **Sharing** → tick the people who should get in → **Save**. The Sharing
  item is owner-only; grantees get full read/write (they can even delete the
  document — household trust, no per-grantee permissions).
- **Revoke:** the same dialog, untick and Save. The grantee loses the
  document on their next load; a stale tab finds out via the error view.
- **Offline:** access changes queue in the outbox like any other mutation
  and replay when you're back online.
- **Upgrading from before v0.4:** documents created before the access model
  landed stay readable by everyone in the household (the migration granted
  them to all users) — restrict them via Sharing if you want.

## Pinned documents (v0.4)

Pin the documents you use daily: open the doc → burger menu → **Pin**. Pinned
documents float to the top of *your* list with a 📌 badge, sorted by
recency within the group. Pins are per-user — a pin never affects anyone
else's list. Unpin the same way. Offline pinning queues and replays too.

## Running with Docker

Alternative to the Quickstart for NAS/containers: one container, all state
in `./data`.

```sh
cd notesy                                 # this repo, on the Docker host
mkdir data && sudo chown 1000:1000 data  # the container runs as uid 1000
docker compose up -d --build
docker compose exec notesy node dist/src/scripts/add-user.js -- alice
```

The container listens on `127.0.0.1:3717` — for HTTPS and phone access use
the Tailscale section below (`NOTESY_SECURE_COOKIES=1` is already set in
`compose.yaml`, which is correct for `tailscale serve`).

- **Accounts:** `docker compose exec notesy node dist/src/scripts/add-user.js
  -- <username> [--reset-password]` (asks for the password twice; to script
  it: `printf 'pw\npw\n' | docker compose exec -T notesy node …`).
- **User admin:** `list-users` and `delete-user` share the same in-container
  pattern: `docker compose exec notesy node dist/src/scripts/list-users.js`
  / `docker compose exec notesy node dist/src/scripts/delete-user.js --
  <username>` (deleting a user also deletes their documents).
- **Backup:** `docker compose down`, then copy `data/` — same as below.
- **Updates:** `git pull && docker compose up -d --build` (rebuilds the
  image; the build stage runs the test suite, so a broken build fails loudly).
- **Migrating from the bare install above:** stop the server, copy
  `data/notesy.db*` into this folder's `data/`.
- **"attempt to write a readonly database"** in the container log → the host
  `data/` folder isn't owned by uid 1000: `sudo chown -R 1000:1000 data`.

## Install as an app (Android)

Notesy is a PWA — no app store needed:

1. Serve it over HTTPS (below) — `localhost` also counts as secure.
2. Open it in Chrome on the phone. After the first online load, tap the
   **Install** button in the topbar (or Chrome menu → *Install app*).
3. It launches standalone and works offline: edits made offline are queued
   (the topbar shows `○ offline · n queued`) and replay in order when the
   connection returns.

## HTTPS via Tailscale (recommended for phone access)

The install prompt and Secure cookies need a real certificate. Tailscale
provides one automatically, with no open ports on your router:

On the server machine:

```sh
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up                      # log in once
tailscale serve --bg 3717              # → https://<host>.<tailnet>.ts.net
NOTESY_SECURE_COOKIES=1 npm start      # Secure flag on the session cookie
```

On the phone: install the **Tailscale** app, log in to the same account, and
open the printed `https://<host>.<tailnet>.ts.net` URL.

## Backup

Everything lives in `data/` — the SQLite database and the session-signing
secret. Stop the server, copy the directory somewhere safe, and copy it back
to restore. (If the secret is lost it regenerates on next start, which just
logs everyone out.)

**Before upgrading to v0.3:** back up `data/` first. The v0.3 release
migrates the database (the docs table is rebuilt so `kind='table'` is
allowed). The migration is transactional — a failure rolls back completely —
and covered by tests plus a dry-run against a copy of a live database, but
a backup turns any worst case into a non-event.

**Before upgrading to v0.4:** back up `data/` first. v0.4 adds the access
model (`doc_acl`, `user_pins`) and drops the old `private` column — old code
cannot run on a migrated database. Same transactional-migration safety story
as v0.3, plus tests; the backup just makes it a non-event.

## Configuration

Copy `.env.example` to `.env` (gitignored) to override defaults:

| Variable | Default | Meaning |
| --- | --- | --- |
| `NOTESY_PORT` | `3717` | listen port |
| `NOTESY_SECRET` | auto (`data/secret`, 0600) | session-signing key |
| `NOTESY_DB` | `data/notesy.db` | SQLite path (`:memory:` for throwaway) |
| `NOTESY_SECURE_COOKIES` | off | set `1` behind HTTPS |

## Scripts

| Command | What it does |
| --- | --- |
| `npm run check` | typecheck + build + tests (the gate; must exit 0) |
| `npm run dev` | tsc watch + server watch |
| `npm start` | run compiled server (build first) |
| `npm test` | run compiled tests in `dist/test/` |
| `npm run e2e` | build + Playwright e2e suite (tables, sharing, pinning; starts its own scratch server on :3799 with two seeded users, fresh DB per run) |
| `npm run e2e:install` | one-time Playwright Chromium download (needed before the first `npm run e2e`) |
| `npm run add-user -- <name>` | create account / `--reset-password` |
| `npm run list-users` | list accounts (username + created date) |
| `npm run delete-user -- <name>` | delete account and their documents |

## Troubleshooting

- **Writes fail with 500 / "attempt to write a readonly database"** — the
  server user can't write `data/notesy.db` (file ownership, e.g. after
  restoring a backup as another user). `chown` the files to the server user,
  or move them aside so fresh ones are created. Under Docker, the host
  `data/` folder must be owned by uid 1000: `sudo chown -R 1000:1000 data`.
- **Port in use** — change `NOTESY_PORT`.
- **"too many failed attempts" (429)** — progressive lockout after 3 failed
  logins; wait ~5 minutes (each further miss extends it). Successful logins
  reset the counter.
- **Forgot a password** — `npm run add-user -- <username> --reset-password`.
- **Install button never appears** — the page must be served over HTTPS
  (or localhost) and loaded online at least once before the prompt fires.

## Layout

```
src/server/   Hono API + node:sqlite persistence (db.ts is the only DB module)
src/client/   vanilla TS SPA (compiled to dist/src/client, served at /assets)
src/shared/   types only — never runtime values (import type across the boundary)
public/       index.html, styles.css, manifest.webmanifest, sw.js, icons/
scripts/      dev loop + deterministic PNG icon generator
Dockerfile    multi-stage image build (see "Running with Docker")
compose.yaml  stack definition: ./data bind-mount, loopback :3717
test/         node:test API contract tests
e2e/          Playwright specs — tables, sharing, pinning (npm run e2e)
data/         SQLite DB + secret (gitignored)
```

## Conventions

- TypeScript strict, ESM (`NodeNext`), `.js` extensions in relative imports.
- Client renders user data with `textContent` only — never `innerHTML`.
- Runtime deps: `hono`, `@hono/node-server`. Keep it that way unless PLAN.md
  says otherwise.
- No secrets in the repo; `.env` is gitignored. See `.env.example`.