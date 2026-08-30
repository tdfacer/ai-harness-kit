import { z } from "zod";

import {
  CheckedCriterionSchema,
  VerdictStatusSchema,
  type Run,
  type Verdict,
} from "@harness/contracts";

import { runAgent } from "../agent.js";
import { execShell, truncate, type ExecResult } from "../exec.js";
import type { DiffResult } from "../git.js";
import { pushEvent } from "../intake.js";
import { parseJsonArtifact } from "../json.js";
import type { EngineContext } from "../types.js";
import { startStage } from "./common.js";

/**
 * stages/verify.ts — Stage 5, the endcap. Two layers, deliberately split:
 *
 *   1. DETERMINISTIC: the engine itself runs the verify commands (tests,
 *      typecheck, build) and captures full transcripts + exit codes as
 *      evidence files. The implementer's claim that "tests pass" is never
 *      trusted — it is re-executed by something that cannot be persuaded.
 *
 *   2. JUDGMENT: a fresh verifier session — which never saw the implementer's
 *      reasoning — maps each acceptance criterion to the diff and the
 *      transcripts and rules pass/fail per criterion.
 *
 *   The floor: if any command failed, the verdict cannot be "pass", no matter
 *   how optimistic the model feels. Determinism outranks judgment.
 *
 * Command trust boundary: repo-config commands are human-authored; the plan's
 * proposed commands run ONLY when a human approved the plan (`implement`
 * mode). In `auto` mode, model-proposed commands never touch the host.
 */

/** What the verifier model must return; the engine wraps it into a full Verdict. */
const VerifierOutputSchema = z.object({
  status: VerdictStatusSchema,
  failureType: z.string().nullable(),
  summary: z.string(),
  checkedCriteria: z.array(CheckedCriterionSchema).min(1),
});

export async function runVerifyStage(
  run: Run,
  ctx: EngineContext,
  diff: DiffResult,
): Promise<Verdict | null> {
  const model = ctx.config.dryRun ? null : ctx.config.models.verifier;
  const rec = startStage(run, "verify", model);
  const workspace = ctx.store.workspaceDir(run);

  try {
    // --- Layer 1: deterministic command evidence ---------------------------
    const commands = verifyCommandsFor(run, ctx);
    const results: ExecResult[] = [];
    const evidencePaths: string[] = [];
    for (const [i, command] of commands.entries()) {
      ctx.log(`    [verify] $ ${command}`);
      const result = await execShell(command, { cwd: workspace });
      results.push(result);
      const relPath = ctx.store.writeEvidence(
        run,
        `verify-${String(i + 1).padStart(2, "0")}.txt`,
        transcript(result),
      );
      evidencePaths.push(relPath);
      rec.evidence({
        kind: "command",
        label: command,
        detail: `exit ${result.exitCode} in ${result.durationMs}ms`,
        path: relPath,
        exitCode: result.exitCode,
      });
    }
    // --- Layer 2: criterion-by-criterion judgment --------------------------
    const criteria = run.plan?.acceptanceCriteria ?? run.packet.acceptanceCriteria;
    let verdict: Verdict;
    let costUsd = 0;
    if (ctx.config.dryRun) {
      verdict = synthesizeVerdict(criteria, commands, results, evidencePaths);
    } else {
      const out = await judgeWithModel(run, ctx, diff, commands, results, criteria);
      costUsd = out.costUsd;
      verdict = { surface: "backend", artifactLinks: evidencePaths, ...out.value };
    }

    // --- The floor: failed commands can never become a passing verdict -----
    verdict = applyVerificationFloor(verdict, results);

    ctx.store.writeArtifact(run, "verdict.json", JSON.stringify(verdict, null, 2));
    rec.finish(verdict.status === "pass" ? "passed" : "failed", verdict.summary, costUsd);
    run.verdict = verdict;
    pushEvent(run, "verify", `verdict=${verdict.status}`);
    return verdict;
  } catch (err) {
    rec.finish("failed", String(err));
    pushEvent(run, "verify_failed", String(err));
    return null;
  }
}

/**
 * THE FLOOR. A non-zero exit code from any verify command makes the verdict
 * `fail`, no matter what the verifier model concluded. Pure and exported so
 * the single most important guarantee in the harness is directly unit-tested.
 */
export function applyVerificationFloor(
  verdict: Verdict,
  results: ReadonlyArray<Pick<ExecResult, "exitCode">>,
): Verdict {
  const failedCount = results.filter((r) => r.exitCode !== 0).length;
  if (failedCount === 0 || verdict.status !== "pass") return verdict;
  return {
    ...verdict,
    status: "fail",
    failureType: verdict.failureType ?? "verify_command_failed",
    summary: `OVERRIDDEN BY HARNESS: verifier said pass, but ${failedCount} verify command(s) exited non-zero. ${verdict.summary}`,
  };
}

function verifyCommandsFor(run: Run, ctx: EngineContext): string[] {
  const commands = [...ctx.repo.verifyCommands];
  const humanApprovedPlan = run.gates.some(
    (g) => g.gate === "plan_approval" && g.decision === "approved",
  );
  if (humanApprovedPlan && run.plan) {
    for (const c of run.plan.verifyCommands) {
      if (!commands.includes(c)) commands.push(c);
    }
  }
  return commands.slice(0, 8);
}

async function judgeWithModel(
  run: Run,
  ctx: EngineContext,
  diff: DiffResult,
  commands: string[],
  results: ExecResult[],
  criteria: string[],
): Promise<{ value: z.infer<typeof VerifierOutputSchema>; costUsd: number }> {
  const limits = ctx.config.limits.verify;
  const transcripts = commands
    .map((c, i) => {
      const r = results[i];
      return `## $ ${c}\nexit code: ${r?.exitCode ?? "?"}\n${truncate(transcript(r), 4_000)}`;
    })
    .join("\n\n");

  const prompt = [
    `# Ticket ${run.ticket.identifier}: ${run.ticket.title}`,
    "",
    "# Acceptance criteria to verify (EXACTLY these, one ruling each)",
    criteria.map((c, i) => `${i + 1}. ${c}`).join("\n"),
    "",
    "# The diff under verification",
    "```diff",
    truncate(diff.patch, 60_000),
    "```",
    "",
    "# Verify command transcripts (already executed by the harness)",
    transcripts || "(no verify commands configured)",
    "",
    "# Your task",
    "You are an INDEPENDENT verifier. You did not write this change and owe its author nothing.",
    "For EACH acceptance criterion, rule passed=true/false with a `detail` that cites concrete",
    "evidence (a transcript line, a diff hunk, a file you inspected). You may read the workspace",
    "to check claims, but you cannot modify anything.",
    "A criterion without supporting evidence is FAILED, not passed — absence of proof is failure.",
    "",
    "End your final message with ONLY a JSON object:",
    '{ "status": "pass"|"fail"|"retryable", "failureType": string|null, "summary": string,',
    '  "checkedCriteria": [{ "criterion": string, "passed": boolean, "detail": string }] }',
    '`status` must be "pass" only if every criterion passed.',
  ].join("\n");

  let costUsd = 0;
  let lastError = "";
  for (let attempt = 1; attempt <= 2; attempt++) {
    const result = await runAgent(
      {
        stage: "verify",
        model: ctx.config.models.verifier,
        prompt: lastError
          ? `${prompt}\n\nYOUR PREVIOUS OUTPUT FAILED VALIDATION: ${lastError}\nRespond with ONLY the JSON object.`
          : prompt,
        systemAppend:
          "You are the VERIFICATION stage: an independent, read-only fact-checker. " +
          "Evidence decides everything; vibes decide nothing.",
        allowedTools: ["Read", "Grep", "Glob"],
        readOnly: true,
        maxTurns: limits.maxTurns,
        maxBudgetUsd: limits.maxBudgetUsd,
        cwd: ctx.store.workspaceDir(run),
      },
      ctx.log,
    );
    costUsd += result.costUsd;
    const parsed = parseJsonArtifact(result.text, VerifierOutputSchema);
    if (parsed.ok && parsed.value) return { value: parsed.value, costUsd };
    lastError = parsed.error ?? "unknown parse error";
  }
  throw new Error(`verifier did not produce a schema-valid verdict: ${lastError}`);
}

function synthesizeVerdict(
  criteria: string[],
  commands: string[],
  results: ExecResult[],
  evidencePaths: string[],
): Verdict {
  const allPassed = results.every((r) => r.exitCode === 0);
  const summaryBits = commands.map((c, i) => `\`${c}\` → exit ${results[i]?.exitCode ?? "?"}`);
  return {
    surface: "backend",
    status: allPassed ? "pass" : "fail",
    failureType: allPassed ? null : "verify_command_failed",
    artifactLinks: evidencePaths,
    summary: `[dry-run] verdict synthesized from command exit codes: ${summaryBits.join(", ") || "no commands configured"}`,
    checkedCriteria: criteria.map((criterion) => ({
      criterion,
      passed: allPassed,
      detail: allPassed
        ? `all ${results.length} verify command(s) exited 0 (see evidence)`
        : "one or more verify commands failed (see evidence)",
    })),
  };
}

function transcript(result: ExecResult | undefined): string {
  if (!result) return "(missing)";
  return [
    `$ ${result.display}`,
    `exit: ${result.exitCode}   duration: ${result.durationMs}ms`,
    "--- stdout ---",
    result.stdout || "(empty)",
    "--- stderr ---",
    result.stderr || "(empty)",
  ].join("\n");
}
