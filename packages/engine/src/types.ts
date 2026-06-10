import type { RunStage } from "@harness/contracts";
import type { LinearPort } from "@harness/linear";

import type { RunStore } from "./run-store.js";

/**
 * types.ts — the engine's configuration and context shapes.
 *
 * THE MODEL ROSTER ENCODES THE TIERING STRATEGY: an expensive model where
 * judgment concentrates (planning, review), a cheaper one where the plan has
 * already absorbed the ambiguity (implementation). The reviewer is deliberately
 * a DIFFERENT model than the implementer — one guard among several against
 * self-preferential review.
 */

export interface ModelRoster {
  /** Heavy. Plans absorb ambiguity; this is where judgment is bought. */
  planner: string;
  /** Lighter. Executes an approved plan; the plan did the thinking. */
  implementer: string;
  /** Maps acceptance criteria to evidence. Mid-tier is plenty. */
  verifier: string;
  /** Heavy, and MUST differ from `implementer` (warned at startup). */
  reviewer: string;
  /** Read-only investigation for `analyze` runs. */
  analyst: string;
}

export interface StageLimits {
  maxTurns: number;
  maxBudgetUsd: number;
}

export interface RepoTarget {
  /** Clone URL (ssh or https). */
  url: string;
  baseBranch: string;
  /**
   * Human-authored verify commands (tests, typecheck, build) run by the ENGINE,
   * not the agent — output captured as evidence. In `auto` mode these are the
   * ONLY commands run; plan-proposed commands require a human-approved plan.
   */
  verifyCommands: string[];
  /** Lint command for the review policy gate, or null to skip. */
  lintCommand: string[] | null;
}

export interface EngineConfig {
  models: ModelRoster;
  limits: Record<Exclude<RunStage, "intake" | "ship">, StageLimits>;
  /** How many implement→(verify|review) revise loops a run may consume. */
  maxReviseLoops: number;
  /**
   * Dry-run: every LLM call is replaced with a synthesized artifact and
   * push/PR is skipped, but ALL deterministic machinery is real — git clone,
   * branches, diffs, verify commands, policy checks, evidence files, gates.
   * The demo and tests run the true pipeline with the model stubbed out.
   */
  dryRun: boolean;
}

export interface EngineContext {
  config: EngineConfig;
  repo: RepoTarget;
  linear: LinearPort;
  store: RunStore;
  log: (line: string) => void;
}

export const DEFAULT_MODELS: ModelRoster = {
  planner: "claude-opus-4-8",
  implementer: "claude-sonnet-4-6",
  verifier: "claude-sonnet-4-6",
  reviewer: "claude-opus-4-8",
  analyst: "claude-sonnet-4-6",
};

export const DEFAULT_LIMITS: EngineConfig["limits"] = {
  plan: { maxTurns: 30, maxBudgetUsd: 3 },
  analyze: { maxTurns: 30, maxBudgetUsd: 2 },
  implement: { maxTurns: 80, maxBudgetUsd: 8 },
  verify: { maxTurns: 20, maxBudgetUsd: 2 },
  review: { maxTurns: 4, maxBudgetUsd: 2 },
};
