# ai-harness-kit

> **Label a Linear ticket. Get verifiable work back.**
>
> Put `agent` on a ticket and the harness plans it with a heavy model, posts the
> plan for a human `/approve`, implements it with a lighter model in an isolated
> clone, **independently re-verifies the acceptance criteria with captured
> evidence**, has a *different* model review the diff in a fresh session, and
> opens a draft PR whose body is the proof-of-work bundle. Escalates to a human
> only when it genuinely needs one.
>
> *The model is a commodity. The system wrapped around it is the moat.* The full
> rationale is in [`docs/ai-dev-harness-playbook.md`](../docs/ai-dev-harness-playbook.md).

Why this beats "just use Claude Code on the ticket":

- **Model tiering** — expensive model where judgment concentrates (planning,
  review), cheaper model where the plan has already absorbed the ambiguity
  (implementation). Auditable per run, per stage, with costs.
- **Gates between stages** — nothing moves forward without a recorded
  `GateDecision`: a human `/approve` on the plan, deterministic schema/policy
  checks everywhere else. The audit trail is part of the run record.
- **Proof of work, not claims** — the engine re-runs the repo's test/typecheck
  commands itself and captures transcripts as evidence; each acceptance
  criterion gets an explicit ruling citing that evidence. A failing command can
  never become a passing verdict.
- **No self-grading** — the reviewer is a different model, in a fresh session,
  that sees only the ticket, diff, and evidence — never the implementer's
  reasoning. Deterministic policy checks (secrets, tests-present, blast radius)
  run first and can't be argued with.
- **Graduated autonomy** — `agent:analyze` (read-only) → `agent:plan` →
  `agent` (human-gated implement) → `agent:auto`. Teams climb the ladder as
  trust accumulates; every rung is a label.

## Quickstart

**The demo runs entirely offline — no Linear workspace, no API key, no AWS.**
Model calls are synthesized, but everything deterministic is real: a real repo
is cloned, a real `agent/` branch is cut, verify commands really execute into
evidence files, and the plan gate really parks the run until "/approve".

```bash
make install            # once
make demo               # ▶ watch a ticket go plan → gate → implement → verify → review → done
```

To point it at a real Linear workspace and repo:

```bash
cp harness.config.example.json harness.config.json   # team key → repo routing + verify commands
cp .env.example .env                                  # LINEAR_API_KEY, ANTHROPIC_API_KEY, GITHUB_TOKEN
make daemon                                           # polls for agent:* labels every 30s
```

Then put `agent:analyze` on a small ticket and read the comment that comes
back. **[docs/LINEAR.md](docs/LINEAR.md)** is the operator's manual: label
taxonomy, gate commands, the life of a run, trust boundaries, extension seams.

## The 8-stage flow → where it lives

```
1 INTAKE ─▶ 2 PLAN ─▶ 3 ISOLATE ─▶ 4 EXECUTE ─▶ 5 VERIFY ─▶ 6 REVIEW ─▶ 7 SHIP ─▶ 8 LEARN
  │           │          │            │            │            │          │        │
  │           │          │            │            │            │          │        └─ run bundle + labels (packages/observability seam)
  │           │          │            │            │            │          └─ engine/stages/ship.ts      (draft PR = rendered proof of work)
  │           │          │            │            │            └─ engine/stages/review.ts + packages/review  (different model, fresh context, policy floor)
  │           │          │            │            └─ engine/stages/verify.ts   (★ engine re-runs proof commands; per-criterion rulings)
  │           │          │            └─ engine/stages/implement.ts  (lighter model, allowlist = blast radius)
  │           │          └─ engine/git.ts + run-store.ts   (isolated clone per run; agent/ branches only)
  │           └─ engine/stages/plan.ts   (heavy model, read-only repo access → schema-valid Plan a human approves)
  └─ apps/daemon + packages/linear       (label-triggered intake; the ticket thread is the UI)

        packages/contracts ── the single source of truth (TicketRef → Run → Plan → Evidence → Verdict → ReviewResult)
        engine/pipeline.ts ── the state machine that owns the GATES between every stage
```

## What's here

| Path | Purpose |
|---|---|
| `packages/contracts/` | **Single source of truth.** zod schemas: `Run`, `Plan`, `Evidence`, `GateDecision`, `Verdict`, `ReviewResult`, … No component invents its own shapes. See `SPEC.md`. |
| `packages/linear/` | Label taxonomy (the human "UI"), the `LinearPort` seam, the real `@linear/sdk` adapter, and an offline mock. |
| `packages/engine/` | The stage-gated pipeline: stages, gates, agent runner (allowlist = law), git safety rails, evidence/run-bundle store. |
| `apps/daemon/` | The front door: polls Linear for trigger labels, drives the engine, resumes gate-parked runs. Deliberately boring. |
| `packages/review/` | Deterministic policy checks + the semantic second-opinion pass (reused by the engine's review stage). |
| `packages/verify/`, `packages/observability/` | v1 verification surfaces (incl. iOS-on-EC2-Mac) and the Langfuse/labeling loop — the seams the POC grows into. |
| `apps/orchestrator/`, `apps/worker/`, `infra/` | The v1 control plane / cloud worker topology + Terraform (Fargate, EC2 Mac, RDS). The scale-out path once the POC outgrows one host: wrap the engine's stages behind the worker HTTP contract. See `docs/USAGE.md`. |
| `skills/` | Versioned org-convention skills agents read. The proprietary moat. |
| `docs/` | `LINEAR.md` (operator manual) · `ARCHITECTURE.md` · `ROLLOUT.md` · v1: `USAGE.md`, `LOCAL_DEV.md`. |

## Before you trust it with real tickets (checklist)

- [ ] `harness.config.json` — real repos, real `verifyCommands` (this is the
      single highest-leverage config in the system).
- [ ] `gh auth` / SSH with **clone + PR scope, no merge rights**.
- [ ] Start the team on `agent:analyze` + `agent:plan` only; add `agent` after
      the first few plans read well; `agent:auto` is earned, not default.
- [ ] Write acceptance criteria on tickets (an `## Acceptance Criteria`
      checklist). The planner derives them when missing, but author-written AC
      is the highest-leverage human habit in the whole system.
- [ ] Decide where the daemon lives (a dev box is fine for the POC; it needs
      git + gh + node 20).
- [ ] Per-run container isolation before untrusted repos/commands (ROLLOUT.md).
- [ ] Wire `packages/observability` (Langfuse) when you want the trust
      dashboard: merge rate, human-edit rate, escalation rate, cost/task.

## Provenance

Distilled from the `trevor-agents` orchestrator and generalized in
`docs/ai-dev-harness-playbook.md`. v2 (this top-level flow) re-centers the
harness on Linear-native, stage-gated runs with proof-of-work evidence; the v1
orchestrator/worker control plane remains as the cloud scale-out skeleton.
