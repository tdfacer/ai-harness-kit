/**
 * Layer 1 of the independent review: the deterministic *policy gate*.
 *
 * These checks run in seconds against the diff (no LLM, no network beyond an
 * optional lint shell-out). They are cheap, boring, and high-signal — most of
 * the obviously-wrong PRs (committed secrets, no tests, absurd blast radius)
 * die here before we spend a token on semantic review. See README.md.
 *
 * Every check returns a `PolicyCheck` from `@harness/contracts`; the public
 * entry point is `runPolicyChecks(diff, meta)`.
 */

import type { PolicyCheck } from "@harness/contracts";
import { parseDiff, isSourcePath, isTestPath, type ParsedDiff } from "./diff.js";

/**
 * Metadata the policy gate needs that is not derivable from the diff text
 * alone (PR description, repo root, and the repo's lint command).
 */
export interface ReviewMeta {
  /** The PR / change description body, if any. */
  prDescription?: string | null;
  /**
   * Absolute path to the checked-out repo root. Required to run lint.
   * When absent, `lintClean` reports as skipped (passing).
   */
  repoRoot?: string | null;
  /**
   * The repo's lint command, e.g. `["npm", "run", "lint"]`. When absent,
   * `lintClean` reports as skipped (passing).
   *
   * TODO(repo-lint): wire this from the WorkPacket.constraints or repo config
   * so each repo's real linter runs. Until then callers may pass it explicitly.
   */
  lintCommand?: readonly string[] | null;
  /** Upper bound on changed files before we flag it as absurd. Default 60. */
  maxChangedFiles?: number;
}

/**
 * Pluggable command runner so `lintClean` is testable and the heavy `child_process`
 * import stays out of the hot path. The default implementation shells out.
 */
export interface CommandRunner {
  (
    command: readonly string[],
    cwd: string,
  ): Promise<{ exitCode: number; stdout: string; stderr: string }>;
}

// ---------------------------------------------------------------------------
// Individual checks
// ---------------------------------------------------------------------------

const DEFAULT_MAX_CHANGED_FILES = 60;

/** Flag changes that touch an absurd number of files (likely a runaway agent). */
export function filesChangedSanity(parsed: ParsedDiff, meta: ReviewMeta): PolicyCheck {
  const max = meta.maxChangedFiles ?? DEFAULT_MAX_CHANGED_FILES;
  const count = parsed.files.length;
  const passed = count > 0 && count <= max;
  let detail: string;
  if (count === 0) {
    detail = "Diff is empty — nothing to review.";
  } else if (!passed) {
    detail = `${count} files changed exceeds the sanity threshold of ${max}. Blast radius is too large for an unattended change.`;
  } else {
    detail = `${count} file(s) changed (threshold ${max}).`;
  }
  return { name: "files-changed-sanity", passed, detail };
}

/**
 * Every changed source file should have a corresponding test change. We don't
 * try to match file-to-test pairs precisely — we just assert that *if* source
 * changed, *some* test also changed.
 */
export function testsPresent(parsed: ParsedDiff): PolicyCheck {
  const changedSource = parsed.files.filter(
    (f) => isSourcePath(f.path) && !f.isDeleted,
  );
  const changedTests = parsed.files.filter((f) => isTestPath(f.path));

  if (changedSource.length === 0) {
    return {
      name: "tests-present",
      passed: true,
      detail: "No source files changed; no tests required.",
    };
  }
  const passed = changedTests.length > 0;
  const detail = passed
    ? `${changedSource.length} source file(s) changed, ${changedTests.length} test file(s) changed.`
    : `${changedSource.length} source file(s) changed but no test files were added or modified: ${changedSource
        .map((f) => f.path)
        .slice(0, 10)
        .join(", ")}`;
  return { name: "tests-present", passed, detail };
}

/**
 * Regex scan of *added* lines for committed secrets. We only scan additions —
 * removing a secret is fine (good, even). Patterns cover the high-frequency
 * leak shapes; this is a gate, not a vault scanner.
 */
const SECRET_PATTERNS: { label: string; re: RegExp }[] = [
  { label: "private key block", re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/ },
  { label: "AWS access key id", re: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: "AWS secret access key assignment", re: /aws_secret_access_key\s*[=:]\s*['"]?[A-Za-z0-9/+]{40}['"]?/i },
  { label: "GitHub token", re: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/ },
  { label: "Slack token", re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { label: "Google API key", re: /\bAIza[0-9A-Za-z_\-]{35}\b/ },
  { label: "Stripe secret key", re: /\bsk_(?:live|test)_[0-9A-Za-z]{16,}\b/ },
  { label: "OpenAI/Anthropic-style key", re: /\bsk-(?:ant-)?[A-Za-z0-9_\-]{20,}\b/ },
  { label: "generic bearer token", re: /\bbearer\s+[A-Za-z0-9._\-]{20,}\b/i },
  {
    label: "generic secret assignment",
    re: /(?:api[_-]?key|secret|password|passwd|token|client[_-]?secret)\s*[=:]\s*['"][^'"\s]{12,}['"]/i,
  },
];

export function noSecretsInDiff(parsed: ParsedDiff): PolicyCheck {
  const hits: string[] = [];
  for (const file of parsed.files) {
    for (const line of file.addedLines) {
      for (const { label, re } of SECRET_PATTERNS) {
        if (re.test(line)) {
          hits.push(`${file.path}: possible ${label}`);
          break; // one hit per added line is enough
        }
      }
    }
  }
  const passed = hits.length === 0;
  const detail = passed
    ? "No secret-like strings detected in added lines."
    : `Potential secrets detected in the diff:\n - ${hits.slice(0, 20).join("\n - ")}`;
  return { name: "no-secrets-in-diff", passed, detail };
}

/**
 * Default lint runner: shells out to the repo's lint command via child_process.
 * Imported lazily so consumers that inject their own runner don't pay for it.
 */
const defaultCommandRunner: CommandRunner = async (command, cwd) => {
  const { spawn } = await import("node:child_process");
  const [bin, ...args] = command;
  if (!bin) {
    return { exitCode: 0, stdout: "", stderr: "empty lint command" };
  }
  return await new Promise((resolve) => {
    const child = spawn(bin, args, { cwd, shell: false });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    child.on("error", (err) =>
      resolve({ exitCode: 1, stdout, stderr: stderr + String(err) }),
    );
    child.on("close", (code) =>
      resolve({ exitCode: code ?? 0, stdout, stderr }),
    );
  });
};

/**
 * Run the repo's linter and treat a non-zero exit as a failed check.
 * Skipped (passing) when no `lintCommand` / `repoRoot` is configured — the gate
 * stays green rather than blocking on missing config.
 */
export async function lintClean(
  meta: ReviewMeta,
  runCommand: CommandRunner = defaultCommandRunner,
): Promise<PolicyCheck> {
  const command = meta.lintCommand;
  const cwd = meta.repoRoot;
  if (!command || command.length === 0 || !cwd) {
    return {
      name: "lint-clean",
      passed: true,
      detail:
        "Lint check skipped: no lint command / repo root configured (see ReviewMeta.lintCommand TODO).",
    };
  }
  try {
    const { exitCode, stdout, stderr } = await runCommand(command, cwd);
    const passed = exitCode === 0;
    const tail = (stderr || stdout || "").trim().split("\n").slice(-15).join("\n");
    const detail = passed
      ? `Lint passed (\`${command.join(" ")}\`).`
      : `Lint failed (exit ${exitCode}) running \`${command.join(" ")}\`:\n${tail}`;
    return { name: "lint-clean", passed, detail };
  } catch (err) {
    return {
      name: "lint-clean",
      passed: false,
      detail: `Lint command errored: ${String(err)}`,
    };
  }
}

/** A change of any real size should carry a PR description. */
export function prDescriptionExists(parsed: ParsedDiff, meta: ReviewMeta): PolicyCheck {
  const body = (meta.prDescription ?? "").trim();
  // Trivial diffs (single file, <= 5 added lines) don't strictly need prose.
  const trivial =
    parsed.files.length <= 1 &&
    parsed.files.reduce((n, f) => n + f.addedLines.length, 0) <= 5;
  const passed = body.length >= 20 || trivial;
  let detail: string;
  if (passed && trivial && body.length < 20) {
    detail = "Trivial change; PR description not required.";
  } else if (passed) {
    detail = `PR description present (${body.length} chars).`;
  } else {
    detail =
      body.length === 0
        ? "No PR description provided for a non-trivial change."
        : `PR description too short (${body.length} chars; need >= 20).`;
  }
  return { name: "pr-description-exists", passed, detail };
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

/**
 * Run every deterministic policy check against the diff and return the results.
 *
 * `lintClean` is async (it may shell out), so this function is async even though
 * most checks are synchronous. Order is stable so callers/UIs can rely on it.
 */
export async function runPolicyChecks(
  diff: string,
  meta: ReviewMeta = {},
  runCommand: CommandRunner = defaultCommandRunner,
): Promise<PolicyCheck[]> {
  const parsed = parseDiff(diff);
  const lint = await lintClean(meta, runCommand);
  return [
    filesChangedSanity(parsed, meta),
    testsPresent(parsed),
    noSecretsInDiff(parsed),
    lint,
    prDescriptionExists(parsed, meta),
  ];
}
