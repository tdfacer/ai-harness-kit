import type { Evidence, Run, RunStage, StageRecord, StageStatus } from "@harness/contracts";

/**
 * stages/common.ts — the bookkeeping every stage shares: timed StageRecords
 * appended to the run, monotonically numbered evidence, and cost accumulation.
 * Keeping this mechanical means a stage author can't forget to leave a record.
 */

export interface StageRecorder {
  /** Attach one piece of evidence to the in-flight stage record. */
  evidence(ev: Omit<Evidence, "id">): Evidence;
  /** Close the record, append it to the run, and accumulate cost. */
  finish(status: StageStatus, note: string, costUsd?: number): StageRecord;
}

export function startStage(run: Run, stage: RunStage, model: string | null): StageRecorder {
  const startedAt = new Date().toISOString();
  const collected: Evidence[] = [];
  return {
    evidence(ev) {
      const id = `e${String(countEvidence(run) + collected.length + 1).padStart(2, "0")}`;
      const full: Evidence = { id, ...ev };
      collected.push(full);
      return full;
    },
    finish(status, note, costUsd = 0) {
      const record: StageRecord = {
        stage,
        status,
        model,
        costUsd,
        startedAt,
        finishedAt: new Date().toISOString(),
        note,
        evidence: collected,
      };
      run.stages.push(record);
      run.costUsd += costUsd;
      return record;
    },
  };
}

function countEvidence(run: Run): number {
  return run.stages.reduce((n, s) => n + s.evidence.length, 0);
}

/** Render the ticket the way every stage prompt presents it. */
export function ticketBlock(run: Run): string {
  const ac = run.packet.acceptanceCriteria;
  return [
    `# Ticket ${run.ticket.identifier}: ${run.ticket.title}`,
    "",
    run.ticket.description || "(no description)",
    "",
    ac.length
      ? `# Acceptance criteria (authored on the ticket)\n${ac.map((c, i) => `${i + 1}. ${c}`).join("\n")}`
      : "# Acceptance criteria\n(none authored on the ticket)",
  ].join("\n");
}
