# ai-harness-kit

> A portable, stack-agnostic **AI development harness** for a TypeScript-backend /
> iOS-frontend / AWS shop. It takes a ticket, plans it, writes the code in an
> isolated environment, **independently verifies it against the original
> acceptance criteria**, reviews it, and opens a draft PR — escalating to a human
> only when it genuinely needs one. Every human interaction makes it smarter.
>
> *The model is a commodity. The system wrapped around it is the moat.* This kit
> is that system, distilled to a liftable starter. The full rationale is in
> [`docs/ai-dev-harness-playbook.md`](../docs/ai-dev-harness-playbook.md).

This is a **scaffold, not a SaaS** — real, compilable TypeScript + Terraform with
the architecture and contracts already wired, and clearly-marked `TODO(...)`s
everywhere an account-specific value (API key, repo auth, DB URL) is needed. Clone
it, fill the TODOs, and you have the skeleton of the harness running.

---

## The 8-stage flow → where it lives

```
  ┌──────────── INTAKE & VERIFICATION ARE THE LOAD-BEARING ENDCAPS ────────────┐
  │                                                                            │
1 INTAKE ─▶ 2 PLAN ─▶ 3 ISOLATE ─▶ 4 EXECUTE ─▶ 5 VERIFY ─▶ 6 REVIEW ─▶ 7 SHIP ─▶ 8 LEARN
  │           │          │            │            │            │          │        │
  │           │          │            │            │            │          │        └─ packages/observability  (labels, tracing, trust dashboard)
  │           │          │            │            │            │          └─ apps/worker/src/git.ts            (draft PR, never merge)
  │           │          │            │            │            └─ packages/review                 (independent policy + semantic pass)
  │           │          │            │            └─ packages/verify                   (★ AC verification: backend + iOS-on-macOS)
  │           │          │            └─ apps/worker                         (Claude Agent SDK runner, preset allowlist = blast radius)
  │           │          └─ infra/ (Fargate + EC2 Mac) + apps/worker/Dockerfile (ephemeral, read-only-root workspace)
  │           └─ apps/orchestrator/src/{intent-classifier,repo-router,presets}.ts  (route + constrain, confidence gate)
  └─ apps/orchestrator/src/routes.ts            (POST /tasks; Jira/Linear/GitHub webhook adapters)

         packages/contracts ── the single source of truth every stage imports (WorkPacket → Task → Verdict → ReviewResult → TaskLabels)
         skills/            ── versioned org-convention skills the agent reads (the proprietary moat)
```

## What's here

| Path | Stage(s) | Purpose |
|------|----------|---------|
| `packages/contracts/` | all | **Single source of truth.** zod schemas + types: `WorkPacket`, `IntentPreset`, `Verdict`, `ReviewResult`, `Task`, `TaskLabels`. No component invents its own shape. Read `SPEC.md`. |
| `apps/orchestrator/` | 1, 2, 8 | The **smart control plane** (Express). Intake + webhook adapters, intent classifier, multi-tier repo router with a confidence gate, preset registry, task store, the human-response + learning-label loop. Worker callback API under `/api`. |
| `apps/worker/` | 3, 4, 7 | The **dumb runner**. Boots in an ephemeral workspace, runs the Claude Agent SDK under the preset's tool allowlist, classifies failures, escalates via the supervisor hook, opens a **draft** PR (never merges, never pushes to protected branches). Ships with a `Dockerfile`. |
| `packages/verify/` | 5 ★ | The **verification endcap** — the highest-leverage stage. Independently tests the *original acceptance criteria*: `backend-verify.ts` (supertest against an ephemeral service), `ios-verify.ts` (**EC2 Mac** + simulator + Maestro/XCUITest). Both return a `Verdict`. |
| `packages/review/` | 6 | **Independent review** — never the executor grading itself. Two layers: fast deterministic policy checks (no-secrets, tests-present, lint) + a semantic LLM pass; auto-revision loop. |
| `packages/observability/` | 8 | The **learning loop**: Langfuse/OTel tracing, task labeling, and the trust-dashboard metrics leaders watch (merge rate, human-edit rate, escalation rate, cost/task). |
| `skills/` | 4 | The **org-knowledge registry** — versioned markdown conventions the agent reads. Your proprietary moat. PR'd and owned by teams. |
| `infra/` | 3 | **Terraform**: Fargate orchestrator + read-only-root workers, **EC2 Mac** for iOS build/verify, RDS Postgres, Secrets Manager, least-priv IAM. |
| `docs/` | — | `USAGE.md` (how to run real work), `LOCAL_DEV.md` (run modes), `ARCHITECTURE.md` (how the pieces talk), `ROLLOUT.md` (phased org adoption). |

## Quickstart

**Runs entirely on your laptop — no AWS, no Docker, no DB, no API key.** The
`infra/` Terraform and worker `Dockerfile` are for production scale-out only.

```bash
make install            # install all workspaces
make demo               # ▶ whole loop offline: boot → submit → dry-run worker → result
```

`make demo` boots the orchestrator, submits a task, runs the worker in dry-run
mode (mock agent + mock git, no key), and prints the completed task with a mock
draft-PR url + verdict.

**To use it for real work** — pick an intent, point it at a repo, read the result:
**[docs/USAGE.md](docs/USAGE.md)** is the practical guide (recipes for investigate /
fix_bug / implement_feature, how to inspect a run, troubleshooting, a cheat sheet).
See **[docs/LOCAL_DEV.md](docs/LOCAL_DEV.md)** for the run modes. Or just `make help`.

```bash
cp .env.example .env    # fill in ANTHROPIC_API_KEY, GITHUB_TOKEN, etc. (for real runs)
make typecheck          # the kit's main quality gate
make dev                # run the orchestrator control plane on :3000

# Submit a task (intent is classified if omitted):
curl -sX POST localhost:3000/tasks -H 'content-type: application/json' -d '{
  "instructions": "Add a /healthz endpoint that returns build SHA",
  "acceptanceCriteria": ["GET /healthz returns 200", "body includes a gitSha field"],
  "targetRepo": "git@github.com:your-org/your-service.git"
}' | jq

curl -s localhost:3000/tasks | jq          # list tasks
```

The worker then pulls its work from `GET /api/tasks/:id/work`, runs, reports
status to `POST /api/tasks/:id/status`, and can ask a human via
`POST /api/tasks/:id/questions`. See [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

## Before you go to prod (TODO checklist)

The kit compiles and runs the control loop locally; these are the account-specific
seams to wire (each is a `TODO(...)` in the code):

- [ ] **Model provider** — set `ANTHROPIC_API_KEY` (or `CLAUDE_CODE_USE_BEDROCK=1` + region).
- [x] **Intent classifier** — ✅ *worked example, already wired.* `LlmIntentClassifier` (`intent-classifier.ts`) does a Claude Haiku forced-tool-use call validated with zod; it activates automatically when `ANTHROPIC_API_KEY` is set and falls back to the keyword heuristic otherwise. Use this as the template for wiring the remaining LLM seams (semantic review, planner).
- [ ] **Repo router** — implement the history-frequency and semantic-search tiers; today only explicit-config + name-mention are live (`repo-router.ts`).
- [ ] **Task store** — replace `InMemoryTaskStore` with an RDS Postgres-backed store (`store.ts`; see `infra/rds.tf`).
- [ ] **Repo clone auth** — inject a credential helper / installation token so private clones succeed (`worker/run-task.ts`).
- [ ] **Verify handoff** — replace the worker's stub `verify()` with a real `@harness/verify` import.
- [ ] **Backend verify** — set the app start command + test DB URL (`backend-verify.ts`).
- [ ] **iOS verify** — provision an **EC2 Mac** with a baked Xcode AMI; set scheme/simulator (`ios-verify.ts`, `infra/ios-mac.tf`). *This is the one genuinely net-new infra item vs. a pure-cloud backend harness — plan it early.*
- [ ] **Review LLM + lint** — wire the semantic-review model and the repo's lint command (`packages/review`).
- [ ] **Webhook secrets** — verify Jira/Linear/GitHub webhook signatures (`routes.ts`).
- [ ] **Worker auth** — require a worker-scoped `X-API-Key` on the `/api` surface (`worker-routes.ts`).
- [ ] **Observability keys** — set Langfuse keys; confirm labels flow as scores (`packages/observability`).
- [ ] **Infra values** — fill VPC/subnet/account IDs in `infra/variables.tf`; review IAM least-priv.
- [ ] **Prompt caching** — enable it on the SDK/LLM calls early; it was ~3× cost reduction in the origin system.

## Provenance

Distilled from the `trevor-agents` orchestrator (`docs/system-overview.md`,
`docs/harness-workflow-jtbd.md`, `docs/consolidated-harness-analysis.md`) and
generalized in `docs/ai-dev-harness-playbook.md`. Re-targeted from Python/EC2 to
TypeScript/Fargate(+EC2 Mac for iOS).
