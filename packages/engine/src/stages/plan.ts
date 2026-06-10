import { PlanSchema, type Plan, type Run } from "@harness/contracts";

import { runAgent } from "../agent.js";
import { pushEvent } from "../intake.js";
import { parseJsonArtifact } from "../json.js";
import type { EngineContext } from "../types.js";
import { startStage, ticketBlock } from "./common.js";

/**
 * stages/plan.ts — Stage 2, on the HEAVY model.
 *
 * Planning is where judgment concentrates, so it gets the expensive model and
 * read-only access to the actual repo (a plan written against imagined code is
 * fiction). The output is a schema-validated `Plan` artifact — the thing the
 * human gate approves, and the contract the verify stage later enforces.
 */

export async function runPlanStage(run: Run, ctx: EngineContext): Promise<Plan | null> {
  const model = ctx.config.dryRun ? null : ctx.config.models.planner;
  const rec = startStage(run, "plan", model);

  try {
    const { plan, costUsd } = ctx.config.dryRun
      ? { plan: synthesizePlan(run, ctx), costUsd: 0 }
      : await planWithModel(run, ctx);

    const relPath = ctx.store.writeArtifact(run, "plan.json", JSON.stringify(plan, null, 2));
    rec.evidence({
      kind: "artifact",
      label: "plan.json",
      detail: `schema-validated plan: ${plan.steps.length} steps, ${plan.acceptanceCriteria.length} acceptance criteria`,
      path: relPath,
      exitCode: null,
    });
    rec.finish("passed", plan.summary, costUsd);
    run.plan = plan;
    pushEvent(run, "plan", `plan produced (${plan.steps.length} steps)`);
    return plan;
  } catch (err) {
    rec.finish("failed", String(err));
    pushEvent(run, "plan_failed", String(err));
    return null;
  }
}

async function planWithModel(
  run: Run,
  ctx: EngineContext,
): Promise<{ plan: Plan; costUsd: number }> {
  const limits = ctx.config.limits.plan;
  let costUsd = 0;
  let lastError = "";

  // One retry on schema failure: the error message goes back to the model.
  for (let attempt = 1; attempt <= 2; attempt++) {
    const result = await runAgent(
      {
        stage: "plan",
        model: ctx.config.models.planner,
        prompt: buildPlanPrompt(run, lastError),
        systemAppend:
          "You are the PLANNING stage of a gated pipeline. You have read-only access. " +
          "Explore the repository enough to plan against reality, then produce the JSON plan. " +
          "Do not write code. Do not guess on genuine ambiguities — surface them as openQuestions.",
        allowedTools: ["Read", "Grep", "Glob"],
        readOnly: true,
        maxTurns: limits.maxTurns,
        maxBudgetUsd: limits.maxBudgetUsd,
        cwd: ctx.store.workspaceDir(run),
      },
      ctx.log,
    );
    costUsd += result.costUsd;

    const parsed = parseJsonArtifact(result.text, PlanSchema);
    if (parsed.ok && parsed.value) return { plan: parsed.value, costUsd };
    lastError = parsed.error ?? "unknown parse error";
    ctx.log(`    [plan] artifact invalid (attempt ${attempt}): ${lastError}`);
  }
  throw new Error(`planner did not produce a schema-valid plan: ${lastError}`);
}

function buildPlanPrompt(run: Run, previousError: string): string {
  const retryNote = previousError
    ? `\n\nYOUR PREVIOUS OUTPUT FAILED VALIDATION: ${previousError}\nRespond with ONLY the JSON object this time.\n`
    : "";
  return [
    ticketBlock(run),
    "",
    "# Your task",
    "Explore this repository (read-only) and produce an implementation plan for the ticket.",
    "",
    "Requirements for the plan:",
    "- `acceptanceCriteria`: normalize the ticket's criteria into independently testable statements;",
    "  derive them from the ticket body if none were authored. These are the definition of done —",
    "  a separate verification stage will check EXACTLY these against the finished work.",
    "- `steps`: concrete, ordered, each naming the files it expects to touch.",
    "- `verifyCommands`: shell commands that PROVE the work (the project's real test/typecheck/build",
    "  commands — read package.json/Makefile/etc. to find them). The harness runs these itself.",
    "- `openQuestions`: anything a human must decide. Guessing on a real ambiguity is failure;",
    "  asking about something the repo already answers is noise. Usually this is empty.",
    "",
    "End your final message with ONLY a JSON object matching:",
    "{",
    '  "summary": string,',
    '  "acceptanceCriteria": string[],   // min 1',
    '  "steps": [{ "title": string, "detail": string, "files": string[] }],  // min 1',
    '  "risks": string[],',
    '  "outOfScope": string[],',
    '  "verifyCommands": string[],',
    '  "openQuestions": string[]',
    "}",
    retryNote,
  ].join("\n");
}

/** Dry-run plan: real shape, canned content, derived from the ticket. */
function synthesizePlan(run: Run, ctx: EngineContext): Plan {
  const ac = run.packet.acceptanceCriteria.length
    ? run.packet.acceptanceCriteria
    : [`The change described in "${run.ticket.title}" is implemented`];
  return {
    summary: `[dry-run] Implement "${run.ticket.title}" per the ticket description.`,
    acceptanceCriteria: ac,
    steps: [
      {
        title: "Implement the change",
        detail: "Apply the change the ticket describes (dry-run synthesized step).",
        files: [],
      },
    ],
    risks: ["[dry-run] synthesized plan — no real repo exploration happened"],
    outOfScope: [],
    verifyCommands: ctx.repo.verifyCommands,
    openQuestions: [],
  };
}
