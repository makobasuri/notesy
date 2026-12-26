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
  people *(SUPERSEDED by v0.4 §16 — explicit per-user sharing is now a goal)*,
  per-document edit permissions *(revised by §16.2 — RW access is a single
  grant)*, CRDT/offline-first merge semantics, mobile-native apps, encryption
  at rest, full-text search (cheap LIKE-based search may be added later if
  asked).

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
   **SUPERSEDED for v0.4 by §16.2:** the `private` flag is replaced by an
   explicit per-user RW access list (`doc_access`); the 404-never-403 rule
   carries over in ACL form.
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

---

## 14. v0.2 plan — performance & checklist UX (2026-12-22)

User-reported issues after running v0.1.0 on the NAS + Android. Four issues;
issue 1 is split into diagnosis + fix batches. **Gate model: the user gives a
go/no-go after each issue (G4–G7 below); no batch starts before the previous
issue is accepted.** Conventions from §10 and HANDOFF apply unchanged
(one batch per commit, `npm run check` green, textContent-only, no inline
styles, no new runtime deps unless stated here).

### 14.1 Issue 1 — Performance on the NAS (batches B7 + B8, optional B9)

**Analysis (architect, 2026-12-22).** The bottleneck is *not* the database.
The data set is tiny (household: dozens of docs, hundreds of items); local
probe baseline (§14.8) shows every read/write at ~1 ms and the SSE echo at
~9 ms. What actually makes every action feel laggy is the interaction pattern:

1. **Every mutation costs 2+ network round-trips**: the mutation itself, then
   an SSE echo of *our own* change, which triggers a full-view refetch
   (`getDoc` + `listItems` **sequentially**, then `replaceChildren` of the
   whole view). On the phone→tailscale→NAS path each round-trip is the
   dominant cost.
2. **Full DOM rebuild per echo**: toggle/delete/add each rebuild the entire
   view — visible flicker and CPU on the phone, plus focus/caret juggling.
3. **Typing**: autosave is already debounced (500 ms), but each save's SSE
   echo refetches and rebuilds the editor while the user is still typing —
   the "unresponsive input" feeling. The debounce exists; what's missing is
   *not refetching into the field you're editing*.
4. NAS-specific unknowns (tailscale serve overhead, CPU-bound Node on a slow
   box, disk) — **measure before assuming** (B7).

**Decision D1 — no Rust/redb rewrite (PROVISIONAL — reviewer confirms).**
A Rust backend with redb would not be noticeably faster for this workload:
(a) the DB is not the bottleneck (probe numbers above; B7 will confirm on the
NAS); (b) redb is an embedded single-writer store — we would still have to
build an HTTP/SSE layer from scratch, i.e. replace the *cheap* part and
rewrite the *expensive* part; (c) it doubles the toolchain (Rust cross-compile
in the NAS Docker image) against the repo's "keep deps minimal" rule; (d)
the lag is client-side interaction design, which no backend swap fixes.
**What would reopen it:** B7 numbers showing server-side handling (not
network/DOM) dominates — e.g. item writes >100 ms p95 on the NAS at idle.
Escalate to the user before any stack change.

**B7 — Diagnose (measure, don't guess).** Run `scripts/perf-probe.mjs`
(scaffold, committed) on the NAS twice: against `http://127.0.0.1:3717`
inside/next to the container (server baseline) and against the
`https://<host>.ts.net` URL (tailscale-serve path); record both tables in
HANDOFF.md with the user's phone-observed feel. Acceptance: two number tables
+ a one-paragraph verdict (server-bound vs network/serve-bound vs client-bound)
in HANDOFF.md. Verify: probe exits 0 on both runs. No code changes to the app.
*Gate before B8: user confirms numbers; if verdict is server-bound, reviewer
re-checks D1 before proceeding.*

**B8 — Client responsiveness (the actual fix).** All changes in
`src/client/main.ts` (+ `api.ts` if a helper is cleaner):

- **Self-echo suppression**: module-level `Map<string, number>` of
  `itemId`/`docId` → timestamp, marked on every mutation this client sends;
  the SSE `onEvent` handler skips the resync when the event matches an own
  mutation newer than 5 s (TTL constant `ECHO_SUPPRESS_MS = 5000`, and the
  entry is deleted on match). Events from *other* devices still resync.
  Known trade-off: if the server mutated something differently, the UI stays
  stale until the next event or navigation — acceptable under §7.1 LWW model.
- **In-place item updates, no refetch**: toggle → flip the row's `done` class
  + update the progress header text/`value` attribute in place (no `resync()`);
  delete → remove the row node + update counts in place; add → on the 201
  response (which already returns the `Item`), swap the temp row for the real
  row in place instead of `resync()`. Keep `resync()` only for events from
  other devices and outbox flushes.
- **Parallel view fetches**: `docView` currently awaits `getDoc` then
  `listItems` sequentially — fetch both with `Promise.all`.
- **Don't refetch into the field you're editing**: skip a resync while the
  focused element is the title input or note textarea of the current doc
  (the debounced save is the source of truth until blur); re-render normally
  on blur. (Reuse the existing `captureFocus` helpers' domain knowledge;
  simplest correct form: check `document.activeElement` class in the SSE
  handler.)
- Manual acceptance (phone or devtools throttling): toggling an item causes
  exactly one network request (the PATCH) and zero full-view rebuilds;
  deleting likewise; typing in a note produces no view rebuild between saves;
  second browser tab still updates live. Verify: `npm run check` exit 0 +
  the manual protocol above (report actual observations, no browser
  automation per P9).

**B9 — (conditional) server/infra follow-ups. ONLY if B7 verdict is
server-bound** (e.g. prepared-statement caching in `db.ts`, `busy_timeout`,
or tailscale serve tuning). Do not pre-build; if B7 says network/client-bound
(likely), B9 is cancelled and the go moves to issue 2.

### 14.2 Issue 2 — Remove the clear-done confirmation (batch B10)

The user does not want a dialog before "Clear done". `src/client/main.ts`
`clearDone()` (~line 389): delete the `confirm(...)` line; keep the
`done.length === 0` guard. Everything else (offline queue path, toast,
`Promise.allSettled` + error toast) stays. Also drop the confirmation mention
in §6 if it names one (grep first). Acceptance: clicking "Clear done (n)"
deletes immediately; errors still toast; offline still queues. Verify:
`npm run check` + manual click. NOTE: the *document* delete `confirm()` stays
(out of scope — user asked only about clear-done; decision D5).

### 14.3 Issue 3 — Logo SVG breaks the header on some Android phones (batch B11)

Root cause: the logo mark is an inline SVG with **fixed pixel attributes**
(`width="23" height="22"`) plus `transform: scale(1.4)` in CSS
(`public/index.html` line 15, `public/styles.css` `.logo-mark`). It does not
scale with the surrounding text metrics, so on phones with different font
rendering/size (Roboto, large accessibility font) it overflows and the flex
topbar wraps/breaks.

Fix (both files):

- `index.html`: remove the `width`/`height` attributes from the logo SVG
  (keep `viewBox` — CSS sizes it).
- `styles.css` `.logo-mark`: size in `em` so it tracks the word
  (`height: 1.05em; width: auto;`), drop the `transform: scale(1.4)` (fold
  the visual size into the em value), keep baseline `vertical-align` but
  express it in `em` too (e.g. `-0.12em`) — verify visually at 100% and 150%
  font scale.
- Defensive header rules: `.logo { white-space: nowrap; }`, `.topbar {
  flex-wrap: wrap; row-gap: 4px; }` so a worst case wraps *between* topbar
  groups instead of shattering the word.
- Acceptance: at 320 px viewport width AND browser font-size 150%, the header
  renders on one line, no horizontal overflow (check
  `document.documentElement.scrollWidth <= window.innerWidth` in devtools),
  and the mark sits on the baseline like the "o" it replaces. Verify:
  `npm run check` (CSS/HTML untouched by build, but keep the gate green) +
  the devtools check + **user confirms on the offending Android phone** (part
  of gate G6).

### 14.4 Issue 4 — Edit checklist item text after adding (batch B12)

Server already supports it: `PATCH /api/items/:id` accepts `text`
(`UpdateItemBody`, `store.updateItem`, empties rejected with 400). Pin it
with a test if `test/api.test.ts` doesn't already (grep for a text-PATCH
case; add one if missing — small).

Client (`src/client/main.ts` `itemRow` + `styles.css`), decision D4:
**single tap on the item text swaps it into an inline edit input.**

- Tap `.item-text` → replace the span with an `<input class="item-edit">`
  prefilled with the text (autofocus, select-all not required).
- Enter or blur → commit if trimmed text is non-empty and changed:
  optimistic span update + `api.updateItem(id, { text })` via the standard
  `queueIfOffline` path; on error revert + toast. Empty-after-trim → cancel
  silently (server 400s on empty; don't send).
- Escape → cancel, no write.
- While an edit input is focused, the B8 "skip resync" rule must also apply
  (add `.item-edit` to the skip set) — a remote echo must not eat the edit.
- Row layout stays ≥44 px targets; no layout shift on swap (input gets the
  same flex box as the span).
- Acceptance: edit works online, offline (queues), error-reverts; tapping the
  checkbox still toggles (text tap no longer risks toggling — it never did);
  `npm run check` + new server test if added + manual protocol.

### 14.5 Issue 5 — Reorder checklist items (batches B13 server + B14 client)

Good news: **no migration needed** — `items.position` and
`idx_items_doc(doc_id, position)` already exist and `listItems` orders by
`position, created_at`.

**B13 — Reorder API (server + tests).** Decision D2: one atomic bulk endpoint
(per-item position PATCHes were rejected: N round-trips on a slow link, no
atomicity, racy positions).

- `src/shared/types.ts`: add `ReorderItemsBody { ids: string[] }` and the SSE
  event variant `{ type: 'items.reorder'; docId: string }` (types-only rule
  unchanged).
- `src/server/db.ts`: `reorderItems(db, docId, ids)` — inside one transaction
  (`BEGIN`/`COMMIT` via `raw.exec`), assign `position = index` to each id;
  returns `false` when the id set is not an exact permutation of the doc's
  current items (no partial writes).
- `src/server/app.ts`: `PATCH /api/docs/:id/items/reorder` — session gate +
  `canAccessDoc` (404 pattern), body validation (`ids`: array of strings,
  length ≤ 500 → else 400), on success publish `items.reorder` and return 204.
  Register it *before* any conflicting `:id` routes if ordering matters (it
  doesn't — distinct path shape, but keep the items block together).
- `test/api.test.ts`: permutation success (positions + event via hub), wrong
  set → 400, foreign/inaccessible doc → 404, empty array → 400.
- Verify: `npm run check` (expect existing 28 + ~4 new).

**B14 — Reorder UI (client drag).** Decision D3 (PROVISIONAL): native
Pointer Events long-press drag in a new module `src/client/dnd.ts`
(~150–250 lines) — **no dragula/dependency**. Reasons: dragula ships no TS
types, lives outside the tsc build (script tag + global), and the repo rule
is "runtime deps stay minimal"; pointer events are built into every target
browser (Chrome Android). *If the user insists on dragula, say so at gate
G5 — cost is one `<script>` tag + a `d.ts` shim; the rest of the batch is
unchanged.*

- Row layout change: a drag handle button (≡ icon, 44 px, `title="Drag to
  reorder"`) inserted **left of the ✕ delete button** (user's suggestion).
- Interaction: pointerdown on handle + hold 300 ms → "lift" (row gets
  `.item-lifted`: elevated, `navigator.vibrate(30)` if available) →
  `pointermove` with `setPointerCapture` reorders by comparing the pointer Y
  against sibling row midpoints (moving the placeholder row in the DOM; the
  handle needs `touch-action: none`, everything else keeps scrolling) →
  `pointerup` commits: optimistic DOM order kept, one
  `PATCH /api/docs/:id/items/reorder` with the full id list (via
  `queueIfOffline` — one outbox entry); on failure revert to the pre-drag
  order + toast.
- Scope limits (documented in code): no auto-scroll near viewport edges
  (household lists are short); no cross-doc drag; concurrent edits on two
  devices resolve last-write-wins per §7.1 (reorder is a whole-list snapshot);
  keyboard reordering not in v1 (known a11y gap, follow-up candidate).
- The `items.reorder` SSE event flows through the existing `onEvent`
  docId-filter → resync automatically; no `sse.ts` change.
- Acceptance: hold-lift-drag-drop reorders on the phone; order persists
  across reload; failed reorder reverts; list still scrolls normally when not
  dragging; checkbox/delete/edit taps unaffected. Verify: `npm run check` +
  manual phone protocol (user performs it at gate G7).

### 14.6 Batch order & gates

| # | Batch | Issue | Files | Gate after |
| --- | --- | --- | --- | --- |
| B7 | Perf diagnosis (probe runs + HANDOFF tables) | 1 | `scripts/perf-probe.mjs` (done, scaffold), HANDOFF.md | **user go** (numbers + D1 check) |
| B8 | Client responsiveness fixes | 1 | `src/client/main.ts`, maybe `api.ts` | **user go** (G4: feels fast on phone) |
| B9 | (conditional) server/infra, only if B7 says server-bound | 1 | TBD from B7 verdict | reviewer re-check |
| B10 | Remove clear-done confirm | 2 | `src/client/main.ts` | **user go** (G5) |
| B11 | Logo SVG responsive sizing | 3 | `public/index.html`, `public/styles.css` | **user go** (G6: offending phone) |
| B12 | Item text editing | 4 | `src/client/main.ts`, `styles.css`, maybe `test/api.test.ts` | **user go** |
| B13 | Reorder API + tests | 5 | `src/shared/types.ts`, `src/server/db.ts`, `src/server/app.ts`, `test/api.test.ts` | reviewer (free) — API shape D2 |
| B14 | Reorder drag UI | 5 | `src/client/dnd.ts` (new), `src/client/main.ts`, `styles.css` | **user go** (G7: phone test) |

Executor prompts: `prompts/b7-perf-diagnosis-coder.md` is written (worked
example, paste-ready). One prompt per remaining batch is written **as its
gate passes** (keeps prompts aligned with what the previous batch actually
shipped). Each prompt repeats the HARD RULES block from §14 intro.

**Stop rule for executors:** if a batch's acceptance criteria seem wrong or
a design decision above looks broken, stop and escalate — do not improvise.

### 14.7 Provisional decisions needing review

| # | Decision | Status | What could break it / reviewer question |
| --- | --- | --- | --- |
| D1 | No Rust/redb rewrite; fix the client interaction pattern instead (§14.1) | PROVISIONAL | Reopen only if B7 shows server-bound latency >100 ms p95 at idle. User/ruling at B7 gate. |
| D2 | Bulk reorder endpoint `PATCH /api/docs/:id/items/reorder {ids}` + `items.reorder` SSE event | SHIPPED (B13, 2026-12-23) — reviewer sign-off pending | Implemented as specified; alternative was per-item position PATCH (rejected: N round-trips, racy). |
| D3 | Pointer-Events drag, no dragula dependency; 300 ms hold to lift | CONFIRMED 2026-12-23 | User chose native pointer events over dragula at the B10/G5 go. |
| D4 | Tap item text → inline edit (Enter/blur commit, Esc cancel) | PROVISIONAL | Interaction taste; alternative is a dedicated edit button (more chrome, smaller targets). |
| D5 | Document-delete `confirm()` stays; only clear-done loses its confirm | SUPERSEDED 2026-12-23 | User revised: both use the in-app `confirmDialog()`; no native confirm/alert left (HANDOFF B10 revision 2). |
| D6 | Self-echo suppression TTL = 5 s, client-side (no server origin tagging) | PROVISIONAL (low risk) | Stale-until-next-event trade-off documented in B8; server-side origin ids were rejected as over-engineering for 2 devices. |

### 14.8 Scaffold: perf probe (committed with this plan)

`scripts/perf-probe.mjs` — dependency-free, runs against any instance:
`node scripts/perf-probe.mjs --base URL [--user U --pass P] [--n 15]`.
Measures health/static/login/reads/item-write-cycle/**SSE echo latency** and
prints p50/p95/max. Verified locally 2026-12-22 (baseline on this sandbox:
reads ~1 ms, SSE echo p50 9 ms). The B7 executor does *not* write this tool;
they run it on the NAS and record results.

## 15. v0.3 — Table documents + Playwright e2e (2026-12-25)

User request, verbatim (2026-12-25):

> in the notesy app, we need a new kind of document: a table.
> when we first create one, we can go to specify the number of columns and
> their titles. we can reorder, rename and delete columns. then we can add
> rows. we should still be able to reorder, rename, create, and delete
> columns. when a user inputs a url into a column, it should automatically
> get an a tag, with an underlined style, so a viewer can click on it to go
> to that url. if a table column consistently contains numbers (all inputs
> should still be text inputs), we should display sums at the end of the
> table.
> the table should be integrated in the rest of the app, so its style should
> match the overall feel. on mobile, lets go with a card layout for more
> than 3 columns. it should go back to the normal layout, when the number
> of columns go back to >= 3.
> we should integrate playwright and introduce tests that can test the new
> feature. dont make tests for everything yet. just for the new feature

### 15.1 Goal & non-goals

**Goal:** a third document kind, `table`, with first-class column and row
management, URL cells rendered as clickable links, automatic sums for
numeric columns, a mobile card layout, and a Playwright e2e suite covering
this feature.

**Non-goals (explicitly out of scope):**

- Row reordering / row duplication (columns only — as requested).
- Cell types beyond plain text (dates, checkboxes, formulas, per-cell
  types). The user's rule stands: **all inputs stay text inputs**.
- Sorting, filtering, column resizing, cell merging, print/export.
- note ↔ table conversion; partial multi-user editing of a table beyond
  what the existing SSE resync gives (last-write-wins per §7.1).
- e2e tests for existing features (user: "just for the new feature").
- Offline-specific table tests (offline stays a manual/device item, §9).

### 15.2 UX spec (decided — no executor discretion)

**List view:**

- Toolbar gains a third button `+ Table` (appended after `+ Note` /
  `+ Checklist`). Unlike the other two it opens a **setup dialog**, it does
  not create immediately.
- Table doc cards: `badge-table` badge (styled like the existing kind
  badges, accent-2 tone) and meta text `N rows` (uses the new
  `DocSummary.rowCount`).

**Creation — `tableSetupDialog()`** (themed `<dialog>` via the existing
`showModal()` pattern from `confirmDialog`; no inline styles, no native
confirm):

- A "Columns" number input (min 1, max 50, default 3).
- That many title text inputs, prefilled `Column 1` … `Column N`, editable;
  changing the count syncs the list, preserving already-typed titles
  (append new / drop trailing).
- Buttons: Cancel (dismiss) / Create.
- Create → `POST /api/docs { kind: 'table', title: 'Untitled table',
  columns: [...titles] }` → navigate to `#/doc/:id`.
- Offline: the POST goes through `queueIfOffline` (columns ride in the
  body; the outbox replays it); toast "Table queued — syncs when online";
  the doc appears after the post-replay resync. Same contract as the other
  create buttons.

**Doc view (table)** — same title row (autosave title input), private
toggle, save indicator and back link as every other doc kind. Below:

- Toolbar: `[+ Row]` (accent) and `[+ Column]` (ghost).
- The table itself (real `<table>` for semantics/a11y).

**Columns** (all operations must keep working after rows exist —
requirement):

- **Rename:** click/tap the column title → inline text input in the header
  (the B12 `startTextEdit` pattern: Enter/blur commits, Escape cancels,
  empty-after-trim allowed — a column may have an empty title, rendered
  muted as "(untitled)"). Commits `PATCH /api/table-columns/:id {title}`.
- **Reorder:** `‹` / `›` ghost buttons on every header (first column's
  `‹` and last's `›` disabled). A move is an adjacent swap, committed as
  the full ordered id list via the bulk reorder endpoint (B13 pattern:
  optimistic local reorder + re-render, revert + toast on error). One
  mechanism for table AND card mode — no horizontal drag (provisional
  decision P-T1, §15.10).
- **Delete:** `✕` per header → `confirmDialog("Delete column "X" and its
  N value(s)?", {Delete, Cancel})` (column deletion destroys a whole
  column of data). Last remaining column cannot be deleted (server 400;
  the `✕` is disabled in the UI).

**Rows:**

- `[+ Row]` appends an empty row: optimistic temp row (the item-add
  pattern — `data-temp-id`, swapped for the real row on the 201), then
  `POST /api/docs/:id/table/rows`. Offline: queued; post-flush resync is
  the truth.
- Each row has a trailing `✕` cell → `confirmDialog("Delete this row?",
  {Delete, Cancel})` (user decision 2026-12-25, P-T6 revised: row delete
  confirms like column delete — no native confirm, same in-app dialog),
  then optimistic removal, revert + toast on error.
- Empty table state: "No rows yet — add the first one." above the add-row
  affordance.

**Cells:**

- Click/tap a cell → inline text input replaces the value (same in-place
  pattern as item text edit): Enter/blur commits, Escape cancels, no-op
  when unchanged. Commits `PATCH /api/table-rows/:id { cells: { [colId]:
  text } }` — partial upsert of just that cell. Value stored verbatim
  (server does not trim cells; `''` clears).
- `.cell-edit` and `.col-title-edit` join the B8 skip-resync set
  (`isEditingDocFields`) so a remote echo can't eat an open edit.

**URL cells:** when the cell text trimmed parses via `new URL()` with
protocol `http:` or `https:`, render `<a class="cell-link" href=…
target="_blank" rel="noopener noreferrer">` instead of plain text. The
anchor is **underlined** (`.cell-link { text-decoration: underline; }` +
accent color — the user asked for the underline explicitly). Whole-cell
matching only — no mid-text auto-linking, no bare `www.` prefixes (P-T4).
Non-matching text renders exactly as typed. Link detection is client-side
render-time only; the server stores text either way.

**Sums** (user-revised 2026-12-25, P-T2): a column qualifies when **at
least one cell is numeric and the numeric cells are a strict majority of
the non-empty cells** (`numericCount > nonEmptyCount / 2`). Empty and
non-numeric cells are ignored — they neither disqualify nor contribute.
The sum adds up **only the numeric cells**. Numeric test per cell:
`Number(trimmed)` finite (so `-5`, `.5`, `1e3` qualify). Examples:
`[1, 2, "abc"]` → qualifies, sum 3 · `[1, "abc"]` → no sum (1 of 2 is not
a majority) · `[1, 2, 3, "abc"]` → qualifies, sum 6. When ≥ 1 column
qualifies, a `<tfoot>` row renders: first cell labeled "Sum", each
qualifying column shows its total formatted as
`Math.round(sum * 1e6) / 1e6` (kills 0.1+0.2 float noise). Sums recompute
on every local model change (cell edit, row add/delete, resync) — pure
derived data, nothing stored.

**Mobile card layout:**

- Viewport ≤ 640 px AND columns > 3 → each row renders as a **card**:
  fields stacked vertically, each field = label row (column title + small
  `‹ ›` move buttons + nothing else) over the value (tap → inline edit as
  in table mode); a `✕` sits on the card. Sums render as a final "Sum"
  card (label + value per qualifying column).
- Columns ≤ 3 → normal table layout at any viewport. Desktop never shows
  cards. (The request's "go back to the normal layout when the number of
  columns go back to >= 3" is read as "<= 3" — P-T3.)
- Mechanism: JS toggles an `.is-cards` class on `.table-view` when
  `matchMedia('(max-width: 640px)').matches && columns > 3`; a
  `matchMedia` change listener re-renders on viewport changes; column
  count changes re-render anyway. CSS hides whichever mode is inactive
  (`display: none` — also removes it from the a11y tree). 640 px chosen
  over the checklist's 480 px because tables get cramped earlier (P-T3).

### 15.3 Data model (SQL + the one migration v0.3 needs)

New tables (additive — **already committed in the T0 scaffold**, so T1
does not touch SCHEMA_SQL for these):

```sql
table_columns(id TEXT PK, doc_id TEXT NOT NULL REFERENCES docs(id) ON DELETE CASCADE,
              title TEXT NOT NULL DEFAULT '', position INTEGER NOT NULL,
              created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)
-- index: table_columns(doc_id, position)
table_rows(id TEXT PK, doc_id TEXT NOT NULL REFERENCES docs(id) ON DELETE CASCADE,
           position INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)
-- index: table_rows(doc_id, position)
table_cells(row_id TEXT NOT NULL REFERENCES table_rows(id) ON DELETE CASCADE,
            column_id TEXT NOT NULL REFERENCES table_columns(id) ON DELETE CASCADE,
            value TEXT NOT NULL DEFAULT '', PRIMARY KEY (row_id, column_id))
```

Cascade rules (FKs ON — no cleanup code needed): doc delete → columns +
rows; row delete → its cells; column delete → that column's cells.

**Migration v1→v2 (T1, in `db.ts`):** the existing `docs.kind` CHECK
constraint only allows `'note','checklist'` — SQLite can't ALTER a CHECK,
so `openDb` gains a guarded migration, the first real one in this project
(PLAN §12 anticipated exactly this):

1. Read `meta.schema_version` (absent → treat as 1).
2. If < 2, inside one `BEGIN`/`COMMIT`: create `docs_v2` with the same
   columns but `CHECK (kind IN ('note','checklist','table'))`,
   `INSERT INTO docs_v2 SELECT … FROM docs`, `DROP TABLE docs`,
   `ALTER TABLE docs_v2 RENAME TO docs`, recreate `idx` if any, set
   `meta.schema_version = 2`.
3. `SCHEMA_SQL` keeps running `IF NOT EXISTS` after/before — idempotent
   either way; a fresh DB just lands at version 2 directly.

**Pre-v0.3-deploy note (HANDOFF/README):** back up `data/notesy.db` before
the first v0.3 server start — the docs rebuild is the riskiest operation
in the release (mitigated: transaction + T1 migration test; see §15.9).

**Permissions safety (the recurring SQLITE_READONLY problem — HANDOFF
"Environment quirks", hit twice: pre-2026-12-23 and at the B12 test):**
SQLite DDL is transactional, so if the rebuild hits EPERM/SQLITE_READONLY
mid-way (mixed-uid `data/` ownership; `-wal`/`-shm` recreated 0644 by
whichever uid connects), the whole migration ROLLBACKs — the DB stays
exactly at v1 and a retry after fixing ownership is safe (no half-state).
Operating rules:

1. **Dry-run on a copy first:** T1 byte-copies the live `data/notesy.db`
   (+ `-wal`/`-shm`) to a scratch location, runs `openDb` against the copy,
   verifies old docs/items intact and `kind='table'` accepted — before any
   production start. (The copy only needs read access; agent-side writes
   to the live set are exactly what broke before.)
2. **One uid owns a start cycle:** no agent-side server and the user's
   server against the live DB concurrently. All agent-side verification
   uses scratch DBs (`:memory:` in unit tests, `data/e2e.db` in e2e).
3. If SQLITE_READONLY recurs on the live DB: `ls -la data/` + `getfacl`,
   re-chmod the trio 664 as owner, or move the set aside + restore the
   backup (HANDOFF quirk section has the full recipe).

`DocSummary` gains `rowCount` (COUNT of `table_rows`; 0 for
notes/checklists) — **committed in T0** (schema subquery + mapping).

### 15.4 API contract (all table routes)

Conventions unchanged: `{error}` JSON bodies, session gate, visibility =
404-never-403 via the parent doc (§5.3), 64 KB body cap, `application/json`
required on JSON bodies (§5.5). "Table doc" means the parent doc has
`kind = 'table'`; routes that require it 400 with `doc is not a table`
otherwise (a wrong-kind doc is not an access question — it exists, §5.3).

| Method & path | Body | Returns | Rules |
| --- | --- | --- | --- |
| POST `/api/docs` | `CreateDocBody` + `columns?: string[]` | `Doc` 201 | kind ∈ note\|checklist\|table. `columns`: array of strings, 1..50, each trimmed (empty allowed); absent → one empty-title column. Only for kind=table (ignored/400 for others? → **400 if columns present on a non-table kind**) |
| GET `/api/docs/:id/table` | — | `TableData` 200 | columns by position, rows by position, `cells` = Record<colId, text> (missing key = empty). 404 inaccessible / 400 wrong kind |
| POST `/api/docs/:id/table/columns` | `{title?: string}` | `TableColumn` 201 | append at max position+1; title trimmed (empty allowed); 400 when already 50 columns |
| PATCH `/api/table-columns/:id` | `{title: string}` | `TableColumn` | rename; `title` required (string, may be empty); trimmed |
| DELETE `/api/table-columns/:id` | — | 204 | 400 when it is the doc's last column; cells cascade |
| PATCH `/api/docs/:id/table/columns/reorder` | `{ids: string[]}` | 204 | exact permutation of the doc's column ids (mirror of B13 `reorderItems`: length + set + no duplicates, else 400, nothing written); ≤ 500 |
| POST `/api/docs/:id/table/rows` | none | `TableRow` 201 | append empty row (`cells: {}`) at max position+1 |
| PATCH `/api/table-rows/:id` | `{cells: Record<string,string>}` | `TableRow` | partial upsert: every key must be a column id of this row's table (unknown key → 400); values stored verbatim (strings; `''` clears); non-string value → 400 |
| DELETE `/api/table-rows/:id` | — | 204 | cells cascade |

**SSE:** every table mutation publishes `{type: 'doc.upsert', docId}` —
**no new event types**; `sse.ts` is untouched. Clients refetch the view
(the existing §7 pattern). Echo suppression: the client marks `doc:<id>`
(same trade-off class as B14/D6 — other doc-level events on this doc
within 5 s are suppressed too; documented, accepted).

**db.ts function set (T1)** — pure arrow functions over the connection,
same style as the rest: `listTable(db, docId): TableData`,
`createColumn(db, docId, title)`, `updateColumn(db, columnId, title)`,
`deleteColumn(db, columnId)`, `reorderColumns(db, docId, ids)`,
`createRow(db, docId)`, `updateRowCells(db, rowId, cells)`,
`deleteRow(db, rowId)`, plus id→docId resolvers (`getDocIdForColumn`,
`getDocIdForRow`) mirroring `getDocIdForItem`, and `createDoc` extended to
accept `columns` (creates them in the same call). `getDoc`/`listDocs`
already work (T0).

### 15.5 Client design (T2)

All table UI lives in **`src/client/main.ts`** (the `checklistView`
precedent — only pointer *mechanics* ever went into their own module;
main.ts grows to ~1500 lines, accepted). New section
`// --- table view (v0.3, PLAN §15) ---` containing:

- `tableSetupDialog(onCreate: (columns: string[]) => void)` — §15.2.
- `tableView(doc: Doc, data: TableData): HTMLElement` — local model
  (`columns`, `rows`) as the view's source of truth (B8 pattern): every
  mutation updates the local model + DOM, sends via the standard
  `queueIfOffline` → `markOwnMutation` → api path, reverts + toasts on
  error. Success costs no refetch (echo suppressed).
- Pure helpers (copy the functional style — arrow consts, map/filter):
  `isUrlCell(text): URL | null`, `isNumericColumn(rows, columnId): boolean`,
  `columnSum(rows, columnId): number`, `formatSum(sum): string`.
- Patterns to copy, not reinvent: `itemRow`/`startTextEdit` (inline edit),
  the item-add optimistic flow (temp row → 201 swap), `commitReorder`
  (bulk reorder + revert), `confirmDialog`, `queueIfOffline`.
- `docView` branch: `kind === 'table'` →
  `Promise.all([api.getDoc(id), api.getTable(id)])` → `tableView`; the
  items call is not made for tables. `api.ts` gains `getTable` (+ any
  column/row/cell helpers as thin fetch wrappers — keep them there like
  the rest).
- `docCard` meta: `kind === 'table'` → `${rowCount} row${s}`; badge
  `badge-table`.
- `isEditingDocFields` += `.cell-edit`, `.col-title-edit`.
- `newDocToolbar`: `+ Table` button → setup dialog (§15.2).
- `public/sw.js`: CACHE → `notesy-shell-v5` (shell changed — HANDOFF
  convention).
- **No inline styles, ever** (user rule; CSP `style-src 'self'`): all
  table CSS in `public/styles.css` using the existing `:root` tokens
  (`--panel`, `--panel-2`, `--border`, `--accent`, `--accent-2`,
  `--muted`, `--danger`, `--radius`). Table chrome mirrors the checklist:
  panel backgrounds, border rows, 44 px touch targets on mobile,
  `prefers-reduced-motion` gate on any animation.

**DOM contract (stable selectors — the e2e specs in T3 rely on these):**

| Node | Selector |
| --- | --- |
| view root | `.table-view[data-cols="<n>"]` (+ `.is-cards` in card mode) |
| toolbar | `.btn-add-row`, `.btn-add-column` |
| column header | `th.table-col[data-col-id="<id>"]` |
| column title (click→rename) | `.col-title` (edit input: `.col-title-edit`) |
| column move / delete | `.btn-col-move-left`, `.btn-col-move-right`, `.btn-col-delete` |
| row | `tr.table-row[data-row-id="<id>"]` (card: `.table-card[data-row-id]`) |
| cell | `td.table-cell[data-cell="<colId>"]` → `.cell-text` / `a.cell-link` / input `.cell-edit` |
| row delete | `.btn-row-delete` |
| filler | `th.table-filler` (thead) / `td.table-filler` (tfoot) — empty, spans the row-delete column so header/footer bands extend across it (user 2026-12-26) |
| sums | `tfoot .table-sums` — one cell per column (`td[data-col]`, no label column); qualifying: `.sum-hint` ("sum") + `.sum-value`; card mode: `.table-sums-card` |
| card field | `.table-card-field` → `.card-field-label` (+ `.card-field-move-left/right`), `.card-field-value` |
| setup dialog | `.table-setup-dialog` with `#setup-columns` (count input), `.setup-col-title` inputs, buttons "Cancel"/"Create" |
| empty state | `.empty` with the §15.2 text |

### 15.6 Playwright integration (T0 scaffold — committed & verified)

- `@playwright/test` 1.66.1 (devDependency, pinned via lockfile). One
  project: desktop Chromium. `fullyParallel: false`, `workers: 1` (one
  seeded user + one scratch DB).
- `playwright.config.ts` — `webServer` starts `scripts/e2e-server.mjs`
  (scratch `data/e2e.db` recreated per run, seeded user `e2e` /
  `e2e-password`, throwaway in-code secret; real `data/notesy.db` never
  touched) on port 3799 (`E2E_PORT` overridable), waits for
  `/api/health`, `reuseExistingServer` locally.
- `e2e/*.ts` is **outside** tsconfig's include (Playwright transpiles its
  own TS; `tsc --noEmit` does not see it; the `npm test` glob
  `dist/test/*.test.js` is unaffected). Specs import `test`/`expect` from
  `./fixtures.js`.
- `e2e/fixtures.ts` — the one non-trivial piece: an auto-fixture forcing
  `navigator.onLine === true` via `addInitScript`. Reason (verified
  2026-12-25): headless Chromium in restricted containers reports
  `onLine === false` although HTTP works — the client then routes every
  mutation into the offline outbox and UI-flow tests fail. The fixture
  makes the online path deterministic on any host. Offline behaviour
  stays manual (§9).
- `e2e/smoke.spec.ts` — the **worked example**: login → create note →
  assert list. Pattern notes for T3 in its header comment (fresh docs per
  spec, role/label selectors first, no sleeps, reload-to-prove-persistence
  at the end of mutation specs).
- Scripts: `npm run e2e` (= `npm run build && playwright test`),
  `npm run e2e:install` (= `playwright install chromium`). `npm run check`
  deliberately stays browser-free (P-T5).
- `.gitignore`: `test-results/`, `playwright-report/`, `blob-report/`,
  `playwright/.cache/`.
- **Sandbox quirk (documented so nobody panics):** this sandbox's proxy
  blocks the Playwright browser CDNs (`cdn.playwright.dev`,
  `playwright.azureedge.net` → "blocked-by-allowlist"), so
  `npx playwright install` fails HERE; the Chromium binaries were placed
  manually into `~/.cache/ms-playwright/` (`chromium-1260/chrome-linux64/`
  from the chrome-for-testing CDN, which IS reachable, plus
  `chromium_headless_shell-1260/chrome-headless-shell-linux64/`). Full
  Chromium (`channel: 'chromium'`) cannot run here at all (socket() EPERM
  on the process-singleton socket) — headless-shell only. On any normal
  machine `npm run e2e:install` just works. Verified 2026-12-25:
  `npm run check` 38/38, `npm run e2e` 1/1 green.

### 15.7 Batches (ordered; no design decisions left open)

Rules for executors (unchanged from §10): one batch per commit; do not
redesign — if a batch seems wrong, stop and escalate; keep
`npm run check` green at every commit; user data renders via `textContent`
only; functional style. Update the HANDOFF status line in each batch's
commit.

| # | Batch | Files | Acceptance criteria | Verify |
| --- | --- | --- | --- | --- |
| T1 | Server: table model + API + migration | `src/server/db.ts` (migration v1→v2 per §15.3; the §15.4 function set), `src/server/app.ts` (the 9 routes per §15.4 + `kind` validation update + `doc.upsert` publishes), `test/table.test.ts` (new: endpoint contract incl. validation 400s, visibility 404s, reorder-permutation, last-column 400, rowCount, cascade on doc/row/column delete; plus ONE migration test: v1 fixture DB with a note + checklist survives `openDb` and accepts a table doc) | all §15.4 rows implemented exactly; migration idempotent + tested; **dry-run per §15.3: byte-copy of the live `data/notesy.db` migrated in a scratch location, docs/items intact + table accepted (recorded in HANDOFF)**; existing 38 tests stay green; new tests cover every route's happy + primary error path | `npm run check` exit 0 |
| T2 | Client: table UI | `src/client/main.ts` (§15.5 — dialog, tableView, helpers, toolbar, docCard meta, skip-resync set), `src/client/api.ts` (table fetch/mutation wrappers), `public/styles.css` (table + card styles, tokens only, no inline styles), `public/sw.js` (cache v5) | §15.2 UX complete incl. URL links (underlined), sums, ‹ › reorder, inline rename/edit, card mode >3 cols ≤640 px; offline queueing works for every table mutation (queueIfOffline path); check green; e2e smoke green | `npm run check` + `npm run e2e` (smoke) + manual: create table, all column ops, rows, URL cell, sums; 390 px viewport card mode |
| T3 | E2E: table feature specs + docs wrap-up | `e2e/table.spec.ts` (new), `e2e/helpers.ts` if a login helper earns its place; `HANDOFF.md` + `README.md` (table feature, `npm run e2e`, migration backup note) | specs green, covering: (1) setup dialog creates table w/ N titled columns; (2) column rename/add/delete (+ last-column guard); (3) column reorder persists across reload; (4) add row + cell edit + reload persistence; (5) URL cell → `a.cell-link` with correct href + computed `text-decoration-line: underline`; (6) numeric column → Sum row with correct total; mixed column → no sum; (7) 390 px viewport: 4 cols → cards, 3 cols → table; (8) delete row (through the confirm dialog). Selectors per §15.5 DOM contract. No tests outside the table feature | `npm run e2e` exit 0; `npm run check` exit 0 |

Gate cadence: GT1 after T1 (reviewer), GT2 after T2 (user manual), GT3
after T3 (reviewer + user) — §15.8. T2 may not start before GT1 passes
(server contract is its foundation); T3 may be written in parallel with
T2's tail but runs against T2's build.

### 15.8 Milestone gates

| Gate | When | Who | What is checked |
| --- | --- | --- | --- |
| GT1 | after T1 | reviewer (free) | API contract matches §15.4 exactly; migration test + idempotency; visibility 404s; `npm run check` evidence (full output, fail count) |
| GT2 | after T2 | **user** (manual) | real feel on phone + desktop: card threshold, button placement, link/sum readability — the visual decisions live here; `npm run check` + smoke green |
| GT3 | after T3 | reviewer (free) + **user** | `npm run e2e` full-suite green + user acceptance on device (create/reorder/sum/links/cards) |

Frontier review (user's call, cloud quota): only if GT1 surfaces a
migration or visibility invariant local judgment can't settle. Nothing
else warrants it.

### 15.9 Risks & rollback

| Risk | Mitigation | Rollback |
| --- | --- | --- |
| docs-table rebuild migration corrupts/loses data | single transaction; T1 migration test (v1 fixture: note + checklist preserved, table accepted); **back up `data/notesy.db` before first v0.3 start** (README/HANDOFF note) | restore the backup; `git revert` T1 |
| Migration hits SQLITE_READONLY/EPERM on the live DB (mixed-uid `data/`, the twice-hit HANDOFF quirk) | SQLite DDL is transactional → atomic rollback, retry-safe (§15.3); T1 dry-run on a byte-copy of the live DB before any production start; one-uid-per-start-cycle rule | fix ownership (chmod 664 trio per HANDOFF recipe) + retry; restore backup in the worst case |
| main.ts growth hurts reviewability | table section self-contained, pure helpers separated; T2 is one commit = one revert | `git revert` T2 |
| e2e flakiness (SSE echoes, timing) | serial workers; `expect` auto-retries, zero sleeps; scratch DB per run; `forceOnline` fixture kills the onLine quirk | fix forward in T3; e2e never blocks `npm run check` (P-T5) |
| Browser CDN blocked on some hosts (this sandbox) | `npm run e2e:install` documented; sandbox uses the manual `~/.cache/ms-playwright` placement (§15.6) | run e2e on a host with CDN access |
| 50-column cap / 64 KB body interplay (wide tables offline) | cells are small; reorder capped at 500 ids; body cap already enforced (§5.6) | raise cap in a follow-up batch if real data hits it |

### 15.10 Provisional decisions needing review

| # | Decision | Status / what could break it |
| --- | --- | --- |
| P-T1 | Column reorder via `‹ ›` buttons (one mechanism, table + card mode) — NOT drag | **CONFIRMED 2026-12-25** ("ok"). Drag remains a possible follow-up. |
| P-T2 | Sum rule | **REVISED + CONFIRMED 2026-12-25**: "sum everything up, when most cells are numeric, ignore empty and text" → strict majority of non-empty cells numeric; sum adds only the numeric cells (§15.2). Supersedes the original every-cell rule. |
| P-T3 | Card mode: viewport ≤ 640 px AND columns > 3; back to table at ≤ 3 columns | **CONFIRMED 2026-12-25** ("good catch, lets go with > 3 = card layout") — the "<= 3" reading stands. |
| P-T4 | URL detection: whole-cell trimmed text, absolute http(s) only, opens in new tab (`_blank` + noopener) | **CONFIRMED 2026-12-25** ("ok"). |
| P-T5 | e2e stays OUT of `npm run check` (separate `npm run e2e`) | **CONFIRMED 2026-12-25** ("ok"). |
| P-T6 | Delete confirmations | **REVISED + CONFIRMED 2026-12-25**: row delete ALSO confirms via `confirmDialog` (was: no confirm, item precedent). Column delete keeps its confirm. |
| P-T7 | Setup dialog defaults: 3 columns, titles "Column 1..3", doc title "Untitled table" | PROVISIONAL (no objection raised; low risk, pure defaults). |
| P-T8 | Cell text stored verbatim (no trim); titles ARE trimmed (item precedent) | PROVISIONAL (no objection raised; low risk; one server-side change in T1 if wanted). |

---

## 16. v0.4 — Explicit per-document access, burger menu & pinned documents (2026-12-26)

User request, verbatim (2026-12-26):

> i would like to redesign the privacy/account things and the logout button.
>
> id like new documents to be private on creation, and i would like to be able
> to delibaratly set the users, who can have rw access to them (no separate
> read and write access, just both). its fine for all users to see all other
> users. so the list of users can be a checklist. id like this list to be in a
> modal dialog, like the yes / no delete prompt, with save and cancel for
> button names. the trigger for the modal should be inside a burger menu and a
> button with the title of: "Set Access" or a better, short name if you can
> think of one.
>
> id like the logout button to also be in a burger menue.
>
> lets make a plan for the coder, that it can go through in chunks.

**Follow-up request (2026-12-26), verbatim:**

> these are great. i would also like to be able to pin a or multiple documents
> through the menue. the pinned docs would then be first in the list.

Gate answers the same day: P-A1 "shared with everyone" · P-A2 "yes" · P-A3
"Sharing is ok" · P-A4 "yes" · P-A5–A9 "these are great" (all CONFIRMED —
§16.11). Pin semantics question (per-user vs global): **per-user confirmed**
(P-A10). Full pin design: §16.12 — batch A4; the e2e/docs wrap-up batch is
renumbered A5.

### 16.1 Goal & non-goals

**Goal:** replace the `private` boolean with an explicit per-user **RW access
list**. New docs are private on creation (owner only). The owner grants access
to named users in a checklist modal (Save/Cancel) opened from a **burger
menu**; the same burger menu holds **Log out** (moved off the topbar). Plus
**pinned documents** (added 2026-12-26): pin/unpin any accessible doc from
the burger menu; pinned docs float to the top of the list — per-user
(§16.12, P-A10 confirmed).

**Non-goals (explicitly out of scope):**

- Read-only access tier — access is RW, full stop (user: "no separate read
  and write access, just both").
- Guest/anonymous links, access expiry, audit log of access changes.
- Per-item/per-column permissions (docs are the ACL unit — unchanged).
- UI account management (accounts stay CLI-only, §5.1).
- Global/household-shared pins — pinning is per-user (P-A10, confirmed).
- Changing the §7 sync/conflict model (events still carry ids; clients
  refetch; LWW per §7.1).

**Supersedes:** the `private`-flag semantics of §3/§4/§5.3 (the visibility
rule becomes ACL-based — §16.2) and §1's non-goal "sharing private notes with
specific people" (now a goal). §5.3's 404-never-403 existence-leak rule and
the owner-only privacy-toggle rule carry over in ACL form.

### 16.2 Access model (decided)

1. **ACL table.** `doc_access(doc_id, user_id)` — a grant = a row. A doc is
   accessible iff `owner_id = viewer` **OR** a `doc_access` row exists for
   (doc, viewer). No `private` column anymore; "private" = "zero grants".
   Items/table columns/rows inherit doc visibility exactly as before (no ACL
   on children).
2. **RW is one notion.** A grantee can read, edit title/content, add/toggle/
   delete/edit items, all table ops — and **delete the doc** (P-A2: matches
   the old shared-doc rule "anyone who can access can delete", user decision
   2026-12-20). The owner cannot be removed from their own doc.
3. **Owner-only management.** Only the doc owner may change the access set
   (server: 403 for a grantee who tries; the client hides the trigger from
   non-owners entirely — P-A4). Grantees do not see "Sharing" in their burger
   menu.
4. **Private on creation.** `POST /api/docs` no longer accepts a privacy
   field; every new doc starts with zero grants (owner only). The old
   "Private — only me" checkbox in the doc title row is **removed** — the
   Sharing dialog replaces it (one way to manage access, no dead toggle).
5. **User list is public to signed-in users.** `GET /api/users` returns
   `{id, username}` for every user (never password material). User decision
   2026-12-26: "its fine for all users to see all other users". The dialog
   checklist is fed by this endpoint.
6. **Deletion cascades.** `doc_access` rows cascade on doc delete (owner or
   grantee) and on user delete (`npm run delete-user` needs no change — the
   FK does it). Pinned by a test.
7. **Existing data (migration).** `private = 1` docs → zero grants (unchanged
   behavior). `private = 0` docs → a grant for **every user except the
   owner** — today's "visible to everyone" is preserved and the owner can
   restrict later from the dialog (P-A1, flagged for review; the alternative
   "make everything private" would wipe the household's shared lists).

### 16.3 API contract

Conventions unchanged (§4): JSON bodies, `{error}` + proper status, session
gate, 64 KB cap, `application/json` required (§5.5). Changed/new rows:

| Method & path | Body | Returns | Notes |
| --- | --- | --- | --- |
| GET `/api/users` | — | `User[]` | **new**; any signed-in user; `{id, username}` only, `ORDER BY username` (via existing `store.listUsers`, mapped in the route) |
| PUT `/api/docs/:id/access` | `SetAccessBody {userIds}` | `Doc` 200 | **new**; full-replace of the grant set. Doc missing/inaccessible → **404** (§5.3); accessible but not owner → **403** `only the owner can change access` (the private-toggle 403 precedent). Validation: `userIds` array of strings, length ≤ `MAX_ACCESS_USERS` (50); duplicates silently deduped (set semantics); every id must exist → else 400 `unknown user id`; owner id present → 400 `the owner always has access` (strict — the client never sends it). One transaction: delete-then-insert. Publishes `doc.upsert`. Does **not** bump `docs.updated_at` (an access change shouldn't jump the list — P-A5) |
| POST `/api/docs` | `CreateDocBody` | `Doc` 201 | `private` field **removed** from the body type; docs always start with zero grants |
| PATCH `/api/docs/:id` | `UpdateDocBody` | `Doc` | `private` **removed**; `title`/`content` only; the old owner-only-privacy 403 block is deleted; "nothing to update" = both fields undefined. (A stale queued body carrying `private` hits this 400 path and the outbox drops it with a notice — self-healing, no crash) |
| everything else | — | — | unchanged; the SSE per-subscriber filter (`viewerCanSee` → `canAccessDoc`) becomes ACL-aware automatically |

`Doc` responses now carry `accessUserIds` (grantees, owner excluded, sorted
by username for determinism); `DocSummary` carries `accessCount` (0 = private
→ 🔒 badge). No new SSE event types — `doc.upsert` covers access changes
(§7 pattern: clients refetch; the filter drops revoked users' streams).

Pinning endpoints (`GET /api/pins`, `POST`/`DELETE /api/docs/:id/pin`) and
the `DocSummary.pinned` field: §16.12 (batch A4).

### 16.4 Data model + migration v2→v3

New table (added to `SCHEMA_SQL` with `IF NOT EXISTS` — fresh DBs get it
immediately; the `docs` baseline in `SCHEMA_SQL` **stays at the v1 shape**
including `private`, per the established "fresh DBs run the migration chain"
philosophy from §15.3 — do NOT redefine it here):

```sql
CREATE TABLE IF NOT EXISTS doc_access (
  doc_id TEXT NOT NULL REFERENCES docs(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (doc_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_doc_access_user ON doc_access(user_id);
-- (the user_id index keeps the delete-user FK cascade a lookup, not a scan)
```

**Migration v2→v3** (`migrateV2ToV3` in `db.ts`, guarded by
`meta.schema_version < 3`; `openDb` runs V1ToV2 then V2ToV3 — fresh DBs
converge on v3 exactly as they do on v2 today). Structure mirrors
`migrateV1ToV2` **exactly** (same FKs-OFF-around-transaction pattern — the
probed 2026-12-25 lesson: with FKs ON, `DROP TABLE docs` cascades items and
doc_access away; DDL is transactional, so SQLITE_READONLY mid-way rolls back
cleanly, §15.3 permissions safety):

1. `PRAGMA foreign_keys = OFF`; `BEGIN`.
2. **Backfill while `private` still exists** (parameter = `Date.now()`):
   ```sql
   INSERT INTO doc_access (doc_id, user_id, created_at)
   SELECT d.id, u.id, ? FROM docs d CROSS JOIN users u
   WHERE d.private = 0 AND u.id <> d.owner_id;
   ```
3. **Rebuild docs without `private`** (standard SQLite §4.4 procedure —
   `docs_v3` = v2 columns minus `private`, same `CHECK (kind IN
   ('note','checklist','table'))`; copy; `DROP TABLE docs`; rename).
4. `COMMIT`; `PRAGMA foreign_keys = ON`; `PRAGMA foreign_key_check` → throw
   on any violation (same as V1ToV2); set `meta.schema_version = 3`.

**Operational notes (same protocol as §15.3):** back up `data/notesy.db`
before the first v0.4 server start; A2's acceptance includes a dry-run —
byte-copy the live trio (`notesy.db` + `-wal` + `-shm`) to `/tmp/opencode/`,
run `openDb` against the copy, verify docs/items/tables intact, `schema_version
= 3`, and backfill correct (private doc → no rows; shared doc → rows for all
non-owner users); record the result in HANDOFF. One-uid-per-start-cycle rule.
**The migration is NOT backward-compatible** (the `private` column is gone):
rolling back the A2 commit requires restoring the pre-upgrade DB backup —
documented in §16.10.

### 16.5 Shared type surface (exact — `src/shared/types.ts`)

```ts
export interface Doc {
  id: string;
  kind: DocKind;
  title: string;
  content: string;
  ownerId: string;          // unchanged — creator, always has access
  /** Users granted RW access (owner excluded). Empty = private. §16.2 */
  accessUserIds: string[];  // REPLACES `private: boolean`
  createdAt: number;
  updatedAt: number;
}

export interface DocSummary {
  // ...unchanged fields (ownerName, itemCount, doneCount, rowCount)...
  accessCount: number;      // REPLACES `private: boolean`; 0 → 🔒 badge
}

// CreateDocBody: `private` field REMOVED (docs are private on creation, §16.2.4)
// UpdateDocBody: `private` field REMOVED (title/content only)

/** PUT /api/docs/:id/access — full replacement of the grant set. §16.3 */
export interface SetAccessBody {
  userIds: string[];
}
```

Ripple map (mechanical, no discretion): `db.ts` (`DocRow`, `toDoc`,
`DocListRow`, `LIST_DOCS_SQL`, `createDoc`, `DocPatch`/`updateDoc`),
`auth.ts` (`canAccessDoc`), `app.ts` (create/patch routes), `main.ts`
(`privateToggle` removal, `docCard` badge), tests (see §16.7). The client
never sends `private` anywhere (verified: `newDocToolbar` bodies carry no
privacy field).

### 16.6 Client design

#### Burger menu (A1, extended by A3)

- **Topbar user area** becomes `[profile icon + username] [burger ☰]` — the
  standalone Log out button is gone (user request). Burger: `.btn-burger`,
  44 px target, ghost styling, `aria-label="Menu"`, `aria-haspopup="true"`,
  `aria-expanded`; icon = inline SVG three lines (☰ glyph can render
  inconsistently across phones; the logo's inline-SVG precedent applies —
  P-A9).
- **The menu is built fresh on every burger click** (no stale state): a
  `.burger-menu` panel (`role="menu"`) appended **inside `.user-area`**
  (which gets `position: relative`), `position: absolute; top: calc(100% +
  8px); right: 0`, panel-2 background + border + radius + shadow tokens,
  min-width 180 px, z-index above content. Items are `.menu-item`
  (`role="menuitem"`, 44 px, full-width, text-left, hover tone):
  - `data-action="sharing"` — "Sharing" — **only when** the current doc is
    open AND owned by the current user (A3).
  - `data-action="logout"` — "Log out" — always; runs the **existing logout
    flow verbatim** (`api.logout()` → clear `currentUser`/streams/pending
    maps → SW cache-clear message → `#/` → login). A1 ships the menu with
    this item only.
- **Close behavior:** item click, `Escape`, or a click outside the menu+
  burger (document listener added on open, removed on close). Focus: first
  item focused on open; focus returns to the burger on close. `aria-expanded`
  toggles. No animation needed (skip it — less code, no reduced-motion
  question).

#### Access dialog — "Sharing" (A3)

Themed `<dialog>` + `showModal()` exactly like `confirmDialog`/
`tableSetupDialog` (Escape + backdrop click = cancel; focus trap for free;
no native confirm). Name: **"Sharing"** (menu item + dialog title) — shorter
than "Set Access" and familiar from Google Docs/iOS (P-A3; a rename is a
two-string change if the user objects).

- **Title row:** `Sharing` (h2) + muted line with the doc title.
- **Helper text:** "You always have access to this document. Choose who else
  can view and edit it." (makes the unified RW + owner-implicit rule clear).
- **Checklist:** `GET /api/users`, **excluding the owner**, one
  `.access-row` per user: checkbox + username; pre-checked from
  `doc.accessUserIds`. Scrollable list (`max-height: 50vh; overflow: auto`)
  for households that outgrow one screen.
- **Failure-to-load rule (anti mass-revoke, P-A7):** if the users fetch
  fails, the dialog does **not** open — toast + `reportError` instead. An
  empty-but-rendered checklist with a working Save would revoke everyone.
- **Buttons:** `Cancel` (btn-ghost) and `Save` (btn-accent) — the exact
  names the user asked for. Save focused on open (confirmDialog precedent).
- **Save flow:** collect checked ids; if the set equals `doc.accessUserIds`
  → close silently (no request). Otherwise `queueIfOffline('PUT', …)` first:
  offline → toast "Access queued — syncs when online", close (the widened
  outbox replays it; full-replace semantics make replay LWW-safe per §7.1).
  Online → `markOwnMutation('doc:<id>')` (suppress the `doc.upsert` echo —
  no view rebuild under the dialog), `api.setDocAccess` → success: update
  `currentDoc` from the response, toast "Access saved", close. Error: show
  the server message in a `.access-error` row (`role="alert"`) and **keep the
  dialog open** (login-form precedent — the user can retry without redoing
  the checklist).
- **Current-doc state:** module-level `let currentDoc: Doc | null = null` in
  `main.ts` — reset at the top of every `render()` call and in its catch
  block, set in `docView` after a successful fetch. The burger menu (built
  on click) reads it for the Sharing item; the dialog reads it for the
  initial checklist. Stale-`currentDoc` edge (doc deleted remotely while the
  dialog is open): Save fails 404 → error row → next resync clears it.
  Accepted.

#### Reference sketches (patterns to copy, not reinvent)

Burger menu mechanics (A1):

```ts
const openBurgerMenu = (burger: HTMLButtonElement): void => {
  const menu = element('div', { class: 'burger-menu', role: 'menu' });
  const item = (action: 'logout', label: string): HTMLElement => {
    const el = element('button', {
      class: 'menu-item', role: 'menuitem', type: 'button', 'data-action': action,
    }, label);
    el.addEventListener('click', () => { close(); runAction(action); });
    return el;
  };
  const close = (): void => {
    document.removeEventListener('click', onOutside, true);
    document.removeEventListener('keydown', onKey, true);
    menu.remove();
    burger.setAttribute('aria-expanded', 'false');
    burger.focus();
  };
  const onOutside = (ev: MouseEvent): void => {
    if (!menu.contains(ev.target as Node) && ev.target !== burger) close();
  };
  const onKey = (ev: KeyboardEvent): void => { if (ev.key === 'Escape') close(); };
  menu.append(item('logout', 'Log out')); // A3: sharing item goes first
  userArea.append(menu);
  burger.setAttribute('aria-expanded', 'true');
  document.addEventListener('click', onOutside, true);
  document.addEventListener('keydown', onKey, true);
  menu.querySelector<HTMLElement>('.menu-item')?.focus();
};
```

(The `close()`/`runAction` ordering inside `item()`'s handler is the
executor's only freedom — everything else is decided above. `element()`'s
attrs map takes strings; booleans like `aria-expanded` set later via
`setAttribute`, matching the codebase's existing usage.)

Access dialog skeleton (A3) — copy `confirmDialog`'s promise/backdrop/cancel
structure and `tableSetupDialog`'s themed-dialog structure; the Save handler
follows `saveDocField`'s queue→mark→api→toast/error shape. DOM contract:

| Node | Selector |
| --- | --- |
| dialog / card | `.access-dialog` / `.access-card` |
| title / doc line | `.access-title` / `.access-doc-title` |
| helper text | `.access-help` |
| list / row / checkbox | `.access-list` / `.access-row[data-user-id="<id>"]` / `.access-check` |
| error row | `.access-error` (`role="alert"`, empty when hidden) |
| buttons | `.btn-save` ("Save") / `.btn-cancel` ("Cancel") |
| burger / menu / items | `.btn-burger` / `.burger-menu[role="menu"]` / `.menu-item[data-action]` |

Other client changes:

- `docCard`: 🔒 badge when `accessCount === 0` (title "Private — only you");
  no shared-count hint (keeps cards clean — P-A8).
- `privateToggle` + its `docView` title-row usage: **deleted** (A2).
- `api.ts`: `listUsers()` and `setDocAccess(docId, userIds)` thin wrappers
  (A3); everything else unchanged.
- `outbox.ts` + `queueIfOffline`: method union widened to
  `'POST' | 'PATCH' | 'DELETE' | 'PUT'` (A3 — `flushOutbox` is
  method-generic; existing queued entries are unaffected).
- `public/sw.js`: bump `CACHE` per the §15.5 convention in every batch that
  changes the shell — A1 → v6, A2 → v7, A3 → v8 (comment the reason, as v5
  does).
- Hard rules unchanged: `textContent` only, no inline styles (CSP
  `style-src 'self'`), dark `:root` tokens, no new deps, functional style.

### 16.7 Test strategy

- **`test/migration.test.ts` (new, A2):** hand-built v2 fixture (temp file,
  v2 `docs` shape incl. `private`, users alice+bob, one `private=1` doc, one
  `private=0` doc with items, one `private=0` table-kind doc owned by bob) →
  `openDb` → assert: `schema_version = 3`; private doc → zero access rows;
  shared docs → rows for every non-owner user; all doc content/items intact;
  re-running `openDb` on the same file is a no-op (idempotent); a fresh
  `:memory:` DB lands directly on v3 with `doc_access` present. Pattern: the
  v1→v2 migration test in `table.test.ts`.
- **`test/auth.test.ts` (A2, rewrite of the private-doc section):** docs are
  private on creation (`accessUserIds: []`; non-owner 404 on read/write/
  delete/items — the old 404 assertions, minus the `private` body field);
  grant flow (`PUT access` → grantee reads+writes → revoke → 404 again);
  access-endpoint validation (unknown id 400, owner-in-list 400, non-array
  400, >50 400, grantee gets 403); grantees MAY delete the doc (P-A2);
  `GET /api/users` (401 unauthenticated; 200 lists all users, no password
  fields); doc list filters by ACL + `accessCount` values; `store.deleteUser`
  cascades `doc_access` rows (doc stays with the owner, grant gone).
- **`test/api.test.ts` (A2):** create assertion `private: false` →
  `accessUserIds: []`; `createListWith` drops the `private` option; the B13
  reorder-private test creates without grants (the new default) and keeps its
  404 assertion.
- **`test/table.test.ts` (A2):** `createTable` drops the `private` option;
  the "private non-owner 404" test creates without grants. **Rule for every
  suite: a test that needs cross-user access must grant it explicitly via
  `PUT /api/docs/:id/access`; a test asserting inaccessibility just creates
  without granting (the default now).** Mechanical — no discretion.
- **`test/sse.test.ts` (A2):** "private doc events reach the owner only" →
  doc created ungranted: bob receives nothing; after granting bob, bob
  receives events (this also pins the grant-flow filtering).
- **E2E (A5):** `scripts/e2e-server.mjs` seeds a second user
  (`e2e2` / `e2e2-password`, same pattern as `e2e`); `e2e/fixtures.ts` gains
  a `page2` fixture (own browser context, same forced-online init script —
  extract the script into a shared const so the fixture and `page` can't
  drift); `e2e/helpers.ts`: `login(page, {username, password} = {})` with the
  current values as defaults (existing specs unchanged). New
  `e2e/access.spec.ts` covers: (1) create note as e2e → 🔒 badge on its card;
  e2e2's list lacks it; direct `#/doc/<id>` shows the error view; (2) e2e:
  burger → Sharing → check e2e2 → Save → toast; e2e2 sees + edits the doc
  (add item, reload proves persistence); (3) revoke → e2e2 loses it; (4)
  e2e2's burger menu in a shared doc has NO Sharing item (owner-only, P-A4);
  (5) Log out lives in the burger → login screen returns. Selectors per the
  §16.6 DOM contract. Existing smoke/table specs verified not to touch the
  topbar/logout — no changes expected there. Pinning e2e
  (`e2e/pin.spec.ts`, cases in §16.12) lands in the same batch.
- Gate stays `npm run check` (browser-free, P-T5); e2e stays `npm run e2e`.

### 16.8 Batches (ordered; no design decisions left open)

Executor rules unchanged from §10/§14/§15.7: one batch per commit; do not
redesign — stop and escalate if a batch looks wrong; `npm run check` green at
every commit; `textContent` only; no new deps; update the HANDOFF status line
in each batch's commit. Prompt files (`prompts/aN-*.md`) are written **as
each gate passes** (§14.6 convention) — `prompts/a1-burger-menu-coder.md` is
committed with this plan.

| # | Batch | Files | Acceptance criteria | Verify |
| --- | --- | --- | --- | --- |
| A1 | Burger menu + logout move (client only) | `src/client/main.ts` (renderUserArea restructure; menu built on click; logout flow moved verbatim; menu holds Log out only), `public/styles.css` (burger + menu styles, tokens only), `public/sw.js` (CACHE v6) | topbar shows `[icon username] [burger]` (no standalone logout); menu opens/closes per §16.6 (Escape, outside click, item click; focus in/out; aria-expanded); logout works end-to-end (state cleared, SW caches cleared, login screen); 360 px viewport clean; `npm run check` + `npm run e2e` (smoke+table) green | `npm run check`; `npm run e2e`; manual: open/close/logout on phone-width viewport |
| A2 | Access model: server + migration + tests + client ripple | `src/shared/types.ts` (§16.5), `src/server/db.ts` (§16.4: doc_access, migrateV2ToV3, getDoc accessUserIds, listDocs ACL+accessCount, createDoc/updateDoc private removal, setDocAccess), `src/server/auth.ts` (canAccessDoc ACL), `src/server/app.ts` (GET /api/users, PUT /api/docs/:id/access per §16.3; create/patch private removal), `src/client/main.ts` (privateToggle removal; docCard badge via accessCount), `src/client/api.ts` — none needed, `test/migration.test.ts` (new), `test/auth.test.ts`, `test/api.test.ts`, `test/table.test.ts`, `test/sse.test.ts` (all per §16.7), `public/sw.js` (CACHE v7), HANDOFF (dry-run record) | every §16.3 row behaves exactly as specified; migration tested (fixture + idempotency + fresh-DB) AND dry-run on a byte-copy of the live `data/notesy.db` recorded in HANDOFF (§15.3 protocol: /tmp/opencode scratch, one-uid rule); all existing tests updated per the §16.7 rule and green; manual curl flow: create (private) → grant bob → bob reads/writes → revoke → bob 404 | `npm run check` (old ~38 + new tests); `npm run e2e` green; dry-run output recorded in HANDOFF |
| A3 | Sharing dialog (client) | `src/client/main.ts` (currentDoc state; Sharing menu item owner-only; accessDialog per §16.6), `src/client/api.ts` (listUsers, setDocAccess), `src/client/outbox.ts` + `queueIfOffline` (PUT widening), `public/styles.css` (dialog + checklist styles), `public/sw.js` (CACHE v8) | full flow: owner doc view → burger → Sharing → checklist pre-checked from accessUserIds → Save → toast + echo suppressed; unchanged set closes silently; server error keeps dialog open with the message; users-fetch failure → no dialog + toast; offline queues ("Access queued"); non-owners and the list view show no Sharing item; Escape/backdrop cancel writes nothing; 390 px viewport usable | `npm run check`; `npm run e2e` green; manual: two-browser sharing round-trip |
| A4 | Pinned documents (full stack, small) | `src/shared/types.ts` (`DocSummary.pinned`), `src/server/db.ts` (§16.12: `user_pins` in SCHEMA_SQL, `pinDoc`/`unpinDoc`/`listPinnedDocIds`, `listDocs` pinned join + order — **no migration**), `src/server/app.ts` (GET `/api/pins`, POST/DELETE `/api/docs/:id/pin`), `src/client/main.ts` (`currentDocPinned`; Pin/Unpin menu item; docCard 📌), `src/client/api.ts` (wrappers), `test/pin.test.ts` (new, §16.12), `public/sw.js` (CACHE v9), HANDOFF | §16.12 exactly: per-user pins float first (`updated_at DESC` within groups), idempotent toggles, 404 on inaccessible, cascades, no cross-user effect; all §16.12 tests green | `npm run check`; `npm run e2e` green; manual: pin two docs, verify order + a second account sees no change |
| A5 | E2E + docs wrap-up | `scripts/e2e-server.mjs` (second user), `e2e/fixtures.ts` (page2 + shared online-script const), `e2e/helpers.ts` (parameterized login), `e2e/access.spec.ts` (new, §16.7 list), `e2e/pin.spec.ts` (new, §16.12), `README.md` (privacy section rewrite: private-on-creation, granting, burger menu + pinned-documents section; backup-before-upgrade note), `HANDOFF.md` (status), `PLAN.md` (mark §16.11 decisions per gate outcomes) | all §16.7 + §16.12 e2e cases green; full suite green; README walkthrough of the sharing + pinning flows works; `npm run check` green | `npm run e2e`; `npm run check`; user device acceptance (GA5) |

Batch order rationale: A1 is client-only (zero type ripple, instant win,
verifiable on its own); A2 is the security-critical server batch — it carries
the migration and ALL test updates, plus the minimal client ripple the type
change forces (privateToggle removal, badge); A3 builds the dialog on A1's
menu machinery; A4 (pinning) is a small self-contained full-stack batch
riding the same menu; A5 proves the whole flow (access + pin) e2e and
updates docs. Every commit compiles and passes `npm run check`.

### 16.9 Milestone gates

| Gate | When | Who | What is checked |
| --- | --- | --- | --- |
| G-A0 | now | **user** | review this PLAN §16 + the A1 prompt; approve to start A1 |
| GA1 | after A1 | reviewer (free) | burger/menu behavior + a11y, logout flow intact, e2e green |
| GA2 | after A2 | reviewer (free) | **security-critical**: ACL enforcement on every route, 404-never-403, owner-only management, migration correctness + dry-run evidence, full test suite |
| GA3 | after A3 | **user** (manual) | phone: burger menu feel, Sharing dialog flow, save/revoke round-trip with a second account |
| GA4 | after A4 | reviewer (free) | pin contract + per-user isolation + cascades; full suite green |
| GA5 | after A5 | reviewer (free) + **user** | full e2e suite (access + pin) green, README walkthrough, device acceptance; optional `v0.4` git tag (user's call, as with v0.1.0) |

Frontier review (user's call, cloud quota): only if GA2 surfaces an ACL or
migration invariant local judgment can't settle. Nothing else warrants it.

### 16.10 Risks & rollback

| Risk | Mitigation | Rollback |
| --- | --- | --- |
| Live-DB migration breaks / hits the SQLITE_READONLY quirk (§15.3, hit twice before) | transactional DDL → atomic rollback, retry-safe; A2 dry-run on a byte-copy before any production start; one-uid rule; **back up `data/notesy.db` before first v0.4 start** | restore the backup; `git revert` A2. NOTE: v3 drops the `private` column → old code cannot run on a migrated DB; backup restore is mandatory for a code rollback |
| Accidental mass-revoke (empty checklist saved) | dialog never opens when the user fetch fails (P-A7); unchanged-set saves are no-ops; full-replace is one explicit Save | re-grant via the dialog (minutes) |
| Stale `currentDoc` (remote delete while dialog open) | Save fails 404 → error row; next resync clears state | none needed — self-healing |
| Old offline outbox entries carrying `private` PATCH bodies | server 400 "nothing to update" → outbox drops with a notice; no crash (§16.3) | none needed — self-healing |
| SSE filter cost (getDoc now 2 queries per event per subscriber) | household scale — negligible; measure before optimizing (same discipline as §14.1) | denormalize access into the event filter later if ever needed |
| main.ts growth (~200 lines for menu+dialog) | self-contained sections, DOM contract documented; one commit = one revert | `git revert` A1/A3 |

Rollback discipline unchanged: one commit per batch → `git revert <batch>`;
DB rollback additionally requires the pre-upgrade backup (above).

### 16.11 Provisional decisions needing review

| # | Decision | Status / what could break it |
| --- | --- | --- |
| P-A1 | Migration keeps existing shared docs shared (grant to all non-owner users); private docs stay private | **CONFIRMED 2026-12-26** — "shared with everyone": existing shared docs keep a grant for every non-owner user. |
| P-A2 | Grantees may delete the doc (RW includes delete; consistent with the 2026-12-20 shared-doc rule) | **CONFIRMED 2026-12-26** — "yes". |
| P-A3 | "Sharing" as the menu item + dialog title (user offered "Set Access") | **CONFIRMED 2026-12-26** — "Sharing is ok". |
| P-A4 | Only the owner manages access; grantees never see the Sharing item (server 403 as backstop) | **CONFIRMED 2026-12-26** — "yes". |
| P-A5 | Access changes do not bump `docs.updated_at` (no list-jump) | **CONFIRMED 2026-12-26** ("these are great"). |
| P-A6 | `PUT /api/docs/:id/access` + outbox method-union widening (vs reusing PATCH) | **CONFIRMED 2026-12-26** ("these are great"). |
| P-A7 | Dialog refuses to open when the user list fails (anti mass-revoke); unchanged-set save is a silent no-op | **CONFIRMED 2026-12-26** ("these are great"). |
| P-A8 | 🔒 badge iff `accessCount === 0`; no "shared with N" hint on cards | **CONFIRMED 2026-12-26** ("these are great"). |
| P-A9 | Burger icon = inline-SVG three lines (☰-style), not the text glyph | **CONFIRMED 2026-12-26** ("these are great"). |
| P-A10 | Pinning is per-user: `user_pins(user_id, doc_id)`; your pins reorder only YOUR list — no SSE events, no cross-user effect | **CONFIRMED 2026-12-26** — user chose per-user over global pins. |
| P-A11 | Within the pinned group, docs keep `updated_at DESC` order (pin only floats the group); pinned cards get a small 📌 badge | PROVISIONAL (low risk, visual taste) — "most-recently-pinned first" or no badge are one-line changes. |

### 16.12 Pinned documents (added 2026-12-26 — batch A4)

Follow-up user request (2026-12-26), verbatim:

> these are great. i would also like to be able to pin a or multiple documents
> through the menue. the pinned docs would then be first in the list.

"through the menue" = the §16.6 burger menu (the app's only menu). Per-user
pin semantics **confirmed** (P-A10).

#### Data model — no migration

Additive table in `SCHEMA_SQL` (`IF NOT EXISTS` — same precedent as the v0.3
additive tables: fresh and existing DBs pick it up on the next `openDb`;
**no schema-version bump, no migration, no dry-run** — v3 stays v3):

```sql
CREATE TABLE IF NOT EXISTS user_pins (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  doc_id TEXT NOT NULL REFERENCES docs(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, doc_id)
);
CREATE INDEX IF NOT EXISTS idx_user_pins_doc ON user_pins(doc_id);
-- (the doc_id index keeps the delete-doc FK cascade a lookup; the PK prefix
-- covers delete-user)
```

#### Semantics

- **Per-user (P-A10):** pins are invisible to other users. No `hub.publish`
  on pin changes — viewer-local state; the client updates optimistically and
  the list refetches on the next `render()` anyway.
- Any user can pin any doc they can **access** (owner or grantee) — pinning
  is personal organization, not a permission act. Inaccessible → 404 (§5.3).
- Multiple pins allowed; no cap (the accessible-doc set bounds it anyway).
- A pin on a doc that later becomes inaccessible is harmless: delete cascades
  the row away; a revoked pin simply never matches an accessible doc in the
  list.

#### API

| Method & path | Body | Returns | Notes |
| --- | --- | --- | --- |
| GET `/api/pins` | — | `string[]` | the current user's pinned doc ids (every pin row; harmless staleness per above) |
| POST `/api/docs/:id/pin` | — | 204 | pin — idempotent (`INSERT OR IGNORE`); doc missing/inaccessible → **404**; no SSE publish |
| DELETE `/api/docs/:id/pin` | — | 204 | unpin — idempotent no-op when unpinned; same 404 rule |

#### `db.ts`

- `pinDoc(db, docId, userId): void` — `INSERT OR IGNORE`.
- `unpinDoc(db, docId, userId): boolean` — delete; changed-rows (the route
  returns 204 either way).
- `listPinnedDocIds(db, userId): string[]`.
- `listDocs`: `LEFT JOIN user_pins p ON p.doc_id = d.id AND p.user_id = ?`
  → `pinned` flag (two viewer params total); `ORDER BY (CASE WHEN
  p.user_id IS NOT NULL THEN 0 ELSE 1 END), d.updated_at DESC` — pinned
  group first, `updated_at DESC` within both groups (P-A11).

#### Types

`DocSummary` gains `pinned: boolean` (per viewer). `Doc` is unchanged — it
stays viewer-independent (pin state rides on the list + `GET /api/pins`, not
on single-doc fetches).

#### Client

- Module state `currentDocPinned: boolean` — reset alongside `currentDoc`
  (top of `render()` + its catch), set in `docView` from `api.listPins()`
  added to the existing `Promise.all` (no extra round-trip).
- Burger menu (doc view): **"Pin"/"Unpin"** item (`data-action="pin"`, label
  from `currentDocPinned`) — shown for **any** accessible doc (not
  owner-only), between Sharing and Log out.
- Click: `queueIfOffline('POST' | 'DELETE', '/api/docs/:id/pin')` → offline:
  toast "Pin queued — syncs when online" (unpin: "Unpin queued — …");
  online: `api.pinDoc`/`api.unpinDoc` → success flips `currentDocPinned`
  (no toast — the menu item's next-open label is the feedback; the list
  badge refreshes on the next list render); error → `reportError`, state
  unchanged.
- `docCard`: small **📌 badge** (`badge-pin`, title "Pinned") when
  `doc.pinned` — alongside 🔒 (a doc can be both; P-A11).
- `api.ts`: `listPins()`, `pinDoc(docId)`, `unpinDoc(docId)` thin wrappers.
- `public/sw.js`: CACHE → v9 (shell changed).
- DOM contract additions: `.menu-item[data-action="pin"]`, `.badge-pin`.

#### Tests (A4 — `test/pin.test.ts`, new; feature-scoped per the
`table.test.ts` precedent)

Pin → doc appears first even when another doc was updated more recently;
within-group order is `updated_at DESC`; **per-user isolation** (bob's pin
leaves alice's list order and `DocSummary.pinned` untouched); double-pin
idempotent; unpin-when-unpinned → 204; pin/unpin an inaccessible doc → 404;
401 without a session; `GET /api/pins` reflects state; cascades: doc delete
removes its pins, `store.deleteUser` removes that user's pins. Mechanical
ripple: any test asserting the exact `DocSummary` shape gains `pinned:
false`.

#### E2E (A5 — `e2e/pin.spec.ts`)

(1) create note A, then note B (B newer → B first by default); pin A via the
burger → A jumps to first + 📌 badge; reload → persists; (2) unpin → B is
first again; (3) e2e2's list is unaffected by e2e's pin (order + no badge —
per-user). Offline pinning stays a manual/device item (§9).

#### README (A5)

Features list + a short "Pinned documents" section (per-user, burger menu,
first in list).