# @harness/review

The **independent review pass** (Playbook Stage 6) for the AI development harness.

> **Principle:** the executor must **not** review its own work. This is a
> separate pass, run by a different actor (and, for the semantic layer, a
> different model). It exists precisely because the author cannot be trusted to
> grade their own homework.

All shapes (`ReviewResult`, `PolicyCheck`, `SemanticFinding`, `Task`,
`WorkPacket`) are imported from `@harness/contracts`. This package never
redefines them.

```ts
import { review, autoReviseLoop } from "@harness/review";
```

---

## Two-layer review

Review runs as two layers, cheapest first. The cheap layer kills the obviously
broken changes before we spend a token on the expensive one.

### Layer 1 — deterministic policy gate (`runPolicyChecks`)

Runs in **seconds**, no LLM. Each check returns a `PolicyCheck`
(`{ name, passed, detail }`):

| Check | What it does |
|-------|--------------|
| `files-changed-sanity` | Flags an empty diff or an absurd file count (default cap 60) — catches runaway agents. |
| `tests-present` | If any source file changed, at least one test file must have changed too. |
| `no-secrets-in-diff` | Regex scan of **added** lines for private keys, AWS/GitHub/Slack/Stripe/Google/OpenAI-style keys, bearer tokens, and generic `secret=…` assignments. |
| `lint-clean` | Shells out to the repo's lint command; non-zero exit fails. Skipped (passing) when no command is configured. |
| `pr-description-exists` | A non-trivial change must carry a description (≥ 20 chars). Trivial diffs are exempt. |

```ts
import { runPolicyChecks } from "@harness/review";

const checks = await runPolicyChecks(diff, {
  prDescription: task.plan,
  repoRoot: "/work/repo",
  lintCommand: ["npm", "run", "lint"], // TODO: wire from repo config
});
```

The lint runner is injectable (`CommandRunner`) so it can be sandboxed or stubbed
in tests.

### Layer 2 — semantic review (`runSemanticReview`)

A **single Claude call** (via `@anthropic-ai/claude-agent-sdk`) that reads the
diff and the WorkPacket's `acceptanceCriteria` and judges **correctness and
approach** — the class of bug that compiles and passes tests but does the wrong
thing.

- Read-only: the reviewer is given **no tools** and cannot edit.
- Returns `SemanticFinding[]` — each `{ file, line, severity, note }`.
- Severity rubric: `block` (incorrect/unsafe/misses a criterion), `warn`
  (works but flawed), `info` (minor).
- The model id is configurable and intentionally may differ from the executor's
  model — a second opinion, not a self-check.

The prompt builders (`buildSystemPrompt`, `buildUserPrompt`) and the tolerant
JSON extractor (`parseFindings`) are exported and pure, so the prompt can be
inspected and unit-tested without invoking the model.

---

## Verdict

`review(task, diff)` combines both layers into a `ReviewResult` and computes the
`verdict`:

| Condition | Verdict |
|-----------|---------|
| Any policy check failed **or** any `block` finding | `block` |
| No blockers, but ≥ 1 `warn` finding | `revise_and_retry` |
| Everything green | `approve` |

`computeVerdict(policyChecks, findings)` is exported and pure for testing.

```ts
import { review } from "@harness/review";

const result = await review(task, diff, {
  meta: { lintCommand: ["npm", "run", "lint"], repoRoot: "/work/repo" },
  semantic: { model: "claude-sonnet-4-5" },
});
// result.verdict ∈ "approve" | "revise_and_retry" | "block"
```

---

## Auto-revision

`block` is reserved for "a human must look at this". `revise_and_retry` is the
cheap loop: hand the findings back to the **executor** (a separate actor) to fix
and resubmit, then re-review the new diff — up to `maxRevisions` times. Most
warn-level issues die here, before a human is ever paged.

```ts
import { autoReviseLoop, stubWorkerReviser } from "@harness/review";

const outcome = await autoReviseLoop(task, diff, myWorkerReviser, {
  maxRevisions: 2,
});
// outcome.status ∈ "approved" | "blocked" | "exhausted"
// outcome.needsHuman === (status !== "approved")
```

The executor side is injected via the `WorkerReviser` interface:

```ts
interface WorkerReviser {
  applyFeedback(
    task: Task,
    currentDiff: string,
    review: ReviewResult,
    attempt: number,
  ): Promise<string>; // returns the new diff
}
```

`formatRevisionInstructions(review)` builds the instruction string to seed that
executor run. `stubWorkerReviser` echoes the diff back unchanged so the loop is
exercisable end-to-end in tests without a real worker.

Loop termination:

- `approve` → **approved**, ship.
- `block` → **blocked**, escalate to a human.
- `revise_and_retry` after the budget is spent → **exhausted**, escalate.

---

## Human escalation summary

When the loop ends in `blocked` or `exhausted`, `formatEscalationSummary(task,
outcome)` produces the markdown payload that fronts the task's `awaiting_human`
state (e.g. in the mobile app). Format:

```
# Human review needed: <packet.id>
<reason — blocked vs. exhausted, with attempt count>

Intent: <intent>
Repo: <targetRepo>
Branch: <branch>
Revision attempts: <n>

## Failed policy checks
- <name>: <detail>

## Blocking findings
- <file:line>: <note>

## Outstanding warnings
- <file:line>: <note>

## Acceptance criteria
- <criterion>
```

This gives the human a one-screen, one-tap decision: the verdict, the exact
checks/findings that triggered escalation, and the acceptance criteria to judge
against.

---

## TODOs left for the operator

- **`ANTHROPIC_API_KEY`** (or Bedrock/Vertex env) must be set in the
  orchestrator environment for the semantic pass — see `TODO(llm-key)` in
  `src/semantic-review.ts`.
- **Repo lint command** must be wired per-repo into `ReviewMeta.lintCommand` —
  see `TODO(repo-lint)` in `src/policy-checks.ts`. Until then it is skipped
  (passing).
- **Real worker reviser** must be injected for production auto-revision — see
  `TODO(worker-call)` in `src/auto-revise.ts`. `stubWorkerReviser` is test-only.

## Build / type-check

Source-only ESM, same conventions as `@harness/contracts` (strict TS, bundler
resolution, `.js` import specifiers). Type-check with:

```bash
tsc --noEmit
```
