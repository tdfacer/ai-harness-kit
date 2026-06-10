import type { ReviewResult, Run, SemanticFinding } from "@harness/contracts";
import { runPolicyChecks } from "@harness/review";

import type { DiffResult } from "../git.js";
import { pushEvent } from "../intake.js";
import type { EngineContext } from "../types.js";
import { startStage } from "./common.js";

/**
 * stages/review.ts — Stage 6: independent review, structurally protected
 * against self-preferential bias. Four guards, none of them a prompt-promise:
 *
 *   1. DIFFERENT MODEL. The reviewer model is configured separately and the
 *      daemon warns when it equals the implementer — a model grading its own
 *      family's habits is the bias we're avoiding.
 *   2. FRESH CONTEXT. A new session that never saw the implementer's reasoning,
 *      excuses, or self-assessment. It judges artifacts: ticket, diff, evidence.
 *   3. DETERMINISTIC FLOOR. Policy checks (secrets, tests-present, blast
 *      radius, lint) run before any model opinion and cannot be argued with.
 *   4. ADVERSARIAL FRAMING + STRUCTURED OUTPUT. Findings must carry file/line
 *      and survive schema validation; "LGTM" is not a finding.
 */

export async function runReviewStage(
  run: Run,
  ctx: EngineContext,
  diff: DiffResult,
): Promise<ReviewResult | null> {
  const model = ctx.config.dryRun ? null : ctx.config.models.reviewer;
  const rec = startStage(run, "review", model);
  const workspace = ctx.store.workspaceDir(run);

  try {
    // --- Layer 1: deterministic policy gate --------------------------------
    const policyChecks = await runPolicyChecks(diff.patch, {
      prDescription: run.plan?.summary ?? run.packet.instructions,
      repoRoot: workspace,
      lintCommand: ctx.repo.lintCommand,
    });

    // --- Layer 2: semantic pass on a different model, fresh context --------
    let semanticFindings: SemanticFinding[] = [];
    let costUsd = 0;
    if (!ctx.config.dryRun) {
      const { runSemanticReview } = await import("@harness/review");
      semanticFindings = await runSemanticReview(diff.patch, run.packet, {
        model: ctx.config.models.reviewer,
      });
      // The semantic pass is a single forced-JSON call; cost is small and the
      // SDK does not surface it through this path. Track the call, not $0.000x.
      costUsd = 0;
    }

    const failedPolicies = policyChecks.filter((p) => !p.passed);
    const blockers = semanticFindings.filter((f) => f.severity === "block");
    const verdict: ReviewResult["verdict"] =
      failedPolicies.length === 0 && blockers.length === 0
        ? "approve"
        : run.reviseCount < ctx.config.maxReviseLoops
          ? "revise_and_retry"
          : "block";

    const review: ReviewResult = {
      policyChecks,
      semanticFindings,
      verdict,
      summary: summarize(failedPolicies.length, semanticFindings, verdict),
    };

    ctx.store.writeArtifact(run, "review.json", JSON.stringify(review, null, 2));
    rec.evidence({
      kind: "artifact",
      label: "review.json",
      detail: review.summary,
      path: "artifacts/review.json",
      exitCode: null,
    });
    rec.finish(verdict === "approve" ? "passed" : "failed", review.summary, costUsd);
    run.review = review;
    pushEvent(run, "review", `verdict=${verdict}`);
    return review;
  } catch (err) {
    rec.finish("failed", String(err));
    pushEvent(run, "review_failed", String(err));
    return null;
  }
}

function summarize(
  failedPolicyCount: number,
  findings: SemanticFinding[],
  verdict: ReviewResult["verdict"],
): string {
  const counts = { block: 0, warn: 0, info: 0 };
  for (const f of findings) counts[f.severity] += 1;
  const bits = [
    failedPolicyCount > 0 ? `${failedPolicyCount} policy check(s) failed` : "all policy checks passed",
    findings.length > 0
      ? `findings: ${counts.block} block / ${counts.warn} warn / ${counts.info} info`
      : "no semantic findings",
  ];
  return `${verdict}: ${bits.join("; ")}`;
}

/** Feedback handed back to the implementer on a revise loop. */
export function reviewFeedback(review: ReviewResult): string {
  const lines: string[] = ["The independent review did not approve the change:"];
  for (const p of review.policyChecks.filter((c) => !c.passed)) {
    lines.push(`- [policy:${p.name}] ${p.detail}`);
  }
  for (const f of review.semanticFindings.filter((s) => s.severity !== "info")) {
    lines.push(`- [${f.severity}] ${f.file}${f.line ? `:${f.line}` : ""} — ${f.note}`);
  }
  return lines.join("\n");
}
