# Notesy — Architecture Plan

Self-hosted notes + checklists with real-time multi-device sync. PWA so it
installs on Android without an app store. Dark, modern, mobile-first UI.
Deliberately simple: one process, one SQLite file, no build-tooling beyond
`tsc`, two runtime dependencies.

- **Goal:** one shared notes/checklist space for a household/friend group.
  While one person shops, another can add items to the same list from their
  phone and see changes immediately.
- **Non-goals:** user accounts/permissions, sharing outside the household,
  CRDT/offline-first merge semantics, mobile-native apps, encryption at rest,
  full-text search (cheap LIKE-based search may be added later if asked).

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
- Auth is a session cookie checked by one Hono middleware on `/api/*` (batch 2).

### Module map

| Module | Responsibility |
| --- | --- |
| `src/server/db.ts` | schema + all queries; only node:sqlite importer; pure functions taking `Db` |
| `src/server/app.ts` | `buildApp(deps)` — routes, validation, JSON errors, optional static serving. No global state; DI for tests |
| `src/server/main.ts` | entry: env → db path/port, buildApp with static dirs, listen, signal handling |
| `src/server/auth.ts` *(B2)* | password hashing (scrypt), session cookie HMAC sign/verify, rate limit |
| `src/server/events.ts` *(B3)* | in-process pub/sub: `publish(event)` → all open SSE streams |
| `src/client/api.ts` | typed fetch wrapper (worked example exists) |
| `src/client/main.ts` | router + views (worked example slice exists) |
| `src/client/sse.ts` *(B3)* | EventSource wrapper, reconnect → full resync, connection indicator |
| `public/` | index.html, styles.css, (B5: manifest.webmanifest, sw.js, icons/) |

## 3. Data model

SQLite file `data/notesy.db` (WAL, foreign keys ON). Already implemented in
`src/server/db.ts`:

```sql
meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)          -- password hash, etc.
docs(id TEXT PK, kind TEXT CHECK(kind IN ('note','checklist')),
     title TEXT DEFAULT '', content TEXT DEFAULT '',
     created_at INTEGER, updated_at INTEGER)             -- unix ms
items(id TEXT PK, doc_id TEXT REFERENCES docs(id) ON DELETE CASCADE,
      text TEXT, done INTEGER DEFAULT 0, position INTEGER,
      created_at INTEGER, updated_at INTEGER)
-- index: items(doc_id, position)
```

IDs are `crypto.randomUUID()`. Timestamps are `Date.now()` (ms). Notes use
`docs.content`; checklists use `items` rows. No users table (P1).

## 4. API contract

All under `/api`, JSON bodies, errors as `{ "error": string }` with proper
status. Auth (B2) gates everything except `GET /api/health` and `POST
/api/login`.

| Method & path | Body | Returns | Notes |
| --- | --- | --- | --- |
| GET `/api/health` | — | `{ok,name,version}` | public |
| POST `/api/login` | `{password}` | `{ok:true}` + cookie | B2; rate-limited |
| POST `/api/logout` | — | 204 | B2 |
| GET `/api/me` | — | `{loggedIn:true}` | B2 |
| GET `/api/docs` | — | `DocSummary[]` | newest `updatedAt` first |
| POST `/api/docs` | `CreateDocBody` | `Doc` 201 | kind ∈ note\|checklist |
| GET `/api/docs/:id` | — | `Doc` | 404 if missing |
| PATCH `/api/docs/:id` | `UpdateDocBody` | `Doc` | title/content |
| DELETE `/api/docs/:id` | — | 204 | cascades items |
| GET `/api/docs/:id/items` | — | `Item[]` | ordered by position |
| POST `/api/docs/:id/items` | `{text}` | `Item` 201 | 400 empty text |
| PATCH `/api/items/:id` | `{text?,done?}` | `Item` | |
| DELETE `/api/items/:id` | — | 204 | |
| GET `/api/events` | — | SSE stream | B3; `text/event-stream`, heartbeat every 25 s |

## 5. Auth & security model (B2)

Self-hosted, LAN/localhost-first; "secure" here means sane defaults, not a
multi-tenant product.

1. **Password:** single shared password (P1). Source of truth: env
   `NOTESY_PASSWORD`. On startup (and on change), scrypt-hash it
   (`crypto.scryptSync`, random salt, N=16384/r=8/p=1) into `meta`
   (`pw_salt`, `pw_hash`). Login compares with `timingSafeEqual`.
2. **Sessions:** on login set cookie `notesy_session` =
   `payload.signature`, payload = `{exp}` (7 days, sliding refresh on
   activity), signature = HMAC-SHA256 with server secret. Secret from env
   `NOTESY_SECRET`, else auto-generated into `data/secret` (file mode 0600).
   Cookie flags: `HttpOnly; SameSite=Lax; Path=/` (+ `Secure` when
   `NOTESY_SECURE_COOKIES=1`). Middleware verifies on every `/api/*` request
   except health/login → else 401.
3. **Brute force:** in-memory per-IP limiter: >10 failed logins / 15 min →
   429. ~20 lines, no deps.
4. **CSRF:** SameSite=Lax + require `content-type: application/json` on all
   mutating routes (browsers can't cross-origin POST JSON without CORS
   preflight) — documented, not a token system.
5. **Headers:** CSP `default-src 'self'; script-src 'self'; style-src 'self';
   img-src 'self' data:; connect-src 'self'; manifest-src 'self'`;
   `X-Content-Type-Options: nosniff`; `X-Accel-Buffering: no` on SSE (proxy
   safety). Body size cap ~64 KB on JSON routes.
6. **XSS:** client renders user data via `textContent` only — never
   `innerHTML`. This is a hard rule (reviewer checks diffs).
7. **Transport:** localhost/LAN works over plain HTTP. For anything beyond a
   trusted LAN, put it behind HTTPS (Caddy reverse proxy or Tailscale
   serve). PWA install on Android requires HTTPS or localhost (P7).
8. **Secrets:** nothing in the repo; `.env` gitignored; `.env.example` has
   placeholders only.

## 6. Client / UI direction

Dark, modern, mobile-first (primary device = phone in the shop):

- Tokens in `public/styles.css` (`:root` custom properties — palette already
  seeded there: near-black bg `#0d1017`, panel `#161b26`, accent
  `#7c9cff`, accent-2 `#58e6b8`). No CSS framework.
- Views: (1) doc list — cards with kind badge + progress `3/12 done`;
  (2) note editor — title + textarea, debounced autosave (500 ms) with
  "Saved" status; (3) checklist — items with big tap targets (≥44 px),
  checkbox toggle, add-row fixed at bottom, delete, "clear done" action,
  progress line.
- Hash routing (`#/`, `#/doc/:id`) — no server-side routing needed.
- Empty states + error status line (worked example shows the pattern).
- B4 polish: connection indicator, optimistic adds, toasts, safe-area insets,
  install button.

## 7. Sync & conflict policy

- **Protocol:** client mutation → server commit → `publish(event)` → all SSE
  streams get `{type, docId, itemId?}` → each client refetches that doc
  (GET doc [+items]) and re-renders. Refetch-not-payload keeps clients
  trivially consistent; docs are small; LAN bandwidth is free (P3).
- **Reconnect:** EventSource auto-reconnects; on every `open` after a
  disconnect the client does a full `GET /api/docs` resync (cheap, fixes
  anything missed).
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
- Note in README: installing from a LAN URL requires HTTPS (or localhost);
  easiest is Tailscale/caddy — README gives a 5-line Caddyfile example.

## 9. Error handling & testing

- **Server:** every route returns `{error}` JSON with 400/401/404/409/429/500
  as appropriate; `app.onError` catches the unexpected as 500 + log. No stack
  traces to clients.
- **Client:** `api.ts` throws `Error(serverMessage)`; views surface via status
  line/toast and revert optimistic state on failure.
- **Tests:** `node:test` on compiled output. Existing: API contract suite
  (`test/api.test.ts`, 8 tests, in-memory DB, `app.request()`). B2 adds auth
  tests (401s, login flow, rate limit). B3 adds an SSE test: real listener on
  port 0 + `fetch` stream parsing of `data:` lines. UI/PWA stay manual
  (checklists in HANDOFF) — no browser automation (P9).
- **Gate:** `npm run check` exits 0 on the untouched repo; each batch must
  leave it green.

## 10. Batch plan (ordered, no design decisions left open)

| # | Batch | Files | Acceptance criteria | Verify | Status |
| --- | --- | --- | --- | --- | --- |
| B1 | Scaffold + toolchain + worked slice | everything above | repo, config, DB, docs/items API, static serving, client slice, 7 passing tests | `npm run check` + smoke curl | **done (this commit)** |
| B2 | Auth & sessions | `src/server/auth.ts`; edit `app.ts`, `main.ts`; `test/auth.test.ts`; `src/client/login.ts` + main.ts wiring; styles | all `/api/*` except health/login → 401 without cookie; wrong password 401; >10 fails/15min → 429; logout clears; secret auto-gen to `data/secret` 0600; CSP/nosniff headers; login screen in dark style; no secrets committed | `npm run check`; `curl -s localhost:3717/api/docs` → 401 | |
| B3 | Realtime SSE | `src/server/events.ts`; edit `app.ts` (publish after every mutation, `GET /api/events` + heartbeat + `X-Accel-Buffering: no`); `src/client/sse.ts`; main.ts wiring; connection indicator | event on every mutation type; two tabs: add in A → visible in B <1 s; tab asleep → indicator flips; wake → full resync; SSE test passes | `npm run check`; manual 2-tab test | |
| B4 | Client completion | client views/router refactor; checklist UX (clear-done, progress), optimistic adds w/ reconciliation, autosave indicator, toasts, empty states, mobile polish (safe-area, 44px targets) | checklist usable one-handed at 360px; no full reloads; optimistic add appears instantly and survives refetch; error reverts state | `npm run check`; manual checklist on phone-width viewport | |
| B5 | PWA + offline basics | `public/manifest.webmanifest`, `scripts/gen-icons.mjs`, `public/icons/*`, `public/sw.js`, client install button + outbox | Chrome Android offers install; shell loads offline with last data; offline mutations queue + replay on reconnect; icons 192/512/maskable generated & committed | `npm run check`; `node scripts/gen-icons.mjs` deterministic; manual device test | |
| B6 | Hardening & docs | README (install, HTTPS/caddy + tailscale notes, backup = copy `data/`, troubleshooting), security checklist pass, HANDOFF update, `.env.example` finalize, git tag `v0.1.0` | README walkthrough works from clean clone; checklist pass done; `npm run check` green | `npm run check`; README walkthrough | |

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

## 13. PROVISIONAL decisions (need review at G0/G1)

| # | Decision | What could break | Reviewer question |
| --- | --- | --- | --- |
| P1 | One shared password, no accounts | per-user identity/permissions, audit trail | Is a single household password enough? |
| P2 | Note bodies: last-write-wins, no merge | simultaneous prose edits lose the earlier write | Acceptable for your usage? |
| P3 | Refetch-on-event sync (no payload diffing) | extra GETs per event (trivial on LAN) | none expected |
| P4 | Built-in `node:sqlite` | unknown API sharp edges on older Node | OK to pin Node ≥ 24? |
| P5 | Hono + @hono/node-server as the only runtime deps | supply-chain appetite | Prefer zero-dep `node:http` instead? |
| P6 | Offline outbox = best-effort replay, LWW | offline note-body edits can clobber | Acceptable? |
| P7 | HTTPS via localhost/LAN/Tailscale/caddy; PWA install needs HTTPS off-LAN | install prompt won't appear on plain HTTP LAN URL | How will you expose it — Tailscale, LAN, or public? |
| P8 | Icons from a generated-PNG script | aesthetics | Swap `public/icons/*` any time |
| P9 | No browser-E2E automation; manual checklists | UI regressions caught late | Want Playwright added (scope+)? |