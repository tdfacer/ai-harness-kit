import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

import { z } from "zod";

import {
  DEFAULT_LIMITS,
  DEFAULT_MODELS,
  type EngineConfig,
  type RepoTarget,
} from "@harness/engine";

/**
 * config.ts — daemon configuration: a `harness.config.json` file (the
 * team→repo routing table, model roster, budgets) plus a few env vars
 * (secrets and run-mode switches stay out of the JSON).
 *
 *   HARNESS_CONFIG     path to harness.config.json   (default ./harness.config.json)
 *   HARNESS_RUNS_DIR   where run bundles live        (default ~/.harness/runs)
 *   HARNESS_DRY_RUN=1  offline mode: mock Linear, synthesized model outputs,
 *                      everything deterministic (git, commands, gates) real
 *   HARNESS_ONCE=1     tick until all runs settle, then exit (demo/CI)
 *   LINEAR_API_KEY     required unless HARNESS_DRY_RUN=1
 *   ANTHROPIC_API_KEY  required unless HARNESS_DRY_RUN=1
 */

const RepoConfigSchema = z.object({
  url: z.string().min(1),
  baseBranch: z.string().default("main"),
  /** Human-authored proof commands (tests/typecheck/build) run by the engine. */
  verifyCommands: z.array(z.string()).default([]),
  lintCommand: z.array(z.string()).nullable().default(null),
});

const HarnessConfigSchema = z.object({
  linear: z
    .object({ teamKeys: z.array(z.string()).default([]) })
    .default({ teamKeys: [] }),
  /** team key → repo. The POC's whole routing table. */
  repos: z.record(z.string(), RepoConfigSchema),
  models: z
    .object({
      planner: z.string().optional(),
      implementer: z.string().optional(),
      verifier: z.string().optional(),
      reviewer: z.string().optional(),
      analyst: z.string().optional(),
    })
    .default({}),
  maxReviseLoops: z.number().int().min(0).default(1),
  pollIntervalMs: z.number().int().min(1_000).default(30_000),
});

export interface DaemonConfig {
  engine: EngineConfig;
  repos: Record<string, RepoTarget>;
  teamKeys: string[];
  pollIntervalMs: number;
  runsDir: string;
  dryRun: boolean;
  once: boolean;
  linearApiKey: string | null;
}

export function loadConfig(): DaemonConfig {
  const dryRun = process.env["HARNESS_DRY_RUN"] === "1";
  const configPath = resolve(process.env["HARNESS_CONFIG"] ?? "harness.config.json");
  const raw = HarnessConfigSchema.parse(JSON.parse(readFileSync(configPath, "utf8")));

  const models = { ...DEFAULT_MODELS, ...stripUndefined(raw.models) };
  if (models.reviewer === models.implementer) {
    console.warn(
      `⚠ reviewer model (${models.reviewer}) equals implementer model — ` +
        "the independent-review guard is weaker when a model grades its own family. " +
        "Configure a different `models.reviewer` in harness.config.json.",
    );
  }

  const repos: Record<string, RepoTarget> = {};
  for (const [teamKey, repo] of Object.entries(raw.repos)) {
    repos[teamKey] = {
      url: repo.url,
      baseBranch: repo.baseBranch,
      verifyCommands: repo.verifyCommands,
      lintCommand: repo.lintCommand,
    };
  }

  const linearApiKey = process.env["LINEAR_API_KEY"] ?? null;
  if (!dryRun && !linearApiKey) {
    throw new Error("LINEAR_API_KEY is required (or set HARNESS_DRY_RUN=1 for offline mode)");
  }
  if (!dryRun && !process.env["ANTHROPIC_API_KEY"] && !process.env["CLAUDE_CODE_USE_BEDROCK"]) {
    throw new Error(
      "ANTHROPIC_API_KEY (or CLAUDE_CODE_USE_BEDROCK=1) is required (or set HARNESS_DRY_RUN=1)",
    );
  }

  return {
    engine: {
      models,
      limits: DEFAULT_LIMITS,
      maxReviseLoops: raw.maxReviseLoops,
      dryRun,
    },
    repos,
    teamKeys: raw.linear.teamKeys,
    pollIntervalMs: raw.pollIntervalMs,
    runsDir: expandHome(process.env["HARNESS_RUNS_DIR"] ?? "~/.harness/runs"),
    dryRun,
    once: process.env["HARNESS_ONCE"] === "1",
    linearApiKey,
  };
}

function expandHome(path: string): string {
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  return isAbsolute(path) ? path : resolve(path);
}

function stripUndefined<T extends Record<string, string | undefined>>(obj: T): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj)) if (v !== undefined) out[k] = v;
  return out;
}
