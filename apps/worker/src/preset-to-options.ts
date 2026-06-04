import type { Options, PermissionMode } from "@anthropic-ai/claude-agent-sdk";
import type { IntentPreset } from "@harness/contracts";

/**
 * preset-to-options — translate the harness's `IntentPreset` contract into the
 * Claude Agent SDK's `Options` object.
 *
 * THE ALLOWLIST IS THE BLAST-RADIUS CONTROL.
 *
 * This is the single most important line in the worker. `preset.allowedTools`
 * is copied verbatim into `options.allowedTools`; the SDK silently drops any
 * tool call the model attempts that is not on that list — no error, no prompt,
 * no effect. That is *by design*. A read-only `investigate` preset whose
 * allowlist is `["Read", "Grep", "Glob"]` literally cannot edit a file or push
 * a branch, no matter what the model "decides" to do. We do not rely on the
 * prompt to keep the agent in its lane; we rely on the surface area we hand it.
 *
 * The prompt is advice. The allowlist is law.
 *
 * Two further gates layer on top of the allowlist:
 *   1. `permissionMode` — derived from the preset's execution mode. Read-only
 *      and plan-only intents run in `plan` mode (read-only tools only, no
 *      execution). Code/PR intents run in `acceptEdits` (auto-approve edits in
 *      the ephemeral workspace — there is no human at the keyboard to prompt).
 *   2. `canUseTool` — a defense-in-depth callback that DENIES any mutating tool
 *      (Edit/Write/Bash-git-push/etc.) when `preset.readOnly` is true, even if
 *      such a tool somehow appears in the allowlist. Belt and suspenders: a
 *      misconfigured preset should fail closed, not open.
 */

/** Tool names that mutate the workspace or the remote. Denied when readOnly. */
const MUTATING_TOOLS = new Set<string>([
  "Edit",
  "Write",
  "MultiEdit",
  "NotebookEdit",
  "create_pull_request",
  "push",
]);

/**
 * Map a preset's `executionMode` to an SDK `PermissionMode`.
 *
 *   analyze    → plan  (read-only, no execution)
 *   plan_only  → plan  (read-only, no execution)
 *   draft_code → acceptEdits (mutate the ephemeral workspace, unattended)
 *   open_pr    → acceptEdits (mutate + push a branch, then a DRAFT pr)
 *
 * We never use `bypassPermissions`: even unattended, mutating runs route through
 * `acceptEdits` so the `canUseTool` gate below still sees every tool call.
 */
export function permissionModeForPreset(preset: IntentPreset): PermissionMode {
  if (preset.readOnly) return "plan";
  switch (preset.executionMode) {
    case "analyze":
    case "plan_only":
      return "plan";
    case "draft_code":
    case "open_pr":
      return "acceptEdits";
  }
}

/**
 * Build the defense-in-depth permission callback. For read-only presets this
 * denies any mutating tool unconditionally. For write presets it allows
 * everything that already survived the allowlist (the SDK only calls this for
 * tools that are allowed in the first place).
 */
export function buildCanUseTool(
  preset: IntentPreset,
): NonNullable<Options["canUseTool"]> {
  return async (toolName, input) => {
    if (preset.readOnly && MUTATING_TOOLS.has(toolName)) {
      return {
        behavior: "deny",
        message: `Tool "${toolName}" is a mutating tool; preset "${preset.intent}" is read-only. Denied by blast-radius gate.`,
      };
    }
    return { behavior: "allow", updatedInput: input };
  };
}

/**
 * Translate an `IntentPreset` into Claude Agent SDK `Options`.
 *
 * @param preset    the per-intent constraint bundle from the contracts package
 * @param workspace absolute path to the isolated, ephemeral workspace (cwd)
 * @param signal    abort signal so the orchestrator can cancel the run
 */
export function presetToOptions(
  preset: IntentPreset,
  workspace: string,
  signal: AbortSignal,
): Options {
  return {
    // The expensive execution model from the preset.
    model: preset.model,

    // THE ALLOWLIST. Copied verbatim. This is the blast-radius control.
    allowedTools: [...preset.allowedTools],

    // Hard ceilings — the SDK aborts the run when either is hit and returns a
    // `result` message with subtype `error_max_turns` / `error_max_budget_usd`,
    // which run-task.ts classifies as a (usually persistent) failure.
    maxTurns: preset.maxTurns,
    maxBudgetUsd: preset.maxBudgetUsd,

    // Blast-radius gate #1: execution mode → permission mode.
    permissionMode: permissionModeForPreset(preset),

    // Blast-radius gate #2: deny mutating tools on read-only presets.
    canUseTool: buildCanUseTool(preset),

    // The agent runs entirely inside the ephemeral workspace. It may not reach
    // outside it (no `additionalDirectories`). On a read-only-root container the
    // workspace is the only writable path.
    cwd: workspace,
    additionalDirectories: [],

    // Let the orchestrator cancel the run.
    abortController: abortControllerFromSignal(signal),

    // Surface CLAUDE.md / repo settings so the agent honors project conventions.
    settingSources: ["project"],

    // Use Claude Code's system prompt, extended with incremental-commit guidance
    // (the full guidance prompt is supplied as the `prompt` in run-task.ts; this
    // append is the durable, every-run reminder).
    systemPrompt: {
      type: "preset",
      preset: "claude_code",
      append: SYSTEM_PROMPT_APPEND,
    },
  };
}

const SYSTEM_PROMPT_APPEND = [
  "You are running unattended inside an ephemeral, isolated workspace.",
  "Commit incrementally with clear messages as you make progress.",
  "You may open a DRAFT pull request when done — you must NEVER merge it and",
  "NEVER push to a protected branch (main, master, release/*).",
  "If you are blocked on a decision a human must make, ask exactly ONE focused",
  "question via the supervisor hook rather than guessing.",
].join(" ");

/**
 * The SDK's `abortController` option expects an `AbortController`, but callers
 * upstream hold an `AbortSignal`. Bridge the two: abort the new controller when
 * the upstream signal fires.
 */
function abortControllerFromSignal(signal: AbortSignal): AbortController {
  const controller = new AbortController();
  if (signal.aborted) {
    controller.abort(signal.reason);
  } else {
    signal.addEventListener("abort", () => controller.abort(signal.reason), {
      once: true,
    });
  }
  return controller;
}
