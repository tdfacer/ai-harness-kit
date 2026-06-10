import type { Plan, ReviewResult, Run, Verdict } from "@harness/contracts";

/**
 * narrator.ts — every comment the harness posts on a Linear ticket.
 *
 * The ticket thread is the product surface: a teammate who never opens a
 * dashboard should be able to follow the whole run — what was planned, who
 * approved it, what was built, what PROVED it works, and what an independent
 * reviewer thought — from the comments alone. Templates live in one file so
 * the voice stays consistent and changes are reviewable.
 */

const HEADER = "🤖 **Harness**";

export function runStartedComment(run: Run): string {
  return [
    `${HEADER} — run \`${run.id.slice(0, 8)}\` started`,
    "",
    `- **Mode:** \`${run.mode}\``,
    `- **Repo:** \`${run.packet.targetRepo ?? "(unresolved)"}\``,
    `- **Pipeline:** ${pipelineFor(run.mode)}`,
  ].join("\n");
}

function pipelineFor(mode: Run["mode"]): string {
  switch (mode) {
    case "analyze":
      return "analyze (read-only) → findings comment";
    case "plan":
      return "plan (heavy model) → plan comment, then stop";
    case "implement":
      return "plan → **human gate** → implement → verify → review → draft PR";
    case "auto":
      return "plan → auto gate → implement → verify → review → draft PR";
  }
}

export function planComment(plan: Plan, gated: boolean): string {
  const steps = plan.steps
    .map((s, i) => `${i + 1}. **${s.title}** — ${s.detail}${s.files.length ? ` _(${s.files.join(", ")})_` : ""}`)
    .join("\n");
  const ac = plan.acceptanceCriteria.map((c) => `- [ ] ${c}`).join("\n");
  const lines = [
    `${HEADER} — plan`,
    "",
    plan.summary,
    "",
    "**Steps**",
    steps,
    "",
    "**Acceptance criteria** _(independently verified after implementation)_",
    ac,
  ];
  if (plan.risks.length) lines.push("", "**Risks**", ...plan.risks.map((r) => `- ${r}`));
  if (plan.outOfScope.length) lines.push("", "**Out of scope**", ...plan.outOfScope.map((o) => `- ${o}`));
  if (plan.verifyCommands.length)
    lines.push("", "**Verification commands** _(run by the harness, output captured as evidence)_",
      ...plan.verifyCommands.map((c) => `- \`${c}\``));
  if (gated) {
    lines.push(
      "",
      "---",
      "⏸ **Waiting for approval.** Reply `/approve` (optionally with guidance) to start implementation, or `/reject <reason>` to stop. Approving the plan approves the acceptance criteria as the definition of done.",
    );
  }
  return lines.join("\n");
}

export function openQuestionsComment(questions: readonly string[]): string {
  return [
    `${HEADER} — needs a human decision before going further`,
    "",
    "The planner hit questions it won't guess on:",
    ...questions.map((q) => `- ${q}`),
    "",
    "Edit the ticket (or answer in a comment), remove the `agent:status:needs-human` label, and the run will restart with the new context.",
  ].join("\n");
}

export function gateResolvedComment(decision: string, by: string, note: string): string {
  const lines = [`${HEADER} — plan ${decision} by **${by}**`];
  if (note) lines.push("", `> ${note}`);
  if (decision === "approved" || decision === "auto_approved") {
    lines.push("", "Starting implementation on an isolated branch.");
  }
  return lines.join("\n");
}

export function verifyComment(verdict: Verdict, evidenceNote: string): string {
  const checks = verdict.checkedCriteria
    .map((c) => `- [${c.passed ? "x" : " "}] ${c.criterion} — ${c.passed ? "" : "**FAIL:** "}${c.detail}`)
    .join("\n");
  return [
    `${HEADER} — independent verification: **${verdict.status.toUpperCase()}**`,
    "",
    verdict.summary,
    "",
    "**Acceptance criteria**",
    checks,
    "",
    `_${evidenceNote}_`,
  ].join("\n");
}

export function reviewComment(review: ReviewResult): string {
  const policy = review.policyChecks
    .map((p) => `- ${p.passed ? "✅" : "❌"} \`${p.name}\` — ${firstLine(p.detail)}`)
    .join("\n");
  const findings = review.semanticFindings.length
    ? review.semanticFindings
        .map((f) => `- **${f.severity}** \`${f.file}${f.line ? `:${f.line}` : ""}\` — ${f.note}`)
        .join("\n")
    : "_no findings_";
  return [
    `${HEADER} — independent review: **${review.verdict}**`,
    "",
    review.summary,
    "",
    "**Policy checks** _(deterministic)_",
    policy,
    "",
    "**Reviewer findings** _(separate model, fresh context — saw only the ticket, diff, and evidence)_",
    findings,
  ].join("\n");
}

export function shippedComment(run: Run, prUrl: string | null, diffStat: string): string {
  const lines = [`${HEADER} — done ✅`, ""];
  if (prUrl) {
    lines.push(`Draft PR ready for human review: ${prUrl}`, "");
    lines.push("_The harness never merges. The PR stays a draft until a human promotes it._", "");
  }
  if (diffStat) lines.push("```", diffStat, "```", "");
  lines.push(costLine(run));
  return lines.join("\n");
}

export function analysisComment(run: Run, findings: string): string {
  return [`${HEADER} — analysis`, "", findings, "", costLine(run)].join("\n");
}

export function failureComment(run: Run, reason: string): string {
  return [
    `${HEADER} — run failed ❌`,
    "",
    reason,
    "",
    `Evidence and partial work are preserved in the run bundle (\`${run.ticket.identifier}-${run.id.slice(0, 8)}\`). Remove the \`agent:status:failed\` label to retry from scratch.`,
    "",
    costLine(run),
  ].join("\n");
}

export function costLine(run: Run): string {
  const byStage = run.stages
    .filter((s) => s.costUsd > 0)
    .map((s) => `${s.stage} $${s.costUsd.toFixed(2)}${s.model ? ` (${s.model})` : ""}`)
    .join(" · ");
  return `💰 ${byStage || "no model spend"} — total **$${run.costUsd.toFixed(2)}**`;
}

function firstLine(s: string): string {
  return s.split("\n")[0] ?? s;
}
