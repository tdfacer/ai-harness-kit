import type { Run } from "@harness/contracts";

import { openDraftPr, pushBranch, type DiffResult } from "../git.js";
import { pushEvent } from "../intake.js";
import type { EngineContext } from "../types.js";
import { startStage } from "./common.js";

/**
 * stages/ship.ts — Stage 7. The only stage that touches the remote, and the
 * smallest one: push the agent branch, open a DRAFT PR whose body is the
 * proof-of-work bundle rendered as markdown. There is no merge path anywhere
 * in the engine; "draft, never merge" is the human-in-the-loop boundary.
 */

export async function runShipStage(
  run: Run,
  ctx: EngineContext,
  diff: DiffResult,
): Promise<string | null> {
  const rec = startStage(run, "ship", null);
  const workspace = ctx.store.workspaceDir(run);

  try {
    if (ctx.config.dryRun) {
      rec.finish(
        "passed",
        `[dry-run] would push ${run.branch} and open a draft PR against ${ctx.repo.baseBranch}`,
      );
      pushEvent(run, "ship", "[dry-run] push + draft PR skipped");
      return null;
    }
    if (!run.branch) throw new Error("no branch to ship");

    await pushBranch(workspace, run.branch);
    const prUrl = await openDraftPr(workspace, {
      headBranch: run.branch,
      baseBranch: ctx.repo.baseBranch,
      title: `[agent] ${run.ticket.identifier}: ${run.ticket.title}`.slice(0, 90),
      body: prBody(run, diff),
    });
    rec.evidence({
      kind: "artifact",
      label: "draft PR",
      detail: prUrl,
      path: null,
      exitCode: null,
    });
    rec.finish("passed", `draft PR opened: ${prUrl}`);
    run.prUrl = prUrl;
    pushEvent(run, "ship", prUrl);
    return prUrl;
  } catch (err) {
    rec.finish("failed", String(err));
    pushEvent(run, "ship_failed", String(err));
    return null;
  }
}

/** The PR body IS the proof-of-work bundle, rendered for the human reviewer. */
export function prBody(run: Run, diff: DiffResult): string {
  const verdict = run.verdict;
  const review = run.review;
  const criteria = verdict
    ? verdict.checkedCriteria
        .map((c) => `- [${c.passed ? "x" : " "}] ${c.criterion} — ${c.detail}`)
        .join("\n")
    : "_not verified_";
  const approval = run.gates.find((g) => g.gate === "plan_approval");
  const evidence = run.stages
    .flatMap((s) => s.evidence)
    .map((e) => `- \`${e.id}\` [${e.kind}] ${e.label} — ${e.detail}`)
    .join("\n");

  return [
    "_Opened by the harness. **Draft only — a human reviews and merges.**_",
    "",
    `**Ticket:** [${run.ticket.identifier}](${run.ticket.url}) — ${run.ticket.title}`,
    `**Run:** \`${run.id.slice(0, 8)}\` (mode \`${run.mode}\`)`,
    approval
      ? `**Plan gate:** ${approval.decision} by ${approval.decidedBy}${approval.note ? ` — "${approval.note}"` : ""}`
      : "",
    "",
    "## Plan",
    run.plan?.summary ?? "_none_",
    "",
    "## Independent verification",
    verdict ? `**${verdict.status.toUpperCase()}** — ${verdict.summary}` : "_none_",
    "",
    criteria,
    "",
    "## Independent review",
    review ? `**${review.verdict}** — ${review.summary}` : "_none_",
    "",
    "## Evidence",
    evidence || "_none_",
    "",
    "```",
    diff.stat,
    "```",
    "",
    `_Models: plan=${run.stages.find((s) => s.stage === "plan")?.model ?? "n/a"}, implement=${
      run.stages.find((s) => s.stage === "implement")?.model ?? "n/a"
    }, review=${run.stages.find((s) => s.stage === "review")?.model ?? "n/a"} · total cost $${run.costUsd.toFixed(2)}_`,
  ]
    .filter((l) => l !== null)
    .join("\n");
}
