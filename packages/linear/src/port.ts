import type { TicketRef } from "@harness/contracts";

import type { GateCommand, StatusLabel } from "./labels.js";

/**
 * port.ts — the seam between the pipeline and Linear.
 *
 * Everything the engine/daemon needs from Linear fits in five operations. The
 * real adapter (`linear-api.ts`) implements them with @linear/sdk; the mock
 * (`mock.ts`) implements them in memory so the whole pipeline runs offline.
 * If Linear's API drifts, or the org swaps trackers, this file is the blast
 * radius.
 */
export interface LinearPort {
  /**
   * Tickets that carry a trigger label and NO `agent:status:*` label — i.e.
   * work a human asked for that the daemon has not yet claimed.
   */
  findTriggeredTickets(): Promise<TicketRef[]>;

  /** Post a markdown comment on the ticket. The narration channel. */
  comment(ticketId: string, markdown: string): Promise<void>;

  /**
   * Replace any `agent:status:*` label on the ticket with `label`
   * (or remove them all when `label` is null). Creates missing labels.
   */
  setStatusLabel(ticket: TicketRef, label: StatusLabel | null): Promise<void>;

  /**
   * Scan comments created after `sinceIso` for a gate command
   * (`/approve` / `/reject`). Returns the FIRST one found with its author,
   * or null if nobody has decided yet.
   */
  findGateCommand(
    ticketId: string,
    sinceIso: string,
  ): Promise<(GateCommand & { by: string }) | null>;

  /** Human-readable name of this port for logs ("linear" | "mock"). */
  readonly name: string;
}
