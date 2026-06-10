import { z } from "zod";

import { ReviewResultSchema } from "./review.js";
import { TaskEventSchema } from "./task.js";
import { VerdictSchema } from "./verdict.js";
import { WorkPacketSchema } from "./work-packet.js";

/**
 * run.ts — the Linear-native, stage-gated pipeline record (harness v2).
 *
 * A `Run` is what a single trigger label on a Linear ticket produces: the
 * durable record of every stage the pipeline executed, the gate decisions
 * between them, and the evidence each stage left behind. Where v1's `Task` was
 * a worker-pull record, a `Run` is gate-centric: nothing moves from one stage
 * to the next without a recorded `GateDecision`, and nothing claims success
 * without `Evidence` a human can open.
 */

// ---------------------------------------------------------------------------
// Run mode — what the trigger label asked for
// ---------------------------------------------------------------------------

/**
 * The graduated autonomy ladder, selected by which `agent:*` label a human put
 * on the ticket. Each mode is a strictly larger blast radius than the last.
 *
 *   analyze   — read-only investigation; deliverable is a findings comment.
 *   plan      — plan with the heavy model, post it, stop. A thinking partner.
 *   implement — full pipeline with a HUMAN plan-approval gate (the default).
 *   auto      — full pipeline; the plan gate auto-approves if deterministic
 *               checks pass and the planner raised no open questions.
 */
export const RUN_MODES = ["analyze", "plan", "implement", "auto"] as const;
export const RunModeSchema = z.enum(RUN_MODES);
export type RunMode = z.infer<typeof RunModeSchema>;

// ---------------------------------------------------------------------------
// Ticket reference — the Linear identity a run is anchored to
// ---------------------------------------------------------------------------

export const TicketRefSchema = z.object({
  /** Linear's internal UUID for the issue. */
  id: z.string().min(1),
  /** Human identifier, e.g. "ENG-123". Used in branch names and run dirs. */
  identifier: z.string().min(1),
  title: z.string(),
  /** Full markdown body of the ticket at intake time (snapshot). */
  description: z.string(),
  url: z.string(),
  /** Team key, e.g. "ENG" — the repo-routing key. */
  teamKey: z.string().min(1),
  /** Label names present at intake time. */
  labels: z.array(z.string()),
});
export type TicketRef = z.infer<typeof TicketRefSchema>;

// ---------------------------------------------------------------------------
// Plan — the heavy-model artifact the human gate approves
// ---------------------------------------------------------------------------

export const PlanStepSchema = z.object({
  title: z.string().min(1),
  detail: z.string(),
  /** Files the step expects to touch (planner's best estimate, not a cage). */
  files: z.array(z.string()),
});
export type PlanStep = z.infer<typeof PlanStepSchema>;

/**
 * The plan is a *contract*, not prose: the acceptance criteria it normalizes
 * are what the verify stage independently checks, and the verify commands it
 * proposes are what the engine deterministically runs. Approving the plan is
 * approving the definition of done.
 */
export const PlanSchema = z.object({
  summary: z.string().min(1),
  /**
   * Normalized, testable acceptance criteria — from the ticket where present,
   * derived by the planner where not. Load-bearing: verify checks EXACTLY these.
   */
  acceptanceCriteria: z.array(z.string()).min(1),
  steps: z.array(PlanStepSchema).min(1),
  risks: z.array(z.string()),
  outOfScope: z.array(z.string()),
  /**
   * Shell commands that prove the work (tests, typecheck, build). The engine
   * runs these itself and captures output as evidence — the implementer's
   * claim of "tests pass" is never trusted, it is re-executed.
   */
  verifyCommands: z.array(z.string()),
  /**
   * Questions only a human can answer. Non-empty → the run parks as
   * needs_human even in `auto` mode. An agent that guesses on a genuine
   * ambiguity is worse than one that asks.
   */
  openQuestions: z.array(z.string()),
});
export type Plan = z.infer<typeof PlanSchema>;

// ---------------------------------------------------------------------------
// Evidence — proof of work
// ---------------------------------------------------------------------------

export const EVIDENCE_KINDS = ["command", "diff", "file", "artifact"] as const;
export const EvidenceKindSchema = z.enum(EVIDENCE_KINDS);
export type EvidenceKind = z.infer<typeof EvidenceKindSchema>;

/**
 * One verifiable trace of work: a command transcript (with exit code), a diff,
 * a file the stage produced, or a structured artifact (plan.json, verdict.json).
 * `path` is relative to the run directory, so the run dir is a self-contained,
 * shippable proof-of-work bundle.
 */
export const EvidenceSchema = z.object({
  id: z.string().min(1),
  kind: EvidenceKindSchema,
  label: z.string().min(1),
  detail: z.string(),
  /** Path relative to the run directory; null when `detail` is the whole story. */
  path: z.string().nullable(),
  /** Exit code for `command` evidence; null otherwise. */
  exitCode: z.number().int().nullable(),
});
export type Evidence = z.infer<typeof EvidenceSchema>;

// ---------------------------------------------------------------------------
// Stages and gates
// ---------------------------------------------------------------------------

export const RUN_STAGES = [
  "intake",
  "plan",
  "analyze",
  "implement",
  "verify",
  "review",
  "ship",
] as const;
export const RunStageSchema = z.enum(RUN_STAGES);
export type RunStage = z.infer<typeof RunStageSchema>;

export const StageStatusSchema = z.enum(["passed", "failed", "skipped"]);
export type StageStatus = z.infer<typeof StageStatusSchema>;

/**
 * The record a stage leaves behind. `model` and `costUsd` make the
 * heavy-planner / light-implementer split auditable per run; `evidence` is
 * what makes the stage's claim checkable.
 */
export const StageRecordSchema = z.object({
  stage: RunStageSchema,
  status: StageStatusSchema,
  /** Model that powered the stage; null for deterministic stages. */
  model: z.string().nullable(),
  costUsd: z.number().min(0),
  startedAt: z.string(),
  finishedAt: z.string(),
  note: z.string(),
  evidence: z.array(EvidenceSchema),
});
export type StageRecord = z.infer<typeof StageRecordSchema>;

export const GATES = ["plan_approval", "pre_implement", "pre_ship"] as const;
export const GateNameSchema = z.enum(GATES);
export type GateName = z.infer<typeof GateNameSchema>;

export const GateDecisionSchema = z.object({
  gate: GateNameSchema,
  decision: z.enum(["approved", "rejected", "auto_approved"]),
  /** Who decided: a Linear display name, or "policy" for deterministic gates. */
  decidedBy: z.string(),
  note: z.string(),
  decidedAt: z.string(),
});
export type GateDecision = z.infer<typeof GateDecisionSchema>;

// ---------------------------------------------------------------------------
// The Run — durable record of the whole pipeline
// ---------------------------------------------------------------------------

export const RUN_STATUSES = [
  "queued",
  "planning",
  "awaiting_plan_approval",
  "implementing",
  "verifying",
  "reviewing",
  "shipping",
  "done",
  "failed",
  "rejected",
  "needs_human",
] as const;
export const RunStatusSchema = z.enum(RUN_STATUSES);
export type RunStatus = z.infer<typeof RunStatusSchema>;

export const RunSchema = z.object({
  id: z.string().min(1),
  mode: RunModeSchema,
  status: RunStatusSchema,
  ticket: TicketRefSchema,
  /** The normalized work packet (v1 contract, reused as the intake shape). */
  packet: WorkPacketSchema,
  /** The plan artifact; null until the plan stage produces it. */
  plan: PlanSchema.nullable(),
  /** Every gate decision, in order. The audit trail between stages. */
  gates: z.array(GateDecisionSchema),
  /** Per-stage records, in execution order (repeats on revise loops). */
  stages: z.array(StageRecordSchema),
  /** Independent verification verdict; null until the verify stage runs. */
  verdict: VerdictSchema.nullable(),
  /** Independent review result; null until the review stage runs. */
  review: ReviewResultSchema.nullable(),
  /** How many implement→verify/review revise loops have been consumed. */
  reviseCount: z.number().int().min(0),
  branch: z.string().nullable(),
  prUrl: z.string().nullable(),
  costUsd: z.number().min(0),
  events: z.array(TaskEventSchema),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Run = z.infer<typeof RunSchema>;
