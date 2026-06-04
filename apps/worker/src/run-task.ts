import { query } from "@anthropic-ai/claude-agent-sdk";
import {
  IntentPresetSchema,
  WorkPacketSchema,
  type IntentPreset,
  type TaskStatus,
  type Verdict,
  type WorkPacket,
} from "@harness/contracts";

import { presetToOptions } from "./preset-to-options.js";
import {
  askHuman,
  classifyFailure,
  resetFailureHistory,
  type SupervisorClient,
} from "./supervisor-hook.js";
import {
  commitAll,
  createAgentBranch,
  openDraftPr,
  push,
  type GitContext,
  type GitRunner,
} from "./git.js";

/**
 * run-task — the worker's main loop. The "dumb runner".
 *
 * One process = one task. Lifecycle:
 *   1. Fetch the WorkPacket + IntentPreset from the orchestrator (validate at
 *      the trust boundary with the contract schemas).
 *   2. Set up the isolated workspace: clone the repo, create an `agent/<ticket>-`
 *      branch (git.ts enforces the prefix; refuses protected branches).
 *   3. Build agent SDK options from the preset (preset-to-options.ts — the
 *      allowlist is the blast-radius control).
 *   4. Run the agent with incremental-commit guidance. Classify any failure
 *      (transient / persistent / cycling); a cycling failure escalates to a
 *      human BEFORE the budget is exhausted.
 *   5. On a successful run, hand off to verification (@harness/verify). A `fail`
 *      verdict blocks the PR.
 *   6. If verified, push and open a DRAFT PR (agents open PRs, never merge).
 *   7. Report status + cost back to the orchestrator at every transition.
 *
 * This file is intentionally thin: it orchestrates well-tested helpers and the
 * SDK. It is meant to be replaceable — swap the SDK, swap git for another VCS,
 * and the contract surface (WorkPacket/IntentPreset/Verdict) stays put.
 */

export interface RunTaskDeps {
  /** Orchestrator client config (base url, task id, api key). */
  supervisor: SupervisorClient;
  /** Absolute path to the writable workspace root (e.g. /workspace). */
  workspaceRoot: string;
  /** Shell runner used for git/gh (and clone). Real impl shells out via execa. */
  runner: GitRunner;
  /** Abort signal so the orchestrator can cancel the run. */
  signal: AbortSignal;
  /** Log sink. CloudWatch stream name = task id; entrypoint wires this. */
  log: (line: string) => void;
  /**
   * Dry-run: skip the real Claude Agent SDK call (and pair with a mock
   * GitRunner) so the WHOLE pipeline — fetch work → "run" → verify → push →
   * open draft PR → report back — executes offline with no ANTHROPIC_API_KEY,
   * no real repo, and no gh auth. The branch/protected-branch/draft-only guards
   * still run, so the safety model is exercised too. See entrypoint HARNESS_DRY_RUN.
   */
  dryRun?: boolean;
}

export interface RunTaskResult {
  status: TaskStatus;
  costUsd: number;
  prUrl: string | null;
  verdict: Verdict | null;
  /** The agent's final output text — the deliverable for read-only intents. */
  result: string | null;
}

/** Maximum retries for a transient failure before we give up. */
const MAX_TRANSIENT_RETRIES = 3;

/** Fake cost reported for a dry-run "agent" pass (no real spend). */
const DRY_RUN_COST_USD = 0.0123;

export async function runTask(deps: RunTaskDeps): Promise<RunTaskResult> {
  resetFailureHistory();
  const { supervisor, workspaceRoot, runner, signal, log } = deps;

  // --- 1. Fetch packet + preset, validate at the trust boundary ----------
  const { packet, preset } = await fetchWorkAndPreset(supervisor, log);
  await report(supervisor, "planning", 0, log);

  const ticket = packet.id;
  const baseBranch = packet.branch ?? "main";
  const workspace = `${workspaceRoot}/${ticket}`;

  // --- 2. Workspace setup: clone + prefixed branch -----------------------
  const gitCtx: GitContext = { runner, workspace, ticket };
  await setUpWorkspace(packet, gitCtx, baseBranch, log);

  // --- 3. Build SDK options (allowlist = blast-radius control) -----------
  const options = presetToOptions(preset, workspace, signal);

  // --- 4. Run the agent with retry/classification ------------------------
  await report(supervisor, "running", 0, log);
  const prompt = buildPrompt(packet, preset);

  let costUsd = 0;
  let resultText: string | null = null;
  let transientRetries = 0;
  let ran = false;

  while (!ran) {
    try {
      if (deps.dryRun) {
        log("[dry-run] skipping Claude Agent SDK; simulating a successful agent pass (no API key needed)");
        log(`[dry-run] prompt the agent WOULD receive:\n${prompt}`);
        costUsd += DRY_RUN_COST_USD;
        resultText = `[dry-run] simulated agent output for intent "${preset.intent}". (Set a real run to get the agent's actual answer.)`;
      } else {
        const out = await runAgentOnce(prompt, options, supervisor, log);
        costUsd += out.costUsd;
        resultText = out.resultText;
      }
      ran = true;
    } catch (err) {
      const kind = classifyFailure(err);
      log(`agent run failed (${kind}): ${describe(err)}`);

      if (kind === "cycling") {
        // Escalate BEFORE the budget is exhausted — do not keep paying to
        // repeat the same mistake.
        await report(supervisor, "awaiting_human", costUsd, log);
        const { answer } = await askHuman(
          supervisor,
          `I keep hitting the same error and may be stuck in a loop: ${describe(err)}. How should I proceed?`,
        );
        log(`human guidance received, retrying with it: ${answer}`);
        await report(supervisor, "running", costUsd, log);
        // Fold the human's answer into the next attempt.
        options.systemPrompt = appendGuidance(options.systemPrompt, answer);
        continue;
      }

      if (kind === "transient" && transientRetries < MAX_TRANSIENT_RETRIES) {
        transientRetries += 1;
        const backoffMs = 1_000 * 2 ** transientRetries;
        log(`transient failure; retry ${transientRetries}/${MAX_TRANSIENT_RETRIES} after ${backoffMs}ms`);
        await sleep(backoffMs);
        continue;
      }

      // persistent, or transient retries exhausted → fail the task.
      await report(supervisor, "failed", costUsd, log, { result: resultText });
      return { status: "failed", costUsd, prUrl: null, verdict: null, result: resultText };
    }
  }

  // Make sure any uncommitted work is captured (the agent commits incrementally,
  // but this catches a final unsaved edit).
  await commitAll(gitCtx, `chore(agent): final commit for ${ticket}`);

  // --- 5. Verification handoff (@harness/verify) -------------------------
  await report(supervisor, "verifying", costUsd, log);
  const verdict = await verify(packet, workspace, log);
  if (verdict.status !== "pass") {
    log(`verification did not pass (status=${verdict.status}); blocking PR.`);
    await report(supervisor, "failed", costUsd, log, { verdict, prUrl: null, result: resultText });
    return { status: "failed", costUsd, prUrl: null, verdict, result: resultText };
  }

  // --- 6. Push + open DRAFT PR (only if the preset allows it) ------------
  if (!preset.canOpenPr) {
    log("preset does not allow opening a PR; finishing without a PR.");
    await report(supervisor, "completed", costUsd, log, { verdict, prUrl: null, result: resultText });
    return { status: "completed", costUsd, prUrl: null, verdict, result: resultText };
  }

  const branch = gitBranchName(ticket);
  await push(gitCtx, branch);
  const pr = await openDraftPr(gitCtx, {
    headBranch: branch,
    baseBranch,
    title: prTitle(packet),
    body: prBody(packet, verdict),
  });
  log(`opened draft PR: ${pr.url}`);

  await report(supervisor, "completed", costUsd, log, { verdict, prUrl: pr.url, result: resultText });
  return { status: "completed", costUsd, prUrl: pr.url, verdict, result: resultText };
}

// ---------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------

interface WorkAndPreset {
  packet: WorkPacket;
  preset: IntentPreset;
}

async function fetchWorkAndPreset(
  supervisor: SupervisorClient,
  log: (line: string) => void,
): Promise<WorkAndPreset> {
  log("fetching work packet + preset from orchestrator");
  const res = await fetch(
    new URL(`/api/tasks/${supervisor.taskId}/work`, supervisor.baseUrl),
    { headers: { "x-api-key": supervisor.apiKey } },
  );
  if (!res.ok) {
    throw new Error(`fetch work failed: ${res.status} ${await res.text()}`);
  }
  const raw = (await res.json()) as { packet: unknown; preset: unknown };
  // Validate at the trust boundary — never trust the wire shape.
  const packet = WorkPacketSchema.parse(raw.packet);
  const preset = IntentPresetSchema.parse(raw.preset);
  if (preset.intent !== packet.intent) {
    throw new Error(
      `preset/packet intent mismatch: packet=${packet.intent} preset=${preset.intent}`,
    );
  }
  return { packet, preset };
}

async function setUpWorkspace(
  packet: WorkPacket,
  gitCtx: GitContext,
  baseBranch: string,
  log: (line: string) => void,
): Promise<void> {
  if (!packet.targetRepo) {
    throw new Error("packet.targetRepo is null; cannot clone (routing incomplete).");
  }
  log(`cloning ${packet.targetRepo} into ${gitCtx.workspace}`);
  // TODO(account): clone URL auth — inject a credential helper / token so the
  // clone of a private repo succeeds. e.g. an https URL with an installation
  // token, or a configured SSH key. Do NOT bake credentials into the image.
  await gitCtx.runner.run("git", ["clone", packet.targetRepo, gitCtx.workspace]);

  const branch = await createAgentBranch(gitCtx, baseBranch, "work");
  log(`created agent branch ${branch} off origin/${baseBranch}`);
}

interface AgentRunOutput {
  /** Cumulative cost reported by the SDK. */
  costUsd: number;
  /** The agent's final answer text (SDK result message), or null. */
  resultText: string | null;
}

/**
 * Run one agent pass. Streams what the agent does each turn — the text it
 * writes and the tools it calls — to the log AND (best-effort) to the
 * orchestrator as activity events, so a human can watch progress turn by turn
 * instead of seeing an opaque "assistant turn" 80 times. Captures the agent's
 * final answer from the SDK `result` message.
 */
async function runAgentOnce(
  prompt: string,
  options: ReturnType<typeof presetToOptions>,
  supervisor: SupervisorClient,
  log: (line: string) => void,
): Promise<AgentRunOutput> {
  let cost = 0;
  let resultText: string | null = null;
  let turn = 0;

  for await (const message of query({ prompt, options })) {
    if (message.type === "assistant") {
      turn += 1;
      const events = summarizeAssistantTurn(message, turn);
      for (const e of events) log(`turn ${turn} ${e.kind}: ${e.message}`);
      // Stream this turn's activity to the orchestrator so GET /tasks/:id shows
      // it live. Best-effort: never let telemetry block or fail the run.
      if (events.length > 0) void postActivity(supervisor, events, log);
    } else if (message.type === "result") {
      cost = message.total_cost_usd ?? 0;
      if (message.subtype !== "success") {
        // Budget/turn ceilings and execution errors surface here.
        throw new Error(
          `agent ended with ${message.subtype}: ${
            "errors" in message ? message.errors.join("; ") : "no detail"
          }`,
        );
      }
      resultText = typeof message.result === "string" ? message.result : null;
      log(`agent completed: ${message.num_turns} turns, $${cost.toFixed(4)}`);
    }
  }
  return { costUsd: cost, resultText };
}

interface ActivityEvent {
  kind: string;
  message: string;
}

/**
 * Turn an assistant message into human-readable activity events: one per text
 * block (what the agent said) and one per tool call (what it did). This is the
 * "see what's happening each turn" view.
 */
function summarizeAssistantTurn(
  message: { message?: { content?: unknown } },
  turn: number,
): ActivityEvent[] {
  const content = Array.isArray(message.message?.content) ? message.message.content : [];
  const events: ActivityEvent[] = [];
  for (const block of content as Array<Record<string, unknown>>) {
    if (block["type"] === "text" && typeof block["text"] === "string") {
      const text = block["text"].trim();
      if (text) events.push({ kind: "agent_text", message: truncate(text, 600) });
    } else if (block["type"] === "tool_use" && typeof block["name"] === "string") {
      events.push({
        kind: "tool_use",
        message: `${block["name"]}(${truncate(briefInput(block["input"]), 160)})`,
      });
    } else if (block["type"] === "thinking") {
      events.push({ kind: "agent_thinking", message: `(thinking, turn ${turn})` });
    }
  }
  return events;
}

function briefInput(input: unknown): string {
  if (input == null) return "";
  try {
    return JSON.stringify(input);
  } catch {
    return String(input);
  }
}

function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

/** POST a batch of activity events to the orchestrator. Best-effort. */
async function postActivity(
  supervisor: SupervisorClient,
  events: ActivityEvent[],
  log: (line: string) => void,
): Promise<void> {
  try {
    const res = await fetch(
      new URL(`/api/tasks/${supervisor.taskId}/activity`, supervisor.baseUrl),
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": supervisor.apiKey },
        body: JSON.stringify({ events }),
      },
    );
    if (!res.ok) log(`WARN: activity post failed: ${res.status}`);
  } catch (err) {
    log(`WARN: activity post errored: ${describe(err)}`);
  }
}

/**
 * verify — hand off to the @harness/verify entrypoint. Stubbed call boundary:
 * the verifier is an independent component that runs the acceptance criteria
 * against the built artifact and returns a `Verdict`.
 *
 * TODO: replace with an import of the real verify entrypoint, e.g.
 *   import { verifyTask } from "@harness/verify";
 *   return verifyTask({ packet, workspace });
 * Kept as a stub here so the worker package compiles standalone before
 * @harness/verify lands.
 */
async function verify(
  packet: WorkPacket,
  workspace: string,
  log: (line: string) => void,
): Promise<Verdict> {
  log(`handing off to @harness/verify for ${packet.id} in ${workspace}`);
  // STUB: a real impl calls @harness/verify which returns a contract Verdict.
  return {
    surface: "backend",
    status: "pass",
    failureType: null,
    artifactLinks: [],
    summary: "stub verifier: pass (replace with @harness/verify handoff)",
    checkedCriteria: packet.acceptanceCriteria.map((criterion) => ({
      criterion,
      passed: true,
      detail: "stub",
    })),
  };
}

// ---------------------------------------------------------------------------
// Reporting + prompt helpers
// ---------------------------------------------------------------------------

/**
 * Report a status + accumulated cost transition back to the orchestrator.
 *
 * `extra` carries the worker's computed outputs (verdict, prUrl) on terminal
 * transitions — the orchestrator can't see the local RunTaskResult, so without
 * this its durable record would never learn the verdict or the PR url.
 */
async function report(
  supervisor: SupervisorClient,
  status: TaskStatus,
  costUsd: number,
  log: (line: string) => void,
  extra: { verdict?: Verdict | null; prUrl?: string | null; result?: string | null } = {},
): Promise<void> {
  log(`status → ${status} (cost $${costUsd.toFixed(4)})`);
  try {
    const res = await fetch(
      new URL(`/api/tasks/${supervisor.taskId}/status`, supervisor.baseUrl),
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": supervisor.apiKey,
        },
        body: JSON.stringify({ status, costUsd, ...extra }),
      },
    );
    if (!res.ok) {
      log(`WARN: status report failed: ${res.status} ${await res.text()}`);
    }
  } catch (err) {
    // Reporting is best-effort: never let a telemetry failure kill the task.
    log(`WARN: status report errored: ${describe(err)}`);
  }
}

function buildPrompt(packet: WorkPacket, preset: IntentPreset): string {
  const ac = packet.acceptanceCriteria.length
    ? packet.acceptanceCriteria.map((c, i) => `  ${i + 1}. ${c}`).join("\n")
    : "  (none specified — infer from instructions)";
  return [
    `Intent: ${preset.intent} (executionMode=${preset.executionMode}, readOnly=${preset.readOnly}).`,
    "",
    "Instructions:",
    packet.instructions,
    "",
    "Acceptance criteria (these will be independently verified):",
    ac,
    "",
    "Work incrementally. Commit with clear messages as you complete coherent",
    "units of work. Do not push to protected branches. Do not merge anything.",
    preset.canOpenPr
      ? "When done and verified, a DRAFT pull request will be opened for human review."
      : "This intent does not open a pull request; produce your analysis/output only.",
  ].join("\n");
}

type SystemPrompt = NonNullable<ReturnType<typeof presetToOptions>["systemPrompt"]>;

function appendGuidance(
  systemPrompt: ReturnType<typeof presetToOptions>["systemPrompt"],
  guidance: string,
): SystemPrompt {
  const extra = `\n\nHuman supervisor guidance: ${guidance}`;
  if (systemPrompt && typeof systemPrompt === "object" && "type" in systemPrompt) {
    return {
      ...systemPrompt,
      append: `${systemPrompt.append ?? ""}${extra}`,
    };
  }
  return `${systemPrompt ?? ""}${extra}`;
}

function gitBranchName(ticket: string): string {
  // Mirror git.ts agentBranchName("<ticket>", "work").
  const slug = (s: string) =>
    s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "task";
  return `agent/${slug(ticket)}-work`;
}

function prTitle(packet: WorkPacket): string {
  const firstLine = packet.instructions.split("\n")[0]?.slice(0, 70) ?? packet.id;
  return `[agent] ${firstLine}`;
}

function prBody(packet: WorkPacket, verdict: Verdict): string {
  const criteria = verdict.checkedCriteria
    .map((c) => `- [${c.passed ? "x" : " "}] ${c.criterion} — ${c.detail}`)
    .join("\n");
  return [
    "_Opened by an autonomous agent. Draft only — a human reviews and merges._",
    "",
    `**Packet:** ${packet.id} (${packet.source})`,
    `**Intent:** ${packet.intent}`,
    "",
    "## Instructions",
    packet.instructions,
    "",
    "## Verification",
    `Surface: ${verdict.surface} — status: **${verdict.status}**`,
    verdict.summary,
    "",
    "### Acceptance criteria",
    criteria || "_none_",
  ].join("\n");
}

// ---------------------------------------------------------------------------

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
