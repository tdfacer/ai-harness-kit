import type { TicketRef } from "@harness/contracts";

import {
  STATUS_LABEL_PREFIX,
  parseGateCommand,
  type GateCommand,
  type StatusLabel,
} from "./labels.js";
import type { LinearPort } from "./port.js";

/**
 * mock.ts — an in-memory LinearPort so the ENTIRE pipeline runs offline:
 * no Linear workspace, no API key, no network. Used by `make demo` and tests.
 *
 * It behaves like the real thing where behavior matters to the pipeline:
 * tickets disappear from `findTriggeredTickets()` once stamped with a status
 * label, and the gate resolves from a (scripted) comment. Comments are printed
 * so the demo shows exactly what a real ticket thread would look like.
 */

export interface MockComment {
  body: string;
  by: string;
  createdAt: string;
}

export interface MockLinearPortOptions {
  tickets: TicketRef[];
  /**
   * Scripted gate behavior: when the pipeline parks at the plan gate, the mock
   * "human" posts this comment on the NEXT findGateCommand poll. Defaults to
   * an approval — the demo shows the gate mechanics end to end.
   */
  gateReply?: { body: string; by: string } | null;
  log?: (line: string) => void;
}

export class MockLinearPort implements LinearPort {
  readonly name = "mock";
  private readonly tickets: Map<string, TicketRef>;
  private readonly comments = new Map<string, MockComment[]>();
  private readonly gateReply: { body: string; by: string } | null;
  private readonly gatePolled = new Set<string>();
  private readonly log: (line: string) => void;

  constructor(opts: MockLinearPortOptions) {
    this.tickets = new Map(opts.tickets.map((t) => [t.id, { ...t, labels: [...t.labels] }]));
    this.gateReply =
      opts.gateReply === undefined
        ? { body: "/approve looks right — please keep the diff minimal", by: "demo-human" }
        : opts.gateReply;
    this.log = opts.log ?? ((line) => console.log(line));
  }

  async findTriggeredTickets(): Promise<TicketRef[]> {
    return [...this.tickets.values()].filter(
      (t) => !t.labels.some((l) => l.startsWith(STATUS_LABEL_PREFIX)),
    );
  }

  async comment(ticketId: string, markdown: string): Promise<void> {
    const ticket = this.tickets.get(ticketId);
    const list = this.comments.get(ticketId) ?? [];
    list.push({ body: markdown, by: "harness", createdAt: new Date().toISOString() });
    this.comments.set(ticketId, list);
    this.log(
      [
        "",
        `┌─ 💬 comment on ${ticket?.identifier ?? ticketId} ────────────────────────────`,
        ...markdown.split("\n").map((l) => `│ ${l}`),
        "└──────────────────────────────────────────────────────────────",
      ].join("\n"),
    );
  }

  async setStatusLabel(ticket: TicketRef, label: StatusLabel | null): Promise<void> {
    const t = this.tickets.get(ticket.id);
    if (!t) return;
    t.labels = t.labels.filter((l) => !l.startsWith(STATUS_LABEL_PREFIX));
    if (label !== null) t.labels.push(label);
    this.log(`  🏷  ${t.identifier} labels: [${t.labels.join(", ")}]`);
  }

  async findGateCommand(
    ticketId: string,
    sinceIso: string,
  ): Promise<(GateCommand & { by: string }) | null> {
    const since = Date.parse(sinceIso);
    // First poll after parking: the scripted human replies.
    if (this.gateReply && !this.gatePolled.has(ticketId)) {
      this.gatePolled.add(ticketId);
      const list = this.comments.get(ticketId) ?? [];
      list.push({
        ...this.gateReply,
        createdAt: new Date(Math.max(Date.now(), since + 1)).toISOString(),
      });
      this.comments.set(ticketId, list);
      this.log(`  🧑 ${this.gateReply.by} commented: ${this.gateReply.body}`);
    }
    for (const c of this.comments.get(ticketId) ?? []) {
      if (c.by === "harness" || Date.parse(c.createdAt) <= since) continue;
      const command = parseGateCommand(c.body);
      if (command) return { ...command, by: c.by };
    }
    return null;
  }

  /** Test/demo helper: the full comment thread for a ticket. */
  threadFor(ticketId: string): readonly MockComment[] {
    return this.comments.get(ticketId) ?? [];
  }
}
