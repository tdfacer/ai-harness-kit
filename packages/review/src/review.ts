/**
 * The independent review entry point (Playbook Stage 6).
 *
 * Combines the two layers — the deterministic policy gate
 * (`runPolicyChecks`) and the semantic LLM pass (`runSemanticReview`) — into a
 * single `ReviewResult` with a computed `verdict`.
 *
 * Verdict rules:
 *   - block            → any policy check failed, OR any `block` semantic finding.
 *   - revise_and_retry → no blockers, but at least one `warn` semantic finding.
 *   - approve          → everything green.
 *
 * `block` is reserved for "a human must look at this". `revise_and_retry` is the
 * cheap loop: hand the warnings back to the executor (see auto-revise.ts).
 */

import {
  ReviewResultSchema,
  type PolicyCheck,
  type ReviewResult,
  type ReviewVerdict,
  type SemanticFinding,
  type Task,
} from "@harness/contracts";
import { runPolicyChecks, type CommandRunner, type ReviewMeta } from "./policy-checks.js";
import { runSemanticReview, type SemanticReviewOptions } from "./semantic-review.js";

/** Knobs for a review run, threaded down to the two layers. */
export interface ReviewOptions {
  /** Metadata for the policy gate (PR description, lint command, repo root). */
  meta?: ReviewMeta;
  /** Options for the semantic LLM pass (model, turn cap). */
  semantic?: SemanticReviewOptions;
  /**
   * Skip the (paid) semantic pass — used when the policy gate already blocked,
   * since a human/executor must act regardless. The orchestrator may set this.
   */
  skipSemantic?: boolean;
  /** Injected command runner (testing / sandboxing the linter). */
  runCommand?: CommandRunner;
}

/**
 * Compute the review verdict from the two layers' outputs. Pure + exported so
 * it can be unit-tested independently of the LLM call.
 */
export function computeVerdict(
  policyChecks: readonly PolicyCheck[],
  semanticFindings: readonly SemanticFinding[],
): ReviewVerdict {
  const policyFailed = policyChecks.some((c) => !c.passed);
  const hasBlock = semanticFindings.some((f) => f.severity === "block");
  if (policyFailed || hasBlock) return "block";

  const hasWarn = semanticFindings.some((f) => f.severity === "warn");
  if (hasWarn) return "revise_and_retry";

  return "approve";
}

/** Build the one-line-per-axis human summary that fronts the review. */
function summarize(
  verdict: ReviewVerdict,
  policyChecks: readonly PolicyCheck[],
  semanticFindings: readonly SemanticFinding[],
): string {
  const failedPolicies = policyChecks.filter((c) => !c.passed);
  const blocks = semanticFindings.filter((f) => f.severity === "block");
  const warns = semanticFindings.filter((f) => f.severity === "warn");
  const infos = semanticFindings.filter((f) => f.severity === "info");

  const head =
    verdict === "approve"
      ? "APPROVE — change meets policy and acceptance criteria."
      : verdict === "revise_and_retry"
        ? "REVISE — non-blocking issues should be fixed and resubmitted."
        : "BLOCK — escalate to a human; cannot ship as-is.";

  const lines = [head];
  lines.push(
    `Policy: ${policyChecks.length - failedPolicies.length}/${policyChecks.length} passed` +
      (failedPolicies.length > 0
        ? ` (failed: ${failedPolicies.map((c) => c.name).join(", ")})`
        : ""),
  );
  lines.push(
    `Semantic: ${blocks.length} block, ${warns.length} warn, ${infos.length} info.`,
  );
  for (const f of [...blocks, ...warns]) {
    const loc = f.line === null ? f.file : `${f.file}:${f.line}`;
    lines.push(`  [${f.severity}] ${loc} — ${f.note}`);
  }
  return lines.join("\n");
}

/**
 * Review a task's diff. Returns a validated `ReviewResult`.
 *
 * If the policy gate already fails and `skipSemantic` is not explicitly false,
 * we still run semantic review by default (it gives the executor more to fix in
 * one round). Set `skipSemantic: true` to save tokens on a hard policy block.
 */
export async function review(
  task: Task,
  diff: string,
  options: ReviewOptions = {},
): Promise<ReviewResult> {
  const meta: ReviewMeta = {
    prDescription: task.plan,
    ...options.meta,
  };

  const policyChecks = await runPolicyChecks(diff, meta, options.runCommand);

  let semanticFindings: SemanticFinding[] = [];
  if (!options.skipSemantic) {
    semanticFindings = await runSemanticReview(
      diff,
      task.packet,
      options.semantic ?? {},
    );
  }

  const verdict = computeVerdict(policyChecks, semanticFindings);
  const summary = summarize(verdict, policyChecks, semanticFindings);

  // Validate against the contract before returning — the review result is a
  // trust boundary consumed by the control plane and mobile app.
  return ReviewResultSchema.parse({
    policyChecks,
    semanticFindings,
    verdict,
    summary,
  });
}
