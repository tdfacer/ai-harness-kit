# Linear Integration — setup, taxonomy, and the life of a run

The harness's UI is Linear itself: a human triggers work with a label, approves
plans with a comment, and reads everything — plan, gate decisions, verification
evidence, review findings, the PR link — in the ticket thread. This doc is the
operator's manual.

---

## Setup (10 minutes)

1. **API key.** Linear → Settings → Security & access → API keys. For the POC a
   personal or workspace key is fine. Put it in `.env` as `LINEAR_API_KEY`.
   (The production upgrade is Linear's OAuth **Agents** surface, where the
   harness becomes a workspace member with its own avatar and session UI — that
   swaps `packages/linear/src/linear-api.ts`, nothing else.)

2. **Routing table.** `cp harness.config.example.json harness.config.json` and
   map each Linear **team key** to its repo:

   ```json
   {
     "linear": { "teamKeys": ["ENG"] },
     "repos": {
       "ENG": {
         "url": "git@github.com:your-org/your-service.git",
         "baseBranch": "main",
         "verifyCommands": ["npm test", "npx tsc --noEmit"],
         "lintCommand": ["npm", "run", "lint"]
       }
     }
   }
   ```

   `verifyCommands` matter more than anything else in this file: they are the
   **proof commands** the engine runs itself after implementation, capturing
   transcripts + exit codes as evidence. Use the repo's real test/typecheck/build.
   A `"*"` key is the fallback route for teams not listed.

3. **Model + git auth.** `ANTHROPIC_API_KEY` (or `CLAUDE_CODE_USE_BEDROCK=1`),
   plus `gh auth login` / an SSH key that can clone the target repos and open
   PRs (never merge rights — least privilege is part of the design).

4. **Run it.** `make daemon`. It creates any missing `agent:*` labels on first
   use, then polls every `pollIntervalMs` (default 30 s).

---

## The label taxonomy

### Trigger labels (humans set these — the autonomy ladder)

| Label | What happens | Blast radius |
|---|---|---|
| `agent:analyze` | Read-only investigation; findings posted as a comment with file/line citations. | None — the session has no mutating tool. |
| `agent:plan` | Heavy-model plan posted as a comment; stops. A thinking partner for shaping work. | None. |
| `agent` / `agent:implement` | Full pipeline: plan → **human `/approve` gate** → implement → verify → review → **draft PR**. | Isolated branch; draft PR only. |
| `agent:auto` | Same pipeline, but the plan gate auto-approves when the plan is schema-valid and raised no open questions. | Same — but no human reads the plan first. Earn this one. |

### Status labels (the daemon sets these — don't)

`agent:status:working` · `agent:status:awaiting-approval` ·
`agent:status:needs-human` · `agent:status:done` · `agent:status:failed` ·
`agent:status:rejected`

Exactly one is present at a time; it's both the progress indicator and the
dedupe (a ticket with a status label is never re-triggered).

**Re-run gesture:** remove the status label. The trigger label is still there,
so the next poll starts a fresh run against the current ticket content.

### Gate commands (humans, in a comment on the ticket)

| Comment | Effect |
|---|---|
| `/approve` | Plan approved; implementation starts. |
| `/approve keep the diff small, reuse the existing client` | Approved + that guidance is injected into the implementer's prompt. |
| `/reject wrong approach — we're deleting that module next sprint` | Run ends `rejected`; reason recorded in the gate audit trail. |

Approving the plan approves its **acceptance criteria as the definition of
done** — they're exactly what the verify stage will enforce.

---

## The life of a run (what you'll see on the ticket)

1. **Run started** — mode, repo, pipeline shape.
2. **Plan** — steps, acceptance criteria, risks, the verify commands, and
   `⏸ Waiting for approval` (implement mode). Plan was written by the heavy
   model with read-only access to the actual repo.
3. **Gate resolution** — who approved/rejected, with their note. Recorded in
   the run's `gates[]` audit trail.
4. **Verification** — per-criterion ✅/❌ with evidence citations. The engine ran
   the proof commands itself; a failing command can never become a passing
   verdict, no matter what any model says.
5. **Review** — deterministic policy checks (secrets, tests-present, blast
   radius, lint) + findings from a **different model in a fresh session** that
   saw only the ticket, the diff, and the evidence — never the implementer's
   reasoning. One bounded revise loop, then block.
6. **Done** — draft PR link. The PR body is the proof-of-work bundle rendered
   as markdown (plan, gate decisions, criteria checklist, evidence index,
   per-stage models and cost).

If the planner hits a question only a human can answer, the run parks as
`needs-human` instead of guessing — answer it on the ticket, remove the status
label, and a fresh run starts with the new context.

## The proof-of-work bundle

Every run leaves a self-contained directory (default `~/.harness/runs/<TICKET>-<id>/`):

```
run.json          # the full Run record: stages, gates, costs, events
artifacts/        # plan.json, verdict.json, review.json, diff-N.patch
evidence/         # verify-01.txt … — full command transcripts with exit codes
workspace/        # the isolated clone the implementer worked in
```

"The agent said it works" is never the claim. The claim is the bundle.

---

## Trust boundaries worth knowing about

- **Verify commands run on the daemon's host.** Repo-config commands are
  human-authored. Plan-proposed commands run **only when a human approved the
  plan**; in `auto` mode, model-proposed commands never execute. Containerized
  per-run execution is the next isolation step (see ROLLOUT.md).
- **Branch/PR safety is mechanical, not prompted:** only `agent/*` branches can
  be pushed, protected branches are refused in code, PRs are always drafts, and
  there is no merge function anywhere in the engine.
- **Tool allowlists are law:** plan/analyze/verify sessions have no mutating
  tools at all; the SDK silently drops anything not on the list.

## Extension seams (deliberate)

| Want | Touch |
|---|---|
| Webhooks instead of polling | `apps/daemon/src/main.ts` (replace the tick loop; engine unchanged) |
| Linear Agents API (native agent UX) | `packages/linear/src/linear-api.ts` |
| Another tracker (Jira, GitHub Issues) | implement `LinearPort` for it |
| Cloud workers instead of local worktrees | wrap `advanceRun` stages behind the v1 worker HTTP contract |
| New pipeline shape (e.g. test-only runs) | add a `RunMode` + a branch in `pipeline.ts` |
| Smarter repo routing | `contextFor()` in `apps/daemon/src/main.ts` |
