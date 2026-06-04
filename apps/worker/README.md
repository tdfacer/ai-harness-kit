# `@harness/worker` — the worker runner ("dumb runner")

This is the thing that actually runs the agent. One container, one task, one
ephemeral workspace, then it's gone. It is **intentionally thin and
replaceable**: all the durable concepts (work packets, presets, verdicts) live
in `@harness/contracts`, and all the policy (which model, which tools, what
budget) lives in the `IntentPreset` the control plane hands it. The runner's
only job is to faithfully execute that preset inside a box and report back.

## Lifecycle

```
 launch container with env (TASK_ID, ORCHESTRATOR_URL, ...)
        │
        ▼
 entrypoint.ts ──reads env──▶ run-task.ts
        │
        ├─ 1. fetch WorkPacket + IntentPreset   (validate with contract schemas)
        ├─ 2. clone repo → create agent/<ticket>- branch   (git.ts; refuses protected)
        ├─ 3. presetToOptions(preset)           (allowlist = blast-radius control)
        ├─ 4. run the Claude Agent SDK          (incremental commits)
        │        └─ on error: classifyFailure → transient retry / persistent fail /
        │                     cycling → askHuman BEFORE budget burns
        ├─ 5. hand off to @harness/verify        (fail ⇒ block PR)
        ├─ 6. push + openDraftPr                  (DRAFT only — never merge)
        └─ 7. report status + cost at every transition → orchestrator
        │
        ▼
 exit; container thrown away
```

Status transitions reported back to the orchestrator follow the contract
`TaskStatus` ladder: `planning → running → (awaiting_human) → verifying →
completed | failed`.

## Isolation model

- **Ephemeral.** The container exists for exactly one task. No state survives.
- **Workspace-scoped writes.** The agent's `cwd` is the per-task workspace under
  `/workspace`; `additionalDirectories` is empty, so it can't reach outside it.
  The image is **read-only-root friendly** — run with `--read-only` and a
  `tmpfs` mount at `/workspace`, the only writable path.
- **Outbound-only networking.** The worker has no inbound listener. It reaches
  out to the orchestrator (status/cost/questions), to git/GitHub, and to the
  Anthropic API. The supervisor hook polls the orchestrator for human answers
  precisely because the container can't be called back.
- **One log stream per task.** The CloudWatch log **stream name = TASK_ID**, so a
  task's entire life is a single greppable stream. `entrypoint.ts` emits one
  JSON line per event to stdout; the log driver ships it.

## The three guardrails (why this is safe to run unattended)

1. **The allowlist is the blast-radius control** (`preset-to-options.ts`). The
   preset's `allowedTools` is copied verbatim into the SDK; any tool call
   outside it is silently dropped. A read-only `investigate` preset literally
   cannot edit a file. The prompt is advice; the allowlist is law.
2. **Read-only presets fail closed** (`buildCanUseTool`). Even if a mutating
   tool leaked into an allowlist, the permission callback denies it for
   read-only intents. Belt and suspenders.
3. **Agents open PRs, never merge, never push to protected branches**
   (`git.ts`). Branch names must carry the `agent/<ticket>-` prefix; pushes to
   `main`/`master`/`release/*` are refused; PRs are always `--draft`. There is
   no `merge()` in this codebase.

## Escalation & failure classification

`classifyFailure(error)` returns `transient | persistent | cycling`:

- **transient** (429/5xx/timeouts) → exponential backoff retry.
- **persistent** (auth, bad config, compile errors) → stop and report `failed`.
- **cycling** (the *same* normalized error seen `CYCLING_THRESHOLD` times) →
  the agent is looping. **Escalate to a human via `askHuman` BEFORE the budget
  is exhausted** — burning the whole budget repeating one mistake helps nobody.
  The human's answer is folded into the next attempt's system prompt.

## Why "dumb" and replaceable

The runner makes no decisions about *what* the agent may do — that's the
preset. It doesn't define data shapes — that's `@harness/contracts`. It doesn't
review its own work — that's `@harness/verify` and the independent reviewer.
Strip it out and swap in a different SDK or VCS and the rest of the harness is
unaffected. Thin runners are easy to reason about, cheap to run, and safe to
throw away — which is the whole point of an ephemeral worker.

## Running locally

```bash
# source-only: tsx resolves the TS directly, no build step
TASK_ID=<task> \
ORCHESTRATOR_URL=https://trevor-agents-dev.trevorfacer.com \
ORCHESTRATOR_API_KEY=<key> \
ANTHROPIC_API_KEY=<key> \
npx tsx src/entrypoint.ts
```

## TODOs (account-specific)

- `ANTHROPIC_API_KEY` — inject from the secret store at launch; never bake in.
- Clone URL auth — provide a credential helper / token for private repos
  (`setUpWorkspace` in `run-task.ts`).
- `gh` auth — a `GITHUB_TOKEN` (or App installation token) with `repo` scope but
  **no** merge/protected-push permission (`openDraftPr` in `git.ts`).
- Wire the real `@harness/verify` entrypoint in place of the stub `verify()`.
