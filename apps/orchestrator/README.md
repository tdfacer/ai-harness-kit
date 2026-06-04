# @harness/orchestrator

The **smart control plane** — the half of the dumb-runner/smart-orchestrator split
that holds all the policy. Workers are thin and disposable; everything valuable
and slowly-changing lives here.

## Responsibilities

- **Intake (Stage 1)** — `POST /tasks` + webhook adapters (`jiraWebhookToIntake`,
  `linearWebhookToIntake`, `githubWebhookToIntake`) normalize every channel into
  one `WorkPacket`.
- **Plan / route (Stage 2)** — `intent-classifier.ts` maps free text to an intent
  (keyword heuristic now; `TODO(llm)` to swap in Haiku). `repo-router.ts` resolves
  the target repo via a fallback chain with a **confidence gate** — below `0.6` the
  task is parked `awaiting_human` instead of guessing.
- **Constrain** — `presets.ts` applies the per-intent `IntentPreset` (model, budget,
  turn ceiling, execution mode, read-only flag, PR permission, **tool allowlist**).
  The allowlist is the blast-radius control.
- **Durable record** — `store.ts` (`InMemoryTaskStore` for dev; `TODO(prod)` RDS).
- **Human + learning loop (Stage 8)** — `POST /tasks/:id/respond` unblocks
  escalations; `PATCH /tasks/:id/labels` records outcome/escalation/review-accuracy
  for observability.

## Endpoints

Human / intake surface — mounted at `/` (`routes.ts`):

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/tasks` | Intake: classify → route → preset → create `Task`. |
| `GET` | `/tasks` | List tasks (newest first). |
| `GET` | `/tasks/:id` | Fetch one task. |
| `POST` | `/tasks/:id/respond` | Human unblocks an `awaiting_human` task (e.g. confirm repo). |
| `PATCH` | `/tasks/:id/labels` | The learning loop. |
| `GET` | `/healthz` | Liveness. |

Worker callback surface — mounted at `/api` (`worker-routes.ts`):

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/tasks/:id/work` | Worker pulls `{ packet, preset }`. |
| `POST` | `/api/tasks/:id/status` | Worker reports `{ status, costUsd }`. |
| `POST` | `/api/tasks/:id/questions` | Supervisor hook asks one question. |
| `GET` | `/api/tasks/:id/questions/:qid/answer` | Worker long-polls for the answer. |
| `POST` | `/api/tasks/:id/questions/:qid/answer` | Human supplies the answer. |

Both routers share one `TaskStore`. See `../../docs/ARCHITECTURE.md` for the full
contract table.

## Run

```bash
npm run dev      # tsx watch, listens on :3000 (PORT to override)
npm run typecheck
```

The control plane runs on **ECS Fargate** in prod (`infra/orchestrator.tf`).
`ORCHESTRATOR_URL` must be the public URL the worker can reach back on.
