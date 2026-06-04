import { z } from "zod";

/**
 * PolicyCheck — one deterministic gate in the fast review layer (Playbook
 * Stage 6, layer 1). Runs in seconds: file-count sanity, tests-present,
 * no-secrets-in-diff, lint-clean, PR-description-exists.
 */
export const PolicyCheckSchema = z.object({
  /** Stable check name, e.g. "no-secrets", "tests-present", "lint-clean". */
  name: z.string().min(1),
  /** Whether the check passed. */
  passed: z.boolean(),
  /** Explanation or offending location when failed. */
  detail: z.string(),
});

export type PolicyCheck = z.infer<typeof PolicyCheckSchema>;

/**
 * FindingSeverity — severity of a semantic review finding.
 *   info  → noted, non-blocking.
 *   warn  → should fix; may still ship.
 *   block → must fix; cannot ship.
 */
export const FINDING_SEVERITIES = ["info", "warn", "block"] as const;
export const FindingSeveritySchema = z.enum(FINDING_SEVERITIES);
export type FindingSeverity = z.infer<typeof FindingSeveritySchema>;

/**
 * SemanticFinding — one correctness/approach observation from the semantic
 * review pass, with a specific `file:line` reference (Playbook Stage 6, layer 2).
 */
export const SemanticFindingSchema = z.object({
  /** Path to the file the finding refers to. */
  file: z.string(),
  /** 1-based line number, or null for file-level / general findings. */
  line: z.number().int().nullable(),
  /** Severity of the finding. */
  severity: FindingSeveritySchema,
  /** The finding itself — what is wrong and (ideally) how to fix it. */
  note: z.string(),
});

export type SemanticFinding = z.infer<typeof SemanticFindingSchema>;

/**
 * ReviewVerdict — the disposition of the review stage.
 *   approve          → proceed to ship.
 *   revise_and_retry → executor applies feedback and resubmits (auto-revision).
 *   block            → stop; escalate to a human.
 */
export const REVIEW_VERDICTS = [
  "approve",
  "revise_and_retry",
  "block",
] as const;
export const ReviewVerdictSchema = z.enum(REVIEW_VERDICTS);
export type ReviewVerdict = z.infer<typeof ReviewVerdictSchema>;

/**
 * ReviewResult — the independent review contract (Playbook Stage 6).
 *
 * Produced by a *separate* LLM pass — the executor never reviews its own
 * homework (Playbook §3, principle 8). Combines deterministic `policyChecks`
 * with `semanticFindings`, yielding a single `verdict`. A `revise_and_retry`
 * verdict feeds the feedback back to the executor so most issues die before a
 * human ever sees them.
 */
export const ReviewResultSchema = z.object({
  /** Deterministic, fast policy gate results. */
  policyChecks: z.array(PolicyCheckSchema),
  /** Semantic correctness/approach findings with file:line references. */
  semanticFindings: z.array(SemanticFindingSchema),
  /** Overall disposition of the review. */
  verdict: ReviewVerdictSchema,
  /** Human-readable summary suitable for one-tap approve/reject/revise. */
  summary: z.string(),
});

export type ReviewResult = z.infer<typeof ReviewResultSchema>;
