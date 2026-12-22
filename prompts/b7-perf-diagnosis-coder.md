# Coder prompt — B7: Notesy perf diagnosis on the NAS (PLAN §14.1)

Usage: paste the block below into a **fresh coder session** in the notesy
repo. This is the worked example for the v0.2 plan (PLAN.md §14); prompts for
later batches are written as each gate passes. The user has NOT yet run the
probe on the NAS — part of this batch is handing them exact commands.

---

```
You are executing batch B7 of the Notesy v0.2 plan (PLAN.md §14.1) in the
notesy repo (current working directory). B7 is a MEASUREMENT batch: you do
NOT change any app code. The scaffold tool scripts/perf-probe.mjs is already
committed and verified locally — your job is to run it in the right places,
record the numbers, and write the verdict.

FIRST, read:
1. PLAN.md §14 (the v0.2 plan — especially §14.1 issue 1, decision D1, and
   §14.6 gate table). Do not reopen any decision.
2. HANDOFF.md — current state + environment quirks.
3. scripts/perf-probe.mjs header (what it measures; --base/--user/--pass/--n).

TASK — produce two measurement tables + a verdict in HANDOFF.md:

1. LOCAL sanity run (you can do this now): build the project, start a
   throwaway server (use a scratch DB under /tmp/opencode and an explicit
   NOTESY_SECRET to dodge the data/ permission quirk in HANDOFF §environment
   quirks), create a scratch user with add-user, then:
     node scripts/perf-probe.mjs --base http://127.0.0.1:<port> \
       --user <scratch> --pass <pw> --n 15
   Confirm the probe prints a full table and exits 0. Kill the scratch server
   and delete the scratch DB afterwards. Do NOT commit the scratch DB.

2. NAS runs (HAND THE USER THE COMMANDS — you cannot reach the NAS from this
   sandbox; state this explicitly, do not guess results):
   a) Server baseline, on the NAS itself (inside or next to the container):
        docker compose exec notesy node -e "..." is NOT needed — simplest is
        from the NAS host:
        node scripts/perf-probe.mjs --base http://127.0.0.1:3717 \
          --user <their-user> --pass <their-pass> --n 15
      (If node isn't on the NAS host, run it inside the container by copying
      the script in: docker compose cp scripts/perf-probe.mjs notesy:/tmp/
      then docker compose exec notesy node /tmp/perf-probe.mjs --base
      http://127.0.0.1:3717 ... — the container has no curl guarantee.)
   b) Tailscale-serve path, from any machine on the tailnet:
        node scripts/perf-probe.mjs --base https://<host>.<tailnet>.ts.net \
          --user <their-user> --pass <their-pass> --n 15
      (Self-signed-by-tailscale cert: node needs the CA — if TLS verification
      fails, tell the user to run this from the phone's browser instead via
      devtools, or use --base with the tailscale IP + accept the caveat.
      Report whatever path actually worked; do not fabricate.)

3. Write results into HANDOFF.md under a new "## B7 — perf diagnosis"
   section: both tables verbatim, the phone-observed feel (ask the user for
   one line: which actions feel laggiest), and a verdict paragraph classifying
   the bottleneck as server-bound / network-serve-bound / client-bound, with
   the reasoning (compare against the local baseline: reads ~1 ms, SSE echo
   p50 ~9 ms — PLAN §14.8).

4. Verdict rules (from PLAN §14.1): if item writes or reads are >100 ms p95
   on the NAS baseline at idle, flag "server-bound — D1 re-check needed" and
   STOP (do not start B8/B9 work). Otherwise the likely verdict is
   network/client-bound, which confirms B8 (client fixes) as next — but do
   NOT implement B8 in this batch regardless; it waits for the user's go.

HARD RULES:
- No app code changes in this batch. Only HANDOFF.md (and nothing else may
  appear in git diff).
- Never print or commit the user's password; use a placeholder in HANDOFF.
- Evidence before claims: paste real probe output; if a run is impossible
  from your environment, say so explicitly and hand over the commands.
- git: run as git -c safe.directory='*' ... (sandbox quirk, HANDOFF).

VERIFY (report actual output):
- npm run check -> exit 0 (unchanged, but prove it)
- Local probe run table pasted in HANDOFF.md
- git diff --stat shows ONLY HANDOFF.md
- One commit: "docs(b7): perf diagnosis scaffold run + NAS measurement protocol"
  (or, if the NAS numbers arrived before committing, include both tables).
  Never push.
```