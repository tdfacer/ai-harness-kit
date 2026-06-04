/**
 * @harness/review — the independent review pass (Playbook Stage 6).
 *
 * Two layers behind one entry point:
 *   1. A deterministic policy gate (`runPolicyChecks`) — seconds, no LLM.
 *   2. A semantic LLM pass (`runSemanticReview`) — correctness vs. acceptance
 *      criteria, by a model that did NOT author the change.
 *
 * `review()` combines them into a `ReviewResult`; `autoReviseLoop()` feeds
 * `revise_and_retry` verdicts back to the executor before escalating to a human.
 *
 * All shared shapes (ReviewResult, PolicyCheck, SemanticFinding, Task, ...) come
 * from `@harness/contracts` — this package never redefines them.
 */

// Diff parsing helpers.
export {
  parseDiff,
  isTestPath,
  isSourcePath,
  type DiffFile,
  type ParsedDiff,
} from "./diff.js";

// Layer 1: deterministic policy gate.
export {
  runPolicyChecks,
  filesChangedSanity,
  testsPresent,
  noSecretsInDiff,
  lintClean,
  prDescriptionExists,
  type ReviewMeta,
  type CommandRunner,
} from "./policy-checks.js";

// Layer 2: semantic LLM review.
export {
  runSemanticReview,
  buildSystemPrompt,
  buildUserPrompt,
  parseFindings,
  type SemanticReviewOptions,
} from "./semantic-review.js";

// Combined review + verdict.
export {
  review,
  computeVerdict,
  type ReviewOptions,
} from "./review.js";

// Auto-revision loop + human escalation.
export {
  autoReviseLoop,
  formatEscalationSummary,
  formatRevisionInstructions,
  stubWorkerReviser,
  type WorkerReviser,
  type RevisionStatus,
  type RevisionOutcome,
  type AutoReviseOptions,
} from "./auto-revise.js";
