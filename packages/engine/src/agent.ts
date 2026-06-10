import type { RunStage } from "@harness/contracts";

/**
 * agent.ts — the one place the engine invokes a model with tools.
 *
 * Each stage describes the session it needs as an `AgentSpec`; the runner
 * executes it with the Claude Agent SDK. The principles carried over from v1:
 *
 *   THE ALLOWLIST IS LAW. `allowedTools` is copied verbatim into the SDK
 *   options; any tool call not on the list is silently dropped by the runtime.
 *   A read-only stage (plan, verify) literally cannot edit a file.
 *
 *   FRESH CONTEXT PER STAGE. Every stage is a brand-new session. The verifier
 *   and reviewer never see the implementer's reasoning — they see artifacts
 *   (ticket, plan, diff, evidence) and judge those. That separation is the
 *   structural defense against self-preferential review.
 */

export interface AgentSpec {
  stage: RunStage;
  model: string;
  prompt: string;
  /** Appended to the claude_code preset system prompt. */
  systemAppend: string;
  allowedTools: string[];
  /** True ⇒ deny mutating tools even if misconfigured into the allowlist. */
  readOnly: boolean;
  maxTurns: number;
  maxBudgetUsd: number;
  /** The isolated workspace the session is confined to. */
  cwd: string;
}

export interface AgentResult {
  text: string;
  costUsd: number;
  turns: number;
}

/** Tools that mutate the workspace or the remote. Denied when readOnly. */
const MUTATING_TOOLS = new Set<string>(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

/**
 * Run one fresh agent session. Streams turn summaries to `log`; returns the
 * final text + cost. Throws on SDK error subtypes (budget/turn ceilings).
 */
export async function runAgent(
  spec: AgentSpec,
  log: (line: string) => void,
): Promise<AgentResult> {
  const { query } = await import("@anthropic-ai/claude-agent-sdk");

  let text = "";
  let costUsd = 0;
  let turns = 0;

  for await (const message of query({
    prompt: spec.prompt,
    options: {
      model: spec.model,
      allowedTools: [...spec.allowedTools],
      maxTurns: spec.maxTurns,
      maxBudgetUsd: spec.maxBudgetUsd,
      permissionMode: spec.readOnly ? "plan" : "acceptEdits",
      canUseTool: async (toolName, input) => {
        if (spec.readOnly && MUTATING_TOOLS.has(toolName)) {
          return {
            behavior: "deny",
            message: `Stage "${spec.stage}" is read-only; "${toolName}" denied by blast-radius gate.`,
          };
        }
        return { behavior: "allow", updatedInput: input };
      },
      cwd: spec.cwd,
      additionalDirectories: [],
      settingSources: ["project"],
      systemPrompt: {
        type: "preset",
        preset: "claude_code",
        append: spec.systemAppend,
      },
    },
  })) {
    if (message.type === "assistant") {
      turns += 1;
      const summary = summarizeTurn(message);
      if (summary) log(`    [${spec.stage}:${spec.model}] turn ${turns}: ${summary}`);
    } else if (message.type === "result") {
      costUsd = message.total_cost_usd ?? 0;
      if (message.subtype !== "success") {
        throw new Error(
          `agent (${spec.stage}) ended with ${message.subtype}: ${
            "errors" in message ? message.errors.join("; ") : "no detail"
          }`,
        );
      }
      text = typeof message.result === "string" ? message.result : "";
      log(`    [${spec.stage}:${spec.model}] done — ${message.num_turns} turns, $${costUsd.toFixed(4)}`);
    }
  }
  return { text, costUsd, turns };
}

function summarizeTurn(message: { message?: { content?: unknown } }): string {
  const content = Array.isArray(message.message?.content) ? message.message.content : [];
  const parts: string[] = [];
  for (const block of content as Array<Record<string, unknown>>) {
    if (block["type"] === "text" && typeof block["text"] === "string") {
      const t = block["text"].trim();
      if (t) parts.push(t.length > 140 ? `${t.slice(0, 140)}…` : t);
    } else if (block["type"] === "tool_use" && typeof block["name"] === "string") {
      parts.push(`→ ${block["name"]}`);
    }
  }
  return parts.join("  ");
}
