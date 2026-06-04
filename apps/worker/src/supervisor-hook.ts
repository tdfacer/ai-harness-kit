/**
 * supervisor-hook — the agent's escape hatch to a human.
 *
 * A good unattended agent knows when to stop and ask. This hook lets the agent
 * pause and ask exactly ONE focused question. It POSTs the question to the
 * orchestrator (which routes it to a human via the mobile app / API), then
 * BLOCKS by polling for the answer, and finally injects the answer back so the
 * agent can continue from where it left off.
 *
 * Design rules:
 *   - ONE question at a time. A question with sub-questions is a smell — it means
 *     the agent hasn't decomposed the decision. The hook trims to a single ask.
 *   - The question moves the task to `awaiting_human` on the orchestrator; the
 *     worker is genuinely idle (and cheap) while it polls.
 *   - Polling, not a webhook, because the worker is an ephemeral container with
 *     no inbound networking — it can only reach OUT to the orchestrator.
 *
 * Escalation is also driven by failure classification (see classifyFailure):
 * a *cycling* failure should escalate to a human BEFORE the budget is exhausted,
 * because burning the whole budget repeating the same mistake helps nobody.
 */

export interface SupervisorClient {
  /** Base URL of the orchestrator, e.g. https://trevor-agents-dev.trevorfacer.com */
  baseUrl: string;
  /** Task id — also the CloudWatch log-stream name. */
  taskId: string;
  /** API key for the orchestrator (X-API-Key). */
  apiKey: string;
  /** Poll interval in ms while waiting for a human answer. */
  pollIntervalMs?: number;
  /** Max time to wait for an answer before giving up (ms). */
  timeoutMs?: number;
}

export interface AskHumanResult {
  /** The human's free-text answer, to be injected back into the agent. */
  answer: string;
  /** The question id assigned by the orchestrator (for audit). */
  questionId: string;
}

interface AskQuestionResponse {
  questionId: string;
}

interface PollAnswerResponse {
  /** Present once a human has answered. */
  answer: string | null;
}

/**
 * Ask the human ONE focused question and block until answered (or timeout).
 *
 * Flow:
 *   1. POST {question} → orchestrator. Orchestrator sets task → awaiting_human
 *      and pushes a notification to the human.
 *   2. Poll GET .../answer until `answer` is non-null.
 *   3. Return the answer; the caller injects it into the next agent turn.
 */
export async function askHuman(
  client: SupervisorClient,
  question: string,
): Promise<AskHumanResult> {
  const focused = toSingleQuestion(question);
  const pollIntervalMs = client.pollIntervalMs ?? 5_000;
  const timeoutMs = client.timeoutMs ?? 6 * 60 * 60 * 1_000; // 6h default

  const { questionId } = await postJson<AskQuestionResponse>(
    client,
    `/api/tasks/${client.taskId}/questions`,
    { question: focused },
  );

  const deadline = Date.now() + timeoutMs;
  // Polling stub: in a richer impl this would use long-polling / SSE. Here we
  // keep it dead simple and reachable from a locked-down ephemeral container.
  while (Date.now() < deadline) {
    const poll = await getJson<PollAnswerResponse>(
      client,
      `/api/tasks/${client.taskId}/questions/${questionId}/answer`,
    );
    if (poll.answer !== null) {
      return { answer: poll.answer, questionId };
    }
    await sleep(pollIntervalMs);
  }

  throw new Error(
    `Supervisor question ${questionId} timed out after ${timeoutMs}ms with no human answer`,
  );
}

/**
 * Collapse a multi-part question down to a single focused ask. The hook is a
 * contract: one question per call. If the agent crams several questions into
 * one string we keep the first sentence/clause and flag the rest as dropped so
 * the agent learns to ask again, separately.
 */
export function toSingleQuestion(question: string): string {
  const trimmed = question.trim();
  // Take up to the first question mark, else the first sentence.
  const qMark = trimmed.indexOf("?");
  if (qMark !== -1) return trimmed.slice(0, qMark + 1);
  const period = trimmed.indexOf(". ");
  if (period !== -1) return trimmed.slice(0, period + 1);
  return trimmed;
}

// ---------------------------------------------------------------------------
// Failure classification
// ---------------------------------------------------------------------------

export type FailureClass = "transient" | "persistent" | "cycling";

/**
 * In-memory ledger of recently-seen error signatures, used for cycling
 * detection. Keyed by a normalized error signature → count. Lives for the
 * lifetime of one worker process (one task), which is exactly the right scope:
 * the question is "is THIS task repeating itself".
 */
const errorHistory = new Map<string, number>();

/** Same error seen this many times (or more) ⇒ the agent is cycling. */
export const CYCLING_THRESHOLD = 3;

/**
 * classifyFailure — decide how the run loop should react to an error.
 *
 *   transient  → safe to retry (network blip, rate limit, 5xx). Back off + retry.
 *   persistent → will not fix itself by retrying (auth failure, compile error
 *                that the agent can't see, bad config). Stop / report.
 *   cycling    → the SAME error has been seen CYCLING_THRESHOLD times. The agent
 *                is stuck in a loop. **Escalate to a human via askHuman BEFORE
 *                the budget is exhausted** — do not keep paying to repeat the
 *                same mistake until maxBudgetUsd/maxTurns trips.
 *
 * Cycling-detection note: we hash a NORMALIZED signature of the error (message
 * with volatile bits like timestamps/ids stripped) so "connect ETIMEDOUT
 * 1.2.3.4:443 at 12:01" and "...at 12:02" count as the same recurring failure.
 * Cycling outranks transient: a transient error that keeps recurring is no
 * longer transient — it's a loop, and a human should look.
 */
export function classifyFailure(error: unknown): FailureClass {
  const signature = normalizeErrorSignature(error);
  const seen = (errorHistory.get(signature) ?? 0) + 1;
  errorHistory.set(signature, seen);

  if (seen >= CYCLING_THRESHOLD) return "cycling";
  if (isTransient(error)) return "transient";
  return "persistent";
}

/** Reset the cycling ledger — call between independent tasks if a process is reused. */
export function resetFailureHistory(): void {
  errorHistory.clear();
}

const TRANSIENT_PATTERNS: readonly RegExp[] = [
  /\b429\b/,
  /\b50[0234]\b/,
  /rate.?limit/i,
  /ETIMEDOUT/i,
  /ECONNRESET/i,
  /ECONNREFUSED/i,
  /EAI_AGAIN/i,
  /socket hang ?up/i,
  /\boverloaded\b/i,
  /temporarily unavailable/i,
];

function isTransient(error: unknown): boolean {
  const msg = messageOf(error);
  return TRANSIENT_PATTERNS.some((re) => re.test(msg));
}

/**
 * Normalize an error to a stable signature for cycling detection: lowercase the
 * message and strip volatile tokens (numbers, hex ids, uuids, timestamps, ips)
 * so semantically-identical recurrences collapse to one key.
 */
function normalizeErrorSignature(error: unknown): string {
  return messageOf(error)
    .toLowerCase()
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, "<uuid>")
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, "<ip>")
    .replace(/\b[0-9a-f]{7,}\b/g, "<hex>")
    .replace(/\d+/g, "<n>")
    .replace(/\s+/g, " ")
    .trim();
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

// ---------------------------------------------------------------------------
// tiny HTTP + sleep helpers (no deps; ephemeral container can only reach out)
// ---------------------------------------------------------------------------

async function postJson<T>(
  client: SupervisorClient,
  path: string,
  body: unknown,
): Promise<T> {
  const res = await fetch(new URL(path, client.baseUrl), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": client.apiKey,
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(`POST ${path} failed: ${res.status} ${await res.text()}`);
  }
  return (await res.json()) as T;
}

async function getJson<T>(client: SupervisorClient, path: string): Promise<T> {
  const res = await fetch(new URL(path, client.baseUrl), {
    method: "GET",
    headers: { "x-api-key": client.apiKey },
  });
  if (!res.ok) {
    throw new Error(`GET ${path} failed: ${res.status} ${await res.text()}`);
  }
  return (await res.json()) as T;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
