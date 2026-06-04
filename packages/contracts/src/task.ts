import { z } from "zod";
import { WorkPacketSchema } from "./work-packet.js";
import { VerdictSchema } from "./verdict.js";
import { ReviewResultSchema } from "./review.js";

/**
 * TaskStatus — the task's position in the harness pipeline (Playbook §1).
 *
 *   queued → planning → running → verifying → reviewing → (awaiting_human) →
 *   completed | failed
 *
 * `awaiting_human` is the supervisor/escalation boundary — the task is paused
 * pending a human answer, approval, or revision decision.
 */
export const TASK_STATUSES = [
  "queued",
  "planning",
  "running",
  "verifying",
  "reviewing",
  "awaiting_human",
  "completed",
  "failed",
] as const;
export const TaskStatusSchema = z.enum(TASK_STATUSES);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

/**
 * TaskLabels — the learning / observability contract (Playbook Stage 8).
 *
 * Every human interaction makes the system smarter. These categorical labels
 * are piped to the observability tool (Langfuse / OTel) so tasks can be filtered
 * and measured. All fields are null until labeled (auto via PR webhook events,
 * or manually). This is the closed loop that turns a tool into a system.
 *
 *   outcome           → did the task succeed?
 *   escalationQuality → was the agent's decision to escalate (or not) correct?
 *   reviewAccuracy    → were the review findings real?
 */
export const TaskOutcomeSchema = z.enum(["success", "partial", "failure"]);
export type TaskOutcome = z.infer<typeof TaskOutcomeSchema>;

export const EscalationQualitySchema = z.enum([
  "warranted",
  "not_warranted",
  "missed",
  "correct_skip",
]);
export type EscalationQuality = z.infer<typeof EscalationQualitySchema>;

export const ReviewAccuracySchema = z.enum([
  "accurate",
  "false_positive",
  "partial",
  "n_a",
]);
export type ReviewAccuracy = z.infer<typeof ReviewAccuracySchema>;

export const TaskLabelsSchema = z.object({
  /** Did the task succeed? Null until labeled. */
  outcome: TaskOutcomeSchema.nullable(),
  /** Was the escalate/don't-escalate decision correct? Null until labeled. */
  escalationQuality: EscalationQualitySchema.nullable(),
  /** Were the review findings real? Null until labeled. */
  reviewAccuracy: ReviewAccuracySchema.nullable(),
});

export type TaskLabels = z.infer<typeof TaskLabelsSchema>;

/**
 * TaskEvent — one entry in the task's chronological event log. Append-only;
 * `kind` is an open string (e.g. "status_change", "tool_use", "escalation",
 * "result_written") so new event kinds need no contract change.
 */
export const TaskEventSchema = z.object({
  /** ISO-8601 timestamp of the event. */
  ts: z.string().datetime(),
  /** Open-ended event kind, e.g. "status_change", "tool_use", "escalation". */
  kind: z.string(),
  /** Human-readable event message. */
  message: z.string(),
});

export type TaskEvent = z.infer<typeof TaskEventSchema>;

/**
 * Task — the durable record threading the whole pipeline together.
 *
 * Data flow: WorkPacket (intake) → Task (this) → plan (Stage 2) →
 * Verdict (Stage 5) → ReviewResult (Stage 6) → TaskLabels (Stage 8).
 *
 * A Task wraps exactly one WorkPacket and accumulates the artifacts of each
 * downstream stage. Fields are null until their producing stage runs. This is
 * the persisted row that survives crashes, compaction, and time away — lost
 * context is expensive context (Playbook §3, principle 10).
 */
export const TaskSchema = z.object({
  /** Stable unique identifier for this task. */
  id: z.string().min(1),
  /** The normalized intake artifact this task executes. */
  packet: WorkPacketSchema,
  /** Current pipeline position. */
  status: TaskStatusSchema,
  /** The planner's ordered plan (Stage 2), or null before planning. */
  plan: z.string().nullable(),
  /**
   * The agent's final output text (Stage 4) — the answer for read-only intents
   * like `investigate`, or the closing summary for write intents. Null until the
   * agent finishes. For an `investigate` task this IS the deliverable.
   */
  result: z.string().nullable(),
  /** Independent verification result (Stage 5), or null before verifying. */
  verdict: VerdictSchema.nullable(),
  /** Independent review result (Stage 6), or null before reviewing. */
  review: ReviewResultSchema.nullable(),
  /** Learning/observability labels (Stage 8); fields null until labeled. */
  labels: TaskLabelsSchema,
  /** URL of the opened draft PR (Stage 7), or null until shipped. */
  prUrl: z.string().nullable(),
  /** Accumulated spend for this task, in USD. */
  costUsd: z.number().nonnegative(),
  /** Append-only chronological event log. */
  events: z.array(TaskEventSchema),
});

export type Task = z.infer<typeof TaskSchema>;
