import {
  INTENT_TYPES,
  IntentPresetSchema,
  type IntentPreset,
  type IntentType,
} from "@harness/contracts";

/**
 * The intent preset registry (Playbook §3, principle 3).
 *
 * One {@link IntentPreset} per {@link IntentType}. The preset — not the prompt —
 * is what constrains the agent: model tier, budget, turn ceiling, how far it may
 * go (executionMode), whether it may mutate the repo (readOnly), whether it may
 * open a PR (canOpenPr), and the exact tool allowlist. Anything not in
 * `allowedTools` is silently dropped by the runtime, so a narrow surface is a
 * provable blast-radius guarantee, not a hope.
 *
 *   | Intent             | Model | Budget | Tools          | PR? |
 *   |--------------------|-------|--------|----------------|-----|
 *   | investigate        | cheap | $      | read-only      | no  |
 *   | fix_bug            | mid   | $$     | code + git     | yes |
 *   | implement_feature  | top   | $$$    | code+git+tests | yes |
 *   | run_tests          | cheap | $      | test + read    | no  |
 *
 * Model identifiers are plain strings so the runner can map them to whatever
 * provider/SKU is configured. These are current Anthropic model IDs as of this
 * writing (claude-opus-4-8 / claude-sonnet-4-6 / claude-haiku-4-5) — update them
 * to the IDs your account/provider exposes (e.g. Bedrock SKUs) if different.
 */

// --- Tool name constants (plain strings the runner understands) -------------
// Read-only surface: inspection only, no mutation.
const READ_TOOLS = ["Read", "Grep", "Glob", "LS"] as const;
// Code-editing surface.
const CODE_TOOLS = ["Edit", "Write"] as const;
// Shell access (scoped by the runner's own policy, but listed here for clarity).
const SHELL_TOOLS = ["Bash"] as const;
// Git + PR surface.
const GIT_TOOLS = ["git_commit", "git_push", "git_create_pr"] as const;
// Test-running surface.
const TEST_TOOLS = ["run_tests"] as const;

export const INTENT_PRESETS: Record<IntentType, IntentPreset> = {
  /**
   * investigate — cheapest, read-only, cannot mutate or open a PR. Safe to run
   * unattended: the agent literally has no tool that can change the repo.
   */
  investigate: {
    intent: "investigate",
    model: "claude-haiku-4-5",
    plannerModel: "claude-haiku-4-5",
    maxBudgetUsd: 0.5,
    maxTurns: 20,
    executionMode: "analyze",
    readOnly: true,
    canOpenPr: false,
    allowedTools: [...READ_TOOLS],
  },

  /**
   * fix_bug — mid-tier model, code + git surface, may open a PR. Budget sized
   * for a focused, single-cause change rather than open-ended development.
   */
  fix_bug: {
    intent: "fix_bug",
    model: "claude-sonnet-4-6",
    plannerModel: "claude-haiku-4-5",
    maxBudgetUsd: 3,
    maxTurns: 40,
    executionMode: "open_pr",
    readOnly: false,
    canOpenPr: true,
    allowedTools: [...READ_TOOLS, ...CODE_TOOLS, ...SHELL_TOOLS, ...GIT_TOOLS],
  },

  /**
   * implement_feature — top-tier model and the widest budget. Full surface:
   * code + git + tests, and may open a PR. This is the most expensive intent;
   * the verifier and reviewer downstream are what keep it honest.
   */
  implement_feature: {
    intent: "implement_feature",
    model: "claude-opus-4-8",
    plannerModel: "claude-sonnet-4-6",
    maxBudgetUsd: 10,
    maxTurns: 80,
    executionMode: "open_pr",
    readOnly: false,
    canOpenPr: true,
    allowedTools: [
      ...READ_TOOLS,
      ...CODE_TOOLS,
      ...SHELL_TOOLS,
      ...GIT_TOOLS,
      ...TEST_TOOLS,
    ],
  },

  /**
   * run_tests — cheap, test + read surface, no PR. Used to (re)run a suite and
   * report results; it does not author code, so it stays read-only on source.
   */
  run_tests: {
    intent: "run_tests",
    model: "claude-haiku-4-5",
    plannerModel: "claude-haiku-4-5",
    maxBudgetUsd: 1,
    maxTurns: 25,
    executionMode: "plan_only",
    readOnly: true,
    canOpenPr: false,
    allowedTools: [...READ_TOOLS, ...SHELL_TOOLS, ...TEST_TOOLS],
  },
};

// Validate the registry once at module load — fail fast on a malformed preset
// and guarantee every IntentType has a corresponding, schema-valid entry.
for (const intent of INTENT_TYPES) {
  IntentPresetSchema.parse(INTENT_PRESETS[intent]);
}

/**
 * Return the preset for a given intent. Total over {@link IntentType}, so this
 * never returns undefined — adding a new intent to the contract forces a new
 * entry here at compile time.
 */
export function getPreset(intent: IntentType): IntentPreset {
  return INTENT_PRESETS[intent];
}
