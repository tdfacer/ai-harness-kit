/**
 * @harness/engine — the stage-gated pipeline (harness v2).
 *
 * `startRun` / `advanceRun` are the whole API surface the daemon needs; the
 * rest is exported for tests and for building alternative front doors
 * (webhook intake, CLI, a future cloud worker).
 */

export { startRun, advanceRun, markRunFailed } from "./pipeline.js";
export { buildRun, extractAcceptanceCriteria, pushEvent } from "./intake.js";
export { FileRunStore, type RunStore } from "./run-store.js";
export {
  DEFAULT_LIMITS,
  DEFAULT_MODELS,
  type EngineConfig,
  type EngineContext,
  type ModelRoster,
  type RepoTarget,
  type StageLimits,
} from "./types.js";
export { runAgent, type AgentSpec, type AgentResult } from "./agent.js";
export { parseJsonArtifact, extractJsonObject } from "./json.js";
export { exec, execShell, execOrThrow, type ExecResult } from "./exec.js";
export {
  agentBranchName,
  assertNotProtected,
  AGENT_BRANCH_PREFIX,
  type DiffResult,
} from "./git.js";
