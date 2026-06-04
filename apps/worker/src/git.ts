/**
 * git — branch / commit / draft-PR helpers for the worker.
 *
 *   AGENTS OPEN PRs, NEVER MERGE, NEVER PUSH TO PROTECTED BRANCHES.
 *
 * Every mutation the agent makes lands on an `agent/<ticket>-...` branch and
 * leaves the codebase via a DRAFT pull request a human reviews and merges. This
 * module enforces that mechanically:
 *   - branch names MUST carry the `agent/<ticket>-` prefix (createAgentBranch).
 *   - pushes to protected branches (main, master, release/*) are REFUSED
 *     (assertNotProtected, called from push()).
 *   - PRs are opened as DRAFTS only (openDraftPr) and there is deliberately no
 *     merge() function in this file. The agent has no path to merge code.
 *
 * The actual git/gh invocations are stubbed behind a `GitRunner` interface so
 * this is testable and so the real shell-out (execa / child_process) lives in
 * one place. See `run-task.ts` for wiring.
 */

/** Branches an agent may never push to. `release/*` matched by prefix. */
const PROTECTED_BRANCHES: readonly string[] = ["main", "master"];
const PROTECTED_PREFIXES: readonly string[] = ["release/"];

export const AGENT_BRANCH_PREFIX = "agent/";

/**
 * Abstraction over running a command (git, gh). The real implementation shells
 * out via execa/child_process inside the workspace; tests pass a fake.
 */
export interface GitRunner {
  /**
   * Run a command. Throws on non-zero exit.
   * @param opts.cwd directory to run in. REQUIRED for any command that operates
   *   on an existing repo (fetch/checkout/add/commit/push/gh) — without it the
   *   command runs in the worker's own dir, not the clone. `git clone` is the
   *   exception: it runs in the parent and creates the workspace.
   * @returns trimmed stdout
   */
  run(cmd: string, args: string[], opts?: { cwd?: string }): Promise<string>;
}

export interface GitContext {
  runner: GitRunner;
  /** Absolute path to the cloned repo / workspace. */
  workspace: string;
  /** Ticket / packet id used to build the branch name and PR title. */
  ticket: string;
}

/** Throw if `branch` is a protected branch the agent must never write to. */
export function assertNotProtected(branch: string): void {
  const name = branch.replace(/^origin\//, "");
  if (PROTECTED_BRANCHES.includes(name)) {
    throw new Error(
      `Refusing to operate on protected branch "${name}". Agents never push to protected branches.`,
    );
  }
  if (PROTECTED_PREFIXES.some((p) => name.startsWith(p))) {
    throw new Error(
      `Refusing to operate on protected branch "${name}" (matches protected prefix). Agents never push to release branches.`,
    );
  }
}

/**
 * Build an enforced branch name: `agent/<ticket>-<slug>`. Always carries the
 * `agent/` prefix so it can never collide with or be mistaken for a protected
 * branch, and so humans can spot agent branches at a glance.
 */
export function agentBranchName(ticket: string, slug = "work"): string {
  const safeTicket = slugify(ticket);
  const safeSlug = slugify(slug);
  return `${AGENT_BRANCH_PREFIX}${safeTicket}-${safeSlug}`;
}

/** Create and check out a fresh `agent/<ticket>-` branch off the base branch. */
export async function createAgentBranch(
  ctx: GitContext,
  baseBranch: string,
  slug = "work",
): Promise<string> {
  // We may branch *off* a protected base (that's reading), but the new branch
  // must itself be an agent branch — never a protected one.
  const branch = agentBranchName(ctx.ticket, slug);
  assertNotProtected(branch);
  if (!branch.startsWith(AGENT_BRANCH_PREFIX)) {
    throw new Error(`Branch "${branch}" is missing required "${AGENT_BRANCH_PREFIX}" prefix.`);
  }
  await ctx.runner.run("git", ["fetch", "origin", baseBranch], { cwd: ctx.workspace });
  await ctx.runner.run("git", ["checkout", "-B", branch, `origin/${baseBranch}`], {
    cwd: ctx.workspace,
  });
  return branch;
}

/** Stage everything and commit. No-op safe to call repeatedly for incremental commits. */
export async function commitAll(ctx: GitContext, message: string): Promise<void> {
  await ctx.runner.run("git", ["add", "-A"], { cwd: ctx.workspace });
  // `git commit` exits non-zero when there is nothing staged; tolerate that.
  try {
    await ctx.runner.run("git", ["commit", "-m", message], { cwd: ctx.workspace });
  } catch (err) {
    if (!/nothing to commit/i.test(String(err))) throw err;
  }
}

/**
 * Push a branch to origin. REFUSES protected branches — this is the hard gate
 * that makes "the agent cannot clobber main" a mechanical guarantee.
 */
export async function push(ctx: GitContext, branch: string): Promise<void> {
  assertNotProtected(branch);
  if (!branch.startsWith(AGENT_BRANCH_PREFIX)) {
    throw new Error(
      `Refusing to push "${branch}": only "${AGENT_BRANCH_PREFIX}*" branches may be pushed by an agent.`,
    );
  }
  await ctx.runner.run("git", ["push", "--set-upstream", "origin", branch], {
    cwd: ctx.workspace,
  });
}

export interface OpenDraftPrInput {
  /** The agent branch to open the PR from. Must be an agent branch. */
  headBranch: string;
  /** The base branch to merge INTO (human merges, not the agent). */
  baseBranch: string;
  title: string;
  body: string;
}

export interface DraftPr {
  url: string;
  number: number;
  isDraft: true;
}

/**
 * Open a DRAFT pull request via the GitHub MCP server (preferred) or the `gh`
 * CLI as a fallback. Always `--draft`. There is intentionally NO merge path:
 * agents open PRs, never merge.
 *
 * The real call is stubbed — wire it to `gh pr create --draft ...` or the
 * GitHub MCP `create_pull_request` tool with `draft: true`. We keep a clear
 * interface so callers can't accidentally open a non-draft PR.
 *
 * TODO(account): `gh` auth — provide a GITHUB_TOKEN with `repo` scope (or the
 * GitHub App installation token). The token must NOT have permission to merge
 * or to push to protected branches; least-privilege belongs here too.
 */
export async function openDraftPr(
  ctx: GitContext,
  input: OpenDraftPrInput,
): Promise<DraftPr> {
  assertNotProtected(input.headBranch);
  if (!input.headBranch.startsWith(AGENT_BRANCH_PREFIX)) {
    throw new Error(
      `Refusing to open a PR from "${input.headBranch}": head must be an "${AGENT_BRANCH_PREFIX}*" branch.`,
    );
  }
  // The base is where a HUMAN will merge to; we never write to it ourselves,
  // but we still guard against a misconfigured base that points at the head.
  if (input.baseBranch === input.headBranch) {
    throw new Error("Draft PR base and head are identical.");
  }

  // --- STUB: replace with GitHub MCP `create_pull_request` (draft:true) or: ---
  //   gh pr create --draft \
  //     --head "<headBranch>" --base "<baseBranch>" \
  //     --title "<title>" --body "<body>"
  // The `--draft` flag is non-negotiable. Parse the returned URL/number.
  const stdout = await ctx.runner.run(
    "gh",
    [
      "pr",
      "create",
      "--draft",
      "--head",
      input.headBranch,
      "--base",
      input.baseBranch,
      "--title",
      input.title,
      "--body",
      input.body,
    ],
    { cwd: ctx.workspace },
  );

  // `gh pr create` prints the PR URL on success.
  const url = stdout.trim().split(/\s+/).find((t) => t.startsWith("http")) ?? stdout.trim();
  const number = parsePrNumber(url);
  return { url, number, isDraft: true };
}

function parsePrNumber(url: string): number {
  const m = url.match(/\/pull\/(\d+)/);
  return m && m[1] ? Number(m[1]) : 0;
}

function slugify(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60) || "task";
}
