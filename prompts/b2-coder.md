# Coder prompt — Batch B2 (accounts, sessions, private notes)

Usage: paste the block below into a **fresh coder session** started in the
notesy repo (the project root — wherever this repo is checked out).
PLAN.md and HANDOFF.md are the source of truth; if they change, update this
prompt to match.

---

```
Implement batch B2 of the Notesy project — the repo in the current working
directory (the notesy project root).

FIRST, read these before touching anything:
1. PLAN.md — especially §3 (data model), §4 (API contract), §5 (auth &
   security model), §10 (the B2 row is your task spec), §13 (settled
   decisions — do not reopen them).
2. HANDOFF.md — current state, conventions, environment quirks.
3. The existing scaffold code (src/server/db.ts, app.ts, main.ts,
   src/client/*) — your style/pattern reference.

SCOPE (B2 — accounts, sessions, private notes; nothing else):
- users table + docs.owner_id + docs.private per PLAN §3 (schema is
  CREATE IF NOT EXISTS and nothing is deployed, so you may edit the schema
  directly; delete data/ if you need a clean dev DB).
- src/scripts/add-user.ts CLI: `npm run add-user -- <username>` (prompt for
  password twice, scrypt hash, per-user salt) and `--reset-password`.
- src/server/auth.ts: login/logout/me routes, HMAC session cookie per
  PLAN §5.2, middleware gating all /api/* except health+login, progressive
  lockout per PLAN §5.4 (failures 1–3 free; each failure from #4 on sets a
  5-min lock; 429 during lock; success resets), visibility enforcement per
  PLAN §5.3 (private docs → 404 for non-owners, items via parent doc),
  CSP + nosniff headers per §5.6.
- Client: login screen, topbar username + logout, private toggle in doc
  editors (owner only), 🔒 badge in the list. Dark theme, match existing
  styles.css tokens.
- Tests: test/auth.test.ts — 401s without session, per-user login, lockout
  behavior, private-doc visibility (owner vs non-owner, read AND write).
- Update shared types (src/shared/types.ts) as needed; it stays types-only.

HARD RULES:
- Functional style per HANDOFF (arrow consts, descriptive names, declarative
  builders) — the scaffold code is the reference.
- Render user data with textContent only, never innerHTML.
- Relative imports carry .js extensions; TS strict must stay clean.
- Smallest change that completes B2. Do NOT start B3 (SSE) or anything
  beyond the scope list. Do not redesign — if a batch decision is genuinely
  unclear, stop and escalate to architect rather than guessing.
- `npm run check` must exit 0 at the end (typecheck + build + tests).
- One commit for the whole batch, descriptive message. Never push.

VERIFY (run all, report actual output):
- npm run check
- start server, `curl -s http://localhost:3717/api/docs` → 401 without cookie
- `npm run add-user -- alice` then login as alice via curl, create a private
  doc; add-user bob, confirm bob gets 404 on alice's private doc but can see
  shared docs.

GIT QUIRK (this sandbox): run git as
  GIT_CONFIG_GLOBAL=/dev/null git -c safe.directory='*' ...
or git fails on config/ownership errors.

When done: report what changed, verification results (pass/fail counts),
anything you had to decide along the way, and remaining risks. Do not claim
done without fresh check output.
```