# Local Development

The harness runs **entirely on your laptop** — no AWS, no Docker, no database, no
secrets. The `infra/` Terraform and the worker `Dockerfile` are for production
scale-out only; you never need them to develop or demo.

There are three ways to run it locally, from least to most setup.

---

## 0. One-command offline demo (no API key)

The fastest way to see the whole loop:

```bash
make install      # once
make demo         # boot → submit a task → run the worker (dry-run) → print result
```

`make demo` (script: `scripts/local-demo.sh`) boots the orchestrator on a local
port, submits a task, runs the worker in **dry-run** mode (mock agent + mock
git), prints the final task — `status=completed`, a mock draft-PR url, and a
`backend/pass` verdict — then shuts down. Needs nothing but Node 20+. Example tail:

```
status   : completed
cost     : $0.0123
prUrl    : https://github.com/dry-run/example/pull/1
verdict  : backend/pass
events   :
   - intake        received from api
   - intent        classified as fix_bug (confidence 0.95): keyword heuristic ...
   - routing       routed to git@github.com:example/api.git via explicit (1.00)
   - preset        applied preset fix_bug: model=claude-sonnet, mode=open_pr, ...
   - worker_status → planning → running → verifying → completed
```

---

## 0.5 `make real-run` — submit + run one task in a single command

A convenience wrapper over modes 2 and 3. Start the orchestrator once
(`make dev` in another terminal), then:

```bash
# Offline (no key) — same as the manual dry-run, one line:
make real-run DRY=1 REPO=git@github.com:you/repo.git \
  INSTRUCTIONS='Add a /healthz endpoint returning {"status":"ok"}'

# Real run — needs ANTHROPIC_API_KEY exported (and gh auth if it opens a PR):
export ANTHROPIC_API_KEY=sk-ant-...
make real-run REPO=git@github.com:you/repo.git INTENT=investigate \
  INSTRUCTIONS='Explain how auth token validation works and where it can 500'
```

It submits the task (capturing the id for you — no manual `$ID`), runs the
worker, and prints the final `status / cost / prUrl / verdict`.

| Arg | Default | Notes |
|-----|---------|-------|
| `REPO` | — (required) | clone URL of the target repo |
| `INSTRUCTIONS` | — (required) | what to do |
| `INTENT` | `investigate` | `investigate` (read-only, no PR — safest first run) · `fix_bug` · `implement_feature` · `run_tests` |
| `AC` | empty | acceptance criteria, `"||"`-separated: `AC="crit one||crit two"` |
| `BRANCH` | `main` | base branch to branch off / PR into |
| `DRY` | unset | `DRY=1` → mock agent + git, no key needed |

Guardrails: a real run with no `ANTHROPIC_API_KEY` is refused; if routing parks
the task as `awaiting_human` (low confidence), it tells you to confirm the repo
first. **Default `INTENT=investigate`** so your first real run is read-only — no
branch push, no PR — until you opt into `fix_bug`.

## 1. Control plane only

The orchestrator runs in-process with an `InMemoryTaskStore` — no DB, no key
(intent classification falls back to the keyword heuristic with no
`ANTHROPIC_API_KEY`).

```bash
make dev          # tsx runs apps/orchestrator on :3000

# another shell:
curl -sX POST localhost:3000/tasks -H 'content-type: application/json' -d '{
  "instructions": "fix the login crash when the token is expired",
  "acceptanceCriteria": ["expired token returns 401, not 500"],
  "targetRepo": "git@github.com:you/repo.git"
}' | jq
curl -s localhost:3000/tasks | jq
curl -s localhost:3000/tasks/<id> | jq        # full task record
```

This exercises intake → intent classification → repo routing (with the
confidence gate) → preset selection → the task store. Submit a task with **no**
`targetRepo` and a vague instruction to watch it park as `awaiting_human`.

---

## 2. Full loop with the worker (dry-run, manual)

Run the worker yourself against the local orchestrator. Dry-run skips the real
agent and uses a mock git, so no key / repo / `gh` needed:

```bash
# 1. start the orchestrator (terminal A)
make dev

# 2. submit a task and grab its id (terminal B)
ID=$(curl -sX POST localhost:3000/tasks -H 'content-type: application/json' \
  -d '{"instructions":"fix the login crash","targetRepo":"git@github.com:you/repo.git"}' \
  | jq -r .task.id)

# 3. run the worker in dry-run
TASK_ID=$ID \
ORCHESTRATOR_URL=http://localhost:3000 \
ORCHESTRATOR_API_KEY=dev \
WORKSPACE_ROOT=$(mktemp -d) \
HARNESS_DRY_RUN=1 \
  npx tsx apps/worker/src/entrypoint.ts

# 4. see the result persisted on the orchestrator
curl -s localhost:3000/tasks/$ID | jq '.task | {status, prUrl, verdict, costUsd}'
```

Even in dry-run, the branch-prefix / protected-branch / draft-only guards in
`git.ts` run for real against the mock calls — so the safety model is exercised.

---

## 3. Full loop for real (your laptop, still no AWS)

Drop `HARNESS_DRY_RUN` and provide credentials. The worker then genuinely clones,
runs the Claude Agent SDK, commits, and opens a draft PR — all from your machine.

```bash
export ANTHROPIC_API_KEY=sk-...      # the agent SDK needs this
gh auth login                        # for `gh pr create --draft`

TASK_ID=$ID \
ORCHESTRATOR_URL=http://localhost:3000 \
ORCHESTRATOR_API_KEY=dev \
WORKSPACE_ROOT=$(mktemp -d) \
  npx tsx apps/worker/src/entrypoint.ts
```

Requirements: an `ANTHROPIC_API_KEY`, a repo the machine can clone (public, or a
token configured for private), and `gh` auth for PR creation. With a key set,
the **intent classifier also upgrades** from the keyword heuristic to the Haiku
LLM call automatically.

---

## What's real vs. stubbed locally

| Piece | Local status |
|------|--------------|
| Orchestrator, intake, routing, presets, store | **Real**, in-process (`InMemoryTaskStore`) |
| Intent classifier | **Real** — keyword w/o key, Haiku LLM w/ key |
| Worker run loop, status callbacks, supervisor Q&A | **Real** |
| Per-turn activity (text + tool calls) + final agent result | **Real** — streamed to `Task.events`, final text persisted to `Task.result` |
| Git clone / branch / commit / push | **Real** (`git` CLI) — mocked under `HARNESS_DRY_RUN` |
| Agent execution | **Real** Claude Agent SDK — skipped under `HARNESS_DRY_RUN` |
| `verify()` handoff | **Stubbed pass** (`run-task.ts`) — wire `@harness/verify` for real AC checks |
| PR creation | `gh pr create --draft` — mocked under `HARNESS_DRY_RUN` |
| RDS / Fargate / EC2 Mac / Secrets Manager | **Not used locally at all** |

## Quality gate

```bash
make typecheck    # tsc --noEmit across all 6 workspaces — the kit's main gate
```

See the README's "Before you go to prod" checklist for the account-specific
seams to wire before deploying.
