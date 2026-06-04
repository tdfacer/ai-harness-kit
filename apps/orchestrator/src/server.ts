import express, { type Request, type Response, type NextFunction } from "express";
import { createRouter } from "./routes.js";
import { createWorkerRouter, QuestionStore } from "./worker-routes.js";
import { InMemoryTaskStore } from "./store.js";

/**
 * Orchestrator entrypoint — the smart control plane.
 *
 * Dumb runner / smart orchestrator split: this process owns intake, intent
 * classification, repo routing, preset selection, the durable task store, and
 * the human/learning loop. Workers (runners) are thin: they pull a task's
 * resolved packet + preset and execute it inside the preset's tool allowlist,
 * reporting results back. All the policy lives here.
 */
function buildApp() {
  const app = express();
  app.use(express.json({ limit: "1mb" }));

  // Liveness probe.
  app.get("/healthz", (_req: Request, res: Response) => {
    res.json({ ok: true });
  });

  // The control-plane API.
  // "/"     — human + intake surface (POST /tasks, labels, respond).
  // "/api"  — worker callback surface (work pull, status, supervisor Q&A).
  // Both share one TaskStore so worker status reports land on the rows the
  // human surface reads.
  const store = new InMemoryTaskStore();
  const questions = new QuestionStore();
  app.use("/", createRouter(store));
  app.use("/api", createWorkerRouter(store, questions));

  // JSON 404 + error handler so clients always get structured responses.
  app.use((_req: Request, res: Response) => {
    res.status(404).json({ error: "not_found" });
  });
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const message = err instanceof Error ? err.message : "internal_error";
    res.status(500).json({ error: "internal_error", message });
  });

  return app;
}

const PORT = Number(process.env["PORT"] ?? 3000);
const app = buildApp();
app.listen(PORT, () => {
  // eslint-disable-next-line no-console
  console.log(`[orchestrator] control plane listening on :${PORT}`);
});
