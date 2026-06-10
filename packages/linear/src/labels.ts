import type { RunMode, RunStatus } from "@harness/contracts";

/**
 * labels.ts — the label taxonomy IS the harness UI.
 *
 * A human drives the whole system from Linear with two gestures:
 *   1. put a TRIGGER label on a ticket  → a run starts at that autonomy level
 *   2. reply `/approve` or `/reject ...` → the plan gate resolves
 *
 * The daemon answers with STATUS labels so the ticket itself shows where the
 * run is — no dashboard required for the POC. Exactly one status label is
 * present at a time; the daemon owns them and humans should not set them.
 *
 * Re-running: remove the `agent:status:*` label and the trigger label will be
 * picked up again on the next poll. (The daemon refuses to start a run while
 * any status label is present — that's the dedupe.)
 */

/** Trigger labels, lowest → highest autonomy. `agent` alone = `implement`. */
export const TRIGGER_LABELS: Record<string, RunMode> = {
  "agent:analyze": "analyze",
  "agent:plan": "plan",
  "agent:implement": "implement",
  "agent:auto": "auto",
  agent: "implement",
};

/** Status labels the daemon manages. One at a time, prefix-scoped for cleanup. */
export const STATUS_LABEL_PREFIX = "agent:status:";

export const STATUS_LABELS = {
  working: `${STATUS_LABEL_PREFIX}working`,
  awaitingApproval: `${STATUS_LABEL_PREFIX}awaiting-approval`,
  needsHuman: `${STATUS_LABEL_PREFIX}needs-human`,
  done: `${STATUS_LABEL_PREFIX}done`,
  failed: `${STATUS_LABEL_PREFIX}failed`,
  rejected: `${STATUS_LABEL_PREFIX}rejected`,
} as const;

export type StatusLabel = (typeof STATUS_LABELS)[keyof typeof STATUS_LABELS];

/** Every label the daemon must be able to create/apply, with display colors. */
export const ALL_HARNESS_LABELS: Record<string, string> = {
  agent: "#6E79D6",
  "agent:analyze": "#6E79D6",
  "agent:plan": "#6E79D6",
  "agent:implement": "#6E79D6",
  "agent:auto": "#6E79D6",
  [STATUS_LABELS.working]: "#F2C94C",
  [STATUS_LABELS.awaitingApproval]: "#F2994A",
  [STATUS_LABELS.needsHuman]: "#EB5757",
  [STATUS_LABELS.done]: "#27AE60",
  [STATUS_LABELS.failed]: "#EB5757",
  [STATUS_LABELS.rejected]: "#EB5757",
};

/**
 * Resolve the run mode from a ticket's labels, most-specific first so
 * `agent:auto` + `agent` (humans add both, it happens) means `auto`.
 * Returns null when no trigger label is present.
 */
export function modeFromLabels(labels: readonly string[]): RunMode | null {
  const present = new Set(labels);
  for (const name of ["agent:auto", "agent:implement", "agent:plan", "agent:analyze", "agent"]) {
    if (present.has(name)) {
      const mode = TRIGGER_LABELS[name];
      if (mode) return mode;
    }
  }
  return null;
}

/** True when the daemon already stamped this ticket (dedupe + re-run gesture). */
export function hasStatusLabel(labels: readonly string[]): boolean {
  return labels.some((l) => l.startsWith(STATUS_LABEL_PREFIX));
}

/** Map a run's terminal/parked status to the status label the ticket should wear. */
export function statusLabelForRun(status: RunStatus): StatusLabel {
  switch (status) {
    case "done":
      return STATUS_LABELS.done;
    case "failed":
      return STATUS_LABELS.failed;
    case "rejected":
      return STATUS_LABELS.rejected;
    case "needs_human":
      return STATUS_LABELS.needsHuman;
    case "awaiting_plan_approval":
      return STATUS_LABELS.awaitingApproval;
    default:
      return STATUS_LABELS.working;
  }
}

// ---------------------------------------------------------------------------
// Gate commands — how a human resolves the plan-approval gate in a comment
// ---------------------------------------------------------------------------

export interface GateCommand {
  decision: "approved" | "rejected";
  /** Everything after the command word — carried into the implementer prompt. */
  note: string;
}

/**
 * Parse a comment body for a gate command. Accepted, at the start of any line:
 *   /approve [optional guidance...]
 *   /reject  [reason...]
 * (also tolerates "approve"/"lgtm" alone on the first line — people will.)
 */
export function parseGateCommand(body: string): GateCommand | null {
  for (const rawLine of body.split("\n")) {
    const line = rawLine.trim();
    const approve = line.match(/^\/approve\b(.*)$/i);
    if (approve) return { decision: "approved", note: (approve[1] ?? "").trim() };
    const reject = line.match(/^\/reject\b(.*)$/i);
    if (reject) return { decision: "rejected", note: (reject[1] ?? "").trim() };
  }
  const first = (body.split("\n")[0] ?? "").trim().toLowerCase();
  if (first === "approve" || first === "approved" || first === "lgtm") {
    return { decision: "approved", note: "" };
  }
  return null;
}
