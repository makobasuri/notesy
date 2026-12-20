# Coder prompt — G1 follow-ups (pin delete rule, docs sync)

Usage: paste the block below into a **fresh coder session** started in the
notesy repo (the project root). These are the small follow-ups from the
**gate G1 review (PASSED, 2026-12-20)** — no design work, no behavior
changes; the implementation already matches every decision below.

---

```
You are finishing the follow-ups from the G1 review of the Notesy project
(gate passed 2026-12-20). The repo is in the current working directory.

FIRST, read:
1. HANDOFF.md — current state (B3 complete, 24 tests green) and
   conventions.
2. PLAN.md §4 (API contract), §5.3 (authorization), §10 (batch plan).
3. test/auth.test.ts — the helpers at the top (login, sessionCookieFrom,
   createDoc, jsonHeaders, authed) and the test
   'shared docs: anyone signed in can edit, but only the owner toggles
   privacy' (~line 319). Your new test goes right after it (~line 358).

BACKGROUND / DECISIONS (settled — do not reopen):
- G1 verdict: PASS. No critical/major findings.
- User decision 2026-12-20 (quote): "lets leave it at that: non-owner can
  delete a shared doc; consistent with 'anyone signed in can edit shared
  docs'". The implementation ALREADY behaves this way (anyone with access
  can delete; private docs are owner-only because non-owners get 404).
  NO server/client code changes are needed. Your job is tests + docs only.

TASK 1 — pin the delete rule with a test (test/auth.test.ts):
Add one test after the 'shared docs' test, named approximately
'delete rule: any signed-in user can delete a shared doc; private docs
stay owner-only'. Behavior to assert, using the existing helpers:
  a) alice creates a shared doc (kind 'note') ->
     bob DELETEs it (DELETE /api/docs/:id with bob's cookie) -> 204 ->
     alice GETs it -> 404.
  b) alice creates a private doc (createDoc with `private: true`) ->
     bob DELETEs it -> 404 -> alice DELETEs it -> 204.
Match the style of the surrounding tests (app.request, assert.equal on
status codes). Do not touch any other test.

TASK 2 — clarify PLAN.md §5.3 (~line 155):
Replace the sentence "Only the owner may toggle `private` or delete their
doc." with wording that separates the two rules, e.g.:
  "Only the owner may toggle `private`. Deleting follows the §4 access
  rule: anyone who can access a doc can delete it (shared docs: any signed
  in user; private docs: owner only, since others get 404). User decision
  2026-12-20."
Keep the surrounding sentences and the section's tone/length. Do not
renumber or restructure the plan.

TASK 3 — HANDOFF.md: record G1 and set Next:
  a) In the Current state block, add that gate G1 was reviewed and PASSED
     on 2026-12-20 (scope: API/sync contract, auth posture, XSS rule;
     evidence: npm run check 24/24 + two-user curl SSE smoke; the delete-
     permission question was resolved by the user decision above and is
     now pinned by a test).
  b) Change the **Next:** line to B4 (client completion: optimistic UI,
     toasts, safe-area insets, install button per PLAN §6/§7) — G1 is done,
     so B4 is next.
  c) If the 'After B3' manual-checklist section still lists G1 items,
     mark them done where applicable (the two-tab curl smoke is done; the
     browser indicator feel-test remains a user item).

HARD RULES:
- Smallest change that completes the three tasks. Do NOT start B4, do not
  redesign, do not "improve" anything else.
- Functional style per HANDOFF; TS strict stays clean; relative imports
  carry .js.
- `npm run check` must exit 0 at the end (typecheck + build + tests;
  expect 25 tests after TASK 1).
- One commit for all three tasks, descriptive message (e.g. "test+docs:
  pin G1 delete rule, sync PLAN §5.3 and HANDOFF"). Never push.

VERIFY (run all, report actual output):
- npm run check  -> exit 0, 25/25 pass
- git diff --stat shows ONLY: test/auth.test.ts, PLAN.md, HANDOFF.md

GIT QUIRK (this sandbox): run git as
  GIT_CONFIG_GLOBAL=/dev/null git -c safe.directory='*' ...
