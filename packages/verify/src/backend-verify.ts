/**
 * backend-verify.ts — the BACKEND verification surface (Playbook Stage 5 ★).
 *
 * Spins up the service under test against a *throwaway TEST database*, then for
 * each acceptance criterion fires a real HTTP request at the relevant endpoint
 * and asserts both the response *schema* and the *business logic*. The whole run
 * is normalized into a single `Verdict` (surface: "backend").
 *
 * This is "the real endcap" for backend work: it proves the built artifact
 * actually behaves correctly end-to-end, so a human never has to boot the app
 * to sign off on a PR. A `fail` here blocks PR creation; `retryable` (e.g. the
 * test DB wouldn't come up) triggers a bounded auto-retry upstream in verify.ts.
 *
 * Compute split: backend verification runs anywhere with Node + the service's
 * runtime (Linux Fargate is fine). Contrast with ios-verify.ts which needs a
 * macOS host. See README.md.
 *
 * ---------------------------------------------------------------------------
 * HOW THIS STAYS APP-AGNOSTIC
 * ---------------------------------------------------------------------------
 * This file ships the *harness*: lifecycle (migrate → start → probe → assert →
 * teardown), the Verdict normalization, retry/fail classification, and a
 * supertest-style request helper. The two app-specific bits are isolated behind
 * clearly-marked TODOs:
 *   1. `startService()` — how to boot YOUR app and get a base URL.
 *   2. `criterionPlan()` — how each acceptance criterion maps to an HTTP probe.
 * Wire those two and every backend repo gets end-to-end verification for free.
 */

import {
  VerdictSchema,
  type CheckedCriterion,
  type Verdict,
  type WorkPacket,
} from "@harness/contracts";
import { promises as fs } from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import type { VerifyOptions } from "./types.js";

// ---------------------------------------------------------------------------
// supertest-style request layer
// ---------------------------------------------------------------------------
// We model the assertions the way `supertest` does, but keep the dependency
// *lazy* so this source-only package compiles without it installed. In a real
// run you'd `import request from "supertest"` and call `request(app)` against
// the in-process Express/Fastify app. Here we hit the booted server over a real
// socket via fetch(), which is equivalent for an out-of-process service and has
// zero extra deps.

interface ProbeResponse {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

interface ProbeRequest {
  readonly method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  readonly path: string; // e.g. "/api/login"
  readonly headers?: Record<string, string>;
  readonly body?: unknown;
}

async function probe(baseUrl: string, req: ProbeRequest): Promise<ProbeResponse> {
  const res = await fetch(new URL(req.path, baseUrl), {
    method: req.method,
    headers: {
      "content-type": "application/json",
      ...(req.headers ?? {}),
    },
    ...(req.body === undefined ? {} : { body: JSON.stringify(req.body) }),
  });

  const headers: Record<string, string> = {};
  res.headers.forEach((v, k) => {
    headers[k] = v;
  });

  const text = await res.text();
  let body: unknown = text;
  if ((headers["content-type"] ?? "").includes("application/json")) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }

  return { status: res.status, headers, body };
}

// ---------------------------------------------------------------------------
// Per-criterion plan: criterion text -> HTTP probe + assertion
// ---------------------------------------------------------------------------

/**
 * An `assert` that throws on failure. Throwing a `RetryableError` marks the
 * criterion (and run) as `retryable`; any other throw marks it `fail`.
 */
export class RetryableError extends Error {
  override readonly name = "RetryableError";
}

interface CriterionProbe {
  /** Request to send for this criterion. */
  readonly request: ProbeRequest;
  /**
   * Assert the response satisfies the criterion. Throw to fail.
   * Should check BOTH response schema (shape/status) AND business logic.
   */
  readonly assert: (res: ProbeResponse) => void;
}

/**
 * Map a single acceptance criterion to a concrete HTTP probe.
 *
 * ===========================  APP-SPECIFIC TODO #2  =========================
 * Replace this body with the mapping for YOUR service. The harness calls this
 * once per acceptanceCriterion. A few realistic patterns are shown so the file
 * is runnable as-is against any service that has a health endpoint.
 *
 * Strategies, in order of preference:
 *   (a) Structured criteria: if your intake encodes criteria as JSON
 *       (method/path/expectations), parse `criterion` and build the probe.
 *   (b) Keyword routing: match keywords ("login", "returns 404", "rejects
 *       duplicate email") to a known endpoint + assertion, as below.
 *   (c) LLM-assisted: hand `criterion` + the OpenAPI spec to a model and have
 *       it emit a probe. (Out of scope here; wire your own.)
 *
 * Return `null` to signal "I can't map this criterion to an HTTP probe" — the
 * harness records it as an un-checkable criterion (failed, with detail), which
 * is honest rather than silently green.
 * ===========================================================================
 */
export function criterionPlan(
  criterion: string,
  _packet: WorkPacket,
): CriterionProbe | null {
  const c = criterion.toLowerCase();

  // (b) Keyword routing examples ------------------------------------------------

  // "login succeeds with valid credentials"
  if (c.includes("login") && (c.includes("succeed") || c.includes("valid"))) {
    return {
      request: {
        method: "POST",
        // TODO: point at YOUR auth endpoint.
        path: "/api/login",
        body: {
          // TODO: seed these in your test DB migration/fixtures.
          email: "verify-user@example.com",
          password: "correct-horse-battery-staple",
        },
      },
      assert: (res) => {
        if (res.status !== 200) {
          throw new Error(`expected 200, got ${res.status}`);
        }
        const body = res.body as Record<string, unknown>;
        // Response SCHEMA assertion:
        if (typeof body !== "object" || body === null) {
          throw new Error("expected JSON object body");
        }
        if (typeof body["token"] !== "string" || (body["token"] as string).length === 0) {
          throw new Error("expected non-empty `token` string in response");
        }
        // BUSINESS LOGIC assertion: token should look like a JWT (3 dot-parts).
        if ((body["token"] as string).split(".").length !== 3) {
          throw new Error("`token` does not look like a JWT");
        }
      },
    };
  }

  // "login fails / is rejected with invalid credentials"
  if (c.includes("login") && (c.includes("fail") || c.includes("invalid") || c.includes("reject"))) {
    return {
      request: {
        method: "POST",
        path: "/api/login",
        body: { email: "verify-user@example.com", password: "wrong-password" },
      },
      assert: (res) => {
        if (res.status !== 401) {
          throw new Error(`expected 401 for bad credentials, got ${res.status}`);
        }
      },
    };
  }

  // Generic health/liveness criterion — also our default fallback "smoke" probe.
  if (c.includes("health") || c.includes("up") || c.includes("respond")) {
    return {
      request: {
        method: "GET",
        // TODO: point at YOUR health endpoint.
        path: "/health",
      },
      assert: (res) => {
        if (res.status !== 200) {
          throw new Error(`health check returned ${res.status}`);
        }
      },
    };
  }

  // Un-mappable criterion.
  return null;
}

// ---------------------------------------------------------------------------
// Service lifecycle
// ---------------------------------------------------------------------------

interface RunningService {
  readonly baseUrl: string;
  readonly stop: () => Promise<void>;
}

/** Find a free ephemeral TCP port. */
async function findEphemeralPort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, () => {
      const addr = srv.address();
      if (addr && typeof addr === "object") {
        const port = addr.port;
        srv.close(() => resolve(port));
      } else {
        srv.close(() => reject(new Error("could not allocate ephemeral port")));
      }
    });
  });
}

/** Poll until the service answers, or throw a RetryableError on timeout. */
async function waitForReady(baseUrl: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      // TODO: point at a cheap liveness path for your service if "/health" is wrong.
      const res = await fetch(new URL("/health", baseUrl), { method: "GET" });
      if (res.status < 500) return;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new RetryableError(
    `service did not become ready within ${timeoutMs}ms: ${String(lastErr)}`,
  );
}

/**
 * Bring up a TEST database and start the service against it.
 *
 * ===========================  APP-SPECIFIC TODO #1  =========================
 * Implement the two pieces below for YOUR service:
 *
 *   1. TEST DATABASE
 *      - Provision a throwaway DB (e.g. a fresh schema in a local Postgres, a
 *        testcontainers instance, or sqlite::memory:). Recommended: spin up via
 *        `@testcontainers/postgresql` so each run is hermetic.
 *      - Run migrations against it (e.g. `prisma migrate deploy`,
 *        `npm run db:migrate`, `flyway migrate`, ...).
 *      - Seed the fixtures referenced by criterionPlan() (e.g. the verify-user
 *        login row).
 *      - Export its URL as the env var your app reads (e.g. DATABASE_URL).
 *
 *   2. START COMMAND
 *      - Boot the service on `port` with that test DATABASE_URL, e.g.:
 *          spawn("node", ["dist/server.js"], {
 *            cwd: opts.workdir,
 *            env: { ...process.env, PORT: String(port), DATABASE_URL: testDbUrl, NODE_ENV: "test" },
 *          })
 *      - Return a `stop()` that kills the process AND tears down the test DB.
 *
 * The stub below allocates a port and assumes a server is already reachable at
 * it (so the file type-checks and the control flow is exercised). It throws a
 * RetryableError describing exactly what to wire — a missing app start is an
 * environment problem, not a code-under-test failure, hence retryable.
 * ===========================================================================
 */
async function startService(opts: VerifyOptions): Promise<RunningService> {
  const port = await findEphemeralPort();
  const baseUrl = `http://127.0.0.1:${port}`;

  // ---- TODO(app): provision + migrate + seed the TEST database here. ----
  // const testDbUrl = await startTestPostgres();           // e.g. testcontainers
  // await runMigrations(opts.workdir, testDbUrl);          // e.g. prisma migrate deploy
  // await seedFixtures(testDbUrl);                          // the verify-user row, etc.
  void opts; // opts.workdir is the checked-out branch to start from.

  // ---- TODO(app): start the server process bound to `port` + testDbUrl. ----
  // const child = spawn("node", ["dist/server.js"], {
  //   cwd: opts.workdir,
  //   stdio: "inherit",
  //   env: { ...process.env, PORT: String(port), DATABASE_URL: testDbUrl, NODE_ENV: "test" },
  // });
  // const stop = async () => { child.kill("SIGTERM"); await stopTestPostgres(); };

  // Until the two TODOs above are wired, fail-soft as RETRYABLE (env not ready),
  // never as a hard `fail` (which would wrongly blame the code under test).
  await waitForReady(baseUrl, 5_000); // throws RetryableError if nothing is listening.

  return {
    baseUrl,
    stop: async () => {
      /* TODO(app): kill the server process and tear down the test DB. */
    },
  };
}

// ---------------------------------------------------------------------------
// Verdict normalization
// ---------------------------------------------------------------------------

function buildVerdict(
  checked: CheckedCriterion[],
  artifactLinks: string[],
  statusHint: "pass" | "fail" | "retryable",
  summary: string,
  failureType: string | null,
): Verdict {
  const verdict: Verdict = {
    surface: "backend",
    status: statusHint,
    failureType,
    artifactLinks,
    summary,
    checkedCriteria: checked,
  };
  // Validate at the trust boundary — guarantees we hand downstream a clean shape.
  return VerdictSchema.parse(verdict);
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

/**
 * Verify a backend work packet end-to-end.
 *
 * @param packet  the original WorkPacket (acceptanceCriteria are the spec).
 * @param opts    workdir / artifactDir / timeouts.
 * @returns a normalized Verdict (surface: "backend").
 */
export async function verifyBackend(
  packet: WorkPacket,
  opts: VerifyOptions,
): Promise<Verdict> {
  const perCriterionTimeoutMs = opts.perCriterionTimeoutMs ?? 30_000;
  const artifactLinks: string[] = [];
  const checked: CheckedCriterion[] = [];

  await fs.mkdir(opts.artifactDir, { recursive: true });
  const logPath = path.join(opts.artifactDir, "backend-verify.log");
  const logLines: string[] = [`backend verify for packet ${packet.id} @ ${new Date().toISOString()}`];

  let service: RunningService | null = null;
  try {
    // --- Lifecycle: bring up service against the TEST database. ---
    service = await startService(opts);
    logLines.push(`service up at ${service.baseUrl}`);

    // --- Probe every acceptance criterion. ---
    for (let i = 0; i < packet.acceptanceCriteria.length; i++) {
      const criterion = packet.acceptanceCriteria[i] ?? "";
      const plan = criterionPlan(criterion, packet);

      if (plan === null) {
        checked.push({
          criterion,
          passed: false,
          detail:
            "No HTTP probe is mapped for this criterion (criterionPlan returned null). " +
            "Add a mapping in backend-verify.ts criterionPlan() or encode the criterion structurally.",
        });
        logLines.push(`[${i}] UNMAPPED: ${criterion}`);
        continue;
      }

      try {
        const res = await withTimeout(
          probe(service.baseUrl, plan.request),
          perCriterionTimeoutMs,
          `criterion ${i} probe`,
        );
        plan.assert(res);
        checked.push({
          criterion,
          passed: true,
          detail: `${plan.request.method} ${plan.request.path} -> ${res.status}; assertions passed`,
        });
        logLines.push(`[${i}] PASS: ${criterion}`);
      } catch (err) {
        if (err instanceof RetryableError) {
          // A transient/environmental failure mid-run — bubble up so the whole
          // run is classified retryable rather than a hard fail.
          throw err;
        }
        const msg = err instanceof Error ? err.message : String(err);
        checked.push({
          criterion,
          passed: false,
          detail: `${plan.request.method} ${plan.request.path}: ${msg}`,
        });
        logLines.push(`[${i}] FAIL: ${criterion} :: ${msg}`);
      }
    }

    // --- Aggregate. ---
    await flushLog(logPath, logLines, artifactLinks, opts);
    const anyChecked = checked.length > 0;
    const allPassed = anyChecked && checked.every((c) => c.passed);
    if (allPassed) {
      return buildVerdict(
        checked,
        artifactLinks,
        "pass",
        `All ${checked.length} acceptance criteria passed against the test database.`,
        null,
      );
    }
    const failedCount = checked.filter((c) => !c.passed).length;
    return buildVerdict(
      checked,
      artifactLinks,
      "fail",
      `${failedCount}/${checked.length} acceptance criteria failed during backend verification.`,
      "acceptance_criteria_failed",
    );
  } catch (err) {
    const retryable = err instanceof RetryableError;
    const msg = err instanceof Error ? err.message : String(err);
    logLines.push(`RUN ${retryable ? "RETRYABLE" : "FAIL"}: ${msg}`);
    await flushLog(logPath, logLines, artifactLinks, opts);
    return buildVerdict(
      checked,
      artifactLinks,
      retryable ? "retryable" : "fail",
      retryable
        ? `Backend verification could not run (transient/environmental): ${msg}`
        : `Backend verification crashed: ${msg}`,
      retryable ? "environment_unavailable" : "verifier_crash",
    );
  } finally {
    if (service) {
      try {
        await service.stop();
      } catch {
        /* best-effort teardown */
      }
    }
  }
}

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------

async function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function flushLog(
  logPath: string,
  lines: string[],
  artifactLinks: string[],
  opts: VerifyOptions,
): Promise<void> {
  await fs.writeFile(logPath, lines.join("\n") + "\n", "utf8");
  const link = opts.publishArtifact ? await opts.publishArtifact(logPath) : logPath;
  if (!artifactLinks.includes(link)) artifactLinks.push(link);
}
