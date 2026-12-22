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

## B7 — perf diagnosis (v0.2, PLAN §14.1)

**Status: local sanity run DONE (2026-12-22); NAS runs pending — the
execution sandbox cannot reach the NAS, so the commands below are handed to
the user (per the B7 prompt: state explicitly, do not guess results).**

### Local sanity run (this sandbox, throwaway server + scratch DB, n=15)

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

### NAS runs (user performs — paste the output back)

a) **Server baseline, on the NAS itself** (host or container):

```sh
node scripts/perf-probe.mjs --base http://127.0.0.1:3717 \
  --user <their-user> --pass <their-pass> --n 15
```

If node isn't on the NAS host, run it inside the container:

```sh
docker compose cp scripts/perf-probe.mjs notesy:/tmp/
docker compose exec notesy node /tmp/perf-probe.mjs \
  --base http://127.0.0.1:3717 --user <their-user> --pass <their-pass> --n 15
```

b) **Tailscale-serve path, from any machine on the tailnet:**

```sh
node scripts/perf-probe.mjs --base https://<host>.<tailnet>.ts.net \
  --user <their-user> --pass <their-pass> --n 15
```

Caveat: tailscale's cert may need the tailnet CA for node's fetch — if TLS
verification fails, run the probe from the phone's browser devtools instead,
or use the tailscale IP and accept the caveat. Report whichever path worked;
do not fabricate. Also record **one line from the user: which actions feel
laggiest on the phone.**

### Verdict — PENDING (needs the two NAS tables + the phone-feel line)

Decision rule (PLAN §14.1): if item writes or reads are **>100 ms p95 on the
NAS baseline at idle** → "server-bound — D1 re-check needed" and stop before
B8/B9. Otherwise the likely verdict is **network/client-bound**, which
confirms B8 (client responsiveness fixes) as the next batch — B8 still waits
for the user's go at the B7 gate.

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