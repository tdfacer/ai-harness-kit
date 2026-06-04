# @harness/observability

**You can't improve what you don't trace.** An AI coding harness that ships
unobserved is a slot machine: you pull the lever, sometimes you get a good PR,
and you have no idea whether it's getting better or worse. This package is the
instrumentation and the learning loop that turns the harness from a tool into a
*system that improves*.

It does three things:

1. **Tracing** (`tracing.ts`) — one trace per task, a span per stage, cost
   recorded as it accrues, and every task's `TaskLabels` flowed onto the trace
   as **categorical scores**. Now any trace is filterable by outcome,
   escalation quality, and review accuracy.
2. **Labeling + the closed loop** (`labeling.ts`) — set and derive `TaskLabels`,
   and mine human corrections into candidate policy rules.
3. **The trust dashboard** (`dashboard-metrics.ts`) — the handful of numbers
   leaders actually look at to decide how much autonomy to grant.

Everything imports its shapes from `@harness/contracts` — `Task` and
`TaskLabels` are never redefined here.

---

## The four feedback loops

The harness gets smarter through four independent loops. Each one produces a
signal; this package traces, labels, or aggregates that signal.

1. **Independent review.** A *separate* LLM pass reviews the executor's work
   (`ReviewResult` in contracts). The reviewer never grades itself. Its verdict
   (`approve | revise_and_retry | block`) and findings are traced; whether the
   findings were real becomes the `reviewAccuracy` label.
2. **Verification verdicts.** An independent verifier runs the acceptance
   criteria against the built artifact (`Verdict`). `pass`/`fail`/`retryable` is
   ground truth that gates PR creation and feeds `outcome`. Tests don't lie the
   way a self-assessment does.
3. **Human-in-the-loop corrections → rules.** When a human overrides the agent
   — edits a PR before merge, marks a review finding a false positive, judges an
   escalation unwarranted — that correction is captured, clustered, and (once it
   recurs) promoted to a **candidate policy rule** a human PRs into the skill
   registry. The correction that cost one human one edit is amortized across all
   future tasks. This is the loop that compounds.
4. **Improvement suggestions.** The agent can propose improvements to its own
   skills/prompts/policies based on what it struggled with. These are queued for
   human review and, if accepted, merged into the registry — same publication
   path as loop #3, different trigger (agent-initiated vs human-initiated).

Loops #1 and #2 are *guardrails that run every task*. Loops #3 and #4 are
*learning that runs across tasks* — they change what the next task knows.

---

## Tracing usage

```ts
import { createTracer } from "@harness/observability";
import type { Task } from "@harness/contracts";

// TODO(keys): construct and inject the real Langfuse client here.
// e.g. const tracer = createTracer(new Langfuse(langfuseConfigFromEnv()!));
const tracer = createTracer(); // NoopTracer until keys/client are wired

function runTask(task: Task) {
  const trace = tracer.startTrace(task);

  const plan = tracer.recordSpan(trace, "plan", task.packet.instructions);
  // ... planner runs ...
  plan.end(task.plan);

  const verify = tracer.recordSpan(trace, "verify");
  // ... verifier runs ...
  verify.end(task.verdict);

  tracer.recordCost(trace, task.costUsd);

  // When labels land (now or later via webhook), flow them as scores:
  tracer.recordLabels(task.id, task.labels);
}
```

`recordLabels` maps each non-null label to a categorical score
(`outcome`, `escalation_quality`, `review_accuracy` — see `SCORE_NAMES`). Null
labels are skipped: we only score what we know.

### Provider configuration — TODO(keys)

`tracing.ts` reads `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY`, and
`LANGFUSE_BASE_URL` from the environment. **These are the only TODOs in the
package.** Until they're set (and a `LangfuseClient` is injected into
`createTracer`), tracing falls back to a `NoopTracer` that warns once and drops
spans — safe for local dev and CI, but production must wire real keys. Store the
secret key in a secrets manager, never in source. To use OpenTelemetry instead,
implement the small `Tracer` interface against your OTLP exporter.

---

## Labeling usage

```ts
import {
  deriveOutcomeFromPr,
  withOutcome,
  deriveEscalationQuality,
  extractCorrections,
  clusterCorrections,
} from "@harness/observability";

// Loop #3, automatic half: PR merged → outcome.
const outcome = deriveOutcomeFromPr({ action: "merged", humanEditedBeforeMerge: false });
task.labels = withOutcome(task.labels, outcome); // "success"

// Escalation quality from agent-vs-human:
const eq = deriveEscalationQuality(/* agentEscalated */ false, /* humanIntervened */ true); // "missed"

// Loop #3, mining half: corrections → candidate rules.
const corrections = tasks.flatMap(extractCorrections);
const candidateRules = clusterCorrections(corrections, /* minSupport */ 5);
// Each CandidateRule names a targetSkill and proposedRule, ready to PR into skills/.
```

See the module doc comment in `labeling.ts` for the full PR-webhook auto-set
rules and the correction → rule promotion path.

---

## Dashboard usage

```ts
import { computeDashboardMetrics, formatDashboardMetrics } from "@harness/observability";

const metrics = computeDashboardMetrics(tasksThisWeek);
console.table(formatDashboardMetrics(metrics));
// mergeRate, humanEditRate, escalationRate, avgCostPerTask, routingAccuracy
```

| metric | question it answers | direction |
|---|---|---|
| `mergeRate` | of PRs opened, how many merged clean? | higher is better |
| `humanEditRate` | how often did a human have to fix it first? | lower is better |
| `escalationRate` | how often did the agent stop and ask? | context |
| `avgCostPerTask` | what does a task cost us? | lower is better |
| `routingAccuracy` | were the stop-and-ask decisions correct? | higher is better |

Every rate carries its numerator/denominator so "100%" off two tasks is never
mistaken for "100%" off two thousand.

---

## Files

| file | purpose |
|---|---|
| `src/tracing.ts` | `Tracer` interface, Langfuse/no-op impls, labels→scores |
| `src/labeling.ts` | set/derive `TaskLabels`, corrections→candidate rules |
| `src/dashboard-metrics.ts` | compute + format the trust dashboard |
| `src/index.ts` | explicit re-export barrel |
