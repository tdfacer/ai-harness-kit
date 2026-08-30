import { describe, expect, it } from "vitest";

import { parseDiff } from "./diff.js";
import {
  filesChangedSanity,
  lintClean,
  noSecretsInDiff,
  prDescriptionExists,
  runPolicyChecks,
  testsPresent,
} from "./policy-checks.js";

/**
 * The deterministic policy gate is the review stage's floor — the part that
 * cannot be argued with. These tests pin its behavior against a corpus of
 * known-good and known-bad diffs.
 */

function diffFor(path: string, addedLines: string[], opts: { isNew?: boolean } = {}): string {
  return [
    `diff --git a/${path} b/${path}`,
    ...(opts.isNew ? ["new file mode 100644"] : []),
    `--- ${opts.isNew ? "/dev/null" : `a/${path}`}`,
    `+++ b/${path}`,
    "@@ -0,0 +1 @@",
    ...addedLines.map((l) => `+${l}`),
  ].join("\n");
}

const join = (...diffs: string[]) => diffs.join("\n");

describe("noSecretsInDiff", () => {
  const SECRET_CASES: Array<[label: string, line: string]> = [
    ["AWS access key id", 'const key = "AKIAIOSFODNN7EXAMPLE";'],
    ["GitHub token", "token: ghp_abcdefghijklmnopqrstuvwxyz0123456789"],
    ["private key block", "-----BEGIN RSA PRIVATE KEY-----"],
    ["Slack token", ["SLACK=x", "oxb-12345678901-abcdefghijklmnop"].join("")],
    ["Stripe secret", 'stripe = "sk_live_abcdefghijklmnop1234"'],
    ["generic assignment", 'api_key = "super-secret-value-12345"'],
  ];

  for (const [label, line] of SECRET_CASES) {
    it(`flags: ${label}`, () => {
      const check = noSecretsInDiff(parseDiff(diffFor("src/config.ts", [line])));
      expect(check.passed).toBe(false);
    });
  }

  it("passes a normal diff", () => {
    const check = noSecretsInDiff(
      parseDiff(diffFor("src/foo.ts", ['const greeting = "hello";', "export default greeting;"])),
    );
    expect(check.passed).toBe(true);
  });

  it("ignores secrets on REMOVED lines (deleting a secret is good)", () => {
    const diff = [
      "diff --git a/src/config.ts b/src/config.ts",
      "--- a/src/config.ts",
      "+++ b/src/config.ts",
      "@@ -1 +1 @@",
      '-const key = "AKIAIOSFODNN7EXAMPLE";',
      "+const key = process.env.AWS_KEY;",
    ].join("\n");
    expect(noSecretsInDiff(parseDiff(diff)).passed).toBe(true);
  });
});

describe("testsPresent", () => {
  it("fails when source changed but no test did", () => {
    const check = testsPresent(parseDiff(diffFor("src/service.ts", ["export const x = 1;"])));
    expect(check.passed).toBe(false);
  });

  it("passes when a matching test change rides along", () => {
    const diff = join(
      diffFor("src/service.ts", ["export const x = 1;"]),
      diffFor("src/service.test.ts", ["it('x', () => {});"]),
    );
    expect(testsPresent(parseDiff(diff)).passed).toBe(true);
  });

  it("passes docs-only changes (no tests required)", () => {
    expect(testsPresent(parseDiff(diffFor("README.md", ["docs"]))).passed).toBe(true);
  });
});

describe("filesChangedSanity", () => {
  it("fails an empty diff", () => {
    expect(filesChangedSanity(parseDiff(""), {}).passed).toBe(false);
  });

  it("fails a runaway blast radius", () => {
    const big = join(...Array.from({ length: 61 }, (_, i) => diffFor(`src/f${i}.ts`, ["x"])));
    expect(filesChangedSanity(parseDiff(big), {}).passed).toBe(false);
  });

  it("respects a configured threshold", () => {
    const three = join(...Array.from({ length: 3 }, (_, i) => diffFor(`src/f${i}.ts`, ["x"])));
    expect(filesChangedSanity(parseDiff(three), { maxChangedFiles: 2 }).passed).toBe(false);
    expect(filesChangedSanity(parseDiff(three), { maxChangedFiles: 3 }).passed).toBe(true);
  });
});

describe("prDescriptionExists", () => {
  it("requires a description for a non-trivial change", () => {
    const diff = parseDiff(diffFor("src/big.ts", Array.from({ length: 30 }, (_, i) => `line ${i}`)));
    expect(prDescriptionExists(diff, { prDescription: "" }).passed).toBe(false);
    expect(
      prDescriptionExists(diff, { prDescription: "Adds the widget per TEST-7's plan." }).passed,
    ).toBe(true);
  });

  it("waives trivial single-file diffs", () => {
    const diff = parseDiff(diffFor("src/tiny.ts", ["one line"]));
    expect(prDescriptionExists(diff, { prDescription: "" }).passed).toBe(true);
  });
});

describe("lintClean", () => {
  it("skips (passing) when no lint command is configured", async () => {
    const check = await lintClean({});
    expect(check.passed).toBe(true);
    expect(check.detail).toMatch(/skipped/i);
  });

  it("fails on a non-zero lint exit and surfaces the tail", async () => {
    const check = await lintClean(
      { repoRoot: "/tmp", lintCommand: ["lint"] },
      async () => ({ exitCode: 1, stdout: "", stderr: "src/x.ts:1 no-unused-vars" }),
    );
    expect(check.passed).toBe(false);
    expect(check.detail).toMatch(/no-unused-vars/);
  });

  it("passes on exit 0", async () => {
    const check = await lintClean(
      { repoRoot: "/tmp", lintCommand: ["lint"] },
      async () => ({ exitCode: 0, stdout: "clean", stderr: "" }),
    );
    expect(check.passed).toBe(true);
  });
});

describe("runPolicyChecks (the full gate)", () => {
  it("a clean change with tests and a description passes every check", async () => {
    const diff = join(
      diffFor("src/feature.ts", ["export const feature = () => 42;"]),
      diffFor("src/feature.test.ts", ["it('answers', () => expect(feature()).toBe(42));"]),
    );
    const checks = await runPolicyChecks(diff, {
      prDescription: "Implements the answer feature per the approved plan.",
    });
    expect(checks.map((c) => c.name)).toEqual([
      "files-changed-sanity",
      "tests-present",
      "no-secrets-in-diff",
      "lint-clean",
      "pr-description-exists",
    ]);
    expect(checks.every((c) => c.passed)).toBe(true);
  });

  it("a secret-bearing, test-free change fails the right checks", async () => {
    const diff = diffFor("src/leak.ts", ['const k = "AKIAIOSFODNN7EXAMPLE";']);
    const checks = await runPolicyChecks(diff, { prDescription: "totally fine change, promise" });
    const byName = Object.fromEntries(checks.map((c) => [c.name, c.passed]));
    expect(byName["no-secrets-in-diff"]).toBe(false);
    expect(byName["tests-present"]).toBe(false);
    expect(byName["files-changed-sanity"]).toBe(true);
  });
});
