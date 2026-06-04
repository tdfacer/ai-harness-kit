/**
 * Layer 2 of the independent review: the *semantic* pass.
 *
 * A single LLM call (Claude, via the Agent SDK) reads the diff and judges
 * correctness and approach against the WorkPacket's `acceptanceCriteria`. This
 * is the part that catches "compiles and passes tests but does the wrong thing".
 *
 * Hard rule (Playbook §3, principle 8): this is a SEPARATE pass. The model here
 * is reviewing an artifact it did not author. We never feed it the executor's
 * reasoning or let it edit — it reads the diff and the AC, nothing else.
 */

import {
  SemanticFindingSchema,
  type SemanticFinding,
  type WorkPacket,
} from "@harness/contracts";
import { parseDiff } from "./diff.js";

/** Options for the semantic review LLM call. */
export interface SemanticReviewOptions {
  /**
   * Model id for the reviewer. Intentionally configurable so the reviewer can
   * differ from the executor model (a second opinion, not a self-check).
   */
  model?: string;
  /** Hard turn cap — this is a one-shot review, so default 1. */
  maxTurns?: number;
}

const DEFAULT_MODEL = "claude-sonnet-4-5";

/**
 * Build the reviewer system prompt. Kept pure + exported so it can be unit
 * tested and inspected without invoking the model.
 */
export function buildSystemPrompt(): string {
  return [
    "You are an INDEPENDENT code reviewer.",
    "You did NOT write this code. Your job is to find correctness and approach problems,",
    "not to praise it. You are the second pair of eyes that exists specifically because",
    "the author cannot be trusted to review their own work.",
    "",
    "Evaluate the diff against the provided acceptance criteria. For each problem you find,",
    "emit one finding with: the file path, a 1-based line number (or null for file/general),",
    "a severity, and a concise note describing what is wrong and how to fix it.",
    "",
    "Severity rubric:",
    "  - block: the change is incorrect, unsafe, or fails to meet an acceptance criterion.",
    "  - warn:  the change works but has a real flaw (missing edge case, poor approach, risky pattern).",
    "  - info:  minor / stylistic; non-blocking.",
    "",
    "Be specific and parsimonious. Do not invent problems to look thorough. If the change is",
    "correct and meets the criteria, return an empty findings array.",
    "",
    "Respond with ONLY a JSON object of the form:",
    '{ "findings": [ { "file": string, "line": number|null, "severity": "info"|"warn"|"block", "note": string } ] }',
    "No prose, no markdown fences — JSON only.",
  ].join("\n");
}

/**
 * Build the user prompt: the acceptance criteria, change summary, and the raw diff.
 * Pure + exported for testing.
 */
export function buildUserPrompt(diff: string, packet: WorkPacket): string {
  const parsed = parseDiff(diff);
  const fileList = parsed.files
    .map((f) => {
      const tag = f.isNew ? "added" : f.isDeleted ? "deleted" : "modified";
      return `  - ${f.path} (${tag}, +${f.addedLines.length}/-${f.removedLines.length})`;
    })
    .join("\n");

  const criteria =
    packet.acceptanceCriteria.length > 0
      ? packet.acceptanceCriteria.map((c, i) => `  ${i + 1}. ${c}`).join("\n")
      : "  (none specified — judge general correctness and approach)";

  return [
    `# Intent\n${packet.intent}`,
    `# Instructions\n${packet.instructions}`,
    `# Acceptance Criteria\n${criteria}`,
    `# Files changed\n${fileList || "  (none)"}`,
    "# Unified diff",
    "```diff",
    diff,
    "```",
    "",
    "Review the diff above against the acceptance criteria and return JSON findings.",
  ].join("\n\n");
}

/**
 * Extract a `{ findings: [...] }` JSON object from a model response that may be
 * wrapped in prose or code fences, then validate each finding against the
 * contract. Invalid findings are dropped rather than failing the whole review.
 */
export function parseFindings(raw: string): SemanticFinding[] {
  const jsonText = extractJsonObject(raw);
  if (!jsonText) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return [];
  }
  const findingsRaw =
    parsed && typeof parsed === "object" && "findings" in parsed
      ? (parsed as { findings: unknown }).findings
      : parsed; // tolerate a bare array
  if (!Array.isArray(findingsRaw)) return [];

  const findings: SemanticFinding[] = [];
  for (const item of findingsRaw) {
    const result = SemanticFindingSchema.safeParse(item);
    if (result.success) findings.push(result.data);
  }
  return findings;
}

/** Pull the first balanced top-level JSON object (or array) out of a string. */
function extractJsonObject(text: string): string | null {
  const start = text.search(/[{[]/);
  if (start === -1) return null;
  const open = text[start];
  const close = open === "{" ? "}" : "]";
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

/**
 * Run the semantic review: one LLM call that returns `SemanticFinding[]`.
 *
 * The model reads the diff + acceptance criteria and never touches the
 * filesystem (no tools allowed) — it is a read-only judgment, not an editor.
 */
export async function runSemanticReview(
  diff: string,
  packet: WorkPacket,
  options: SemanticReviewOptions = {},
): Promise<SemanticFinding[]> {
  const systemPrompt = buildSystemPrompt();
  const userPrompt = buildUserPrompt(diff, packet);

  // TODO(llm-key): the Agent SDK reads ANTHROPIC_API_KEY (or CLAUDE_CODE_*
  // bedrock/vertex env) from the environment. Ensure it is set in the
  // orchestrator's environment before this runs.

  // ===================================================================
  // ===== SDK CALL: single one-shot Claude review (no tools) ==========
  // ===================================================================
  const { query } = await import("@anthropic-ai/claude-agent-sdk");

  let resultText = "";
  for await (const message of query({
    prompt: userPrompt,
    options: {
      model: options.model ?? DEFAULT_MODEL,
      systemPrompt,
      maxTurns: options.maxTurns ?? 1,
      // Independent review = read-only judgment. No tools, no edits.
      allowedTools: [],
      permissionMode: "default",
    },
  })) {
    if (message.type === "result" && message.subtype === "success") {
      resultText = message.result;
    }
  }
  // ===================================================================
  // ===== END SDK CALL ================================================
  // ===================================================================

  return parseFindings(resultText);
}
