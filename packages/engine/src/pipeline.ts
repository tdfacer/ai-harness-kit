import { existsSync } from "node:fs";

import type { GateDecision, Run, RunMode, TicketRef } from "@harness/contracts";
import { STATUS_LABELS, statusLabelForRun } from "@harness/linear";

import {
  agentBranchName,
  cloneRepo,
  createAgentBranch,
  diffAgainstBase,
  type DiffResult,
} from "./git.js";
import { buildRun, pushEvent } from "./intake.js";
import {
  analysisComment,
  failureComment,
  gateResolvedComment,
  openQuestionsComment,
  planComment,
  reviewComment,
  runStartedComment,
  shippedComment,
  verifyComment,
} from "./narrator.js";
import { runAnalyzeStage } from "./stages/analyze.js";
import { runImplementStage } from "./stages/implement.js";
import { runPlanStage } from "./stages/plan.js";
import { reviewFeedback, runReviewStage } from "./stages/review.js";
import { runShipStage } from "./stages/ship.js";
import { runVerifyStage } from "./stages/verify.js";
import type { EngineContext } from "./types.js";

/**
 * pipeline.ts — the state machine. Stages do work; THIS file owns the gates.
 *
 *   queued ─▶ planning ─▶ [plan gate] ─▶ implementing ─▶ verifying ─▶ reviewing ─▶ shipping ─▶ done
 *                │              │              ▲              │            │
 *                │              ├─ rejected    └── revise ────┴────────────┘   (bounded loops)
 *                │              └─ awaiting_plan_approval (parked; resumed by the daemon)
 *                └─ needs_human (planner asked a question only a human can answer)
 *
 * `advanceRun` drives a run forward until it is terminal (done/failed/rejected),
 * parked on a human (awaiting_plan_approval / needs_human), or crashed. The
 * daemon calls it for new tickets and re-calls it each poll for parked runs —
 * the pipeline itself never sleeps or polls.
 */

export async function startRun(ticket: TicketRef, mode: RunMode, ctx: EngineContext): Promise<Run> {
  const run = buildRun(ticket, mode, ctx.repo);
  ctx.store.save(run);
  ctx.log(`▶ run ${run.id.slice(0, 8)} started for ${ticket.identifier} (mode=${mode})`);
  await ctx.linear.setStatusLabel(ticket, STATUS_LABELS.working);
  await ctx.linear.comment(ticket.id, runStartedComment(run));
  return advanceRun(run, ctx);
}

export async function advanceRun(run: Run, ctx: EngineContext): Promise<Run> {
  // Carries revise-loop feedback between stages within this call.
  let feedback: string | null = null;
  // The diff produced by the most recent implement pass in this call.
  let diff: DiffResult | null = null;

  while (true) {
    ctx.store.save(run);

    switch (run.status) {
      case "queued": {
        await ensureWorkspace(run, ctx);
        run.status = "planning";
        break;
      }

      case "planning": {
        if (run.mode === "analyze") {
          const findings = await runAnalyzeStage(run, ctx);
          if (findings === null) return fail(run, ctx, "the analysis stage failed");
          await ctx.linear.comment(run.ticket.id, analysisComment(run, findings));
          return finish(run, ctx, "done");
        }

        const plan = await runPlanStage(run, ctx);
        if (plan === null) return fail(run, ctx, "the planning stage failed to produce a valid plan");
        await ctx.linear.comment(run.ticket.id, planComment(plan, run.mode === "implement"));

        if (plan.openQuestions.length > 0) {
          await ctx.linear.comment(run.ticket.id, openQuestionsComment(plan.openQuestions));
          return park(run, ctx, "needs_human");
        }
        if (run.mode === "plan") return finish(run, ctx, "done");

        if (run.mode === "auto") {
          recordGate(run, {
            gate: "plan_approval",
            decision: "auto_approved",
            decidedBy: "policy",
            note: "auto mode: schema-valid plan with no open questions",
            decidedAt: new Date().toISOString(),
          });
          await ctx.linear.comment(
            run.ticket.id,
            gateResolvedComment("auto_approved", "policy", ""),
          );
          run.status = "implementing";
          break;
        }
        // implement mode: park on the human gate.
        return park(run, ctx, "awaiting_plan_approval");
      }

      case "awaiting_plan_approval": {
        const command = await ctx.linear.findGateCommand(run.ticket.id, planPostedAt(run));
        if (!command) return run; // still parked; the daemon will ask again
        recordGate(run, {
          gate: "plan_approval",
          decision: command.decision,
          decidedBy: command.by,
          note: command.note,
          decidedAt: new Date().toISOString(),
        });
        await ctx.linear.comment(
          run.ticket.id,
          gateResolvedComment(command.decision, command.by, command.note),
        );
        if (command.decision === "rejected") return finish(run, ctx, "rejected");
        run.status = "implementing";
        break;
      }

      case "implementing": {
        await ensureBranch(run, ctx);
        diff = await runImplementStage(run, ctx, feedback);
        if (diff === null) return fail(run, ctx, "the implementation stage produced no change");
        run.status = "verifying";
        break;
      }

      case "verifying": {
        diff ??= await reconstructDiff(run, ctx);
        if (!diff) return fail(run, ctx, "could not reconstruct the implementation diff from the workspace after a restart");
        const verdict = await runVerifyStage(run, ctx, diff);
        if (verdict === null) return fail(run, ctx, "the verification stage crashed");
        await ctx.linear.comment(
          run.ticket.id,
          verifyComment(verdict, `${verdict.artifactLinks.length} evidence file(s) captured in the run bundle`),
        );
        if (verdict.status !== "pass") {
          if (run.reviseCount < ctx.config.maxReviseLoops) {
            run.reviseCount += 1;
            feedback = verifyFeedback(verdict);
            pushEvent(run, "revise", `verification failed; revise loop ${run.reviseCount}`);
            run.status = "implementing";
            break;
          }
          return fail(run, ctx, `verification failed after ${run.reviseCount + 1} attempt(s): ${verdict.summary}`);
        }
        run.status = "reviewing";
        break;
      }

      case "reviewing": {
        diff ??= await reconstructDiff(run, ctx);
        if (!diff) return fail(run, ctx, "could not reconstruct the implementation diff from the workspace after a restart");
        const review = await runReviewStage(run, ctx, diff);
        if (review === null) return fail(run, ctx, "the review stage crashed");
        await ctx.linear.comment(run.ticket.id, reviewComment(review));
        if (review.verdict === "revise_and_retry") {
          run.reviseCount += 1;
          feedback = reviewFeedback(review);
          pushEvent(run, "revise", `review requested changes; revise loop ${run.reviseCount}`);
          run.status = "implementing";
          break;
        }
        if (review.verdict === "block") {
          await ctx.linear.comment(
            run.ticket.id,
            failureComment(run, "Independent review BLOCKED the change. The branch and full evidence bundle are preserved for a human to inspect."),
          );
          return park(run, ctx, "needs_human");
        }
        run.status = "shipping";
        break;
      }

      case "shipping": {
        diff ??= await reconstructDiff(run, ctx);
        if (!diff) return fail(run, ctx, "could not reconstruct the implementation diff from the workspace after a restart");
        const prUrl = await runShipStage(run, ctx, diff);
        if (prUrl === null && !ctx.config.dryRun) {
          return fail(run, ctx, "pushing the branch / opening the draft PR failed");
        }
        await ctx.linear.comment(run.ticket.id, shippedComment(run, prUrl, diff.stat));
        return finish(run, ctx, "done");
      }

      // Terminal / parked statuses never enter the loop.
      case "done":
      case "failed":
      case "rejected":
      case "needs_human":
        return run;
    }
  }
}

/**
 * Fail a run from outside the pipeline (e.g. the daemon declaring a run stale
 * after a restart killed it mid-model-call). Same bookkeeping as an internal
 * failure: event, comment, status label, saved record.
 */
export async function markRunFailed(run: Run, ctx: EngineContext, reason: string): Promise<Run> {
  return fail(run, ctx, reason);
}

// ---------------------------------------------------------------------------
// Transitions
// ---------------------------------------------------------------------------

async function finish(run: Run, ctx: EngineContext, status: "done" | "rejected"): Promise<Run> {
  run.status = status;
  ctx.store.save(run);
  await ctx.linear.setStatusLabel(run.ticket, statusLabelForRun(status));
  ctx.log(`■ run ${run.id.slice(0, 8)} ${status} — $${run.costUsd.toFixed(2)}`);
  return run;
}

async function park(
  run: Run,
  ctx: EngineContext,
  status: "awaiting_plan_approval" | "needs_human",
): Promise<Run> {
  run.status = status;
  ctx.store.save(run);
  await ctx.linear.setStatusLabel(run.ticket, statusLabelForRun(status));
  ctx.log(`⏸ run ${run.id.slice(0, 8)} parked: ${status}`);
  return run;
}

/**
 * Rebuild the implementation diff from the workspace's git state. The diff is
 * always recomputable — the implementer's commits live on the agent branch —
 * so a daemon restart between implement and ship loses nothing.
 */
async function reconstructDiff(run: Run, ctx: EngineContext): Promise<DiffResult | null> {
  const workspace = ctx.store.workspaceDir(run);
  if (!run.branch || !existsSync(workspace)) return null;
  try {
    const diff = await diffAgainstBase(workspace, ctx.repo.baseBranch);
    if (diff.isEmpty) return null;
    pushEvent(run, "recovered", "diff reconstructed from workspace after restart");
    return diff;
  } catch {
    return null;
  }
}

async function fail(run: Run, ctx: EngineContext, reason: string): Promise<Run> {
  run.status = "failed";
  pushEvent(run, "failed", reason);
  ctx.store.save(run);
  await ctx.linear.comment(run.ticket.id, failureComment(run, reason));
  await ctx.linear.setStatusLabel(run.ticket, statusLabelForRun("failed"));
  ctx.log(`✖ run ${run.id.slice(0, 8)} failed: ${reason}`);
  return run;
}

function recordGate(run: Run, decision: GateDecision): void {
  run.gates.push(decision);
  pushEvent(run, "gate", `${decision.gate}: ${decision.decision} by ${decision.decidedBy}`);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function ensureWorkspace(run: Run, ctx: EngineContext): Promise<void> {
  const workspace = ctx.store.workspaceDir(run);
  if (existsSync(workspace)) return;
  ctx.log(`  cloning ${ctx.repo.url}`);
  await cloneRepo(ctx.repo.url, workspace, ctx.store.runDir(run));
  pushEvent(run, "workspace", `cloned ${ctx.repo.url}`);
}

async function ensureBranch(run: Run, ctx: EngineContext): Promise<void> {
  if (run.branch) return;
  const branch = agentBranchName(run.ticket.identifier, run.id);
  await createAgentBranch(ctx.store.workspaceDir(run), ctx.repo.baseBranch, branch);
  run.branch = branch;
  pushEvent(run, "branch", branch);
}

/** When the plan landed on the ticket — the "since" for the gate-command scan. */
function planPostedAt(run: Run): string {
  const planStages = run.stages.filter((s) => s.stage === "plan");
  return planStages[planStages.length - 1]?.finishedAt ?? run.createdAt;
}

function verifyFeedback(verdict: NonNullable<Run["verdict"]>): string {
  const failed = verdict.checkedCriteria.filter((c) => !c.passed);
  return [
    "Independent verification FAILED:",
    verdict.summary,
    ...failed.map((c) => `- UNMET: ${c.criterion} — ${c.detail}`),
  ].join("\n");
}
