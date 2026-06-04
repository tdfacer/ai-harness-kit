import { Router, type Request, type Response } from "express";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  IntentTypeSchema,
  WorkPacketSourceSchema,
  WorkPacketSchema,
  TaskOutcomeSchema,
  EscalationQualitySchema,
  ReviewAccuracySchema,
  type IntentType,
  type Task,
  type TaskEvent,
  type WorkPacket,
} from "@harness/contracts";
import { NoopTracer, type Tracer } from "@harness/observability";
import { getPreset } from "./presets.js";
import { classifyIntent } from "./intent-classifier.js";
import { resolveRepo } from "./repo-router.js";
import { type TaskStore } from "./store.js";

// --- Intake schema ----------------------------------------------------------
// What a caller may POST. It is intentionally looser than WorkPacket: `id` and
// `createdAt` are server-assigned, `intent` may be omitted (we classify it),
// and `targetRepo`/`branch`/`constraints`/`source` have sensible defaults. We
// build a full, contract-valid WorkPacket from this before doing anything else.
const TaskIntakeSchema = z.object({
  instructions: z.string().min(1),
  intent: IntentTypeSchema.optional(),
  acceptanceCriteria: z.array(z.string()).default([]),
  targetRepo: z.string().nullable().default(null),
  branch: z.string().nullable().default(null),
  constraints: z.record(z.string(), z.unknown()).default({}),
  source: WorkPacketSourceSchema.default("api"),
});

function nowIso(): string {
  return new Date().toISOString();
}

function event(kind: string, message: string): TaskEvent {
  return { ts: nowIso(), kind, message };
}

/**
 * Build the orchestrator's Express router.
 *
 * Endpoints:
 *   POST   /tasks              — intake: classify → route → preset → create Task
 *   GET    /tasks              — list tasks (newest first)
 *   GET    /tasks/:id          — fetch one task
 *   POST   /tasks/:id/respond  — human answers a supervisor question
 *   PATCH  /tasks/:id/labels   — the learning loop (outcome/escalation/review)
 */
export function createRouter(store: TaskStore, tracer: Tracer = new NoopTracer()): Router {
  const router = Router();

  // --- POST /tasks ----------------------------------------------------------
  router.post("/tasks", async (req: Request, res: Response) => {
    const parsed = TaskIntakeSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "invalid_intake", issues: parsed.error.issues });
    }
    const intake = parsed.data;

    const events: TaskEvent[] = [event("intake", `received from ${intake.source}`)];

    // 1. Intent — classify if absent.
    let intent: IntentType;
    if (intake.intent) {
      intent = intake.intent;
      events.push(event("intent", `explicit intent: ${intent}`));
    } else {
      const c = await classifyIntent(intake.instructions);
      intent = c.intent;
      events.push(
        event(
          "intent",
          `classified as ${c.intent} (confidence ${c.confidence.toFixed(2)}): ${c.rationale}`,
        ),
      );
    }

    // 2. Assemble a candidate WorkPacket (targetRepo may still be null here).
    const candidatePacket: WorkPacket = {
      id: randomUUID(),
      intent,
      instructions: intake.instructions,
      acceptanceCriteria: intake.acceptanceCriteria,
      targetRepo: intake.targetRepo,
      branch: intake.branch,
      constraints: intake.constraints,
      source: intake.source,
      createdAt: nowIso(),
    };

    // 3. Repo routing with the confidence gate.
    const route = resolveRepo(candidatePacket);
    const preset = getPreset(intent);

    let packet: WorkPacket;
    let status: Task["status"];

    if (route.needsHuman) {
      // Park the task for a human; keep the best guess in constraints for the UI.
      packet = WorkPacketSchema.parse({
        ...candidatePacket,
        constraints: { ...candidatePacket.constraints, repoBestGuess: route.bestGuess },
      });
      status = "awaiting_human";
      events.push(
        event(
          "escalation",
          `repo routing below confidence gate — needs human. ${route.rationale}`,
        ),
      );
    } else {
      packet = WorkPacketSchema.parse({ ...candidatePacket, targetRepo: route.repo });
      status = "queued";
      events.push(
        event(
          "routing",
          `routed to ${route.repo} via ${route.tier} (confidence ${route.confidence.toFixed(2)})`,
        ),
      );
    }

    events.push(
      event(
        "preset",
        `applied preset ${preset.intent}: model=${preset.model}, mode=${preset.executionMode}, ` +
          `budget=$${preset.maxBudgetUsd}, readOnly=${preset.readOnly}, canOpenPr=${preset.canOpenPr}`,
      ),
    );

    const task: Task = {
      id: packet.id,
      packet,
      status,
      plan: null,
      result: null,
      verdict: null,
      review: null,
      labels: { outcome: null, escalationQuality: null, reviewAccuracy: null },
      prUrl: null,
      costUsd: 0,
      events,
    };

    const created = await store.create(task);
    // Open the task's trace (Stage 8). Best-effort — telemetry never blocks intake.
    try {
      tracer.startTrace(created);
    } catch {
      /* tracing is best-effort */
    }
    return res.status(201).json({ task: created, preset });
  });

  // --- GET /tasks -----------------------------------------------------------
  router.get("/tasks", async (_req: Request, res: Response) => {
    const tasks = await store.list();
    return res.json({ tasks });
  });

  // --- GET /tasks/:id -------------------------------------------------------
  router.get("/tasks/:id", async (req: Request, res: Response) => {
    const id = req.params.id;
    if (!id) return res.status(400).json({ error: "missing_id" });
    const task = await store.get(id);
    if (!task) return res.status(404).json({ error: "not_found" });
    return res.json({ task });
  });

  // --- POST /tasks/:id/respond ---------------------------------------------
  // A human answers a supervisor question (e.g. confirms the repo, approves a
  // plan, unblocks an awaiting_human task). The runner is dumb — it polls task
  // state — so we just record the answer and move the task back to queued.
  const RespondSchema = z.object({
    answer: z.string().min(1),
    /** Optional explicit repo confirmation for routing escalations. */
    targetRepo: z.string().optional(),
  });
  router.post("/tasks/:id/respond", async (req: Request, res: Response) => {
    const id = req.params.id;
    if (!id) return res.status(400).json({ error: "missing_id" });
    const parsed = RespondSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "invalid_response", issues: parsed.error.issues });
    }
    const existing = await store.get(id);
    if (!existing) return res.status(404).json({ error: "not_found" });
    if (existing.status !== "awaiting_human") {
      return res
        .status(409)
        .json({ error: "not_awaiting_human", status: existing.status });
    }

    const { answer, targetRepo } = parsed.data;
    const newEvents: TaskEvent[] = [
      ...existing.events,
      event("human_response", answer),
    ];

    // If the human confirmed a repo, fold it into the packet and clear the gate.
    let packet = existing.packet;
    if (targetRepo) {
      packet = WorkPacketSchema.parse({ ...existing.packet, targetRepo });
      newEvents.push(event("routing", `human confirmed repo: ${targetRepo}`));
    }

    const updated = await store.update(existing.id, {
      packet,
      status: "queued",
      events: newEvents,
    });
    return res.json({ task: updated });
  });

  // --- PATCH /tasks/:id/labels ---------------------------------------------
  // The learning loop (Playbook Stage 8). Every human interaction makes the
  // system smarter: labels flow to observability as categorical scores.
  const LabelsSchema = z
    .object({
      outcome: TaskOutcomeSchema.nullable().optional(),
      escalationQuality: EscalationQualitySchema.nullable().optional(),
      reviewAccuracy: ReviewAccuracySchema.nullable().optional(),
    })
    .refine((o) => Object.keys(o).length > 0, {
      message: "at least one label field is required",
    });
  router.patch("/tasks/:id/labels", async (req: Request, res: Response) => {
    const id = req.params.id;
    if (!id) return res.status(400).json({ error: "missing_id" });
    const parsed = LabelsSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "invalid_labels", issues: parsed.error.issues });
    }
    const existing = await store.get(id);
    if (!existing) return res.status(404).json({ error: "not_found" });

    const patch = parsed.data;
    const labels = {
      outcome: patch.outcome !== undefined ? patch.outcome : existing.labels.outcome,
      escalationQuality:
        patch.escalationQuality !== undefined
          ? patch.escalationQuality
          : existing.labels.escalationQuality,
      reviewAccuracy:
        patch.reviewAccuracy !== undefined
          ? patch.reviewAccuracy
          : existing.labels.reviewAccuracy,
    };

    const updated = await store.update(existing.id, {
      labels,
      events: [
        ...existing.events,
        event("label", `labels updated: ${JSON.stringify(patch)}`),
      ],
    });
    // Push the categorical scores to the tracer (Stage 8 learning loop).
    try {
      tracer.recordLabels(id, labels);
    } catch {
      /* tracing is best-effort */
    }
    return res.json({ task: updated });
  });

  return router;
}

// ===========================================================================
// Webhook adapters — normalize external payloads into the intake shape.
//
// Each external source funnels into one structured packet (Playbook Stage 1).
// These return the loose intake object (NOT a full WorkPacket); feed the result
// to POST /tasks (or call store directly) so the same classify→route→preset
// path runs. Intent is left undefined when the source doesn't carry it, so the
// classifier fills it in.
//
// TODO(secrets): verify webhook signatures (Jira/Linear shared secret, GitHub
// X-Hub-Signature-256) before trusting any payload. Wire real secrets from your
// secret store.
// ===========================================================================

export type TaskIntake = z.infer<typeof TaskIntakeSchema>;

/** Normalize a Jira issue webhook into an intake packet. */
export function jiraWebhookToIntake(payload: unknown): TaskIntake {
  const p = payload as {
    issue?: { fields?: { summary?: string; description?: string }; key?: string };
  };
  const summary = p.issue?.fields?.summary ?? "";
  const description = p.issue?.fields?.description ?? "";
  return TaskIntakeSchema.parse({
    instructions: [summary, description].filter(Boolean).join("\n\n") || "(empty Jira issue)",
    source: "jira",
    constraints: p.issue?.key ? { jiraKey: p.issue.key } : {},
  });
}

/** Normalize a Linear issue webhook into an intake packet. */
export function linearWebhookToIntake(payload: unknown): TaskIntake {
  const p = payload as {
    data?: { title?: string; description?: string; identifier?: string };
  };
  const title = p.data?.title ?? "";
  const description = p.data?.description ?? "";
  return TaskIntakeSchema.parse({
    instructions: [title, description].filter(Boolean).join("\n\n") || "(empty Linear issue)",
    // Linear is a ticket source; bucket it under jira's "ticket" channel since
    // the contract's source enum doesn't list linear separately.
    source: "jira",
    constraints: p.data?.identifier ? { linearId: p.data.identifier } : {},
  });
}

/** Normalize a GitHub issue/PR webhook into an intake packet. */
export function githubWebhookToIntake(payload: unknown): TaskIntake {
  const p = payload as {
    issue?: { title?: string; body?: string };
    repository?: { full_name?: string; ssh_url?: string };
  };
  const title = p.issue?.title ?? "";
  const body = p.issue?.body ?? "";
  const repo = p.repository?.ssh_url ?? p.repository?.full_name ?? null;
  return TaskIntakeSchema.parse({
    instructions: [title, body].filter(Boolean).join("\n\n") || "(empty GitHub issue)",
    source: "github",
    targetRepo: repo,
  });
}
