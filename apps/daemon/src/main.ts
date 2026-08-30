import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { TicketRefSchema, type Run, type TicketRef } from "@harness/contracts";
import {
  advanceRun,
  FileRunStore,
  markRunFailed,
  startRun,
  type EngineContext,
} from "@harness/engine";
import {
  hasStatusLabel,
  LinearApiPort,
  MockLinearPort,
  modeFromLabels,
  STATUS_LABELS,
  type LinearPort,
} from "@harness/linear";
import { z } from "zod";

import { loadConfig, type DaemonConfig } from "./config.js";

/**
 * main.ts — the harness front door.
 *
 * One loop: find tickets a human labeled, start runs; re-poll runs parked on
 * the plan-approval gate. Everything interesting lives in @harness/engine —
 * this file is deliberately boring so swapping the trigger (webhooks, the
 * Linear Agents API) or the host (laptop → Fargate) touches nothing else.
 */

async function main(): Promise<void> {
  loadDotEnv();
  const config = loadConfig();
  const log = (line: string) => console.log(line);

  const linear: LinearPort = config.dryRun
    ? new MockLinearPort({ tickets: loadFixtureTickets() })
    : new LinearApiPort({
        apiKey: config.linearApiKey ?? "",
        teamKeys: config.teamKeys,
        log,
      });

  const store = new FileRunStore(config.runsDir);

  log(`harness daemon up — port=${linear.name} dryRun=${config.dryRun} runs=${config.runsDir}`);
  log(`  models: plan=${config.engine.models.planner} impl=${config.engine.models.implementer} review=${config.engine.models.reviewer}`);
  log(`  repos: ${Object.keys(config.repos).join(", ") || "(none configured!)"}`);

  let stopping = false;
  process.on("SIGINT", () => {
    stopping = true;
    log("\nshutting down after this tick…");
  });

  // In `once` mode (demo/CI) we tick fast and exit when everything settles.
  const interval = config.once ? 750 : config.pollIntervalMs;

  for (let tick = 0; !stopping; tick++) {
    try {
      const settled = await runTick(config, linear, store, log);
      if (config.once && settled && tick > 0) break;
    } catch (err) {
      // One bad tick (Linear hiccup, network) must never kill the daemon.
      log(`tick error: ${String(err)}`);
    }
    await sleep(interval);
  }

  if (config.once) printSummary(store, log);
}

/**
 * Statuses safe to resume on any tick: parked gates, plus the deterministic
 * tail of the pipeline (verify/review/ship reconstruct the diff from the
 * workspace's git state, so a restart between implement and ship loses
 * nothing). `planning`/`implementing` mean a model call died with the daemon —
 * those can't be resumed mid-thought, so they're failed once they're stale.
 */
const RESUMABLE_STATUSES = new Set(["queued", "awaiting_plan_approval", "verifying", "reviewing", "shipping"]);
const MID_MODEL_STATUSES = new Set(["planning", "implementing"]);
const STALE_AFTER_MS = 10 * 60 * 1000;

/** One poll cycle. Returns true when nothing is in flight or pending. */
async function runTick(
  config: DaemonConfig,
  linear: LinearPort,
  store: FileRunStore,
  log: (line: string) => void,
): Promise<boolean> {
  // 1. Resume parked/interrupted runs; fail runs a restart killed mid-model-call.
  let inFlight = 0;
  for (const run of store.list()) {
    if (isSettled(run)) continue;
    const ctx = contextFor(run.ticket.teamKey, config, linear, store, log);
    if (!ctx) continue;
    if (RESUMABLE_STATUSES.has(run.status)) {
      const resumed = await advanceRun(run, ctx);
      if (!isSettled(resumed)) inFlight++;
    } else if (
      MID_MODEL_STATUSES.has(run.status) &&
      Date.now() - Date.parse(run.updatedAt) > STALE_AFTER_MS
    ) {
      await markRunFailed(
        run,
        ctx,
        `The daemon restarted while this run was mid-\`${run.status}\` and the model call was lost. ` +
          "Partial work is preserved in the run bundle.",
      );
    } else {
      inFlight++;
    }
  }

  // 2. Start runs for newly labeled tickets.
  const tickets = await linear.findTriggeredTickets();
  for (const ticket of tickets) {
    const mode = modeFromLabels(ticket.labels);
    if (!mode || hasStatusLabel(ticket.labels)) continue;
    if (store.findActiveByTicket(ticket.identifier)) continue;

    const ctx = contextFor(ticket.teamKey, config, linear, store, log);
    if (!ctx) {
      log(`✖ ${ticket.identifier}: no repo configured for team "${ticket.teamKey}" — skipping`);
      await linear.comment(
        ticket.id,
        `🤖 **Harness** — no repository is configured for team \`${ticket.teamKey}\`. Add it to \`harness.config.json\` and remove the status label to retry.`,
      );
      await linear.setStatusLabel(ticket, STATUS_LABELS.failed);
      continue;
    }
    const run = await startRun(ticket, mode, ctx);
    if (!isSettled(run)) inFlight++;
  }

  return inFlight === 0 && tickets.length === 0;
}

function contextFor(
  teamKey: string,
  config: DaemonConfig,
  linear: LinearPort,
  store: FileRunStore,
  log: (line: string) => void,
): EngineContext | null {
  const repo = config.repos[teamKey] ?? config.repos["*"];
  if (!repo) return null;
  return { config: config.engine, repo, linear, store, log };
}

function isSettled(run: Run): boolean {
  return ["done", "failed", "rejected", "needs_human"].includes(run.status);
}

// ---------------------------------------------------------------------------

function loadFixtureTickets(): TicketRef[] {
  const path = resolve(
    process.env["HARNESS_FIXTURE"] ?? new URL("../fixtures/demo-ticket.json", import.meta.url).pathname,
  );
  const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
  return z.array(TicketRefSchema).parse(Array.isArray(raw) ? raw : [raw]);
}

function loadDotEnv(): void {
  try {
    process.loadEnvFile(".env");
  } catch {
    // no .env — fine, real env vars may already be set
  }
}

function printSummary(store: FileRunStore, log: (line: string) => void): void {
  log("\n══ run summary ═══════════════════════════════════════════════");
  for (const run of store.list()) {
    log(`  ${run.ticket.identifier}  ${run.status.padEnd(8)}  mode=${run.mode}  $${run.costUsd.toFixed(2)}`);
    log(`    bundle: ${store.runDir(run)}`);
    for (const stage of run.stages) {
      log(`      ${stage.status === "passed" ? "✓" : "✗"} ${stage.stage.padEnd(10)} ${stage.model ?? "deterministic"} — ${firstLine(stage.note)}`);
      for (const e of stage.evidence) {
        log(`          ${e.id} [${e.kind}] ${e.label}${e.path ? ` → ${e.path}` : ""}`);
      }
    }
    for (const gate of run.gates) {
      log(`      ⛩ ${gate.gate}: ${gate.decision} by ${gate.decidedBy}${gate.note ? ` ("${gate.note}")` : ""}`);
    }
  }
  log("══════════════════════════════════════════════════════════════");
}

function firstLine(s: string): string {
  return s.split("\n")[0] ?? s;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
