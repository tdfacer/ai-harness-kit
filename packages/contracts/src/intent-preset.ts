import { z } from "zod";
import { ExecutionModeSchema, IntentTypeSchema } from "./work-packet.js";

/**
 * IntentPreset — the per-intent configuration bundle (Playbook §3, principle 3).
 *
 * One preset per IntentType. Bundling model, budget, turns, execution mode, and
 * a tool allowlist into a single object is the mechanism by which the harness
 * *constrains the agent on purpose*.
 *
 * Constraint is a feature: a narrow tool surface shrinks blast radius. An
 * `investigate` preset that is read-only and cannot open a PR literally cannot
 * mutate a repo no matter what the model decides to do — the SDK silently drops
 * any tool call outside `allowedTools`. The preset, not the prompt, is what
 * makes "this agent is safe to run unattended on one friendly repo" a provable
 * statement rather than a hope.
 *
 *   | Intent             | Model | Budget | Tools          | PR? |
 *   |--------------------|-------|--------|----------------|-----|
 *   | investigate        | cheap | $      | read-only      | no  |
 *   | fix_bug            | mid   | $$     | code + git     | yes |
 *   | implement_feature  | top   | $$$    | code+git+tests | yes |
 *   | run_tests          | cheap | $      | test + read    | no  |
 */
export const IntentPresetSchema = z.object({
  /** The intent this preset configures (one preset per IntentType). */
  intent: IntentTypeSchema,
  /** Model used for the expensive execution pass. */
  model: z.string().min(1),
  /** Cheaper/faster model used for planning and routing. */
  plannerModel: z.string().min(1),
  /** Hard ceiling on spend for a single task, in USD. */
  maxBudgetUsd: z.number().nonnegative(),
  /** Hard ceiling on agent turns before forced escalation/abort. */
  maxTurns: z.number().int().positive(),
  /** How far this intent is allowed to go (blast-radius gate). */
  executionMode: ExecutionModeSchema,
  /** If true, the agent may not mutate the repo (read-only tool surface). */
  readOnly: z.boolean(),
  /** If true, a passing pipeline may open a pull request. */
  canOpenPr: z.boolean(),
  /**
   * The allowlist of tool names available to the agent. Anything not listed is
   * dropped by the runtime — this is the blast-radius control. Keep it minimal.
   */
  allowedTools: z.array(z.string()),
});

export type IntentPreset = z.infer<typeof IntentPresetSchema>;
