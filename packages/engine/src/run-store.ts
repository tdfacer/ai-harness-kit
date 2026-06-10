import { mkdirSync, readdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

import { RunSchema, type Run } from "@harness/contracts";

/**
 * run-store.ts — file-backed run persistence. One directory per run:
 *
 *   <runsDir>/<TICKET>-<id8>/
 *     run.json        ← the contract `Run` (status, gates, stages, costs)
 *     artifacts/      ← plan.json, verdict.json, review.json, diff.patch, …
 *     evidence/       ← e01-*.txt command transcripts etc.
 *     workspace/      ← the isolated clone the implementer worked in
 *
 * The directory IS the proof-of-work bundle: a human (or a future S3 uploader)
 * can open one folder and see everything the run claimed and the evidence
 * behind each claim. Survives daemon restarts; greppable; no DB for the POC.
 */

export interface RunStore {
  save(run: Run): void;
  list(): Run[];
  /** Most recent non-terminal run for a ticket identifier, or null. */
  findActiveByTicket(identifier: string): Run | null;
  /** Absolute path of the run's directory. */
  runDir(run: Run): string;
  /** Absolute path of the run's isolated workspace (clone target). */
  workspaceDir(run: Run): string;
  /** Write artifacts/<name>; returns the run-dir-relative path. */
  writeArtifact(run: Run, name: string, content: string): string;
  /** Write evidence/<name>; returns the run-dir-relative path. */
  writeEvidence(run: Run, name: string, content: string): string;
}

/**
 * Statuses that do NOT block a new run for the same ticket. `needs_human` is
 * here deliberately: the documented re-trigger gesture is "answer the question,
 * remove the status label", which starts a FRESH run against the edited ticket.
 */
const SETTLED: ReadonlySet<Run["status"]> = new Set(["done", "failed", "rejected", "needs_human"]);

export class FileRunStore implements RunStore {
  constructor(private readonly runsDir: string) {
    mkdirSync(runsDir, { recursive: true });
  }

  runDir(run: Run): string {
    return join(this.runsDir, `${run.ticket.identifier}-${run.id.slice(0, 8)}`);
  }

  workspaceDir(run: Run): string {
    return join(this.runDir(run), "workspace");
  }

  save(run: Run): void {
    run.updatedAt = new Date().toISOString();
    const dir = this.runDir(run);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "run.json"), JSON.stringify(run, null, 2));
  }

  list(): Run[] {
    if (!existsSync(this.runsDir)) return [];
    const runs: Run[] = [];
    for (const entry of readdirSync(this.runsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const file = join(this.runsDir, entry.name, "run.json");
      if (!existsSync(file)) continue;
      try {
        runs.push(RunSchema.parse(JSON.parse(readFileSync(file, "utf8"))));
      } catch {
        // A corrupt run.json must not take the daemon down; skip it.
      }
    }
    return runs.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  findActiveByTicket(identifier: string): Run | null {
    const candidates = this.list().filter(
      (r) => r.ticket.identifier === identifier && !SETTLED.has(r.status),
    );
    return candidates[candidates.length - 1] ?? null;
  }

  writeArtifact(run: Run, name: string, content: string): string {
    return this.writeUnder(run, "artifacts", name, content);
  }

  writeEvidence(run: Run, name: string, content: string): string {
    return this.writeUnder(run, "evidence", name, content);
  }

  private writeUnder(run: Run, sub: string, name: string, content: string): string {
    const dir = join(this.runDir(run), sub);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, name), content);
    return join(sub, name);
  }
}
