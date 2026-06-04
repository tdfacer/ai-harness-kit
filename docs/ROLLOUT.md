# Org Rollout

How to take this kit from one repo to org-wide adoption. **Don't build all 8
stages at once.** Each phase must ship visible value and earn the next — trust is
earned with numbers, not demos. (Full rationale: `../../docs/ai-dev-harness-playbook.md` §5.)

---

## Phase 0 — Pilot · *prove a ticket can become a reviewable PR*

One friendly repo, one intent (`fix_bug`), humans review every line.
Intake → plan → isolate → execute → open **draft PR**. No verification endcap yet;
a human runs the app.

- **Build:** `apps/orchestrator` (intake + `fix_bug` preset + repo router for one
  explicit repo) + `apps/worker` (SDK runner + draft PR via `git.ts`).
- **Success metric:** a **merged agent PR**.
- **Watch out for:** repo-clone auth; the confidence gate parking everything as
  `awaiting_human` (seed the explicit-config tier).

## Phase 1 — Constrain + Review · *raise the share of PRs that need no human edits*

Add 2–3 intent presets and the **independent review** pass so most issues die
before a human looks.

- **Build:** `packages/review` (policy gates + semantic pass + auto-revise);
  `investigate` (read-only) and `implement_feature` presets.
- **Success metric:** **% of PRs that pass review with zero human edits** (trend up).
- **Watch out for:** the executor reviewing itself (it must be a separate pass);
  over-broad tool allowlists (keep `investigate` truly read-only).

## Phase 2 — Org knowledge + observability · *make it measurable and teachable*

Stand up the skill registry (the pilot team's conventions become the first
skills) and wire tracing + labeling. Add multi-repo routing.

- **Build:** `skills/` registry; `packages/observability` (Langfuse + labels);
  repo-router history + semantic tiers.
- **Success metric:** **routing accuracy** + a **trust dashboard leaders actually open**.
- **Watch out for:** skills as copy-paste instead of a reviewed, owned registry;
  no tracing (you can't improve what you don't measure).

## Phase 3 — Verification endcap · *the velocity unlock*

The endcap that lets a human approve a PR **without running the app**. Backend
first (easy), then iOS (the macOS investment).

- **Build:** `packages/verify` backend path (supertest against an ephemeral
  service + test DB); then the iOS path (**EC2 Mac** + Xcode AMI + simulator +
  Maestro/XCUITest) — `infra/ios-mac.tf`.
- **Success metric:** **% of PRs approvable without a human running the app**.
- **Watch out for:** discovering the macOS requirement late — plan the EC2 Mac
  line item (dedicated host, 24h min allocation, cost) in Phase 0, not here.

## Phase 4 — Closed loop + scale · *the system gets smarter on its own*

HiC corrections become reusable rules; failure classification + warm pools;
multi-channel intake (mobile/voice supervision).

- **Build:** correction→rule promotion; warm worker pool; mobile/Slack intake +
  supervision.
- **Success metric:** **escalation rate trending down** as rules accumulate.

---

## Adoption is a people problem, not just a tech problem

- **Win a champion team first.** Their conventions seed the skill registry; their
  merged PRs are your proof.
- **Train "tickets for AI" hygiene.** Explicit acceptance criteria on tickets is
  the single highest-leverage *human* behavior change — it's what Stage 5 verifies
  against. Garbage in, plausible-but-wrong code out.
- **Publish the trust dashboard.** Merge rate, human-edit rate, escalation rate,
  cost/task (`packages/observability/src/dashboard-metrics.ts`). Numbers earn the
  next phase's budget.
- **Treat skills as a shared, reviewed org asset** — PR'd like code, owned by teams.
