# Using the Harness for Real Work

The practical guide: how to point the harness at a repo, choose what kind of work
it does, run it, and read the result. If you only remember one thing, remember
the **cheat sheet** at the bottom.

> Mental model: you submit a **task** (an intent + instructions + a target repo).
> The orchestrator classifies, routes, and applies a **preset** (model, budget,
> tool allowlist). A **worker** clones the repo, runs the agent under that preset,
> streams what it does turn by turn, captures a result, verifies, and — for write
> intents — opens a **draft PR** you review. It never merges, never pushes to
> `main`.

You run two things: **`make dev`** (the control plane — leave it running in one
terminal) and the **worker**, which `make real-run` launches per task in another.

---

## 1. Pick an intent

The intent decides everything about how the agent is constrained — model, budget,
which tools it can touch, and whether it can open a PR. *Constraint is a feature:
a read-only intent literally cannot edit a file.*

| Intent | What it does | Mutates repo? | Opens PR? | Model | Budget | Use when |
|--------|--------------|:---:|:---:|-------|:---:|----------|
| `investigate` | Reads the code, answers a question, writes an analysis | No | No | Haiku | $0.50 | "How does X work?", "Where would I change Y?", scoping |
| `run_tests` | Runs the existing test suite, reports results | No | No | Haiku | $1 | "Is the suite green?", reproduce a CI failure |
| `fix_bug` | A focused change to repair a defect | Yes | **Yes** | Sonnet | $3 | A known, bounded bug |
| `implement_feature` | Builds new capability | Yes | **Yes** | Opus | $10 | A new endpoint/screen/integration |

(Defined in `apps/orchestrator/src/presets.ts` — tune models/budgets/tools there.)

**Start read-only.** Your first run against any repo should be `investigate` — no
branch, no push, no PR, just an analysis. Once you trust it, move to `fix_bug`.

---

## 2. Recipes

All recipes assume the control plane is running:

```bash
make dev          # terminal A — leave it up (the task store is in this process)
```

### A. Rehearse with zero risk (offline, no key, no repo touched)
```bash
make demo
# or drive your own inputs through the mock agent + mock git:
make real-run DRY=1 REPO=git@github.com:you/repo.git INTENT=fix_bug \
  INSTRUCTIONS='Add a /healthz endpoint'
```

### B. Investigate (read-only) — the safe first real run
Needs: a model (your `ANTHROPIC_API_KEY`, or ambient Claude Code auth) + **read**
access to the repo.
```bash
make real-run REPO=git@github.com:you/repo.git INTENT=investigate \
  INSTRUCTIONS='How is auth handled, and where would I add rate limiting? Name the files.'
```
The analysis lands in `task.result` (printed at the end, and queryable — see §4).

### C. Make a real change → a draft PR  ← the "real work" path
Needs: **write** access to the repo (to push the agent branch) + **`gh auth login`**
(to open the PR) + a model.
```bash
make real-run REPO=git@github.com:you/repo.git INTENT=fix_bug \
  INSTRUCTIONS='Fix the 500 when an expired token is used; it should return 401' \
  AC='expired token returns 401 not 500||no regression in the auth tests'
```
What happens: clones → creates `agent/<id>-work` → agent edits + commits → opens a
**draft PR** into `main` (or `BRANCH=`). You review and merge. It cannot push to
`main` and cannot merge.

For larger work use `INTENT=implement_feature` (Opus, $10 budget, test tools).

### D. A change off a non-default base branch
```bash
make real-run REPO=git@github.com:you/repo.git INTENT=fix_bug BRANCH=develop \
  INSTRUCTIONS='...'
```

---

## 3. Write instructions the agent can actually execute

- **Be directive, not exploratory.** "Add a `/healthz` route returning `{status:'ok'}`"
  beats "look into health checks". Exploratory phrasing makes the agent stop after
  exploring.
- **Put acceptance criteria in `AC`** (`"crit one||crit two"`). They're shown to the
  agent and are what the verification endcap checks (once you wire real verify).
- **Name files/areas if you know them** — it routes the agent straight there.
- Keep one task = one coherent change. Chain tasks for multi-step work.

---

## 4. Inspect a run

The end-of-run output prints `status / cost / prUrl / verdict / turns / result`.
To inspect any task later (`$ID` is printed at submit time):

```bash
# everything
curl -s localhost:3000/tasks/$ID | jq '.task | {status, costUsd, prUrl, verdict, result}'

# just the agent's answer (the deliverable for investigate)
curl -s localhost:3000/tasks/$ID | jq -r '.task.result'

# what the agent DID, turn by turn (text it wrote + tools it called)
curl -s localhost:3000/tasks/$ID | jq -r '.task.events[] | select(.kind=="agent_text" or .kind=="tool_use") | "\(.kind): \(.message)"'

# the full chronological log (status changes, routing, preset, activity)
curl -s localhost:3000/tasks/$ID | jq -r '.task.events[] | "\(.ts) \(.kind): \(.message)"'

# list recent tasks
curl -s localhost:3000/tasks | jq -r '.tasks[] | "\(.id)  \(.status)  \(.packet.intent)"'
```

Live, while it runs: the worker streams each turn to stdout (`turn N tool_use: …`).

---

## 5. Submit without `make` (the raw API)

`make real-run` is a wrapper over one HTTP call — useful to know for scripting or
other clients (CI, the future mobile app):

```bash
curl -sX POST localhost:3000/tasks -H 'content-type: application/json' -d '{
  "instructions": "Fix the expired-token 500",
  "acceptanceCriteria": ["expired token returns 401 not 500"],
  "targetRepo": "git@github.com:you/repo.git",
  "intent": "fix_bug",          // omit to let the classifier guess
  "branch": "main"
}' | jq -r .task.id
```
Then launch the worker (what `make real-run` does for you):
```bash
TASK_ID=<id> ORCHESTRATOR_URL=http://localhost:3000 ORCHESTRATOR_API_KEY=dev \
WORKSPACE_ROOT=$(mktemp -d) npx tsx apps/worker/src/entrypoint.ts
```

---

## 6. When a task pauses for you (`awaiting_human`)

- **Low routing confidence** (you didn't pass `targetRepo`, or it was ambiguous):
  the task parks before running. Confirm the repo:
  ```bash
  curl -sX POST localhost:3000/tasks/$ID/respond \
    -H 'content-type: application/json' \
    -d '{"answer":"use this repo","targetRepo":"git@github.com:you/repo.git"}'
  ```
  Then re-launch the worker for that `$ID`. (Easiest: just always pass `REPO=`.)
- **The agent asked a question mid-run** (supervisor hook): the question is logged
  as a `supervisor_question` event with a `questionId` in the worker output. Answer
  it: `POST /api/tasks/$ID/questions/$QID/answer {"answer":"..."}`.

---

## 7. Troubleshooting

| Symptom | Cause | Fix |
|---------|-------|-----|
| `model "…" may not exist` | preset model IDs don't match your provider | edit `apps/orchestrator/src/presets.ts` to your account/Bedrock IDs |
| task stuck `awaiting_human` right away | routing below the 0.6 confidence gate | pass `REPO=` (or `POST /respond` with `targetRepo`) — see §6 |
| `'origin' does not appear to be a git repository` | (fixed) git ran outside the clone | update to current `main` |
| `git clone` fails / hangs | repo access — SSH key or token | `git clone <REPO>` by hand to confirm access; private repos need creds |
| `gh pr create` fails | not authenticated | `gh auth login`, or use `INTENT=investigate` (no PR) |
| worker: `missing required env var TASK_ID` | ran the worker without submitting first | use `make real-run` (it submits + captures the id) |
| `ANTHROPIC_API_KEY not set` from `make real-run` | real run with no key | export the key, or add `DRY=1` to rehearse |
| orchestrator `connection refused` | `make dev` not running | start it in another terminal |

---

## 8. Tracing runs in Langfuse (optional)

The orchestrator owns observability: it emits **one Langfuse trace per task** — a
span per turn (the agent's text + each tool call), accumulated cost, the final
result, and your labels as categorical scores. Workers stay thin; everything is
emitted from the control plane.

**Enable it** (the orchestrator auto-loads repo-root `.env` on boot):

```bash
# .env  (repo root — gitignored)
LANGFUSE_PUBLIC_KEY=pk-lf-...
LANGFUSE_SECRET_KEY=sk-lf-...
LANGFUSE_BASE_URL=http://localhost:3000     # your local Langfuse (or the cloud URL)
```

⚠️ **Port clash:** a local Langfuse usually serves on **:3000 — the orchestrator's
default port too.** Run the orchestrator elsewhere and point `real-run` at it:

```bash
PORT=3001 make dev                                      # terminal A
ORCHESTRATOR_URL=http://localhost:3001 \
  make real-run REPO=git@github.com:you/repo.git INTENT=investigate \
    INSTRUCTIONS='...'                                  # terminal B
```

On boot you'll see `[orchestrator] Langfuse tracing enabled → <url>`. Run a task,
then open Langfuse: one trace named `task:<intent>`, with the turn-by-turn spans,
cost, and result. `PATCH /tasks/:id/labels` adds `outcome` / `escalation_quality`
/ `review_accuracy` as scores. Without the keys, tracing is a silent no-op — the
kit runs exactly the same. (`tracing.ts` is provider-thin; swap Langfuse for OTel
by implementing the same `Tracer` interface.)

## 9. What's still stubbed (so you're not surprised)

- **Verification** (`packages/verify` handoff) returns a **pass** without actually
  building/testing your repo yet — so a `fix_bug` PR opens regardless of whether the
  change works. **Review the PR yourself.** Wiring real AC verification is the
  highest-value next step (see the README prod checklist).
- **`investigate` result** can be the agent's closing summary rather than its full
  write-up, because read-only runs in plan mode (the deep analysis may go to a plan
  file). The summary still names files/options.
- Single-node, in-memory task store: restarting `make dev` loses tasks. Fine for
  dev; prod uses RDS (`infra/`).

---

## Cheat sheet — remember this next time

```bash
# 1. control plane (leave running)
make dev

# 2. safe first look at a repo (read-only, no PR)
make real-run REPO=git@github.com:you/repo.git INTENT=investigate \
  INSTRUCTIONS='How does X work and where would I change it?'

# 3. a real change (draft PR — needs write access + gh auth)
make real-run REPO=git@github.com:you/repo.git INTENT=fix_bug \
  INSTRUCTIONS='Fix <bug>; it should <expected behavior>' \
  AC='<criterion one>||<criterion two>'

# 4. read the result / see what it did
curl -s localhost:3000/tasks/$ID | jq '.task | {status, prUrl, result}'

# rehearse anything offline with no key:  add DRY=1
```

Intents: **investigate** (read-only) · **run_tests** · **fix_bug** (PR) ·
**implement_feature** (PR). See also `docs/LOCAL_DEV.md` (run modes) and
`docs/ARCHITECTURE.md` (how it works).
