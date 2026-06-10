import { z } from "zod";

/**
 * ExecutionMode — graduated blast-radius gate (Playbook §3, principle 4).
 *
 *   analyze → plan_only → draft_code → open_pr
 *
 * Confidence decides how far the agent is allowed to go. Low confidence ⇒ low
 * blast radius. Defined here (not in intent-preset.ts) because both the packet
 * pipeline and the preset config reference the same ladder, and the contract
 * must have exactly one definition.
 */
export const EXECUTION_MODES = [
  "analyze",
  "plan_only",
  "draft_code",
  "open_pr",
] as const;

export const ExecutionModeSchema = z.enum(EXECUTION_MODES);
export type ExecutionMode = z.infer<typeof ExecutionModeSchema>;

/**
 * IntentType — the kind of work a packet represents (Playbook §3, principle 3).
 * Each intent maps to exactly one IntentPreset (see intent-preset.ts).
 *
 * To add a new intent:
 *   1. Add the string literal to the INTENT_TYPES tuple below.
 *   2. Add a matching IntentPreset in the consuming control plane (one preset
 *      per intent — the preset is what constrains model/budget/tools).
 *   3. Update SPEC.md's intent table.
 * Keep this list small and meaningful — intents are presets, not free-form tags.
 */
export const INTENT_TYPES = [
  "investigate",
  "fix_bug",
  "implement_feature",
  "run_tests",
] as const;

export const IntentTypeSchema = z.enum(INTENT_TYPES);
export type IntentType = z.infer<typeof IntentTypeSchema>;

/**
 * WorkPacketSource — every entry channel funnels into one structured packet
 * (Playbook Stage 1). The source is retained for provenance and observability.
 */
export const WORK_PACKET_SOURCES = [
  "jira",
  "linear",
  "github",
  "api",
  "mobile",
  "cron",
] as const;

export const WorkPacketSourceSchema = z.enum(WORK_PACKET_SOURCES);
export type WorkPacketSource = z.infer<typeof WorkPacketSourceSchema>;

/**
 * WorkPacket — the normalized intake artifact (Playbook Stage 1).
 *
 * "Garbage in, garbage out." This is the hardest *input* problem in the harness:
 * every ticket, chat message, API call, webhook, and mobile tap is normalized
 * into this single shape before anything else runs. `acceptanceCriteria` is the
 * load-bearing field — it is the same list the Verify stage (Stage 5) checks the
 * built artifact against, closing the loop from intake to verification.
 *
 * `constraints` is an open record for caller-supplied hints (e.g. base branch
 * overrides, file allowlists, confidence thresholds) that the planner may honor.
 */
export const WorkPacketSchema = z.object({
  /** Stable unique identifier for this packet. */
  id: z.string().min(1),
  /** What kind of work this is — drives the IntentPreset selection. */
  intent: IntentTypeSchema,
  /** Human-authored instructions / ticket body, normalized to plain text. */
  instructions: z.string(),
  /**
   * Explicit, checkable acceptance criteria. The Verify stage tests the built
   * artifact against exactly these. AC-first tickets are the highest-leverage
   * human habit (Playbook §1).
   */
  acceptanceCriteria: z.array(z.string()),
  /** Resolved target repository (URL or slug), or null if routing is pending. */
  targetRepo: z.string().nullable(),
  /** Resolved working branch, or null if not yet created. */
  branch: z.string().nullable(),
  /** Open-ended caller hints honored by the planner (key → value). */
  constraints: z.record(z.string(), z.unknown()),
  /** Which intake channel produced this packet. */
  source: WorkPacketSourceSchema,
  /** ISO-8601 creation timestamp. */
  createdAt: z.string().datetime(),
});

export type WorkPacket = z.infer<typeof WorkPacketSchema>;
