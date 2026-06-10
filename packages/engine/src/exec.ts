import { spawn } from "node:child_process";

/**
 * exec.ts — one place that shells out. Everything the engine runs on the host
 * (git, gh, verify commands) goes through here so capture, timeouts, and
 * logging are uniform — a command's full transcript is what becomes evidence.
 */

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  /** The command as displayed in logs/evidence. */
  display: string;
  durationMs: number;
}

export interface ExecOptions {
  cwd: string;
  env?: Record<string, string>;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;

/** Run an argv-style command (no shell). Use for git/gh. */
export function exec(argv: readonly string[], opts: ExecOptions): Promise<ExecResult> {
  const [bin, ...args] = argv;
  if (!bin) return Promise.resolve(failure("(empty command)", "empty command"));
  return spawnCapture(bin, args, argv.join(" "), opts);
}

/**
 * Run a shell command string via `bash -c`. Used ONLY for verify commands,
 * which are either repo-config (human-authored) or plan-approved (human-gated).
 */
export function execShell(command: string, opts: ExecOptions): Promise<ExecResult> {
  return spawnCapture("bash", ["-c", command], command, opts);
}

/** Like exec(), but throws on non-zero exit. Use for must-succeed git plumbing. */
export async function execOrThrow(
  argv: readonly string[],
  opts: ExecOptions,
): Promise<ExecResult> {
  const result = await exec(argv, opts);
  if (result.exitCode !== 0) {
    throw new Error(
      `command failed (exit ${result.exitCode}): ${result.display}\n${tail(result.stderr || result.stdout, 30)}`,
    );
  }
  return result;
}

function spawnCapture(
  bin: string,
  args: readonly string[],
  display: string,
  opts: ExecOptions,
): Promise<ExecResult> {
  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawn(bin, args, {
      cwd: opts.cwd,
      env: { ...process.env, ...opts.env },
      shell: false,
    });
    let stdout = "";
    let stderr = "";
    let settled = false;

    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      resolve({
        exitCode: 124,
        stdout,
        stderr: `${stderr}\n[harness] command timed out after ${timeoutMs}ms and was killed`,
        display,
        durationMs: Date.now() - started,
      });
    }, timeoutMs);

    child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(failure(display, String(err), stdout, stderr, Date.now() - started));
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        exitCode: code ?? 0,
        stdout,
        stderr,
        display,
        durationMs: Date.now() - started,
      });
    });
  });
}

function failure(
  display: string,
  message: string,
  stdout = "",
  stderr = "",
  durationMs = 0,
): ExecResult {
  return { exitCode: 1, stdout, stderr: stderr + message, display, durationMs };
}

export function tail(text: string, lines: number): string {
  const all = text.trimEnd().split("\n");
  return all.slice(-lines).join("\n");
}

export function truncate(text: string, maxChars: number): string {
  return text.length > maxChars
    ? `${text.slice(0, maxChars)}\n…[truncated ${text.length - maxChars} chars]`
    : text;
}
