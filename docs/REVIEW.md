# ai-harness-kit — review for org adoption

> *Audience: you (the operator pitching this internally), engineers who'll run
> it, and a leader who'll fund the next phase.*
> *Goal: decide whether to lift-and-shift this into your org as the front door
> for a bulk backlog of work — and if so, what to harden first.*

## TL;DR

This is a credible, well-shaped harness. The architectural spine is right:
stage-gated state machine, deterministic verification floor, structurally
independent review, isolated workspaces, draft-only PRs, schema-validated
contracts at every trust boundary. **It is genuinely closer to "real" than most
agentic POCs.**

But it is not yet safe to point at a bulk list of org tickets without a small
pre-flight investment. Three concrete blockers (host-level isolation, no test
suite, single-process serial daemon) and one design gap (no bulk intake /
capacity model) are the difference between a slick demo and something that
chews through a backlog overnight.

If you want a one-sentence pitch: *the model is a commodity; the wrapper is
the moat — and this wrapper has the right shape, just not yet the right armor.*

---

## What's here (60-second tour)

```
Linear ticket + agent:* label
        │ (poll, ~30s)
        ▼
  apps/daemon ─▶ packages/engine.pipeline ─▶ draft PR
                 │
                 ├─ plan       (heavy model, read-only repo)
                 ├─ [gate]     (human /approve in the ticket, or auto)
                 ├─ implement  (lighter model, isolated clone, allowlist=law)
                 ├─ verify     (engine re-runs repo's test/typecheck cmds;
                 │              fresh model maps AC→evidence; non-zero exit
                 │              can NEVER become "pass")
                 ├─ review     (DIFFERENT model, fresh ctx; policy floor:
                 │              secrets/tests/blast-radius/lint; schema findings)
                 └─ ship       (draft PR; no merge function anywhere)
```

Every run leaves a self-contained folder
(`run.json`, `artifacts/`, `evidence/`, `workspace/`) — the bundle *is* the
claim. The PR body is rendered from that bundle.

Other surfaces:

- `packages/contracts/` — single source of truth (zod). Every package
  validates at trust boundaries.
- `packages/review/` — deterministic policy gate + semantic pass.
- `packages/verify/` — backend + iOS verification surfaces (iOS path expects
  an EC2 Mac; not wired into v2 daemon yet).
- `packages/observability/` — Langfuse tracer with no-op fallback;
  TaskLabels → categorical scores for the trust dashboard.
- `apps/orchestrator/` + `apps/worker/` + `infra/` — the v1 control-plane /
  cloud-worker topology + Terraform (Fargate, EC2 Mac, RDS). Currently
  parallel to the v2 daemon; the documented scale-out path is to wrap the
  engine stages behind the v1 worker HTTP contract.
- `skills/` — versioned org-convention skill files appended to system prompts.

---

## What's good (the parts worth defending in a meeting)

1. **Determinism outranks judgment.** `stages/verify.ts:93` overrides any
   "pass" verdict when a verify command exited non-zero. That's not a prompt
   promise; it's an `if` statement. This is the single most important design
   decision in the repo and the centerpiece of the pitch.
2. **Structural anti-self-preference review** — different model, fresh
   session, deterministic policy floor *before* any model opinion,
   schema-validated findings with file/line ("LGTM" is not a finding,
   literally — `ReviewResult` schema enforces it).
3. **Mechanical safety rails, not prompts:**
   - `agent/` branch prefix enforced in code (`engine/git.ts`)
   - Protected branches refused regardless of model intent
   - No merge function exists anywhere in the engine
   - `runAgent.canUseTool` denies mutating tools when `readOnly: true` —
     plan/verify/analyze sessions *cannot* write a file even if misconfigured.
4. **One source of truth.** `packages/contracts` is zod schemas + inferred
   types. The same `Verdict` shape comes back from iOS or backend; review and
   labeling don't translate. This is the seam that keeps the v1 ↔ v2 split
   from forking the data model.
5. **Graduated autonomy as a label.** `agent:analyze` → `agent:plan` →
   `agent` (human-gated) → `agent:auto`. Teams climb when trust is earned.
   That's a political artifact as much as a technical one — it's how you sell
   "the agent" to a skeptical EM without arguing about it.
6. **Auditable run bundle.** One folder per run that you can grep, tar, or
   ship to S3 without inventing a schema. No DB required for the POC; the
   filesystem *is* the audit log.
7. **Tiered model spend is in the config**, not aspirational
   (`harness.config.example.json`: opus for plan/review, sonnet for
   implement/verify). Cost is recorded per stage, per run.
8. **Documentation discipline.** `ARCHITECTURE.md`, `LINEAR.md`, `ROLLOUT.md`,
   `USAGE.md`, `PITCH.md` — the system explains itself. Few POCs do.
9. **Cleanly seamed for swap.** Webhooks vs polling, Linear vs Jira, local
   worktrees vs cloud workers — all swap behind interfaces (`LinearPort`,
   `RunStore`, the v1 worker HTTP contract). The wiring already anticipates
   the next 18 months.

---

## What's missing — and what to do about it

### P0 — fix before any real ticket flows through it

1. **No real isolation.** The implementer's `Bash` tool and the verify
   commands shell out on the *daemon's host*. Anyone with Linear write
   access can label a malicious ticket and run arbitrary code on the box.
   The repo flags this (`README.md` "Before you trust it" checklist;
   `ROLLOUT.md`) but the v2 daemon ships unisolated.
   - **Do:** per-run container (Docker / Firecracker), or wire the v2 engine
     behind the v1 worker (Fargate) before any unfamiliar repo is allowed.
     The contracts are already shared; this is plumbing, not redesign.

2. **Zero tests.** No `*.test.ts` anywhere in a system whose pitch is "we
   verify so you don't have to." `policy-checks.ts` and `verify.ts` are the
   exact files that *must* be tested before anyone trusts them. Today the
   guardrails are unguarded.
   - **Do:** vitest + integration tests on (a) `pipeline.ts` state
     transitions, (b) `policy-checks.ts` against a corpus of known
     good/bad diffs, (c) `verify.ts`' "failed exit can't become pass"
     override. ~2 days of work for very high credibility ROI.

3. **No crash recovery mid-run.** `pipeline.ts` carries `diff` in a local
   variable; the comments admit it (`"internal: verifying without a diff
   (daemon restarted mid-run?)"`). If the daemon dies between implement and
   verify, the run gets stuck and needs manual repair.
   - **Do:** persist the diff path into `run.json` after implement;
     reconstruct from disk on resume. Small change; substantial reliability
     win.

4. **No RBAC on the autonomy ladder.** Anyone with Linear write can put
   `agent:auto` on a P0 ticket. For org rollout this is a foot-gun.
   - **Do:** config-side allowlist of users/teams permitted to use each
     trigger label; reject + comment when unauthorized; record the rejection.

5. **Single-process daemon, serial.** `runTick` walks tickets one at a time.
   A bulk list of 50 serializes; a stuck verify command blocks everyone
   behind it. Fine for the demo; not for "we have a closed bid of launch
   and a backlog."
   - **Do:** bound concurrency per repo (so two runs don't fight over
     `workspace/`), but let independent runs progress in parallel. The
     stages are already async; this is `Promise.all` with a semaphore plus
     per-ticket workspace isolation in `run-store.ts`.

### P1 — needed before this is the bulk-work front door

6. **No bulk intake.** Your problem statement was "a whole list of issues."
   Today the only intake is per-ticket Linear labeling. A backlog of 50
   tickets requires 50 manual label adds.
   - **Do:** a `make queue FILE=tickets.csv` script (or `POST /tasks/batch`
     on the orchestrator) that takes ticket IDs + a default trigger label
     + a per-ticket override and applies labels in batch. Pair it with a
     priority field on the ticket so high-value work runs first when
     capacity is constrained.

7. **No budget kill-switch.** `costUsd` is tracked per run but there is no
   per-day / per-repo / per-team cap that halts new runs when a threshold
   is exceeded.
   - **Do:** a daily ledger in the daemon config; when exceeded, new runs
     park with a clear comment until the next window. Cheap insurance.

8. **Polling at scale.** 30s tick, single Linear query per tick, no
   rate-limit awareness, no backoff on 429.
   - **Do:** keep polling for the POC; plan the swap to Linear's Agents
     API / webhooks for the second phase (the `LinearPort` seam makes this
     a one-file change). For now: exponential backoff on 429, and a
     per-team query so noisy teams don't starve quiet ones.

9. **No auto-flip-to-ready.** Ship opens a draft and stops. For genuinely
   passing runs (clean verify, clean review, no policy fails) you want the
   harness to flip the PR to "ready for review" and ping CODEOWNERS. That's
   the flywheel — humans should only see PRs that earned their attention.
   - **Do:** make the flip *configurable per repo*; default off until you
     trust the verify floor.

10. **No mid-implement supervisor hook in v2.** v1's worker has a
    long-polling `/questions` endpoint so the implementer can ask a human.
    The v2 daemon has `needs_human` only at the planner; once
    implementation starts, the model is on its own.
    - **Do:** port the supervisor-hook pattern into the engine's
      `runAgent`. Lets you scope autonomy more precisely ("ask if you
      change > 10 files").

### P2 — credibility / quality

11. **Secret scan is regex-only.** False positives on long base64 blobs,
    false negatives on novel patterns. Good as a fast pre-filter, not as
    a security control.
    - **Do:** add a `gitleaks` / `trufflehog` shellout when the binary is
      present (`policy-checks.ts:171`-style pattern). Keep the regex as a
      fallback.

12. **`tests-present` is weak.** It proves *some* test file was touched, not
    that the test exercises the change. At scale this lets through PRs that
    "added a test file" with a `it.skip(...)`.
    - **Do:** require coverage delta against base (when the repo emits it),
      or a heuristic like "added test names mention added symbols."

13. **`pr-description-exists` skips trivial diffs.** Fine. But for the bulk
    pipeline, just have the harness *generate* the description for every PR
    — you already have the plan, evidence, and diff stat. `prBody()` in
    `ship.ts` already does this; raise the bar from "exists" to "is the
    rendered bundle."

14. **Reviewer-equals-implementer is a warning, not a hard fail.** Make it a
    hard config error at daemon start.

15. **No metrics delivery.** `dashboard-metrics.ts` is a library. Nobody
    gets a weekly digest. Trust dashboards earn budget only when leaders
    *see* them.
    - **Do:** a Slack/email weekly rollup — merge rate, edit rate,
      escalation rate, cost/task, top 5 failure types. Ship this in week 1
      of rollout.

### P3 — making the moat real (the part you'll under-invest in)

16. **Skills are read-only files, not a governed asset.** No version
    pinning, no runtime check that the agent used them, no tests against
    skill drift. Today they're documentation that gets appended to a
    system prompt.
    - **Do:** treat each skill like code — owners in a `CODEOWNERS`, PRs
      reviewed by domain experts, and a check in CI that the implementer
      cites the skill IDs it consulted in its final message. Schema-enforce
      it in `Run`. This is what makes the moat real.

17. **The learning loop depends on humans patching `/tasks/:id/labels`.**
    Decay risk is high.
    - **Do:** a one-click "outcome" UI in the PR description (markdown
      checkboxes or a slash command) that fires the PATCH. Make the right
      thing the easy thing.

---

## For your "bulk list" problem specifically

You said: lots of tickets, not enough hands, deadline coming. Here is the
shortest path from this repo to value:

1. **Run `agent:analyze` on the whole backlog first.** It's read-only and
   cheap; you get triage findings with file/line citations on every ticket
   for the price of one heavy-model call each. This sorts the list into
   "well-shaped enough to attempt" vs "needs human reshaping" *before* you
   spend implementer cycles. Do this in week 1.
2. **Insist on `## Acceptance Criteria` on every ticket** before turning
   `agent:implement` on. Author-written AC is the highest-leverage human
   habit in the whole system — it's literally what verify enforces. Garbage
   in, plausible-but-wrong PR out.
3. **Wire `verifyCommands` per repo before the first real implement run.**
   This is the *single* config that decides whether the harness is worth
   anything to you. If `verifyCommands` is weak, the verdict is weak.
4. **Use `agent` (human-gated), not `agent:auto`, for the first 30–50
   runs.** Use that data to decide which intents/repos/sizes have earned
   auto. Do not skip this rung; the system explicitly wants you to climb.
5. **The "/" you care about is `% of PRs that pass review with zero human
   edits`.** Put that on a wall. Talk about it weekly. Every improvement to
   skills, presets, AC hygiene, or verify commands should move that number.

If you do the P0 list (1 week of focused work) and items 1–5 above, you have
a credible bulk pipeline for the deadline. Everything else is post-deadline
hardening.

---

## How to sell it (internal pitch in 5 beats)

1. **The model is a commodity. The system around it is the moat.**
   Lead with this. It's true, it's defensible, and it's the only argument
   that survives the next model release that "deprecates your demo."

2. **Two structural claims, not vibes:**
   - **Proof of work, not claims.** "The agent said it works" is replaced
     by a folder of command transcripts and exit codes anyone can re-run.
     A failed test exit code can **never** become a passing verdict, no
     matter how confident the model is. That's an `if` statement, not a
     prompt.
   - **Anti-self-preference by structure.** Different model + fresh
     session + deterministic policy floor first + schema-validated
     findings. This is the defense against the failure mode that bites
     every "agent reviews its own work" demo at scale.

3. **Graduated autonomy as a label.** The ladder
   (`agent:analyze` → `agent:plan` → `agent` → `agent:auto`) is the
   political artifact. Skeptical EMs can adopt rung 1 today; the org
   *earns* the next rung with numbers. Nobody has to argue about "do we
   trust AI."

4. **The metric that earns the next phase's budget:** % of PRs that pass
   review with zero human edits. Combined with cost/task and escalation
   rate, this is the trust dashboard. Publish weekly.

5. **The rollout is staged, not a moonshot.** Phase 0 ships *one* merged
   agent PR. Phase 1 raises the no-edits share. Phase 3 is the velocity
   unlock (verification endcap — humans approve without running the app).
   Phase 4 closes the loop. Don't pitch Phase 4 in the first meeting; sell
   Phase 0 + the Phase 3 vision.

What *not* to claim in the pitch:
- Don't claim "fully autonomous." It isn't, and shouldn't be. Sell
  *graduated*.
- Don't claim "production-ready." It's POC-shaped with a credible
  scale-out path. Selling otherwise sets up the first incident as a
  betrayal.
- Don't pitch the iOS verify path until the EC2 Mac line item is
  approved. Cost surprise kills momentum.

---

## Final read

This is one of the better-shaped agentic harnesses I've seen — the
structural decisions (determinism floor, anti-self-preference review,
mechanical safety rails, schema-validated contracts, graduated autonomy)
are *the right ones*, and most teams skip them. What's missing is the
boring hardening: tests, isolation, crash recovery, bulk intake, budget
guardrails, and a metrics-delivery story. None of that is hard; all of it
is one focused engineering week.

Lift-and-shift it. Spend the week on the P0 list. Run `agent:analyze` on
your backlog while you do. Use the data from those runs to pick the first
repo and the first preset for `agent:implement`. Publish the dashboard from
day one. By the time the deadline hits you'll have numbers to back the
pitch instead of a demo to defend.
