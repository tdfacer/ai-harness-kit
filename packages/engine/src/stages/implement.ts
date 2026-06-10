import { writeFileSync } from "node:fs";
import { join } from "node:path";

import type { Run } from "@harness/contracts";

import { runAgent } from "../agent.js";
import { commitAll, diffAgainstBase, type DiffResult } from "../git.js";
import { pushEvent } from "../intake.js";
import type { EngineContext } from "../types.js";
import { startStage, ticketBlock } from "./common.js";

/**
 * stages/implement.ts — Stage 4, on the LIGHTER model.
 *
 * By the time this runs, the heavy planner has absorbed the ambiguity and a
 * gate has approved the result — execution is the cheap part. The session is
 * confined to the run's isolated clone, commits incrementally, and never
 * pushes; the diff it leaves behind is the artifact every later stage judges.
 *
 * `feedback` carries revise-loop input (verification failures, reviewer
 * findings) back into an otherwise fresh session.
 */

export async function runImplementStage(
  run: Run,
  ctx: EngineContext,
  feedback: string | null,
): Promise<DiffResult | null> {
  const model = ctx.config.dryRun ? null : ctx.config.models.implementer;
  const rec = startStage(run, "implement", model);
  const workspace = ctx.store.workspaceDir(run);

  try {
    let costUsd = 0;
    if (ctx.config.dryRun) {
      // Real git, stubbed model: leave a real change so diff/verify/review run.
      writeFileSync(
        join(workspace, "HARNESS_DEMO.md"),
        `# Harness demo change\n\nTicket: ${run.ticket.identifier} — ${run.ticket.title}\n\nA real run would have the implementer model edit code here per the approved plan.\n`,
      );
    } else {
      const limits = ctx.config.limits.implement;
      const result = await runAgent(
        {
          stage: "implement",
          model: ctx.config.models.implementer,
          prompt: buildImplementPrompt(run, feedback),
          systemAppend:
            "You are the IMPLEMENTATION stage, executing an approved plan inside an isolated clone. " +
            "Commit incrementally with clear messages. NEVER push, NEVER open a PR, NEVER merge — " +
            "the pipeline handles shipping after independent verification and review. " +
            "Run the project's tests yourself before finishing; verification will re-run them independently.",
          allowedTools: ["Read", "Grep", "Glob", "Edit", "Write", "Bash"],
          readOnly: false,
          maxTurns: limits.maxTurns,
          maxBudgetUsd: limits.maxBudgetUsd,
          cwd: workspace,
        },
        ctx.log,
      );
      costUsd = result.costUsd;
    }

    // Capture any final uncommitted edits, then freeze the artifact: the diff.
    await commitAll(workspace, `chore(agent): ${run.ticket.identifier} implementation`);
    const diff = await diffAgainstBase(workspace, ctx.repo.baseBranch);

    if (diff.isEmpty) {
      rec.finish("failed", "implementer produced an empty diff", costUsd);
      pushEvent(run, "implement_failed", "empty diff");
      return null;
    }

    const patchPath = ctx.store.writeArtifact(run, `diff-${run.stages.length}.patch`, diff.patch);
    rec.evidence({
      kind: "diff",
      label: "implementation diff",
      detail: diff.stat,
      path: patchPath,
      exitCode: null,
    });
    rec.finish("passed", diff.stat.split("\n").at(-1) ?? "change produced", costUsd);
    pushEvent(run, "implement", `diff ready on ${run.branch}`);
    return diff;
  } catch (err) {
    rec.finish("failed", String(err));
    pushEvent(run, "implement_failed", String(err));
    return null;
  }
}

function buildImplementPrompt(run: Run, feedback: string | null): string {
  const plan = run.plan;
  const approval = run.gates.find((g) => g.gate === "plan_approval");
  const sections = [
    ticketBlock(run),
    "",
    "# Approved plan",
    plan ? renderPlan(plan) : "(no plan — should not happen)",
  ];
  if (approval?.note) {
    sections.push("", "# Guidance from the human who approved the plan", approval.note);
  }
  if (feedback) {
    sections.push(
      "",
      "# REVISE LOOP — your previous attempt did not pass",
      feedback,
      "The branch still contains the previous attempt's commits; fix forward from that state.",
    );
  }
  sections.push(
    "",
    "# Your task",
    "Execute the plan. Stay within its scope — if the plan turns out to be wrong in a way that",
    "matters, stop and say so in your final message instead of improvising a different design.",
  );
  return sections.join("\n");
}

function renderPlan(plan: NonNullable<Run["plan"]>): string {
  return [
    plan.summary,
    "",
    ...plan.steps.map(
      (s, i) => `${i + 1}. ${s.title} — ${s.detail}${s.files.length ? ` (files: ${s.files.join(", ")})` : ""}`,
    ),
    "",
    "Acceptance criteria (these will be independently verified):",
    ...plan.acceptanceCriteria.map((c, i) => `${i + 1}. ${c}`),
    ...(plan.outOfScope.length ? ["", "Out of scope:", ...plan.outOfScope.map((o) => `- ${o}`)] : []),
  ].join("\n");
}
