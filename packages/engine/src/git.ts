import { exec, execOrThrow } from "./exec.js";

/**
 * git.ts — git/gh plumbing with the v1 safety invariants kept mechanical:
 *
 *   AGENTS OPEN DRAFT PRs, NEVER MERGE, NEVER PUSH TO PROTECTED BRANCHES.
 *
 * Branch names must carry the `agent/` prefix; pushes to main/master/release/*
 * are refused here regardless of what any model decided; there is deliberately
 * no merge function in this file.
 */

const PROTECTED_BRANCHES: readonly string[] = ["main", "master"];
const PROTECTED_PREFIXES: readonly string[] = ["release/"];
export const AGENT_BRANCH_PREFIX = "agent/";

export function assertNotProtected(branch: string): void {
  const name = branch.replace(/^origin\//, "");
  if (PROTECTED_BRANCHES.includes(name) || PROTECTED_PREFIXES.some((p) => name.startsWith(p))) {
    throw new Error(
      `Refusing to operate on protected branch "${name}". Agents never write to protected branches.`,
    );
  }
}

export function agentBranchName(ticketIdentifier: string, runId: string): string {
  const slug = ticketIdentifier
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "ticket";
  return `${AGENT_BRANCH_PREFIX}${slug}-${runId.slice(0, 8)}`;
}

export async function cloneRepo(url: string, dest: string, parentCwd: string): Promise<void> {
  await execOrThrow(["git", "clone", url, dest], { cwd: parentCwd });
}

export async function createAgentBranch(
  workspace: string,
  baseBranch: string,
  branch: string,
): Promise<void> {
  assertNotProtected(branch);
  if (!branch.startsWith(AGENT_BRANCH_PREFIX)) {
    throw new Error(`Branch "${branch}" is missing the required "${AGENT_BRANCH_PREFIX}" prefix.`);
  }
  await execOrThrow(["git", "fetch", "origin", baseBranch], { cwd: workspace });
  await execOrThrow(["git", "checkout", "-B", branch, `origin/${baseBranch}`], {
    cwd: workspace,
  });
}

/** Stage everything + commit; tolerates "nothing to commit". */
export async function commitAll(workspace: string, message: string): Promise<void> {
  await execOrThrow(["git", "add", "-A"], { cwd: workspace });
  const result = await exec(["git", "commit", "-m", message], { cwd: workspace });
  if (result.exitCode !== 0 && !/nothing to commit/i.test(result.stdout + result.stderr)) {
    throw new Error(`git commit failed: ${result.stderr || result.stdout}`);
  }
}

export interface DiffResult {
  patch: string;
  stat: string;
  isEmpty: boolean;
}

/** Diff of everything the run produced, relative to the base it branched from. */
export async function diffAgainstBase(workspace: string, baseBranch: string): Promise<DiffResult> {
  const range = `origin/${baseBranch}...HEAD`;
  const patch = await execOrThrow(["git", "diff", range], { cwd: workspace });
  const stat = await execOrThrow(["git", "diff", "--stat", range], { cwd: workspace });
  return {
    patch: patch.stdout,
    stat: stat.stdout.trimEnd(),
    isEmpty: patch.stdout.trim().length === 0,
  };
}

export async function pushBranch(workspace: string, branch: string): Promise<void> {
  assertNotProtected(branch);
  if (!branch.startsWith(AGENT_BRANCH_PREFIX)) {
    throw new Error(`Refusing to push "${branch}": only ${AGENT_BRANCH_PREFIX}* branches may be pushed.`);
  }
  await execOrThrow(["git", "push", "--set-upstream", "origin", branch], { cwd: workspace });
}

export interface DraftPrInput {
  headBranch: string;
  baseBranch: string;
  title: string;
  body: string;
}

/** Open a DRAFT PR via `gh`. `--draft` is non-negotiable; there is no merge path. */
export async function openDraftPr(workspace: string, input: DraftPrInput): Promise<string> {
  assertNotProtected(input.headBranch);
  if (input.baseBranch === input.headBranch) {
    throw new Error("Draft PR base and head are identical.");
  }
  const result = await execOrThrow(
    [
      "gh", "pr", "create", "--draft",
      "--head", input.headBranch,
      "--base", input.baseBranch,
      "--title", input.title,
      "--body", input.body,
    ],
    { cwd: workspace },
  );
  const url = result.stdout.trim().split(/\s+/).find((t) => t.startsWith("http"));
  return url ?? result.stdout.trim();
}
