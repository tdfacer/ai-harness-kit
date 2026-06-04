/**
 * labeling.ts — helpers to set and derive {@link TaskLabels}, and the doc for
 * how the closed loop works.
 *
 * ## The closed loop
 *
 * Labels are how the harness *learns*. Three stored axes (see
 * `@harness/contracts`): `outcome`, `escalationQuality`, `reviewAccuracy`. They
 * are set two ways:
 *
 * 1. **Automatically, from PR webhooks.** When a PR opened by a task is merged
 *    or closed, a webhook fires and we set `outcome` without a human lifting a
 *    finger:
 *      - PR **merged**           → `outcome = "success"`
 *      - PR **closed unmerged**  → `outcome = "failure"`
 *      - PR merged **with manual edits/commits on top** → `outcome = "partial"`
 *    The same webhook can corroborate escalation quality: if the agent escalated
 *    to a human and the human went on to merge, the escalation was likely
 *    `"warranted"`; if a human had to step in on a task the agent shipped
 *    unsupervised, that's a `"missed"` escalation.
 *
 * 2. **Manually, via the labeling UI / API**, for the judgment calls a webhook
 *    can't make (was a review finding a real bug or a false positive?).
 *
 * ## How HUMAN CORRECTIONS get promoted to reusable policy rules
 *
 * A correction is the most valuable signal in the system — a human telling us
 * the agent was wrong, with the right answer attached. The loop is:
 *
 *   correction captured  →  pattern detected  →  candidate rule  →  human-approved policy
 *
 *   1. **Capture.** Every human edit/override is recorded as a labeled event:
 *      the situation (intent, repo, what the agent did) plus the human's
 *      correction (the diff they made, the label they set). A single
 *      `false_positive` reviewAccuracy or a `not_warranted` escalation is a
 *      correction.
 *   2. **Cluster.** Periodically, corrections are grouped by shape. When the
 *      *same* correction recurs above a threshold (e.g. "humans keep deleting the
 *      defensive null-check the reviewer demands on internal calls", N≥5), it is
 *      no longer noise — it is a missing rule.
 *   3. **Propose a rule.** The cluster becomes a candidate **policy rule**: a
 *      concrete, checkable statement aimed at the relevant skill or the reviewer
 *      config (e.g. "do not require null-checks on already-validated internal
 *      service calls"). See {@link CorrectionRecord} / {@link CandidateRule}.
 *   4. **Human-approve, then publish.** A human reviews the candidate and, if
 *      good, **PRs it into the skill registry** (`skills/<name>/SKILL.md`) or the
 *      reviewer policy. Now every future task gets it for free. The correction
 *      that cost one human one edit is amortized across all future tasks.
 *
 * That is the closed loop: outcomes are traced, corrections are mined, mined
 * patterns become rules, rules ship as versioned skills, and the next task is
 * smarter. Nothing in this file *applies* a rule — that's the skill registry's
 * job — but everything here produces the inputs that feed it.
 */

import {
  EscalationQualitySchema,
  ReviewAccuracySchema,
  TaskLabelsSchema,
  type EscalationQuality,
  type ReviewAccuracy,
  type ReviewResult,
  type Task,
  type TaskLabels,
  type TaskOutcome,
} from "@harness/contracts";

// ---------------------------------------------------------------------------
// Setting labels (immutable updates — never mutate a Task in place).
// ---------------------------------------------------------------------------

/** A fresh, fully-unlabeled label set (all axes null). */
export function emptyLabels(): TaskLabels {
  return { outcome: null, escalationQuality: null, reviewAccuracy: null };
}

/** Merge a partial label patch onto existing labels, validating the result. */
export function setLabels(
  current: TaskLabels,
  patch: Partial<TaskLabels>,
): TaskLabels {
  return TaskLabelsSchema.parse({ ...current, ...patch });
}

/** Set a single outcome label. */
export function withOutcome(
  current: TaskLabels,
  outcome: TaskOutcome,
): TaskLabels {
  return setLabels(current, { outcome });
}

// ---------------------------------------------------------------------------
// Deriving labels automatically.
// ---------------------------------------------------------------------------

/** The PR lifecycle signals a GitHub webhook gives us. */
export interface PrWebhookSignal {
  /** "merged" | "closed" (unmerged). */
  action: "merged" | "closed";
  /** Did a human push additional commits before merge? ⇒ partial success. */
  humanEditedBeforeMerge?: boolean;
}

/**
 * Derive `outcome` from a PR webhook (loop #1 above). Returns the outcome to
 * store; callers feed it through {@link withOutcome}.
 */
export function deriveOutcomeFromPr(signal: PrWebhookSignal): TaskOutcome {
  if (signal.action === "closed") return "failure";
  // merged
  return signal.humanEditedBeforeMerge ? "partial" : "success";
}

/**
 * Derive `escalationQuality` by comparing what the agent did against what the
 * human had to do.
 *
 *   agentEscalated × humanIntervened →
 *     true  × true   → "warranted"     (escalated, and a human was indeed needed)
 *     true  × false  → "not_warranted" (escalated, but no human was needed)
 *     false × true   → "missed"        (didn't escalate, but a human had to step in)
 *     false × false  → "correct_skip"  (didn't escalate, and none was needed)
 */
export function deriveEscalationQuality(
  agentEscalated: boolean,
  humanIntervened: boolean,
): EscalationQuality {
  if (agentEscalated) {
    return humanIntervened ? "warranted" : "not_warranted";
  }
  return humanIntervened ? "missed" : "correct_skip";
}

/**
 * Reconcile the agent's own review against a human's verdict on that review,
 * yielding `reviewAccuracy`. If the review never produced findings, returns
 * `"n_a"`.
 */
export function deriveReviewAccuracy(
  review: ReviewResult | null,
  humanJudgedFindingsReal: boolean | null,
): ReviewAccuracy {
  const hasFindings =
    review !== null &&
    (review.semanticFindings.length > 0 ||
      review.policyChecks.some((c) => !c.passed));
  if (!hasFindings || humanJudgedFindingsReal === null) return "n_a";
  return humanJudgedFindingsReal ? "accurate" : "false_positive";
}

// ---------------------------------------------------------------------------
// Human corrections → candidate policy rules (loop #3 plumbing).
// ---------------------------------------------------------------------------

/**
 * A single captured human correction. This is the atom that gets clustered into
 * candidate rules. Persist these append-only.
 */
export interface CorrectionRecord {
  taskId: string;
  intent: Task["packet"]["intent"];
  targetRepo: string | null;
  /** What kind of correction this is. */
  kind: "false_positive_finding" | "unwarranted_escalation" | "missed_escalation" | "edit_before_merge";
  /** Free-text description of the agent's action and the human's correction. */
  detail: string;
  /** ISO-8601 timestamp. */
  ts: string;
}

/**
 * Extract any corrections implied by a task's final labels. Used to feed the
 * correction store from the normal labeling path.
 */
export function extractCorrections(task: Task): CorrectionRecord[] {
  const out: CorrectionRecord[] = [];
  const base = {
    taskId: task.id,
    intent: task.packet.intent,
    targetRepo: task.packet.targetRepo,
    ts: new Date().toISOString(),
  };
  const { labels } = task;
  if (labels.reviewAccuracy === "false_positive") {
    out.push({ ...base, kind: "false_positive_finding", detail: "Reviewer raised a finding a human judged not real." });
  }
  if (labels.escalationQuality === "not_warranted") {
    out.push({ ...base, kind: "unwarranted_escalation", detail: "Agent escalated to a human when no human was needed." });
  }
  if (labels.escalationQuality === "missed") {
    out.push({ ...base, kind: "missed_escalation", detail: "Agent shipped unsupervised; a human had to step in." });
  }
  if (labels.outcome === "partial") {
    out.push({ ...base, kind: "edit_before_merge", detail: "Human edited the agent's PR before merging." });
  }
  return out;
}

/** A clustered, human-reviewable proposal to add/adjust a rule. */
export interface CandidateRule {
  /** Stable hash/id of the cluster. */
  id: string;
  /** How many corrections back this cluster. */
  support: number;
  /** Which skill or policy this should land in (e.g. "ts-backend-conventions"). */
  targetSkill: string;
  /** The proposed checkable rule text, ready to PR into a SKILL.md. */
  proposedRule: string;
  /** The correction kind that produced the cluster. */
  fromKind: CorrectionRecord["kind"];
}

/**
 * Cluster corrections into candidate rules. Naive bucketing by (kind, repo);
 * the real implementation can swap in embedding-based clustering. A bucket
 * promotes to a candidate only once it crosses `minSupport` — below that it's
 * still noise, not a rule.
 */
export function clusterCorrections(
  corrections: CorrectionRecord[],
  minSupport = 5,
): CandidateRule[] {
  const buckets = new Map<string, CorrectionRecord[]>();
  for (const c of corrections) {
    const key = `${c.kind}::${c.targetRepo ?? "*"}`;
    const arr = buckets.get(key);
    if (arr) arr.push(c);
    else buckets.set(key, [c]);
  }

  const candidates: CandidateRule[] = [];
  for (const [key, group] of buckets) {
    if (group.length < minSupport) continue;
    const first = group[0];
    if (first === undefined) continue;
    candidates.push({
      id: key,
      support: group.length,
      targetSkill: suggestTargetSkill(first.kind),
      proposedRule: proposeRuleText(first.kind, first.targetRepo),
      fromKind: first.kind,
    });
  }
  return candidates;
}

function suggestTargetSkill(kind: CorrectionRecord["kind"]): string {
  switch (kind) {
    case "false_positive_finding":
      return "reviewer-policy";
    case "unwarranted_escalation":
    case "missed_escalation":
      return "escalation-policy";
    case "edit_before_merge":
      return "ts-backend-conventions";
    default:
      return "ts-backend-conventions";
  }
}

function proposeRuleText(
  kind: CorrectionRecord["kind"],
  repo: string | null,
): string {
  const scope = repo ? ` (observed repeatedly in ${repo})` : "";
  switch (kind) {
    case "false_positive_finding":
      return `Suppress the recurring false-positive review finding${scope}; encode the exception as an explicit policy check.`;
    case "unwarranted_escalation":
      return `Stop escalating this situation to a human${scope}; the agent can proceed autonomously.`;
    case "missed_escalation":
      return `Escalate to a human for this situation${scope}; the agent should not ship it unsupervised.`;
    case "edit_before_merge":
      return `Capture the convention humans keep hand-editing in${scope} as an explicit SKILL.md rule.`;
    default:
      return `Review recurring corrections${scope} and codify the right behavior.`;
  }
}

// Re-validate enum membership at the boundary if a caller hands us raw strings.
export { EscalationQualitySchema, ReviewAccuracySchema };
