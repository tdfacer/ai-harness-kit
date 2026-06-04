import { z } from "zod";

/**
 * VerificationSurface — which kind of artifact was verified (Playbook Stage 5).
 * Backend tasks verify on a TS service; iOS tasks verify on a simulator; web on
 * a browser. Each surface produces the same normalized Verdict shape.
 */
export const VERIFICATION_SURFACES = ["backend", "ios", "web"] as const;
export const VerificationSurfaceSchema = z.enum(VERIFICATION_SURFACES);
export type VerificationSurface = z.infer<typeof VerificationSurfaceSchema>;

/**
 * VerdictStatus — the outcome of independent end-to-end verification.
 *
 *   pass      → the built artifact satisfies the acceptance criteria.
 *   fail      → a genuine failure; blocks PR creation, needs a human or revision.
 *   retryable → a transient/environmental failure; auto-retry before a human sees it.
 */
export const VERDICT_STATUSES = ["pass", "fail", "retryable"] as const;
export const VerdictStatusSchema = z.enum(VERDICT_STATUSES);
export type VerdictStatus = z.infer<typeof VerdictStatusSchema>;

/**
 * CheckedCriterion — one acceptance criterion, evaluated against the built
 * artifact. The `criterion` text mirrors an entry in WorkPacket.acceptanceCriteria,
 * closing the loop from intake (Stage 1) to verification (Stage 5).
 */
export const CheckedCriterionSchema = z.object({
  /** The acceptance-criterion text being checked (mirrors the work packet). */
  criterion: z.string(),
  /** Whether the built artifact satisfied this criterion. */
  passed: z.boolean(),
  /** Evidence / explanation for the pass-or-fail decision. */
  detail: z.string(),
});

export type CheckedCriterion = z.infer<typeof CheckedCriterionSchema>;

/**
 * Verdict — the verification endcap contract (Playbook Stage 5 ★).
 *
 * Produced by an *independent* agent that builds the artifact from the branch
 * and tests the *original* acceptance criteria end-to-end. This is the hardest
 * *output* problem: without it, a human must run the app on every PR and the
 * whole system's velocity is capped. A `fail` status blocks PR creation;
 * `retryable` triggers auto-retry before any human is involved.
 */
export const VerdictSchema = z.object({
  /** Which surface this verdict came from. */
  surface: VerificationSurfaceSchema,
  /** Overall verification result. */
  status: VerdictStatusSchema,
  /** Machine/agent-classified failure category, or null when status is pass. */
  failureType: z.string().nullable(),
  /** Links to artifacts: screenshots, logs, test reports. */
  artifactLinks: z.array(z.string()),
  /** Human-readable one-paragraph summary of the verification run. */
  summary: z.string(),
  /** Per-criterion breakdown, one entry per acceptance criterion checked. */
  checkedCriteria: z.array(CheckedCriterionSchema),
});

export type Verdict = z.infer<typeof VerdictSchema>;
