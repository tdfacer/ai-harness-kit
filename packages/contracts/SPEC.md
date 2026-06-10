# `@harness/contracts` — Specification

This package is the **single source of truth** for the AI development harness. It
defines every shared data shape as a [zod](https://zod.dev) schema with an
inferred TypeScript type. Schemas give runtime validation at trust boundaries
(HTTP intake, worker callbacks, DB load); the inferred types give compile-time
safety everywhere else.

> **The one rule:** No component may invent its own shape for any concept defined
> here. Intake, planner, runner, verifier, reviewer, the control plane, and the
> mobile app all import these definitions. A single definition is what lets a
> verdict produced on an iOS simulator and a verdict produced by a backend test
> harness be read by the same review and labeling code without translation.

All schemas/types are re-exported from `src/index.ts`. Import from the package
root: `import { WorkPacketSchema, type Task } from "@harness/contracts";`

---

## Data Flow

```
  WorkPacket ──▶ Task ──▶ plan ──▶ Verdict ──▶ ReviewResult ──▶ TaskLabels
  (Stage 1)     (record)  (Stage 2) (Stage 5)   (Stage 6)        (Stage 8)
```

1. **Intake (Stage 1)** normalizes any channel into a `WorkPacket`.
2. A `Task` is created wrapping exactly one `WorkPacket`; it is the durable row
   that accumulates everything below and survives crashes/compaction.
3. **Planner (Stage 2)** writes `Task.plan` and resolves `packet.targetRepo` /
   `packet.branch`.
4. **Verify (Stage 5)** writes `Task.verdict` (a `Verdict`) by testing the built
   artifact against `packet.acceptanceCriteria`. A `fail` blocks PR creation;
   `retryable` triggers auto-retry.
5. **Review (Stage 6)** writes `Task.review` (a `ReviewResult`) via an
   *independent* LLM pass — never the executor reviewing itself. A
   `revise_and_retry` verdict loops feedback back to the executor.
6. **Ship (Stage 7)** sets `Task.prUrl`.
7. **Learn (Stage 8)** sets `Task.labels` (a `TaskLabels`) — categorical scores
   piped to observability. The closed loop.

Throughout, `Task.status` reflects the pipeline position and `Task.events` is an
append-only log; `Task.costUsd` accumulates spend.

---

## Types

### `work-packet.ts`

- **`ExecutionMode`** — `'analyze' | 'plan_only' | 'draft_code' | 'open_pr'`.
  Graduated blast-radius ladder; confidence decides how far the agent may go.
- **`IntentType`** — `'investigate' | 'fix_bug' | 'implement_feature' | 'run_tests'`.
  Each intent maps to one `IntentPreset`. **Extensible:** add a literal to
  `INTENT_TYPES`, add a matching preset in the control plane, update this table.
- **`WorkPacketSource`** — `'jira' | 'github' | 'api' | 'mobile' | 'cron'`.
- **`WorkPacket`** — the normalized intake artifact:
  | field | type | notes |
  |---|---|---|
  | `id` | `string` | unique |
  | `intent` | `IntentType` | drives preset selection |
  | `instructions` | `string` | normalized ticket body |
  | `acceptanceCriteria` | `string[]` | **load-bearing** — verified in Stage 5 |
  | `targetRepo` | `string \| null` | null until routed |
  | `branch` | `string \| null` | null until created |
  | `constraints` | `Record<string, unknown>` | open caller hints |
  | `source` | `WorkPacketSource` | intake channel |
  | `createdAt` | `string` | ISO-8601 |

### `intent-preset.ts`

- **`IntentPreset`** — the per-intent constraint bundle. *Constraint is a
  feature: a narrow tool surface shrinks blast radius.*
  | field | type | notes |
  |---|---|---|
  | `intent` | `IntentType` | one preset per intent |
  | `model` | `string` | expensive execution model |
  | `plannerModel` | `string` | cheap planning/routing model |
  | `maxBudgetUsd` | `number` | ≥ 0 |
  | `maxTurns` | `number` | positive integer |
  | `executionMode` | `ExecutionMode` | blast-radius gate |
  | `readOnly` | `boolean` | true ⇒ no repo mutation |
  | `canOpenPr` | `boolean` | true ⇒ may open a PR |
  | `allowedTools` | `string[]` | allowlist; anything else is dropped |

### `verdict.ts` — the verification endcap

- **`VerificationSurface`** — `'backend' | 'ios' | 'web'`.
- **`VerdictStatus`** — `'pass' | 'fail' | 'retryable'`.
- **`CheckedCriterion`** — `{ criterion: string; passed: boolean; detail: string }`.
  `criterion` mirrors an entry in `WorkPacket.acceptanceCriteria`.
- **`Verdict`** — `{ surface, status, failureType: string|null, artifactLinks: string[], summary, checkedCriteria: CheckedCriterion[] }`.
  Produced by an **independent** verifier. A `fail` blocks PR creation.

### `review.ts` — independent review

- **`PolicyCheck`** — `{ name: string; passed: boolean; detail: string }`. Fast
  deterministic gates (no-secrets, tests-present, lint-clean, ...).
- **`FindingSeverity`** — `'info' | 'warn' | 'block'`.
- **`SemanticFinding`** — `{ file: string; line: number|null; severity: FindingSeverity; note: string }`.
- **`ReviewVerdict`** — `'approve' | 'revise_and_retry' | 'block'`.
- **`ReviewResult`** — `{ policyChecks: PolicyCheck[]; semanticFindings: SemanticFinding[]; verdict: ReviewVerdict; summary: string }`.
  Produced by a **separate** LLM pass; never the executor grading itself.

### `task.ts` — the durable record + learning labels

- **`TaskStatus`** — `'queued' | 'planning' | 'running' | 'verifying' | 'reviewing' | 'awaiting_human' | 'completed' | 'failed'`.
- **`TaskOutcome`** — `'success' | 'partial' | 'failure'`.
- **`EscalationQuality`** — `'warranted' | 'not_warranted' | 'missed' | 'correct_skip'`.
- **`ReviewAccuracy`** — `'accurate' | 'false_positive' | 'partial' | 'n_a'`.
- **`TaskLabels`** — `{ outcome: TaskOutcome|null; escalationQuality: EscalationQuality|null; reviewAccuracy: ReviewAccuracy|null }`.
  The learning/observability contract; all null until labeled.
- **`TaskEvent`** — `{ ts: string; kind: string; message: string }`. Append-only;
  `kind` is an open string so new event kinds need no contract change.
- **`Task`** — `{ id, packet: WorkPacket, status: TaskStatus, plan: string|null, verdict: Verdict|null, review: ReviewResult|null, labels: TaskLabels, prUrl: string|null, costUsd: number, events: TaskEvent[] }`.

### `run.ts` — the Linear-native, stage-gated pipeline record (harness v2)

The v2 pipeline reuses `WorkPacket`, `Verdict`, `ReviewResult`, and `TaskEvent`,
and adds the gate-centric record around them:

- **`RunMode`** — `'analyze' | 'plan' | 'implement' | 'auto'`. The autonomy
  ladder, selected by which `agent:*` label a human put on the ticket.
- **`TicketRef`** — the Linear identity a run is anchored to (`id`,
  `identifier`, `title`, `description` snapshot, `url`, `teamKey`, `labels`).
- **`Plan`** — the heavy-model artifact the human gate approves: `summary`,
  normalized `acceptanceCriteria` (what verify enforces), `steps[]`, `risks`,
  `outOfScope`, `verifyCommands` (run by the engine, never trusted from the
  implementer), `openQuestions` (non-empty ⇒ park as `needs_human`).
- **`Evidence`** — proof of work: `{ id, kind: 'command'|'diff'|'file'|'artifact',
  label, detail, path, exitCode }`. Paths are relative to the run directory, so
  the run dir is a self-contained, shippable bundle.
- **`StageRecord`** — what each stage left behind: status, `model`, `costUsd`,
  timestamps, `evidence[]`. Makes the heavy-planner/light-implementer split
  auditable per run.
- **`GateDecision`** — `{ gate: 'plan_approval'|…, decision:
  'approved'|'rejected'|'auto_approved', decidedBy, note, decidedAt }`. The
  audit trail between stages.
- **`RunStatus`** — `queued → planning → (awaiting_plan_approval) →
  implementing → verifying → reviewing → shipping → done | failed | rejected |
  needs_human`.
- **`Run`** — the durable record: ticket + packet + plan + `gates[]` +
  `stages[]` + verdict + review + `reviseCount` + branch/prUrl/cost/events.

---

## Conventions

- **ESM only.** `package.json` is `"type": "module"`; internal imports use `.js`
  specifiers (bundler/Node ESM resolution of the `.ts` sources).
- **Source-only workspace.** No build step in the kit; consumers import
  `src/index.ts` directly via the package `exports` map.
- **Enums as `as const` tuples.** Each closed set exports both the tuple (e.g.
  `INTENT_TYPES`) and the zod enum, so callers can iterate the literals at runtime.
- **Nullable, not optional.** Fields that are "not produced yet" are `T | null`
  (explicitly present), never optional — the shape is stable across the pipeline.
