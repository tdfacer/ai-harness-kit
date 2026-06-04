/**
 * dashboard-metrics.ts — the trust dashboard.
 *
 * These are the numbers leaders look at to decide whether to trust the harness
 * with more autonomy. They are computed from a set of {@link Task}s (typically a
 * time window or a per-repo slice) — the same Tasks whose labels were traced by
 * `tracing.ts`. No new data source: the dashboard is just an aggregation of the
 * traced/labeled tasks.
 *
 *   - mergeRate        — of tasks that opened a PR, what fraction succeeded?
 *   - humanEditRate    — how often did a human have to edit before merge?
 *   - escalationRate   — how often did the agent stop and ask a human?
 *   - avgCostPerTask   — mean spend per task (the efficiency line)
 *   - routingAccuracy  — were escalation decisions correct?
 *
 * Rates are in [0,1]. Denominators are chosen so each metric answers a real
 * question, and are returned alongside so a "100%" off two tasks isn't read as
 * a "100%" off two thousand.
 */

import type { Task } from "@harness/contracts";

export interface DashboardMetrics {
  /** Total tasks in the input set. */
  totalTasks: number;
  /**
   * Of tasks that opened a PR, fraction whose outcome is "success".
   * "partial" (merged-with-edits) and "failure" (closed) do NOT count as merged.
   */
  mergeRate: RateMetric;
  /**
   * Of tasks that opened a PR, fraction with outcome "partial" — a human had to
   * edit the agent's work before it was mergeable. Lower is better.
   */
  humanEditRate: RateMetric;
  /**
   * Of all tasks, fraction where the agent escalated to a human (escalation
   * quality is "warranted" or "not_warranted"). Context, not good/bad on its own.
   */
  escalationRate: RateMetric;
  /** Mean USD cost across all tasks in the set. */
  avgCostPerTask: number;
  /**
   * Of tasks whose escalation decision is judged, fraction judged correct
   * ("warranted" or "correct_skip"). This is the trust number: are the agent's
   * stop-and-ask decisions calibrated?
   */
  routingAccuracy: RateMetric;
}

/** A rate plus the counts behind it, so a fraction can't be read out of context. */
export interface RateMetric {
  /** value in [0,1]; null when the denominator is 0 (no data). */
  rate: number | null;
  numerator: number;
  denominator: number;
}

function rateMetric(numerator: number, denominator: number): RateMetric {
  return {
    rate: denominator === 0 ? null : numerator / denominator,
    numerator,
    denominator,
  };
}

/** True if the task opened a PR (the population for merge/edit rates). */
function openedPr(task: Task): boolean {
  return task.prUrl !== null;
}

/** Compute the full trust dashboard from a set of tasks. */
export function computeDashboardMetrics(tasks: readonly Task[]): DashboardMetrics {
  const total = tasks.length;

  // PR-population metrics.
  const prTasks = tasks.filter(openedPr);
  const merged = prTasks.filter((t) => t.labels.outcome === "success").length;
  const edited = prTasks.filter((t) => t.labels.outcome === "partial").length;

  // Escalation metrics — over the tasks where escalation quality is known.
  const escalationJudged = tasks.filter((t) => t.labels.escalationQuality !== null);
  const didEscalate = escalationJudged.filter(
    (t) =>
      t.labels.escalationQuality === "warranted" ||
      t.labels.escalationQuality === "not_warranted",
  ).length;
  const correctRouting = escalationJudged.filter(
    (t) =>
      t.labels.escalationQuality === "warranted" ||
      t.labels.escalationQuality === "correct_skip",
  ).length;

  // Cost.
  const totalCost = tasks.reduce((sum, t) => sum + t.costUsd, 0);
  const avgCostPerTask = total === 0 ? 0 : totalCost / total;

  return {
    totalTasks: total,
    mergeRate: rateMetric(merged, prTasks.length),
    humanEditRate: rateMetric(edited, prTasks.length),
    escalationRate: rateMetric(didEscalate, escalationJudged.length),
    avgCostPerTask,
    routingAccuracy: rateMetric(correctRouting, escalationJudged.length),
  };
}

/**
 * Format the dashboard as a flat record of display strings — handy for a CLI
 * table, a Slack digest, or a leadership one-liner.
 */
export function formatDashboardMetrics(m: DashboardMetrics): Record<string, string> {
  const pct = (r: RateMetric): string =>
    r.rate === null ? "n/a (0)" : `${(r.rate * 100).toFixed(1)}% (${r.numerator}/${r.denominator})`;
  return {
    totalTasks: String(m.totalTasks),
    mergeRate: pct(m.mergeRate),
    humanEditRate: pct(m.humanEditRate),
    escalationRate: pct(m.escalationRate),
    avgCostPerTask: `$${m.avgCostPerTask.toFixed(2)}`,
    routingAccuracy: pct(m.routingAccuracy),
  };
}
