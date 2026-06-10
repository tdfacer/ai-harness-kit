import type { Run } from "@harness/contracts";

import { runAgent } from "../agent.js";
import { pushEvent } from "../intake.js";
import type { EngineContext } from "../types.js";
import { startStage, ticketBlock } from "./common.js";

/**
 * stages/analyze.ts — the `analyze` mode's single working stage: a read-only
 * investigation whose deliverable is a findings comment on the ticket. The
 * lowest rung of the autonomy ladder and the safest first thing to let loose
 * on a team — the session has no tool that can mutate anything.
 */

export async function runAnalyzeStage(run: Run, ctx: EngineContext): Promise<string | null> {
  const model = ctx.config.dryRun ? null : ctx.config.models.analyst;
  const rec = startStage(run, "analyze", model);

  try {
    let findings: string;
    let costUsd = 0;
    if (ctx.config.dryRun) {
      findings = `[dry-run] Synthesized analysis for "${run.ticket.title}". A real run explores the repo read-only and reports findings with file/line citations.`;
    } else {
      const limits = ctx.config.limits.analyze;
      const result = await runAgent(
        {
          stage: "analyze",
          model: ctx.config.models.analyst,
          prompt: buildAnalyzePrompt(run),
          systemAppend:
            "You are the ANALYSIS stage: a read-only investigator. You cannot and must not " +
            "modify anything. Cite files and line numbers for every claim so a human can check you.",
          allowedTools: ["Read", "Grep", "Glob"],
          readOnly: true,
          maxTurns: limits.maxTurns,
          maxBudgetUsd: limits.maxBudgetUsd,
          cwd: ctx.store.workspaceDir(run),
        },
        ctx.log,
      );
      findings = result.text || "(the analyst produced no output)";
      costUsd = result.costUsd;
    }

    const relPath = ctx.store.writeArtifact(run, "analysis.md", findings);
    rec.evidence({
      kind: "artifact",
      label: "analysis.md",
      detail: "the analyst's findings, as posted to the ticket",
      path: relPath,
      exitCode: null,
    });
    rec.finish("passed", "analysis produced", costUsd);
    pushEvent(run, "analyze", "analysis produced");
    return findings;
  } catch (err) {
    rec.finish("failed", String(err));
    pushEvent(run, "analyze_failed", String(err));
    return null;
  }
}

function buildAnalyzePrompt(run: Run): string {
  return [
    ticketBlock(run),
    "",
    "# Your task",
    "Investigate this ticket against the repository (read-only) and report your findings as",
    "markdown suitable for posting directly as a ticket comment:",
    "- What is actually going on (root cause for bugs; current behavior for questions).",
    "- Evidence: file paths and line numbers for every claim.",
    "- A recommended next step (e.g. 'fix is a one-liner in X', 'needs a design decision on Y').",
    "Be concise and concrete. No preamble.",
  ].join("\n");
}
