/**
 * Internal option/result helper types for the verify endcap.
 *
 * The public, cross-component contract is the `Verdict` from `@harness/contracts`.
 * These types only shape the *inputs* to the verifiers and a couple of internal
 * conveniences; they are intentionally NOT part of the shared contract surface.
 */

import type { Task, Verdict, WorkPacket } from "@harness/contracts";

/**
 * Options common to every verifier.
 *
 * `artifactDir` is where screenshots / logs / reports are written; the resulting
 * paths (or upload URLs) end up in `Verdict.artifactLinks`.
 */
export interface VerifyOptions {
  /** Absolute path to the checked-out branch working tree (the built artifact source). */
  readonly workdir: string;
  /** Directory to write artifacts (screenshots, logs, reports) into. */
  readonly artifactDir: string;
  /** Per-criterion wall-clock budget in milliseconds before a criterion is abandoned. */
  readonly perCriterionTimeoutMs?: number;
  /**
   * Optional hook to turn a local artifact path into a durable link (e.g. upload
   * to S3 and return the URL). Defaults to identity (returns the local path).
   */
  readonly publishArtifact?: (localPath: string) => Promise<string> | string;
}

/**
 * Options for the dispatcher itself — how aggressively to auto-retry on a
 * `retryable` verdict before handing back to a human.
 */
export interface VerifyDispatchOptions extends VerifyOptions {
  /** Max number of auto-retries when a verdict comes back `retryable`. Default 2. */
  readonly maxRetries?: number;
  /** Force a specific surface instead of inferring from the packet/task. */
  readonly surfaceOverride?: Verdict["surface"];
}

/** A single acceptance criterion paired with the packet it came from (for context). */
export interface CriterionContext {
  readonly packet: WorkPacket;
  readonly criterion: string;
  readonly index: number;
}

/** Convenience: pull acceptance criteria out of a Task's packet. */
export function criteriaOf(task: Task): string[] {
  return task.packet.acceptanceCriteria;
}
