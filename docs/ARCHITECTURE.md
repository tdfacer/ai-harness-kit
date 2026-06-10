# Architecture

How the components of `ai-harness-kit` talk to each other, and the principles the
wiring encodes. For the *why*, read `../../docs/ai-dev-harness-playbook.md`.

---

## v2 — the Linear-native, stage-gated pipeline (the current front door)

```
            Linear ticket + `agent:*` label            (the human UI: labels + comments)
                      │ poll (LinearPort seam — webhooks/Agents API swap in here)
                      ▼
        ┌─────────────────────────────┐
        │  apps/daemon (one process)  │  finds triggered tickets, resumes parked runs
        └──────────────┬──────────────┘
                       ▼
        ┌────────────────────────────────────────────────────────────────┐
        │  @harness/engine — pipeline.ts owns the GATES                  │
        │                                                                │
        │  plan ──▶ [plan gate] ──▶ implement ──▶ verify ──▶ review ──▶ ship │
        │  heavy     human /approve   lighter      engine     DIFFERENT   draft │
        │  model,    (or auto), in    model, iso   re-runs    model,      PR    │
        │  read-only the ticket       clone, tool  proof cmds fresh       only  │
        │  repo      thread           allowlist    as e-vidence context         │
        │                                                                │
        │  every stage → StageRecord + Evidence into the run bundle:     │
        │  runs/<TICKET>-<id>/{run.json, artifacts/, evidence/, workspace/} │
        └────────────────────────────────────────────────────────────────┘
```

**The four anti-self-preference guards in the review stage** (structural, not
prompt-promises): a different model than the implementer; a fresh session that
never saw the implementer's reasoning (artifacts only: ticket, diff, evidence);
a deterministic policy floor (secrets/tests/blast-radius/lint) that runs before
any model opinion; schema-validated findings with file/line — "LGTM" is not a
finding.

**The verification floor:** the engine itself executes the repo's verify
commands and records transcripts + exit codes as evidence files. The verifier
model maps acceptance criteria to that evidence, but a non-zero exit can never
become a `pass` — determinism outranks judgment (`stages/verify.ts`).

**Where v1 fits:** everything below this section is the v1 control-plane/worker
topology. It remains the cloud scale-out path — when the POC outgrows one host,
the engine's implement/verify stages move behind the worker HTTP contract and
the daemon becomes the orchestrator's intake adapter. Contracts are shared, so
that move doesn't change any data shape.

---

## The two core principles in the wiring

**1. Dumb runner, smart orchestrator.** All policy — intake, intent
classification, repo routing, preset selection, the durable record, the
human/learning loop — lives in `apps/orchestrator`. The `apps/worker` runner is
deliberately thin: it pulls a fully-resolved `{ packet, preset }`, executes the
agent inside the preset's tool allowlist, and reports back over HTTP. Swap the
SDK or the VCS and the contract surface doesn't move. The expensive, valuable,
slowly-changing logic stays in one place; the disposable per-task thing stays
disposable.

**2. One source of truth.** `packages/contracts` defines every shared shape as a
zod schema (+ inferred type). Every other package imports from `@harness/contracts`
and **validates at each trust boundary** (HTTP intake, worker callback, DB load).
A `Verdict` produced on an iOS simulator and one produced by a backend test
harness are the *same shape*, so review and labeling read both without translation.

---

## Data flow

```
WorkPacket ──▶ Task ──▶ plan ──▶ Verdict ──▶ ReviewResult ──▶ TaskLabels
(Stage 1)     (record)  (St.2)   (Stage 5)   (Stage 6)        (Stage 8)
```

A `Task` wraps exactly one `WorkPacket` and is the durable row that accumulates
the plan, verdict, review, PR URL, cost, an append-only event log, and finally
the learning labels. `Task.status` walks the pipeline:
`queued → planning → running → verifying → reviewing → (awaiting_human) → completed | failed`.

---

## Process topology

```
   Jira / Linear / GitHub / API / Mobile
                 │  (webhook adapters normalize → intake)
                 ▼
        ┌───────────────────────────────┐
        │  apps/orchestrator (Fargate)  │   the SMART control plane
        │  "/"     human + intake API   │
        │  "/api"  worker callback API  │◀───────────────┐
        │  TaskStore (RDS in prod)      │                │ HTTP (worker reaches OUT only)
        └───────────────────────────────┘                │
                 │ launches one per task                 │
                 ▼                                        │
        ┌───────────────────────────────┐                │
        │  apps/worker (Fargate task,    │  the DUMB runner
        │  read-only root + /workspace)  │
        │   1. GET  /api/tasks/:id/work  │── pulls {packet, preset}
        │   2. clone + agent/<id> branch │
        │   3. Claude Agent SDK          │   allowedTools = preset.allowedTools (blast radius)
        │   4. POST /api/tasks/:id/status│── planning→running→verifying→…
        │   5. supervisor hook ──────────│── POST /questions ; poll GET …/answer
        │   6. @harness/verify ──────────│── Verdict (backend here; iOS on EC2 Mac)
        │   7. @harness/review ──────────│── ReviewResult (independent pass)
        │   8. open DRAFT PR (never merge)
        └───────────────────────────────┘
```

iOS verification can't run on Fargate (needs Xcode + simulator), so the iOS path
in `@harness/verify` runs on an **EC2 Mac** instance — see `infra/ios-mac.tf`.

---

## The worker ↔ orchestrator HTTP contract

The worker is an ephemeral container with **no inbound networking** — it can only
reach *out*. So it pulls work, pushes status, and long-polls for human answers.
All endpoints are under `/api` (`apps/orchestrator/src/worker-routes.ts`); the
worker client lives in `apps/worker/src/{run-task,supervisor-hook}.ts`.

| Method & path | Direction | Body / returns | Purpose |
|---|---|---|---|
| `GET /api/tasks/:id/work` | worker → orch | → `{ packet, preset }` | Pull resolved work + its preset. `409` if routing incomplete. |
| `POST /api/tasks/:id/status` | worker → orch | `{ status, costUsd, verdict?, prUrl?, result? }` | Every state transition; terminal transitions carry the verdict, PR url, and the agent's final result text. |
| `POST /api/tasks/:id/activity` | worker → orch | `{ events: [{kind, message}] }` | Per-turn activity (agent text, tool calls) streamed live, appended to `Task.events` so `GET /tasks/:id` shows what happened turn by turn. |
| `POST /api/tasks/:id/questions` | worker → orch | `{ question }` → `{ questionId }` | Supervisor hook; parks task `awaiting_human`. |
| `GET /api/tasks/:id/questions/:qid/answer` | worker → orch | → `{ answer: string\|null }` | Worker long-polls until answered. |
| `POST /api/tasks/:id/questions/:qid/answer` | human → orch | `{ answer }` | Human answers; task → `running`. |

Human/intake surface (mounted at `/`, `apps/orchestrator/src/routes.ts`):

| Method & path | Body | Purpose |
|---|---|---|
| `POST /tasks` | intake (`instructions`, `acceptanceCriteria`, …) | Classify → route → apply preset → create `Task`. |
| `GET /tasks`, `GET /tasks/:id` | — | List / fetch. |
| `POST /tasks/:id/respond` | `{ answer, targetRepo? }` | Unblock an `awaiting_human` task (e.g. confirm the routed repo). |
| `PATCH /tasks/:id/labels` | `{ outcome?, escalationQuality?, reviewAccuracy? }` | **The learning loop** — labels flow to observability as categorical scores. |

Both routers share one `TaskStore`, so a worker's status report and a human's
label land on the same task row.

---

## Three human-oversight boundaries (where a human sits, and why)

| Boundary | Pattern | In the code |
|---|---|---|
| Task execution | Human-**on**-the-loop | Agent runs autonomously; the supervisor hook + cycling-failure detection escalate only on exception. |
| System governance | Human-**in**-command | Humans own the presets, the confidence gate, the policy checks, the skills. HiC corrections become rules. |
| Merge / deploy | Human-**in**-the-loop | The worker opens a **draft** PR and never merges or pushes to protected branches (`apps/worker/src/git.ts`). |

---

## Where each thing is written

- `Task.plan` ← planner (orchestrator). `packet.targetRepo`/`branch` ← repo router.
- `Task.verdict` ← `@harness/verify` (via the worker). A `fail` blocks the PR.
- `Task.review` ← `@harness/review` (independent pass). `revise_and_retry` loops
  feedback back to the worker.
- `Task.prUrl` ← worker after a passing verdict (Stage 7).
- `Task.labels` ← `PATCH /tasks/:id/labels` (human) or PR-merge webhook (auto) →
  `@harness/observability` pushes them as scores (Stage 8).
