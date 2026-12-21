# Coder prompt — B6 review follow-ups (outbox hardening, SSE recovery, docs)

Usage: paste the block below into a **fresh coder session** started in the
notesy repo (the project root). These are the follow-ups from the **post-B6
review (verdict: SHIP, 2026-12-20)** — all findings are minor/nit; the
verdict is ship, so treat these as hardening, not blockers. Do not reopen
any decision below.

---

```
You are applying the follow-ups from the post-B6 review of the Notesy
project (review verdict: SHIP, 2026-12-20; gate evidence: `npm run check`
28/28 pass, 0 fail, re-run fresh in the review session). The repo is in
the current working directory.

FIRST, read:
1. HANDOFF.md — current state (B6 complete, gate recorded) and conventions.
2. PLAN.md §7 (realtime/sync) and §8 (PWA/offline) — the outbox and SSE
   design you are hardening.
3. src/client/outbox.ts (96 lines), the flushQueued block in
   src/client/main.ts (~lines 521-546), src/client/sse.ts, public/sw.js.
4. test/sse.test.ts for the existing test style (app.request, stream
   reader helpers).

BACKGROUND / DECISIONS (settled — do not reopen):
- Review verdict 2026-12-20: SHIP. No critical/major findings. The 9
  commits origin/main..HEAD stay as they are; do NOT rewrite or reorganize
  them. Your job is the small hardening items below only.
- Offline is explicitly best-effort (PLAN P6): navigator.onLine gating,
  FIFO replay, last-write-wins on conflicts. Do not add conflict
  resolution, CRDTs, or server-side queues.
- Trust model (documented in outbox.ts header): localStorage plaintext is
  as trusted as the session cookie. Do not encrypt the outbox.
- Single-process SSE hub; per-subscriber visibility filter at publish time
  is the settled design. Do not change events.ts.

TASK 1 — outbox: stop dropping writes on 401 (src/client/outbox.ts:86-93):
Currently any non-ok response drops the entry; a 401 (session expired
while offline) silently discards every queued mutation. Change flushOutbox
so a 401 response STOPS the flush (like the 5xx branch: `break`, entries
stay queued) and is reported distinctly — e.g. extend FlushResult with a
`relogin: boolean` (or push a 'session expired' marker into a separate
result field) so main.ts's flushQueued can toast "Session expired — log
in again to sync" instead of a generic sync error. Keep 4xx-other drops
as-is (e.g. doc deleted while offline). Update the flushOutbox doc
comment to state the 401 rule.

TASK 2 — outbox: bound the flush loop (src/client/outbox.ts:72-96 +
src/client/main.ts:521-546):
Two related robustness fixes:
  a) `drop()` swallows localStorage write failures (quota). If a drop
     cannot persist, flushOutbox re-reads the same entry and loops forever
     re-issuing fetches, and `flushing` in main.ts never resets (the
     queue wedges permanently). Make `drop` report failure (return
     boolean, or throw), and on failure break the flush loop — entries
     stay queued, which is the documented safe behavior.
  b) Add a per-flush iteration cap as a belt-and-braces guard (e.g. max
     200 entries processed per flushOutbox call; stop and return the
     partial result). Document the cap in the function comment.

TASK 3 — service worker: clear cached API data on logout (public/sw.js +
src/client/main.ts logout handler ~line 628):
The SW caches authenticated GETs (/api/me, /api/docs ...) in shared Cache
Storage; on a shared device the next user could be served the previous
user's cached data offline. Smallest fix: in the client logout handler
(after api.logout() succeeds), call
  `navigator.serviceWorker?.ready.then((reg) => reg.active?.postMessage({ type: 'logout' }))`
and in sw.js handle a message event that deletes all caches
(`caches.keys().then((keys) => Promise.all(keys.map((k) => caches.delete(k))))`).
Keep it best-effort (no UI feedback needed). Add a short comment in sw.js
explaining why. Do NOT change the network-first caching policy otherwise.

TASK 4 — SSE: recoverable indicator after a dead stream
(src/client/sse.ts:35-39 + src/client/main.ts renderConn):
EventSource does NOT auto-reconnect after a non-200 (e.g. 401 session
expiry), so connState can stick on 'down' forever with no recovery. Do
not fight the spec; smallest fix: in main.ts, when connState is 'down'
and the user attempts any mutation OR after ~30 s in 'down' state, that
is enough — pick ONE: either (a) a one-line hint appended to the
'reconnecting…' indicator after 30 s ("— reload if this persists"), or
(b) on onerror following a period where the server returned 401 (you can
detect via the next api call failing with 401), toast "Session expired —
reload to log in". Prefer (a) if it stays within ~10 lines; document the
choice in a code comment.

TASK 5 — tests for the outbox (new file test/outbox.test.ts):
outbox.ts is pure logic and currently untested. Add node:test coverage
with stubbed globals (localStorage via a simple in-memory Map shim on
globalThis, fetch via a stub returning crafted Response objects):
  a) FIFO replay order (two PATCHes replay in enqueue order).
  b) 5xx stops the flush and leaves entries queued.
  c) 4xx (non-401) drops the entry and reports it in `dropped`.
  d) 401 stops the flush, entries stay queued, relogin flag set (TASK 1).
  e) drop-failure (stub setItem to throw) breaks the loop without
     infinite retries (TASK 2).
Import from '../src/client/outbox.js' — check tsconfig includes test/ the
way the other test files are compiled; if client code needs DOM types,
outbox.ts only touches localStorage/fetch/crypto, so it should typecheck
under the existing config; if not, adjust tsconfig minimally (report it).

TASK 6 — nits:
  a) Add trailing newlines to files missing them: src/client/outbox.ts,
     src/client/sse.ts, src/server/events.ts, public/sw.js,
     public/manifest.webmanifest (check each; skip any that already end
     with a newline).
  b) src/client/main.ts:483 — the comment claims the label makes "the
     whole 44 px zone" the tap target, but the <label> wraps only the
     checkbox cell. Fix the comment to match the markup (do NOT change
     the markup).

HARD RULES:
- Smallest change that completes the tasks. Do NOT start new batches, do
  not redesign the outbox/SSE/SW architecture, do not "improve" anything
  not listed above.
- Functional style per HANDOFF; TS strict stays clean; relative imports
  carry .js; user data renders via textContent only — NEVER innerHTML.
- No inline styles (CSP style-src 'self').
- `npm run check` must exit 0 at the end (typecheck + build + tests;
  expect 28 + your new outbox tests).
- One commit for all tasks, descriptive message (e.g. "fix: B6 review
  follow-ups — outbox 401/loop hardening, SW cache clear on logout,
  outbox tests"). Never push.

VERIFY (run all, report actual output):
- npm run check  -> exit 0, all tests pass (28 existing + new)
- git diff --stat shows ONLY: src/client/outbox.ts, src/client/main.ts,
  src/client/sse.ts (only if TASK 4b chosen), public/sw.js,
  test/outbox.test.ts, plus trailing-newline-only diffs on the TASK 6a
  files. Anything else = scope creep, revert it.
- Manual smoke (report what you did): dev server + two browser tabs —
  toggle an item offline (airplane mode), confirm queue indicator, come
  back online, confirm replay + resync. (If browser testing is not
  possible in your environment, say so explicitly instead of guessing.)

GIT QUIRK (this sandbox): run git as
  git -c safe.directory=/home/nai/sbx/notesy ...
  (or GIT_CONFIG_GLOBAL=/dev/null git -c safe.directory='*' ...)
