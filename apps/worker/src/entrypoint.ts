#!/usr/bin/env -S npx tsx
/**
 * entrypoint — the container entrypoint for one worker run.
 *
 * Reads its whole world from the environment, runs exactly one task, and exits.
 * This is the binary the Dockerfile invokes. It is deliberately tiny: it wires
 * env → deps and delegates everything to run-task.ts.
 *
 * Env contract:
 *   TASK_ID            (required) the task to run. Also the CloudWatch log
 *                      STREAM NAME — every log line below lands in the stream
 *                      named exactly TASK_ID, so a task's whole life is one
 *                      greppable stream.
 *   ORCHESTRATOR_URL   (required) base url, e.g. https://trevor-agents-dev.trevorfacer.com
 *   ORCHESTRATOR_API_KEY (required) X-API-Key for orchestrator callbacks.
 *   WORKSPACE_ROOT     (optional) writable root; defaults to /workspace. On a
 *                      read-only-root container this is the ONLY writable path.
 *   HARNESS_DRY_RUN    (optional) "1"/"true" → skip the real agent + use a mock
 *                      GitRunner so the whole pipeline runs offline with no
 *                      ANTHROPIC_API_KEY, no real repo, and no gh auth. For
 *                      local demos and CI smoke tests. See docs/LOCAL_DEV.md.
 *
 * TODO(account): ANTHROPIC_API_KEY must be present in the environment for the
 * Claude Agent SDK (real runs only — not needed for HARNESS_DRY_RUN). Inject it
 * from the secret store at task launch — never bake it into the image.
 */

import { spawn } from "node:child_process";
import { runTask, type RunTaskDeps } from "./run-task.js";
import type { GitRunner } from "./git.js";

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) {
    throw new Error(`missing required env var ${name}`);
  }
  return v;
}

/**
 * Structured log line. CloudWatch stream name = TASK_ID, so we don't repeat the
 * id on every line; we just emit JSON to stdout and let the log driver ship it.
 */
function makeLogger(taskId: string): (line: string) => void {
  return (line: string) => {
    process.stdout.write(
      JSON.stringify({ ts: new Date().toISOString(), taskId, msg: line }) + "\n",
    );
  };
}

/**
 * Real GitRunner: shells out to git/gh inside the workspace. Streams nothing
 * back except trimmed stdout; throws with stderr on non-zero exit.
 *
 * (We avoid an execa dependency and use node:child_process directly so the
 * image stays lean. Swap for execa if you want its ergonomics.)
 */
function makeGitRunner(log: (line: string) => void): GitRunner {
  return {
    run(cmd: string, args: string[], opts?: { cwd?: string }): Promise<string> {
      return new Promise((resolve, reject) => {
        log(`$ ${cmd} ${args.join(" ")}${opts?.cwd ? ` (cwd=${opts.cwd})` : ""}`);
        const child = spawn(cmd, args, {
          stdio: ["ignore", "pipe", "pipe"],
          ...(opts?.cwd ? { cwd: opts.cwd } : {}),
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
        child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
        child.on("error", reject);
        child.on("close", (code) => {
          if (code === 0) resolve(stdout.trim());
          else reject(new Error(`${cmd} exited ${code}: ${stderr.trim() || stdout.trim()}`));
        });
      });
    },
  };
}

/**
 * Mock GitRunner for HARNESS_DRY_RUN. Logs every command and no-ops it: git
 * clone/fetch/checkout/add/commit/push all "succeed" returning empty output, and
 * `gh pr create` returns a fake draft-PR URL. No real repo, network, or gh auth
 * required. The branch-prefix / protected-branch / draft-only guards in git.ts
 * are pure logic and still run against these calls, so the dry-run exercises the
 * safety model too.
 */
function makeMockGitRunner(log: (line: string) => void): GitRunner {
  return {
    run(cmd: string, args: string[], opts?: { cwd?: string }): Promise<string> {
      log(`[dry-run] $ ${cmd} ${args.join(" ")}${opts?.cwd ? ` (cwd=${opts.cwd})` : ""}`);
      if (cmd === "gh" && args[0] === "pr" && args[1] === "create") {
        return Promise.resolve("https://github.com/dry-run/example/pull/1");
      }
      return Promise.resolve("");
    },
  };
}

async function main(): Promise<void> {
  const taskId = requireEnv("TASK_ID");
  const baseUrl = requireEnv("ORCHESTRATOR_URL");
  const apiKey = requireEnv("ORCHESTRATOR_API_KEY");
  const workspaceRoot = process.env["WORKSPACE_ROOT"] ?? "/workspace";
  const dryRun =
    process.env["HARNESS_DRY_RUN"] === "1" || process.env["HARNESS_DRY_RUN"] === "true";

  const log = makeLogger(taskId);
  log(
    `worker starting for task ${taskId} (orchestrator=${baseUrl})${dryRun ? " [DRY RUN — no real agent, mock git]" : ""}`,
  );

  // Cancellation: the orchestrator can SIGTERM the container; turn that into an
  // AbortSignal the SDK and supervisor hook respect.
  const ac = new AbortController();
  const onSignal = (sig: NodeJS.Signals) => {
    log(`received ${sig}; aborting run`);
    ac.abort(new Error(`aborted by ${sig}`));
  };
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);

  const deps: RunTaskDeps = {
    supervisor: { baseUrl, taskId, apiKey },
    workspaceRoot,
    runner: dryRun ? makeMockGitRunner(log) : makeGitRunner(log),
    signal: ac.signal,
    log,
    dryRun,
  };

  try {
    const result = await runTask(deps);
    log(
      `worker finished: status=${result.status} cost=$${result.costUsd.toFixed(4)} pr=${result.prUrl ?? "none"} resultChars=${result.result?.length ?? 0}`,
    );
    if (result.result) {
      log(`agent result (preview):\n${result.result.slice(0, 800)}${result.result.length > 800 ? "…" : ""}`);
    }
    // A `failed` terminal status is a legitimate task outcome, not a crash —
    // exit 0 so the container/log driver records a clean shutdown; the
    // orchestrator already knows the status from the callbacks.
    process.exit(0);
  } catch (err) {
    log(`worker crashed: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
    process.exit(1);
  }
}

void main();
