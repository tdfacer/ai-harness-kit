import { randomUUID } from "node:crypto";

import type { Run, RunMode, TicketRef, WorkPacket } from "@harness/contracts";

import type { RepoTarget } from "./types.js";

/**
 * intake.ts — turn a labeled Linear ticket into a `Run` (Stage 1).
 *
 * The packet's `acceptanceCriteria` are extracted from the ticket body when
 * the author wrote them (an "Acceptance Criteria" heading or checklist); when
 * absent, the planner derives them and the human plan gate approves them.
 * Either way, BY the implement stage there is always an explicit, human-visible
 * definition of done.
 */

export function buildRun(ticket: TicketRef, mode: RunMode, repo: RepoTarget): Run {
  const now = new Date().toISOString();
  const packet: WorkPacket = {
    id: ticket.identifier,
    intent: mode === "analyze" ? "investigate" : "implement_feature",
    instructions: `${ticket.title}\n\n${ticket.description}`.trim(),
    acceptanceCriteria: extractAcceptanceCriteria(ticket.description),
    targetRepo: repo.url,
    branch: repo.baseBranch,
    constraints: {},
    source: "linear",
    createdAt: now,
  };
  return {
    id: randomUUID(),
    mode,
    status: "queued",
    ticket,
    packet,
    plan: null,
    gates: [],
    stages: [],
    verdict: null,
    review: null,
    reviseCount: 0,
    branch: null,
    prUrl: null,
    costUsd: 0,
    events: [{ ts: now, kind: "created", message: `mode=${mode} from labels [${ticket.labels.join(", ")}]` }],
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * Pull explicit acceptance criteria out of a ticket body. Recognized:
 *   - bullets / checklist items under a heading containing "acceptance criteria"
 *   - GitHub-style task-list items (`- [ ] ...`) anywhere in the body
 */
export function extractAcceptanceCriteria(description: string): string[] {
  const lines = description.split("\n");
  const criteria: string[] = [];

  let inAcSection = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (/^#{1,6}\s/.test(line) || /^\*\*[^*]+\*\*:?$/.test(line)) {
      inAcSection = /acceptance criteria/i.test(line);
      continue;
    }
    const bullet = line.match(/^[-*]\s*(?:\[[ xX]?\]\s*)?(.+)$/);
    if (!bullet || !bullet[1]) continue;
    const text = bullet[1].trim();
    const isChecklist = /^[-*]\s*\[[ xX]?\]/.test(line);
    if ((inAcSection || isChecklist) && text.length > 0 && !criteria.includes(text)) {
      criteria.push(text);
    }
  }
  return criteria;
}

export function pushEvent(run: Run, kind: string, message: string): void {
  run.events.push({ ts: new Date().toISOString(), kind, message });
}
