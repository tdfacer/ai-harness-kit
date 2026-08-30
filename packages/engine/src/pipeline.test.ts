import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { RunSchema, type TicketRef } from "@harness/contracts";
import { MockLinearPort, STATUS_LABELS } from "@harness/linear";

import { execOrThrow } from "./exec.js";
import { agentBranchName, cloneRepo, commitAll, createAgentBranch } from "./git.js";
import { buildRun } from "./intake.js";
import { advanceRun, startRun } from "./pipeline.js";
import { FileRunStore } from "./run-store.js";
import { DEFAULT_LIMITS, DEFAULT_MODELS, type EngineContext, type RepoTarget } from "./types.js";

/**
 * Integration tests for the state machine that owns the gates. Dry-run mode:
 * model calls are synthesized, but the git isolation, branch rails, verify
 * commands, evidence capture, policy checks, gate parking/resume, and revise
 * loops are all REAL — this is the pipeline the demo and production share.
 */

beforeAll(() => {
  process.env["GIT_AUTHOR_NAME"] = "test";
  process.env["GIT_AUTHOR_EMAIL"] = "test@local";
  process.env["GIT_COMMITTER_NAME"] = "test";
  process.env["GIT_COMMITTER_EMAIL"] = "test@local";
});

const tmpDirs: string[] = [];
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Harness {
  ctx: EngineContext;
  linear: MockLinearPort;
  store: FileRunStore;
  ticket: TicketRef;
  repo: RepoTarget;
}

async function makeHarness(opts: {
  labels?: string[];
  verifyCommands?: string[];
  gateReply?: { body: string; by: string } | null;
  maxReviseLoops?: number;
}): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), "pipeline-test-"));
  tmpDirs.push(root);

  // A real origin repo for the run to clone.
  const origin = join(root, "origin");
  await execOrThrow(["git", "init", "-q", "-b", "main", origin], { cwd: root });
  writeFileSync(join(origin, "README.md"), "# fixture\n");
  await execOrThrow(["git", "add", "-A"], { cwd: origin });
  await execOrThrow(["git", "commit", "-q", "-m", "init"], { cwd: origin });

  const repo: RepoTarget = {
    url: origin,
    baseBranch: "main",
    verifyCommands: opts.verifyCommands ?? ["test -f HARNESS_DEMO.md"],
    lintCommand: null,
  };
  const ticket: TicketRef = {
    id: "ticket-uuid-1",
    identifier: "TEST-7",
    title: "Add a HARNESS_DEMO.md note",
    description: "## Acceptance Criteria\n- [ ] A HARNESS_DEMO.md file exists",
    url: "https://linear.test/TEST-7",
    teamKey: "TEST",
    labels: opts.labels ?? ["agent"],
  };
  const linear = new MockLinearPort({
    tickets: [ticket],
    gateReply: opts.gateReply === undefined ? { body: "/approve ship it", by: "em" } : opts.gateReply,
    log: () => {},
  });
  const store = new FileRunStore(join(root, "runs"));
  const ctx: EngineContext = {
    config: {
      models: DEFAULT_MODELS,
      limits: DEFAULT_LIMITS,
      maxReviseLoops: opts.maxReviseLoops ?? 1,
      dryRun: true,
    },
    repo,
    linear,
    store,
    log: () => {},
  };
  return { ctx, linear, store, ticket, repo };
}

describe("implement mode (the default, human-gated)", () => {
  it("parks at the plan gate, resumes on /approve, runs to done with full audit trail", async () => {
    const h = await makeHarness({});

    // First advance: plan is produced and the run parks on the human.
    const parked = await startRun(h.ticket, "implement", h.ctx);
    expect(parked.status).toBe("awaiting_plan_approval");
    expect(parked.plan).not.toBeNull();
    expect(h.ticket.labels ?? []).toBeDefined();
    const thread1 = h.linear.threadFor(h.ticket.id).map((c) => c.body);
    expect(thread1.some((b) => b.includes("Waiting for approval"))).toBe(true);

    // Second advance: the (scripted) human approves; pipeline runs to done.
    const done = await advanceRun(parked, h.ctx);
    expect(done.status).toBe("done");

    // Gate audit trail: who approved, with what note.
    expect(done.gates).toHaveLength(1);
    expect(done.gates[0]).toMatchObject({
      gate: "plan_approval",
      decision: "approved",
      decidedBy: "em",
      note: "ship it",
    });

    // Stage records: plan → implement → verify → review → ship, all passed.
    expect(done.stages.map((s) => s.stage)).toEqual([
      "plan",
      "implement",
      "verify",
      "review",
      "ship",
    ]);
    expect(done.stages.every((s) => s.status === "passed")).toBe(true);

    // The verdict rules on the ticket's acceptance criteria with evidence.
    expect(done.verdict?.status).toBe("pass");
    expect(done.review?.verdict).toBe("approve");
    expect(done.branch).toBe(agentBranchName("TEST-7", done.id));

    // The persisted run.json round-trips through the contract schema.
    const reloaded = h.store.list().find((r) => r.id === done.id);
    expect(() => RunSchema.parse(reloaded)).not.toThrow();
  });

  it("a /reject ends the run as rejected and records the reason", async () => {
    const h = await makeHarness({ gateReply: { body: "/reject wrong approach", by: "em" } });
    const parked = await startRun(h.ticket, "implement", h.ctx);
    const rejected = await advanceRun(parked, h.ctx);
    expect(rejected.status).toBe("rejected");
    expect(rejected.gates[0]).toMatchObject({ decision: "rejected", note: "wrong approach" });
    // No implementation ever ran.
    expect(rejected.stages.map((s) => s.stage)).toEqual(["plan"]);
  });

  it("stays parked while nobody has answered the gate", async () => {
    const h = await makeHarness({ gateReply: null });
    const parked = await startRun(h.ticket, "implement", h.ctx);
    const stillParked = await advanceRun(parked, h.ctx);
    expect(stillParked.status).toBe("awaiting_plan_approval");
  });
});

describe("revise loop and failure floor", () => {
  it("failed verification triggers one revise loop, then fails the run", async () => {
    // The dry-run implementer writes HARNESS_DEMO.md; this command can never pass.
    const h = await makeHarness({
      verifyCommands: ["test -f DOES_NOT_EXIST"],
      gateReply: { body: "/approve", by: "em" },
    });
    const parked = await startRun(h.ticket, "implement", h.ctx);
    const failed = await advanceRun(parked, h.ctx);

    expect(failed.status).toBe("failed");
    expect(failed.reviseCount).toBe(1);
    // implement and verify each ran twice (original + one revise loop).
    expect(failed.stages.filter((s) => s.stage === "implement")).toHaveLength(2);
    expect(failed.stages.filter((s) => s.stage === "verify")).toHaveLength(2);
    // It never shipped.
    expect(failed.stages.some((s) => s.stage === "ship")).toBe(false);
    expect(failed.prUrl).toBeNull();
  });
});

describe("analyze and plan modes", () => {
  it("analyze posts findings and finishes without touching git state", async () => {
    const h = await makeHarness({ labels: ["agent:analyze"] });
    const run = await startRun(h.ticket, "analyze", h.ctx);
    expect(run.status).toBe("done");
    expect(run.stages.map((s) => s.stage)).toEqual(["analyze"]);
    expect(run.branch).toBeNull();
    const thread = h.linear.threadFor(h.ticket.id).map((c) => c.body);
    expect(thread.some((b) => b.includes("analysis"))).toBe(true);
  });

  it("plan mode stops after posting the plan", async () => {
    const h = await makeHarness({ labels: ["agent:plan"] });
    const run = await startRun(h.ticket, "plan", h.ctx);
    expect(run.status).toBe("done");
    expect(run.stages.map((s) => s.stage)).toEqual(["plan"]);
    expect(run.branch).toBeNull();
  });

  it("auto mode records an auto_approved gate and runs straight to done", async () => {
    const h = await makeHarness({ labels: ["agent:auto"], gateReply: null });
    const run = await startRun(h.ticket, "auto", h.ctx);
    expect(run.status).toBe("done");
    expect(run.gates[0]).toMatchObject({ gate: "plan_approval", decision: "auto_approved", decidedBy: "policy" });
  });
});

describe("crash recovery", () => {
  it("resumes a run stranded in `verifying` by reconstructing the diff from the workspace", async () => {
    const h = await makeHarness({ gateReply: null });

    // Simulate the state a crash leaves behind: workspace cloned, agent branch
    // created, the change committed — but the run record says `verifying` and
    // the in-memory diff is gone (it was a local variable in the dead process).
    const run = buildRun(h.ticket, "implement", h.repo);
    h.store.save(run);
    const workspace = h.store.workspaceDir(run);
    await cloneRepo(h.repo.url, workspace, h.store.runDir(run));
    const branch = agentBranchName(run.ticket.identifier, run.id);
    await createAgentBranch(workspace, "main", branch);
    writeFileSync(join(workspace, "HARNESS_DEMO.md"), "recovered work\n");
    await commitAll(workspace, "implementation before the crash");
    run.branch = branch;
    run.status = "verifying";
    h.store.save(run);

    const resumed = await advanceRun(run, h.ctx);
    expect(resumed.status).toBe("done");
    expect(resumed.events.some((e) => e.kind === "recovered")).toBe(true);
    expect(resumed.verdict?.status).toBe("pass");
    expect(resumed.stages.map((s) => s.stage)).toEqual(["verify", "review", "ship"]);
  });

  it("fails cleanly when the workspace is gone and the diff cannot be rebuilt", async () => {
    const h = await makeHarness({ gateReply: null });
    const run = buildRun(h.ticket, "implement", h.repo);
    run.status = "verifying"; // no workspace, no branch
    h.store.save(run);

    const resumed = await advanceRun(run, h.ctx);
    expect(resumed.status).toBe("failed");
    expect(resumed.events.at(-1)?.message).toMatch(/could not reconstruct/);
  });
});

describe("status labels follow the run", () => {
  it("walks working → awaiting-approval → done on the happy path", async () => {
    const h = await makeHarness({});
    const labelsSeen: string[] = [];
    const realSet = h.linear.setStatusLabel.bind(h.linear);
    h.linear.setStatusLabel = async (ticket, label) => {
      if (label) labelsSeen.push(label);
      return realSet(ticket, label);
    };
    const parked = await startRun(h.ticket, "implement", h.ctx);
    await advanceRun(parked, h.ctx);
    expect(labelsSeen).toEqual([
      STATUS_LABELS.working,
      STATUS_LABELS.awaitingApproval,
      STATUS_LABELS.done,
    ]);
  });
});
