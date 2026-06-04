/**
 * The auto-revision loop (Playbook Stage 6, closing the loop).
 *
 * When `review()` returns `revise_and_retry`, we don't escalate to a human yet —
 * we hand the findings back to the *executor* (the worker that produced the
 * diff) so it can fix them and resubmit. The reviewer then re-reviews the new
 * diff. This repeats up to `maxRevisions` times. Most warn-level issues die in
 * this loop before a human is ever paged.
 *
 * Terminal states:
 *   - approve         → ship.
 *   - block           → escalate to a human (policy fail or block finding).
 *   - revise exhausted → escalate to a human (loop budget spent).
 *
 * The worker call is stubbed behind the `WorkerReviser` interface — the
 * orchestrator injects the real implementation (which re-invokes the worker /
 * Agent SDK in *write* mode with the findings as instructions).
 */

import type { ReviewResult, Task } from "@harness/contracts";
import { review, type ReviewOptions } from "./review.js";

/**
 * Asks the executor to apply the reviewer's findings and produce a new diff.
 *
 * This is a SEPARATE actor from the reviewer (the executor wrote the code; the
 * reviewer judged it). The orchestrator wires the real worker call here.
 */
export interface WorkerReviser {
  /**
   * @param task          the task being revised.
   * @param currentDiff   the diff the reviewer just rejected.
   * @param review        the review result (findings to address).
   * @param attempt       1-based revision attempt number.
   * @returns the new diff produced after applying the feedback.
   */
  applyFeedback(
    task: Task,
    currentDiff: string,
    review: ReviewResult,
    attempt: number,
  ): Promise<string>;
}

/** Why the loop stopped. */
export type RevisionStatus = "approved" | "blocked" | "exhausted";

/** The outcome of an auto-revision run. */
export interface RevisionOutcome {
  /** Terminal status of the loop. */
  status: RevisionStatus;
  /** The final review result (the one that ended the loop). */
  review: ReviewResult;
  /** The final diff that was reviewed. */
  diff: string;
  /** How many revision attempts the executor actually performed. */
  attempts: number;
  /** True when a human needs to act (blocked or exhausted). */
  needsHuman: boolean;
}

export interface AutoReviseOptions extends ReviewOptions {
  /** Max executor revision attempts before escalating. Default 2. */
  maxRevisions?: number;
}

const DEFAULT_MAX_REVISIONS = 2;

/**
 * Run review → (revise → re-review)* until approve / block / budget exhausted.
 *
 * @param task    the task under review.
 * @param diff    the executor's initial diff.
 * @param reviser the executor-side actor that applies feedback (injected).
 */
export async function autoReviseLoop(
  task: Task,
  diff: string,
  reviser: WorkerReviser,
  options: AutoReviseOptions = {},
): Promise<RevisionOutcome> {
  const maxRevisions = options.maxRevisions ?? DEFAULT_MAX_REVISIONS;
  const { maxRevisions: _ignored, ...reviewOptions } = options;

  let currentDiff = diff;
  let result = await review(task, currentDiff, reviewOptions);
  let attempts = 0;

  while (result.verdict === "revise_and_retry" && attempts < maxRevisions) {
    attempts++;
    // Hand the findings back to the executor (separate actor) for a fix.
    currentDiff = await reviser.applyFeedback(task, currentDiff, result, attempts);
    // Re-review the freshly revised diff with a fresh, independent pass.
    result = await review(task, currentDiff, reviewOptions);
  }

  let status: RevisionStatus;
  if (result.verdict === "approve") {
    status = "approved";
  } else if (result.verdict === "block") {
    status = "blocked";
  } else {
    // Still revise_and_retry but out of budget.
    status = "exhausted";
  }

  return {
    status,
    review: result,
    diff: currentDiff,
    attempts,
    needsHuman: status !== "approved",
  };
}

/**
 * Format the human-escalation summary emitted when the loop ends in `blocked`
 * or `exhausted`. This is the payload that fronts the `awaiting_human` task
 * state in the mobile app — see README.md for the format contract.
 */
export function formatEscalationSummary(
  task: Task,
  outcome: RevisionOutcome,
): string {
  const reason =
    outcome.status === "blocked"
      ? "Review BLOCKED — a hard policy failure or block-level finding."
      : `Auto-revision EXHAUSTED after ${outcome.attempts} attempt(s) — still has warnings.`;

  const failedPolicies = outcome.review.policyChecks.filter((c) => !c.passed);
  const blockers = outcome.review.semanticFindings.filter(
    (f) => f.severity === "block",
  );
  const warns = outcome.review.semanticFindings.filter(
    (f) => f.severity === "warn",
  );

  const lines: string[] = [];
  lines.push(`# Human review needed: ${task.packet.id}`);
  lines.push(reason);
  lines.push("");
  lines.push(`Intent: ${task.packet.intent}`);
  lines.push(`Repo: ${task.packet.targetRepo ?? "(unresolved)"}`);
  lines.push(`Branch: ${task.packet.branch ?? "(none)"}`);
  lines.push(`Revision attempts: ${outcome.attempts}`);
  lines.push("");

  if (failedPolicies.length > 0) {
    lines.push("## Failed policy checks");
    for (const c of failedPolicies) lines.push(`- ${c.name}: ${c.detail}`);
    lines.push("");
  }
  if (blockers.length > 0) {
    lines.push("## Blocking findings");
    for (const f of blockers) {
      const loc = f.line === null ? f.file : `${f.file}:${f.line}`;
      lines.push(`- ${loc}: ${f.note}`);
    }
    lines.push("");
  }
  if (warns.length > 0) {
    lines.push("## Outstanding warnings");
    for (const f of warns) {
      const loc = f.line === null ? f.file : `${f.file}:${f.line}`;
      lines.push(`- ${loc}: ${f.note}`);
    }
    lines.push("");
  }

  lines.push("## Acceptance criteria");
  if (task.packet.acceptanceCriteria.length === 0) {
    lines.push("- (none specified)");
  } else {
    for (const ac of task.packet.acceptanceCriteria) lines.push(`- ${ac}`);
  }

  return lines.join("\n");
}

/**
 * Reference stub implementation of `WorkerReviser`.
 *
 * Real deployments inject an implementation that re-invokes the worker in write
 * mode with the findings as instructions. This stub just echoes the diff back
 * unchanged so the loop is exercisable end-to-end in tests without a worker.
 *
 * TODO(worker-call): replace with the orchestrator's worker invocation
 * (HTTP callback to the worker, or a fresh Agent SDK write-mode run seeded with
 * `formatRevisionInstructions(review)`).
 */
export const stubWorkerReviser: WorkerReviser = {
  async applyFeedback(_task, currentDiff, _review, _attempt) {
    return currentDiff;
  },
};

/**
 * Build the instruction string handed to the executor for a revision round.
 * Exported so the orchestrator's real `WorkerReviser` can reuse it.
 */
export function formatRevisionInstructions(reviewResult: ReviewResult): string {
  const failedPolicies = reviewResult.policyChecks.filter((c) => !c.passed);
  const findings = reviewResult.semanticFindings.filter(
    (f) => f.severity === "block" || f.severity === "warn",
  );
  const lines = [
    "An independent reviewer found issues with your change. Fix them and resubmit.",
    "",
  ];
  if (failedPolicies.length > 0) {
    lines.push("Failed policy checks:");
    for (const c of failedPolicies) lines.push(`- ${c.name}: ${c.detail}`);
    lines.push("");
  }
  if (findings.length > 0) {
    lines.push("Findings to address:");
    for (const f of findings) {
      const loc = f.line === null ? f.file : `${f.file}:${f.line}`;
      lines.push(`- [${f.severity}] ${loc}: ${f.note}`);
    }
  }
  return lines.join("\n");
}
