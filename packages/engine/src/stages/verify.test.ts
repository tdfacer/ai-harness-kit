import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, afterEach } from "vitest";
import type { Run, Verdict } from "@harness/contracts";

import { execOrThrow } from "../exec.js";
import { buildRun } from "../intake.js";
import { FileRunStore } from "../run-store.js";
import { DEFAULT_LIMITS, DEFAULT_MODELS, type EngineContext, type RepoTarget } from "../types.js";
import { applyVerificationFloor, runVerifyStage } from "./verify.js";

/**
 * Tests for the single most important guarantee in the harness:
 * A FAILED VERIFY COMMAND CAN NEVER BECOME A PASSING VERDICT.
 */

const passVerdict = (over: Partial<Verdict> = {}): Verdict => ({
  surface: "backend",
  status: "pass",
  failureType: null,
  artifactLinks: [],
  summary: "looks great",
  checkedCriteria: [{ criterion: "it works", passed: true, detail: "trust me" }],
  ...over,
});

describe("applyVerificationFloor", () => {
  it("overrides a pass verdict to fail when any command exited non-zero", () => {
    const result = applyVerificationFloor(passVerdict(), [{ exitCode: 0 }, { exitCode: 1 }]);
    expect(result.status).toBe("fail");
    expect(result.failureType).toBe("verify_command_failed");
    expect(result.summary).toMatch(/OVERRIDDEN BY HARNESS/);
  });

  it("keeps a pass verdict when every command exited zero", () => {
    const result = applyVerificationFloor(passVerdict(), [{ exitCode: 0 }, { exitCode: 0 }]);
    expect(result.status).toBe("pass");
    expect(result.summary).not.toMatch(/OVERRIDDEN/);
  });

  it("keeps a pass verdict when there were no commands at all", () => {
    expect(applyVerificationFloor(passVerdict(), []).status).toBe("pass");
  });

  it("leaves fail/retryable verdicts untouched (never upgrades)", () => {
    const fail = passVerdict({ status: "fail", failureType: "tests_failed" });
    expect(applyVerificationFloor(fail, [{ exitCode: 0 }])).toEqual(fail);
    const retryable = passVerdict({ status: "retryable" });
    expect(applyVerificationFloor(retryable, [{ exitCode: 1 }]).status).toBe("retryable");
  });

  it("preserves an existing failureType when overriding", () => {
    const verdict = passVerdict({ failureType: "custom_reason" });
    expect(applyVerificationFloor(verdict, [{ exitCode: 2 }]).failureType).toBe("custom_reason");
  });
});

describe("runVerifyStage (dry-run integration: real commands, real evidence)", () => {
  const tmpDirs: string[] = [];
  afterEach(() => {
    for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  async function makeCtxAndRun(verifyCommands: string[]): Promise<{ ctx: EngineContext; run: Run }> {
    const root = mkdtempSync(join(tmpdir(), "verify-test-"));
    tmpDirs.push(root);
    const repo: RepoTarget = {
      url: "unused-in-this-test",
      baseBranch: "main",
      verifyCommands,
      lintCommand: null,
    };
    const store = new FileRunStore(join(root, "runs"));
    const ctx: EngineContext = {
      config: { models: DEFAULT_MODELS, limits: DEFAULT_LIMITS, maxReviseLoops: 1, dryRun: true },
      repo,
      linear: {
        name: "test",
        findTriggeredTickets: async () => [],
        comment: async () => {},
        setStatusLabel: async () => {},
        findGateCommand: async () => null,
      },
      store,
      log: () => {},
    };
    const run = buildRun(
      {
        id: "t1",
        identifier: "TEST-1",
        title: "test ticket",
        description: "## Acceptance Criteria\n- [ ] criterion one\n- [ ] criterion two",
        url: "https://example.test",
        teamKey: "TEST",
        labels: ["agent"],
      },
      "implement",
      repo,
    );
    store.save(run);
    // Give the verify commands a real cwd to run in.
    await execOrThrow(["mkdir", "-p", store.workspaceDir(run)], { cwd: root });
    return { ctx, run };
  }

  const fakeDiff = { patch: "x", stat: "1 file changed", isEmpty: false };

  it("passing commands → pass verdict, one ruling per criterion, evidence on disk", async () => {
    const { ctx, run } = await makeCtxAndRun(["true", "echo ok"]);
    const verdict = await runVerifyStage(run, ctx, fakeDiff);
    expect(verdict?.status).toBe("pass");
    expect(verdict?.checkedCriteria.map((c) => c.criterion)).toEqual([
      "criterion one",
      "criterion two",
    ]);
    const stage = run.stages.find((s) => s.stage === "verify");
    expect(stage?.status).toBe("passed");
    expect(stage?.evidence.filter((e) => e.kind === "command")).toHaveLength(2);
    expect(stage?.evidence.every((e) => e.exitCode === 0)).toBe(true);
  });

  it("a failing command → fail verdict, evidence records the exit code", async () => {
    const { ctx, run } = await makeCtxAndRun(["true", "false"]);
    const verdict = await runVerifyStage(run, ctx, fakeDiff);
    expect(verdict?.status).toBe("fail");
    expect(verdict?.failureType).toBe("verify_command_failed");
    const stage = run.stages.find((s) => s.stage === "verify");
    expect(stage?.status).toBe("failed");
    expect(stage?.evidence.map((e) => e.exitCode)).toEqual([0, 1]);
    expect(run.verdict?.status).toBe("fail");
  });
});
