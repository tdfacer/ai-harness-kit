import { LinearClient } from "@linear/sdk";
import type { TicketRef } from "@harness/contracts";

import {
  STATUS_LABEL_PREFIX,
  TRIGGER_LABELS,
  ALL_HARNESS_LABELS,
  parseGateCommand,
  type GateCommand,
  type StatusLabel,
} from "./labels.js";
import type { LinearPort } from "./port.js";

/**
 * linear-api.ts — the real LinearPort, backed by @linear/sdk (GraphQL).
 *
 * Auth: a personal/workspace API key (LINEAR_API_KEY) is enough for the POC.
 * The long-term destination is Linear's OAuth "agents" surface, where the
 * harness appears as a workspace member with its own avatar and session UI —
 * that upgrade swaps this adapter, not the pipeline.
 */

export interface LinearApiPortOptions {
  apiKey: string;
  /** Restrict polling to these team keys (e.g. ["ENG"]). Empty = all teams. */
  teamKeys?: readonly string[];
  log?: (line: string) => void;
}

export class LinearApiPort implements LinearPort {
  readonly name = "linear";
  private readonly client: LinearClient;
  private readonly teamKeys: readonly string[];
  private readonly log: (line: string) => void;
  /** team id → (label name → label id) cache, populated lazily. */
  private readonly labelCache = new Map<string, Map<string, string>>();

  constructor(opts: LinearApiPortOptions) {
    this.client = new LinearClient({ apiKey: opts.apiKey });
    this.teamKeys = opts.teamKeys ?? [];
    this.log = opts.log ?? (() => {});
  }

  async findTriggeredTickets(): Promise<TicketRef[]> {
    const filter: Record<string, unknown> = {
      labels: { name: { in: Object.keys(TRIGGER_LABELS) } },
    };
    if (this.teamKeys.length > 0) {
      filter["team"] = { key: { in: [...this.teamKeys] } };
    }
    const issues = await this.client.issues({ filter, first: 50 });

    const tickets: TicketRef[] = [];
    for (const issue of issues.nodes) {
      const [labelsConn, team] = await Promise.all([issue.labels(), issue.team]);
      const labels = labelsConn.nodes.map((l) => l.name);
      // The status-label dedupe: a stamped ticket is already claimed.
      if (labels.some((l) => l.startsWith(STATUS_LABEL_PREFIX))) continue;
      tickets.push({
        id: issue.id,
        identifier: issue.identifier,
        title: issue.title,
        description: issue.description ?? "",
        url: issue.url,
        teamKey: team?.key ?? "UNKNOWN",
        labels,
      });
    }
    return tickets;
  }

  async comment(ticketId: string, markdown: string): Promise<void> {
    await this.client.createComment({ issueId: ticketId, body: markdown });
  }

  async setStatusLabel(ticket: TicketRef, label: StatusLabel | null): Promise<void> {
    const issue = await this.client.issue(ticket.id);
    const [labelsConn, team] = await Promise.all([issue.labels(), issue.team]);
    if (!team) throw new Error(`issue ${ticket.identifier} has no team; cannot manage labels`);

    const keepIds = labelsConn.nodes
      .filter((l) => !l.name.startsWith(STATUS_LABEL_PREFIX))
      .map((l) => l.id);
    const labelIds = [...keepIds];
    if (label !== null) {
      labelIds.push(await this.ensureLabel(team.id, label));
    }
    await this.client.updateIssue(ticket.id, { labelIds });
    this.log(`[linear] ${ticket.identifier} status label → ${label ?? "(cleared)"}`);
  }

  async findGateCommand(
    ticketId: string,
    sinceIso: string,
  ): Promise<(GateCommand & { by: string }) | null> {
    const since = Date.parse(sinceIso);
    const comments = await this.client.comments({
      filter: { issue: { id: { eq: ticketId } } },
      first: 50,
    });
    const candidates = comments.nodes
      .filter((c) => Date.parse(String(c.createdAt)) > since)
      .sort((a, b) => Date.parse(String(a.createdAt)) - Date.parse(String(b.createdAt)));

    for (const comment of candidates) {
      const command = parseGateCommand(comment.body);
      if (!command) continue;
      const user = await comment.user;
      return { ...command, by: user?.displayName ?? user?.name ?? "unknown" };
    }
    return null;
  }

  /** Find-or-create a label in the team, with a small per-team cache. */
  private async ensureLabel(teamId: string, name: string): Promise<string> {
    let cache = this.labelCache.get(teamId);
    if (!cache) {
      cache = new Map();
      const existing = await this.client.issueLabels({
        filter: { team: { id: { eq: teamId } } },
        first: 250,
      });
      for (const l of existing.nodes) cache.set(l.name, l.id);
      this.labelCache.set(teamId, cache);
    }
    const cached = cache.get(name);
    if (cached) return cached;

    const created = await this.client.createIssueLabel({
      teamId,
      name,
      color: ALL_HARNESS_LABELS[name] ?? "#6E79D6",
    });
    const label = await created.issueLabel;
    if (!label) throw new Error(`failed to create Linear label "${name}"`);
    cache.set(name, label.id);
    this.log(`[linear] created label "${name}" in team ${teamId}`);
    return label.id;
  }
}
