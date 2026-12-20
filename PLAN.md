# Notesy — Architecture Plan

Self-hosted notes + checklists with real-time multi-device sync. PWA so it
installs on Android without an app store. Dark, modern, mobile-first UI.
Deliberately simple: one process, one SQLite file, no build-tooling beyond
`tsc`, two runtime dependencies.

- **Goal:** one shared notes/checklist space with per-user accounts. Everyone
  sees and edits all shared notes/checklists; any document can be marked
  **private**, which restricts it to its owner only. While one person shops,
  another can add items to the same list from their phone and see changes
  immediately.
- **Non-goals:** roles/admin panel, sharing private notes with specific
  people, per-document edit permissions, CRDT/offline-first merge semantics,
  mobile-native apps, encryption at rest, full-text search (cheap LIKE-based
  search may be added later if asked).

## 1. Tech stack (decided)

| Concern | Choice | Why |
| --- | --- | --- |
| Runtime | Node ≥ 24, TypeScript strict, ESM | user requirement; workspace convention |
| HTTP | `hono` + `@hono/node-server` | tiny, TS-first, SSE helper, static serving; only runtime deps (P5) |
| Storage | built-in `node:sqlite` (`DatabaseSync`) | zero native deps, single file, synchronous = simple; `db.ts` is the only module that imports it (P4) |
| Realtime | Server-Sent Events + REST mutations | SSE is one-way push, auto-reconnects, no extra protocol/code; writes go through normal POST/PATCH. Rejected: WebSocket (more moving parts), Yjs/CRDT (over-engineering for lists) |
| Client | vanilla TS, no framework, no bundler | compiled by the same `tsc` run; served as native ESM under `/assets`. Preact is the fallback if UI complexity outgrows this (P9) |
| PWA | manifest + service worker + generated PNG icons | installability on Chrome/Android; icons via a dependency-free generator script |
| Tests | `node:test` against compiled `dist/` | no test framework deps; API tested via Hono `app.request()` (no sockets) |

**Build layout:** single `tsconfig.json`, `rootDir: "."`, `outDir: dist` →
`dist/src/...`, `dist/test/...`. `npm run check` = `tsc --noEmit && tsc &&
node --test dist/test/` and is the pipeline gate.

**Boundary rule:** `src/shared/types.ts` is types-only; client imports it with
`import type` so no runtime import crosses the server/client boundary (the
client bundle is served from `dist/src/client`, so a runtime import of
`../shared/types.js` would 404 in the browser).

## 2. Architecture

```
┌────────────┐  REST (POST/PATCH/DELETE)   ┌─────────────────────────┐
│ Browser 1  │ ──────────────────────────▶ │ Hono app (src/server)   │
│ (PWA)      │ ◀─ ─ ─ SSE /api/events ──── │  routes → db.ts → SQLite│
└────────────┘                             └─────────────────────────┘
┌────────────┐  REST + SSE                 │  single process,
│ Browser 2  │ ─────────────────────────▶  │  single source of truth │
│ (PWA)      │                             └─────────────────────────┘
└────────────┘
```

- Server is the **only** writer to SQLite. Clients are caches of server state.
- Every mutation endpoint publishes an SSE event after commit; every client
  refetches the affected document and re-renders (see §7).
- Auth is per-user: a session cookie carrying the userId, checked by one Hono
  middleware on `/api/*` (batch 2). Private-document visibility is enforced
  by the same layer; SSE events are filtered per subscriber (batch 3).

### Module map

| Module | Responsibility |
| --- | --- |
| `src/server/db.ts` | schema + all queries; only node:sqlite importer; pure functions taking `Db` |
| `src/server/app.ts` | `buildApp(deps)` — routes, validation, JSON errors, optional static serving. No global state; DI for tests |
| `src/server/main.ts` | entry: env → db path/port, buildApp with static dirs, listen, signal handling |
| `src/server/auth.ts` *(B2)* | users, scrypt password verify, session cookie HMAC sign/verify, lockout, visibility middleware |
| `src/scripts/add-user.ts` *(B2)* | CLI: create user / reset password (`npm run add-user -- <name>`) |
| `src/server/events.ts` *(B3)* | in-process pub/sub: `publish(event)` → SSE streams, filtered per subscriber |
| `src/client/api.ts` | typed fetch wrapper (worked example exists) |
| `src/client/main.ts` | router + views (worked example slice exists) |
| `src/client/sse.ts` *(B3)* | EventSource wrapper, reconnect → full resync, connection indicator |
| `public/` | index.html, styles.css, (B5: manifest.webmanifest, sw.js, icons/) |

## 3. Data model

SQLite file `data/notesy.db` (WAL, foreign keys ON). **Target schema** — B2
adds `users`, `owner_id`, `private` (B1 ships without them because there is
no auth yet; nothing is deployed, so B2 may change the schema directly — dev
DBs can simply be deleted; if real data exists by then: `CREATE TABLE users`,
`ALTER TABLE docs ADD COLUMN owner_id TEXT REFERENCES users(id)` and
`ADD COLUMN private INTEGER NOT NULL DEFAULT 0`, backfill `owner_id` to the
first user):

```sql
meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)            -- secret fallback, schema version
users(id TEXT PK,
      username TEXT NOT NULL UNIQUE,                       -- normalized: trimmed + lowercased
      pw_hash TEXT NOT NULL, pw_salt TEXT NOT NULL,        -- scrypt, per-user salt
      created_at INTEGER NOT NULL)
docs(id TEXT PK,
     owner_id TEXT NOT NULL REFERENCES users(id),          -- creator; drives the private rule
     private INTEGER NOT NULL DEFAULT 0,                   -- 1 = only owner sees/edits
     kind TEXT CHECK(kind IN ('note','checklist')),
     title TEXT DEFAULT '', content TEXT DEFAULT '',
     created_at INTEGER, updated_at INTEGER)               -- unix ms
items(id TEXT PK, doc_id TEXT REFERENCES docs(id) ON DELETE CASCADE,
      text TEXT, done INTEGER DEFAULT 0, position INTEGER,
      created_at INTEGER, updated_at INTEGER)
-- index: items(doc_id, position)
```

IDs are `crypto.randomUUID()`. Timestamps are `Date.now()` (ms). Notes use
`docs.content`; checklists use `items` rows. Items inherit their parent
doc's visibility — there is no separate ACL on items.

## 4. API contract

All under `/api`, JSON bodies, errors as `{ "error": string }` with proper
status. Auth (B2) gates everything except `GET /api/health` and `POST
/api/login`.

| Method & path | Body | Returns | Notes |
| --- | --- | --- | --- |
| GET `/api/health` | — | `{ok,name,version}` | public |
| POST `/api/login` | `{username, password}` | `{ok:true, user:{id,username}}` + cookie | B2; lockout per §5.4 |
| POST `/api/logout` | — | 204 | B2 |
| GET `/api/me` | — | `{id, username}` | B2 |
| GET `/api/docs` | — | `DocSummary[]` | newest `updatedAt` first; private docs only for owner |
| POST `/api/docs` | `CreateDocBody` (+ optional `private`) | `Doc` 201 | kind ∈ note\|checklist; owner = session user |
| GET `/api/docs/:id` | — | `Doc` | 404 if missing **or not accessible** |
| PATCH `/api/docs/:id` | `UpdateDocBody` (+ optional `private`) | `Doc` | title/content/private |
| DELETE `/api/docs/:id` | — | 204 | cascades items; same access rule |
| GET `/api/docs/:id/items` | — | `Item[]` | ordered by position; access via parent doc |
| POST `/api/docs/:id/items` | `{text}` | `Item` 201 | 400 empty text |
| PATCH `/api/items/:id` | `{text?,done?}` | `Item` | access via parent doc |
| DELETE `/api/items/:id` | — | 204 | |
| GET `/api/events` | — | SSE stream | B3; `text/event-stream`, heartbeat every 25 s; filtered per subscriber |

**Visibility rule everywhere:** a doc is accessible iff `private = 0 OR
owner_id = currentUser`. Inaccessible docs return **404, never 403** — no
existence leak. Item routes enforce it via the parent doc.

## 5. Auth & security model (B2)

Self-hosted behind Tailscale (resolved P7); "secure" here means sane defaults
for a household app, not a multi-tenant product.

1. **Accounts:** per-user (resolved P1). `users` table; usernames normalized
   (trim + lowercase). Account management is CLI-only — no signup endpoint
   (household trust): `npm run add-user -- <username>` prompts for a password
   twice and scrypt-hashes it (random per-user salt, N=16384/r=8/p=1) into
   `users`; `npm run add-user -- <username> --reset-password` re-hashes.
   Implemented as `src/scripts/add-user.ts`.
2. **Sessions:** `POST /api/login {username, password}` verifies with
   `timingSafeEqual`, then sets cookie `notesy_session` =
   `userId.exp.signature`, signature = HMAC-SHA256 with the server secret
   (env `NOTESY_SECRET`, else auto-generated into `data/secret`, file mode
   0600). Cookie flags: `HttpOnly; SameSite=Lax; Path=/` (+ `Secure` when
   `NOTESY_SECURE_COOKIES=1`). Lifetime 7 days, sliding refresh on activity.
   Logout clears the cookie. Middleware verifies on every `/api/*` request
   except health/login → else 401.
3. **Authorization (private notes):** a doc is accessible iff
   `private = 0 OR owner_id = currentUser`. Enforced on every docs/items
   route (items via parent doc); inaccessible → **404, never 403**. Only the
   owner may toggle `private`. Deleting follows the §4 access rule: anyone
   who can access a doc can delete it (shared docs: any signed in user;
   private docs: owner only, since others get 404). User decision
   2026-12-20. Anyone signed in can edit shared docs — no per-doc edit
   permissions (non-goal).
4. **Brute force — progressive lockout (user decision):** per-username
   counter. Failures 1–3 are normal; from failure #4 onward each failed
   attempt sets `lockUntil = now + 5 min` (consecutive failures keep pushing
   it out). During a lock → 429 without checking the password. A successful
   login resets the counter. In-memory map, no deps. Caveat: a known-username
   lockout DoS is accepted — exposure is limited to the tailnet.
5. **CSRF:** SameSite=Lax + require `content-type: application/json` on all
   mutating routes (browsers can't cross-origin POST JSON without CORS
   preflight) — documented, not a token system.
6. **Headers:** CSP `default-src 'self'; script-src 'self'; style-src 'self';
   img-src 'self' data:; connect-src 'self'; manifest-src 'self'`;
   `X-Content-Type-Options: nosniff`; `X-Accel-Buffering: no` on SSE (proxy
   safety). Body size cap ~64 KB on JSON routes.
7. **XSS:** client renders user data via `textContent` only — never
   `innerHTML`. Hard rule; reviewer checks diffs.
8. **Transport (resolved P7):** Tailscale. `tailscale serve 3717` on the host
   provides an automatic HTTPS cert on `https://<host>.<tailnet>.ts.net` —
   PWA-installable, zero open ports, WireGuard mesh, access limited to
   tailnet members. README documents this (+ Caddy alternative for other
   setups). Plain HTTP stays fine for localhost dev.
9. **Secrets:** nothing in the repo; `.env` gitignored; `.env.example` has
   placeholders only. Passwords exist only as scrypt hashes in the SQLite DB.

## 6. Client / UI direction

Dark, modern, mobile-first (primary device = phone in the shop):

- Tokens in `public/styles.css` (`:root` custom properties — palette already
  seeded there: near-black bg `#0d1017`, panel `#161b26`, accent
  `#7c9cff`, accent-2 `#58e6b8`). No CSS framework.
- Views: (0) **login screen** (B2) — username + password, dark card; after
  login the topbar shows the current username + logout;
  (1) doc list — cards with kind badge + progress `3/12 done` + 🔒 badge on
  private docs (server filters private docs to their owner anyway);
  (2) note editor — title + textarea, debounced autosave (500 ms) with
  "Saved" status, **private toggle** ("Private — only me", owner only);
  (3) checklist — items with big tap targets (≥44 px), checkbox toggle,
  add-row fixed at bottom, delete, "clear done" action, progress line,
  private toggle.
- Hash routing (`#/`, `#/doc/:id`) — no server-side routing needed.
- Empty states + error status line (worked example shows the pattern).
- B4 polish: connection indicator, optimistic adds, toasts, safe-area insets,
  install button.

### 6.1 Design notes (user review of B2, 2026-12-20) — DONE

**Implemented 2026-12-20** (`npm run check` green + served-page smoke test;
awaiting the user's visual check). Original notes kept below as the record.
Constraints applied: `textContent` for user data, CSP `script-src 'self'`
(inline SVG markup only, no inline event handlers), dark tokens, no new deps.

1. **Topbar logo** — small simple smiley to the left of the "Notesy"
   wordmark, in the cutesy style of Molang: a circle with small eyes and a
   small mouth in the middle.
2. **Profile area** — the username gets a simple profile icon, icon on the
   **left** of the name; more space between the profile name and the logout
   button.
3. **Private toggle placement** — the "Private — only me" checkbox moves
   onto the doc **title line**, flex-aligned right (instead of its own row
   under the title).
4. **Checklist item rows** — drop the rounded background + border around
   each item; a plain `border-bottom` separator without background should
   suffice. Keep the add-item row (input + button) design as is.

## 7. Sync & conflict policy

- **Protocol:** client mutation → server commit → `publish(event)` → all SSE
  streams get `{type, docId, itemId?}` → each client refetches that doc
  (GET doc [+items]) and re-renders. Refetch-not-payload keeps clients
  trivially consistent; docs are small; LAN bandwidth is free (P3).
- **Reconnect:** EventSource auto-reconnects; on every `open` after a
  disconnect the client does a full `GET /api/docs` resync (cheap, fixes
  anything missed).
- **Per-user event filtering (B3):** SSE streams only receive events for docs
  the subscriber can access (private docs → owner only).
- **Checklist concurrency:** item ops are additive/idempotent by id — two
  people adding/checking/deleting different items never conflict. Simultaneous
  edits of the *same* item text: last write wins (rare; acceptable).
- **Note body concurrency:** last write wins on `updatedAt` (P2). No merge UI.
  If this ever hurts, the upgrade path is per-line CRDT — explicitly out of
  scope now.
- **Optimistic UI (B4):** added items render immediately with a temp id and
  are reconciled when the server echo/refetch arrives (replace-by-request
  marker). Toggle states apply locally, revert on API error.
- **Offline (B5, best-effort):** service worker serves cached app shell +
  last-known doc data; mutations made offline go to a localStorage outbox,
  replayed in order on reconnect (LWW semantics apply; conflicts on note
  bodies resolve to the replayed write — documented limitation, P6).

### 7.1 Conflict scenarios (P2 clarified)

The server is the single writer; every mutation is one atomic row operation
applied in arrival order. Clients never merge — they refetch.

| Scenario | What happens |
| --- | --- |
| A checks item X, B adds item Y | Different rows — both succeed, both broadcast; every client refetches and shows both. No conflict possible. |
| A deletes item X while B checks X | Arrival order decides. Delete first → B's check gets 404 → B's client drops the row with a notice. Check first → the check applies, then the delete removes it; both sides see it gone. Either way the end state is consistent — no corruption, no orphan rows. |
| A and B edit the same item's text | Last write wins (`updated_at`). Rare for shopping lists. |
| A and B edit the same note body | Last write wins (`updated_at`). No merge UI; upgrade path would be per-line CRDT — explicitly out of scope. |
| A deletes a shared doc while B edits an item in it | Same arrival-order rule: the later op gets 404, clients refetch, doc is gone for everyone. |

## 8. PWA / Android install (B5)

- `public/manifest.webmanifest`: name, short_name, `start_url: "/"`,
  `display: "standalone"`, `background_color`/`theme_color` = `#0d1017`,
  icons 192 + 512 (+ maskable 512).
- Icons: `scripts/gen-icons.mjs` — dependency-free PNG writer (zlib + CRC
  chunks) drawing a simple note/checkmark glyph; committed output in
  `public/icons/`. User can swap files freely (P8).
- `public/sw.js`: precache app shell (index, css, js, manifest, icons);
  network-first for `/api/*` with cache fallback for GETs (last-known data);
  no caching of POST/PATCH/DELETE.
- Client: capture `beforeinstallprompt` → show "Install" button; register SW;
  offline indicator.
- HTTPS comes from Tailscale (resolved P7): `tailscale serve 3717` →
  automatic cert on `*.ts.net`, so the install prompt works from the tailnet
  URL. README documents this (+ Caddy alternative for other setups).

## 9. Error handling & testing

- **Server:** every route returns `{error}` JSON with 400/401/404/409/429/500
  as appropriate; `app.onError` catches the unexpected as 500 + log. No stack
  traces to clients.
- **Client:** `api.ts` throws `Error(serverMessage)`; views surface via status
  line/toast and revert optimistic state on failure.
- **Tests:** `node:test` on compiled output — unit/API tests only (P9
  resolved: keep the app small, no browser automation). Existing: API
  contract suite (`test/api.test.ts`, 7 tests, in-memory DB,
  `app.request()`). B2 adds auth tests (401s, per-user login, lockout,
  private-doc visibility: owner vs non-owner read/write). B3 adds an SSE
  test: real listener on port 0 + `fetch` stream parsing of `data:` lines,
  including per-subscriber filtering. UI/PWA stay manual (checklists in
  HANDOFF).
- **Gate:** `npm run check` exits 0 on the untouched repo; each batch must
  leave it green.

## 10. Batch plan (ordered, no design decisions left open)

| # | Batch | Files | Acceptance criteria | Verify | Status |
| --- | --- | --- | --- | --- | --- |
| B1 | Scaffold + toolchain + worked slice | everything above | repo, config, DB, docs/items API, static serving, client slice, 7 passing tests | `npm run check` + smoke curl | **done** |
| B2 | Accounts, sessions, private notes | `src/server/auth.ts`, `src/scripts/add-user.ts`; edit `db.ts` (users table, `docs.owner_id`, `docs.private`, visibility-aware queries), `app.ts` (session middleware, login/logout/me, visibility enforcement, CSP headers), `main.ts`; `test/auth.test.ts`; client login screen + private toggle + topbar user; `test/auth.test.ts`; `package.json` (`add-user` script); styles | users via `npm run add-user -- <name>` (password prompt ×2); per-user login; all `/api/*` except health/login → 401; private docs 404 to non-owner (read AND write); lockout per §5.4 (failures 1–3 free, then 5-min lock extended +5 min per further failure, 429 during lock); sessions 7 d; no secrets committed; login → use app end-to-end | `npm run check`; `curl` unauth → 401; manual 2-user visibility test | |
| B3 | Realtime SSE | `src/server/events.ts`; edit `app.ts` (publish after every mutation, `GET /api/events` + heartbeat + `X-Accel-Buffering: no`, per-subscriber filtering), `src/client/sse.ts`; main.ts wiring; connection indicator | event on every mutation type; two tabs: add in A → visible in B <1 s; tab asleep → indicator flips; wake → full resync; private-doc events reach owner only; SSE test passes | `npm run check`; manual 2-tab test | |
| B4 | Client completion | client views/router refactor; checklist UX (clear-done, progress), optimistic adds w/ reconciliation, autosave indicator, toasts, empty states, mobile polish (safe-area, 44px targets), author + private badge polish | checklist usable one-handed at 360px; no full reloads; optimistic add appears instantly and survives refetch; error reverts state | `npm run check`; manual checklist on phone-width viewport | |
| B5 | PWA + offline basics | `public/manifest.webmanifest`, `scripts/gen-icons.mjs`, `public/icons/*`, `public/sw.js`, client install button + outbox | Chrome Android offers install; shell loads offline with last data; offline mutations queue + replay on reconnect; icons 192/512/maskable generated & committed | `npm run check`; `node scripts/gen-icons.mjs` deterministic; manual device test | |
| B6 | Hardening & docs | README (install, `npm run add-user`, `tailscale serve` HTTPS section, backup = copy `data/`, troubleshooting), security checklist pass, HANDOFF update, `.env.example` finalize, git tag `v0.1.0` | README walkthrough works from clean clone; checklist pass done; `npm run check` green | `npm run check`; README walkthrough | |

Rules for executors: one batch per commit; do not redesign — if a batch seems
wrong, stop and escalate; keep `npm run check` green at every commit; user
data rendering via `textContent` only.

## 11. Milestone gates

| Gate | When | Who | What is checked |
| --- | --- | --- | --- |
| G0 | now | **user** | review this PLAN + scaffold; approve to start B2 |
| G1 | after B3 | reviewer (free) | API/sync contract, auth posture, XSS rule adherence; manual 2-tab sync test |
| G2 | after B5 | **user** | real Android device: install PWA, two devices shopping concurrently offline/online |
| G3 | after B6 | reviewer (free) + user | final acceptance, README walkthrough |

Manual frontier review (user's call, costs cloud quota): only if G1/G2 surface
an invariant local judgment can't settle (e.g., surprising offline conflict
behavior). Nothing else warrants it.

## 12. Risks & rollback

| Risk | Mitigation | Rollback |
| --- | --- | --- |
| `node:sqlite` API gaps/quirks (P4) | `db.ts` is the single adapter boundary; all queries centralized | swap to `better-sqlite3` (one file rewrite) |
| Hono as dep (P5) | tiny, pinned in package.json | raw `node:http` port (~150 LOC, routes unchanged) |
| SSE buffered by reverse proxy | `X-Accel-Buffering: no`; README proxy config; test on LAN first | fall back to 2 s polling (client flag) |
| Offline outbox conflicts (P6) | best-effort + documented LWW; additive checklist ops rarely conflict | disable outbox flag; server-authoritative UI |
| Data loss | single SQLite file; WAL; README backup = copy file while server stopped (or `.backup`) | restore file |
| Scope creep into CRDT/multi-user | non-goals section; batches are bounded | — |

Rollback for any regression: `git revert` the batch commit (one commit per
batch). DB migrations: none needed yet — schema is created `IF NOT EXISTS`;
if B2+ needs migration, add a `meta.schema_version` guard in `db.ts`.

## 13. Decision status (updated after G0 review, 2026-12-19)

**Resolved by user:**

| # | Topic | Outcome |
| --- | --- | --- |
| P1 | Auth model | Per-user accounts + private notes (§3, §5.1–5.3). Replaces the shared-password design. |
| P2 | Conflict semantics | Server-authoritative row-atomic ops; all scenarios settled in §7.1. LWW only for same-field text edits. |
| P5 | HTTP framework | Hono confirmed. |
| P6 | Offline outbox | Best-effort replay confirmed. |
| P7 | Hosting/HTTPS | Tailscale — `tailscale serve`, automatic HTTPS, no open ports. README documents it (B6). |
| P9 | Testing | Unit/API tests only; no browser automation. Keep the app small. |
| — | Brute force | 3 free failures, then 5-min lockout per further failure, per username (§5.4). |

**Accepted defaults (low risk, no action needed):**

| # | Default | Why it's safe |
| --- | --- | --- |
| P3 | Refetch-on-event sync (no payload diffing) | Extra GETs are trivial on a tailnet/LAN; clients are always consistent. |
| P4 | Built-in `node:sqlite` | `db.ts` is the only adapter; swapping to better-sqlite3 is a one-file change if ever needed. |
| P8 | Icons from a generated-PNG script | `public/icons/*` can be swapped by hand any time. |

**Open questions: none.** The G0 gate is now just: user approves → start B2.