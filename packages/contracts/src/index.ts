/**
 * @harness/contracts — single source of truth for the AI development harness.
 *
 * Every other component (intake, planner, runner, verifier, reviewer, control
 * plane, mobile app) imports the schemas and types from here. NO component may
 * invent its own shape for any concept defined in this package. See SPEC.md.
 *
 * Re-exports are explicit (not `export *`) so the public surface is auditable.
 */

// Work packet — intake (Stage 1) + the shared ExecutionMode/IntentType ladders.
export {
  EXECUTION_MODES,
  ExecutionModeSchema,
  type ExecutionMode,
  INTENT_TYPES,
  IntentTypeSchema,
  type IntentType,
  WORK_PACKET_SOURCES,
  WorkPacketSourceSchema,
  type WorkPacketSource,
  WorkPacketSchema,
  type WorkPacket,
} from "./work-packet.js";

// Intent preset — per-intent constraint bundle (principle 3).
export { IntentPresetSchema, type IntentPreset } from "./intent-preset.js";

// Verdict — verification endcap (Stage 5).
export {
  VERIFICATION_SURFACES,
  VerificationSurfaceSchema,
  type VerificationSurface,
  VERDICT_STATUSES,
  VerdictStatusSchema,
  type VerdictStatus,
  CheckedCriterionSchema,
  type CheckedCriterion,
  VerdictSchema,
  type Verdict,
} from "./verdict.js";

// Review — independent review (Stage 6).
export {
  PolicyCheckSchema,
  type PolicyCheck,
  FINDING_SEVERITIES,
  FindingSeveritySchema,
  type FindingSeverity,
  SemanticFindingSchema,
  type SemanticFinding,
  REVIEW_VERDICTS,
  ReviewVerdictSchema,
  type ReviewVerdict,
  ReviewResultSchema,
  type ReviewResult,
} from "./review.js";

// Run — the Linear-native, stage-gated pipeline record (harness v2).
export {
  RUN_MODES,
  RunModeSchema,
  type RunMode,
  TicketRefSchema,
  type TicketRef,
  PlanStepSchema,
  type PlanStep,
  PlanSchema,
  type Plan,
  EVIDENCE_KINDS,
  EvidenceKindSchema,
  type EvidenceKind,
  EvidenceSchema,
  type Evidence,
  RUN_STAGES,
  RunStageSchema,
  type RunStage,
  StageStatusSchema,
  type StageStatus,
  StageRecordSchema,
  type StageRecord,
  GATES,
  GateNameSchema,
  type GateName,
  GateDecisionSchema,
  type GateDecision,
  RUN_STATUSES,
  RunStatusSchema,
  type RunStatus,
  RunSchema,
  type Run,
} from "./run.js";

// Task — the durable record threading the pipeline + learning labels (Stage 8).
export {
  TASK_STATUSES,
  TaskStatusSchema,
  type TaskStatus,
  TaskOutcomeSchema,
  type TaskOutcome,
  EscalationQualitySchema,
  type EscalationQuality,
  ReviewAccuracySchema,
  type ReviewAccuracy,
  TaskLabelsSchema,
  type TaskLabels,
  TaskEventSchema,
  type TaskEvent,
  TaskSchema,
  type Task,
} from "./task.js";
