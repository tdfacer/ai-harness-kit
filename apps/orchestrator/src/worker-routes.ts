import { Router, type Request, type Response } from "express";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { TaskStatusSchema, VerdictSchema, type TaskEvent } from "@harness/contracts";
import { NoopTracer, type Tracer, type Trace } from "@harness/observability";
import { getPreset } from "./presets.js";
import { type TaskStore } from "./store.js";

/**
 * worker-routes — the callback API the WORKER (dumb runner) talks to.
 *
 * The human/intake surface lives in routes.ts and is mounted at "/". THIS router
 * is mounted under "/api" and is the exact contract the worker package calls:
 *
 *   GET  /api/tasks/:id/work                          → { packet, preset }
 *   POST /api/tasks/:id/status                        ← { status, costUsd }
 *   POST /api/tasks/:id/questions                     ← { question } → { questionId }
 *   GET  /api/tasks/:id/questions/:qid/answer         → { answer: string | null }
 *   POST /api/tasks/:id/questions/:qid/answer         ← { answer }   (human answers)
 *
 * Why a separate router: the worker is an ephemeral container that can only reach
 * OUT to the orchestrator (no inbound networking). It pulls its work, pushes
 * status, and long-polls for human answers. Keeping the runner-facing endpoints
 * in one place makes the dumb-runner/smart-orchestrator seam explicit and easy to
 * authenticate differently (e.g. a worker-scoped key vs. a human session).
 *
 * TODO(auth): require the worker's X-API-Key here (a per-task or per-fleet key),
 * distinct from the human session auth on the "/" router.
 */

function nowIso(): string {
  return new Date().toISOString();
}

function event(kind: string, message: string): TaskEvent {
  return { ts: nowIso(), kind, message };
}

/**
 * A supervisor question awaiting (or holding) a human answer.
 *
 * In-memory for the kit. In prod this is a row in the same store as tasks so it
 * survives an orchestrator restart while a worker is mid-poll.
 */
export interface SupervisorQuestion {
  questionId: string;
  taskId: string;
  question: string;
  answer: string | null;
  askedAt: string;
  answeredAt: string | null;
}

/** Minimal store for supervisor questions. Swap for a DB-backed impl in prod. */
export class QuestionStore {
  private readonly byId = new Map<string, SupervisorQuestion>();

  create(taskId: string, question: string): SupervisorQuestion {
    const q: SupervisorQuestion = {
      questionId: randomUUID(),
      taskId,
      question,
      answer: null,
      askedAt: nowIso(),
      answeredAt: null,
    };
    this.byId.set(q.questionId, q);
    return q;
  }

  get(questionId: string): SupervisorQuestion | null {
    return this.byId.get(questionId) ?? null;
  }

  answer(questionId: string, answer: string): SupervisorQuestion | null {
    const q = this.byId.get(questionId);
    if (!q) return null;
    q.answer = answer;
    q.answeredAt = nowIso();
    return q;
  }
}

const StatusReportSchema = z.object({
  status: TaskStatusSchema,
  costUsd: z.number().min(0).default(0),
  // Terminal transitions carry the outputs the worker computed so the
  // orchestrator's durable record reflects them (it can't see the worker's
  // local RunTaskResult otherwise).
  verdict: VerdictSchema.nullable().optional(),
  prUrl: z.string().nullable().optional(),
  // The agent's final output text — the deliverable for read-only intents.
  result: z.string().nullable().optional(),
});

/** A batch of activity events the worker streams as the agent works each turn. */
const ActivitySchema = z.object({
  events: z
    .array(z.object({ kind: z.string().min(1), message: z.string() }))
    .min(1),
});

const AskQuestionSchema = z.object({
  question: z.string().min(1),
});

const AnswerSchema = z.object({
  answer: z.string().min(1),
});

/**
 * Build the worker-callback router. Pass the shared TaskStore so status reports
 * land on the same task rows the human surface reads; pass (or default) a
 * QuestionStore for the supervisor Q&A loop.
 */
export function createWorkerRouter(
  store: TaskStore,
  questions: QuestionStore = new QuestionStore(),
  tracer: Tracer = new NoopTracer(),
): Router {
  const router = Router();

  // The trace id == task id (set in startTrace), so we can address a task's
  // trace by id without holding the handle. Telemetry is always best-effort.
  const traceRef = (taskId: string): Trace => ({ id: taskId, taskId });
  const TERMINAL = new Set(["completed", "failed"]);

  // --- GET /tasks/:id/work --------------------------------------------------
  // The worker's first call: fetch the resolved packet + the preset to run it
  // under. We re-derive the preset from the packet's intent so the runner never
  // has to trust a preset off the wire (it re-validates anyway).
  router.get("/tasks/:id/work", async (req: Request, res: Response) => {
    const id = req.params.id;
    if (!id) return res.status(400).json({ error: "missing_id" });
    const task = await store.get(id);
    if (!task) return res.status(404).json({ error: "not_found" });
    if (!task.packet.targetRepo) {
      // Routing incomplete — the worker can't clone. This is the confidence-gate
      // path: a human must confirm the repo via POST /tasks/:id/respond first.
      return res.status(409).json({ error: "routing_incomplete", status: task.status });
    }
    return res.json({ packet: task.packet, preset: getPreset(task.packet.intent) });
  });

  // --- POST /tasks/:id/status -----------------------------------------------
  // Every worker state transition (planning → running → verifying → ...).
  router.post("/tasks/:id/status", async (req: Request, res: Response) => {
    const id = req.params.id;
    if (!id) return res.status(400).json({ error: "missing_id" });
    const parsed = StatusReportSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "invalid_status", issues: parsed.error.issues });
    }
    const existing = await store.get(id);
    if (!existing) return res.status(404).json({ error: "not_found" });

    const { status, costUsd, verdict, prUrl, result } = parsed.data;
    const patch: Parameters<typeof store.update>[1] = {
      status,
      costUsd,
      events: [...existing.events, event("worker_status", `→ ${status} (cost $${costUsd.toFixed(4)})`)],
    };
    // Only overwrite verdict/prUrl/result when the worker actually sends them,
    // so a mid-run status ping never nulls out a previously-reported value.
    if (verdict !== undefined) patch.verdict = verdict;
    if (prUrl !== undefined) patch.prUrl = prUrl;
    if (result !== undefined) patch.result = result;
    const updated = await store.update(id, patch);

    // Trace: cost as it accrues; final outputs + scores on terminal transitions.
    try {
      const trace = traceRef(id);
      tracer.recordCost(trace, costUsd);
      if (verdict) tracer.recordSpan(trace, "verdict").end(verdict);
      if (result) tracer.recordSpan(trace, "result").end(result);
      if (TERMINAL.has(status)) {
        tracer.recordSpan(trace, `status:${status}`).end();
        // Flush so the trace shows up promptly — but fire-and-forget: never
        // couple task-completion latency to Langfuse reachability. (A periodic
        // flush + the shutdown flush are the backstops if this drops.)
        void tracer.flush().catch(() => {});
      }
    } catch {
      /* tracing is best-effort — never fail a worker callback on telemetry */
    }
    return res.json({ task: updated });
  });

  // --- POST /tasks/:id/activity ---------------------------------------------
  // Per-turn activity the worker streams as the agent works (text it produced,
  // tools it called). Appended to the task's event log so `GET /tasks/:id`
  // shows what happened turn by turn — not just status transitions.
  router.post("/tasks/:id/activity", async (req: Request, res: Response) => {
    const id = req.params.id;
    if (!id) return res.status(400).json({ error: "missing_id" });
    const parsed = ActivitySchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "invalid_activity", issues: parsed.error.issues });
    }
    const existing = await store.get(id);
    if (!existing) return res.status(404).json({ error: "not_found" });
    const appended = parsed.data.events.map((e) => event(e.kind, e.message));
    const updated = await store.update(id, {
      events: [...existing.events, ...appended],
    });
    // Trace each turn as a span so Langfuse shows the agent's activity timeline.
    try {
      const trace = traceRef(id);
      for (const e of parsed.data.events) {
        tracer.recordSpan(trace, e.kind, e.message).end();
      }
    } catch {
      /* tracing is best-effort */
    }
    return res.json({ task: updated });
  });

  // --- POST /tasks/:id/questions --------------------------------------------
  // The supervisor hook: the agent asks ONE focused question. We park the task
  // as awaiting_human and notify (TODO: push to the mobile app).
  router.post("/tasks/:id/questions", async (req: Request, res: Response) => {
    const id = req.params.id;
    if (!id) return res.status(400).json({ error: "missing_id" });
    const parsed = AskQuestionSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "invalid_question", issues: parsed.error.issues });
    }
    const existing = await store.get(id);
    if (!existing) return res.status(404).json({ error: "not_found" });

    const q = questions.create(id, parsed.data.question);
    await store.update(id, {
      status: "awaiting_human",
      events: [...existing.events, event("supervisor_question", parsed.data.question)],
    });
    // TODO(notify): push a notification to the human (mobile app / Slack) here.
    return res.status(201).json({ questionId: q.questionId });
  });

  // --- GET /tasks/:id/questions/:qid/answer ---------------------------------
  // The worker long-polls this until `answer` is non-null.
  router.get("/tasks/:id/questions/:qid/answer", async (req: Request, res: Response) => {
    const qid = req.params.qid;
    if (!qid) return res.status(400).json({ error: "missing_question_id" });
    const q = questions.get(qid);
    if (!q) return res.status(404).json({ error: "not_found" });
    return res.json({ answer: q.answer });
  });

  // --- POST /tasks/:id/questions/:qid/answer --------------------------------
  // A human supplies the answer (from the mobile app / API). Records it and
  // moves the task back to running so the worker's next poll unblocks it.
  router.post("/tasks/:id/questions/:qid/answer", async (req: Request, res: Response) => {
    const id = req.params.id;
    const qid = req.params.qid;
    if (!id || !qid) return res.status(400).json({ error: "missing_id" });
    const parsed = AnswerSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "invalid_answer", issues: parsed.error.issues });
    }
    const answered = questions.answer(qid, parsed.data.answer);
    if (!answered) return res.status(404).json({ error: "not_found" });

    const existing = await store.get(id);
    if (existing) {
      await store.update(id, {
        status: "running",
        events: [...existing.events, event("human_answer", parsed.data.answer)],
      });
    }
    return res.json({ question: answered });
  });

  return router;
}
