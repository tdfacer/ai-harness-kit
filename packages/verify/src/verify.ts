/**
 * verify.ts — the verification dispatcher (Playbook Stage 5 ★, public entry).
 *
 * This is "the real endcap": it independently tests the ORIGINAL acceptance
 * criteria end-to-end so a human doesn't have to run the app. It selects the
 * correct verifier based on the task's surface, runs it, and enforces the two
 * rules that make the harness safe to run unattended:
 *
 *   • A FAILED verdict (`status: "fail"`) MUST block PR creation.
 *   • A `retryable` verdict triggers bounded auto-retry before any human is
 *     involved; if retries are exhausted it degrades to a `fail` so it can't
 *     silently pass.
 *
 * Every verifier returns the SAME normalized `Verdict` shape from
 * `@harness/contracts` — backend, ios, (web TODO) — so downstream code (the
 * control plane, the reviewer, the mobile app) treats them uniformly.
 */

import type { Task, Verdict, VerificationSurface, WorkPacket } from "@harness/contracts";
import { VerdictSchema } from "@harness/contracts";
import { verifyBackend } from "./backend-verify.js";
import { verifyIos, type IosVerifyOptions } from "./ios-verify.js";
import type { VerifyDispatchOptions } from "./types.js";

export type { VerifyOptions, VerifyDispatchOptions } from "./types.js";
export { verifyBackend } from "./backend-verify.js";
export { verifyIos, type IosVerifyOptions } from "./ios-verify.js";

/**
 * Decide which surface a task should be verified on.
 *
 * Order of precedence:
 *   1. explicit `surfaceOverride` from the caller.
 *   2. `packet.constraints.surface` if the intake stamped one ("backend"|"ios"|"web").
 *   3. heuristic: an iOS repo (constraints.platform === "ios" or a *.xcodeproj
 *      hint in instructions) → "ios"; otherwise default to "backend".
 */
export function resolveSurface(
  packet: WorkPacket,
  override?: VerificationSurface,
): VerificationSurface {
  if (override) return override;

  const fromConstraints = packet.constraints["surface"];
  if (fromConstraints === "backend" || fromConstraints === "ios" || fromConstraints === "web") {
    return fromConstraints;
  }

  const platform = packet.constraints["platform"];
  if (platform === "ios") return "ios";

  const hay = `${packet.instructions} ${packet.targetRepo ?? ""}`.toLowerCase();
  if (hay.includes(".xcodeproj") || hay.includes(".xcworkspace") || hay.includes("xcuitest") || hay.includes("simulator")) {
    return "ios";
  }
  return "backend";
}

/** Does this verdict block PR creation? (`fail` always blocks.) */
export function blocksPr(verdict: Verdict): boolean {
  return verdict.status === "fail";
}

/**
 * Run verification for a task with bounded auto-retry on `retryable`.
 *
 * @param task  the durable task record (its `packet` carries acceptanceCriteria).
 * @param opts  workdir / artifactDir / maxRetries / surfaceOverride.
 * @returns a normalized Verdict. Callers MUST check `blocksPr(verdict)` (or
 *          `verdict.status === "fail"`) and refuse to open a PR when true.
 */
export async function verify(task: Task, opts: VerifyDispatchOptions): Promise<Verdict> {
  const surface = resolveSurface(task.packet, opts.surfaceOverride);
  const maxRetries = opts.maxRetries ?? 2;

  let lastVerdict: Verdict | null = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const verdict = await runOnce(surface, task.packet, opts);
    lastVerdict = verdict;

    if (verdict.status !== "retryable") {
      return verdict; // pass or fail — terminal.
    }
    // retryable: loop again (bounded). Small backoff between attempts.
    if (attempt < maxRetries) {
      await sleep(Math.min(2_000 * 2 ** attempt, 15_000));
    }
  }

  // Retries exhausted while still `retryable` → degrade to `fail` so it can't
  // slip through unverified. Preserve the criteria/artifacts gathered.
  const base = lastVerdict ?? {
    surface,
    status: "retryable" as const,
    failureType: "environment_unavailable",
    artifactLinks: [],
    summary: "verification never produced a verdict",
    checkedCriteria: [],
  };
  return VerdictSchema.parse({
    ...base,
    status: "fail",
    failureType: base.failureType ?? "retry_exhausted",
    summary:
      `Verification remained retryable after ${maxRetries + 1} attempts; ` +
      `degraded to fail to block PR creation. Last summary: ${base.summary}`,
  } satisfies Verdict);
}

async function runOnce(
  surface: VerificationSurface,
  packet: WorkPacket,
  opts: VerifyDispatchOptions,
): Promise<Verdict> {
  switch (surface) {
    case "backend":
      return verifyBackend(packet, opts);
    case "ios":
      // VerifyDispatchOptions structurally extends VerifyOptions, which
      // IosVerifyOptions also extends (its extra fields are all optional).
      return verifyIos(packet, opts as IosVerifyOptions);
    case "web":
      // TODO: implement web-verify.ts (Playwright/Chromium on Linux — same shape
      // as backend compute-wise, no Mac needed). Until then, return retryable so
      // the dispatcher reroutes/retries rather than silently passing.
      return VerdictSchema.parse({
        surface: "web",
        status: "retryable",
        failureType: "surface_not_implemented",
        artifactLinks: [],
        summary: "web verification surface is not implemented yet (TODO: web-verify.ts).",
        checkedCriteria: [],
      } satisfies Verdict);
    default: {
      // Exhaustiveness guard.
      const _never: never = surface;
      throw new Error(`unhandled verification surface: ${String(_never)}`);
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
