/**
 * tracing.ts — a thin tracing wrapper over Langfuse (or OTel).
 *
 * "You can't improve what you don't trace." Every task gets one trace; every
 * stage (plan / run / verify / review) gets a span; cost is recorded as it
 * accrues; and the task's final {@link TaskLabels} flow as **categorical
 * scores** so traces can be filtered and aggregated by outcome / escalation
 * quality / review accuracy.
 *
 * This module is provider-thin on purpose: the harness depends on the small
 * {@link Tracer} interface, not on a specific SDK. Swap Langfuse for OTel by
 * implementing the same interface. The default export is a Langfuse-backed
 * tracer with a no-op fallback when keys are absent (e.g. local dev / tests).
 */

import {
  TaskLabelsSchema,
  type Task,
  type TaskLabels,
} from "@harness/contracts";

// ---------------------------------------------------------------------------
// Public interface — the surface the harness codes against.
// ---------------------------------------------------------------------------

/** A span handle returned by {@link Tracer.recordSpan}; call `end()` to close it. */
export interface Span {
  readonly id: string;
  /** Attach arbitrary structured metadata to the span. */
  setMetadata(meta: Record<string, unknown>): void;
  /** Close the span. Optionally attach an output payload (e.g. the verdict). */
  end(output?: unknown): void;
}

/** A trace handle representing one task end-to-end. */
export interface Trace {
  readonly id: string;
  readonly taskId: string;
}

export interface Tracer {
  /** Open a trace for a task. One trace per task, named/identified by task id. */
  startTrace(task: Task): Trace;
  /** Open a child span under a trace (e.g. "plan", "run", "verify", "review"). */
  recordSpan(trace: Trace, name: string, input?: unknown): Span;
  /** Record incremental spend (USD) against a trace. */
  recordCost(trace: Trace, costUsd: number): void;
  /**
   * Flow the task's labels onto the trace as categorical scores. This is the
   * learning loop's observability endcap — see {@link recordLabels}.
   */
  recordLabels(taskId: string, labels: TaskLabels): void;
  /** Flush any buffered events to the provider. Call before process exit. */
  flush(): Promise<void>;
}

// ---------------------------------------------------------------------------
// Score mapping — TaskLabels → categorical scores.
// ---------------------------------------------------------------------------

/**
 * The three score "names" we attach to every trace. Keeping them as constants
 * (not inline strings) means the dashboard queries and the writer never drift.
 */
export const SCORE_NAMES = {
  outcome: "outcome",
  escalationQuality: "escalation_quality",
  reviewAccuracy: "review_accuracy",
} as const;

/** One categorical score destined for the tracing provider. */
export interface CategoricalScore {
  name: string;
  /** The categorical value, e.g. "success", "warranted", "false_positive". */
  value: string;
}

/**
 * Convert {@link TaskLabels} into the categorical scores to attach to a trace.
 * Null labels (not yet labeled) are skipped — we only score what we know.
 */
export function labelsToScores(labels: TaskLabels): CategoricalScore[] {
  const scores: CategoricalScore[] = [];
  if (labels.outcome !== null) {
    scores.push({ name: SCORE_NAMES.outcome, value: labels.outcome });
  }
  if (labels.escalationQuality !== null) {
    scores.push({
      name: SCORE_NAMES.escalationQuality,
      value: labels.escalationQuality,
    });
  }
  if (labels.reviewAccuracy !== null) {
    scores.push({
      name: SCORE_NAMES.reviewAccuracy,
      value: labels.reviewAccuracy,
    });
  }
  return scores;
}

// ---------------------------------------------------------------------------
// Langfuse-backed tracer (with no-op fallback).
// ---------------------------------------------------------------------------

export interface LangfuseConfig {
  publicKey: string;
  secretKey: string;
  /** Self-hosted base URL, or the Langfuse Cloud URL. */
  baseUrl: string;
}

/**
 * Minimal structural type for the Langfuse client we depend on. We intentionally
 * do NOT import the `langfuse` package here so this workspace stays source-only
 * and dependency-light; the real client is injected by the harness at wire-up.
 */
export interface LangfuseClient {
  trace(args: { id?: string; name: string; metadata?: Record<string, unknown> }): {
    id: string;
    span(args: { name: string; input?: unknown }): {
      id: string;
      update(args: { metadata?: Record<string, unknown> }): void;
      end(args?: { output?: unknown }): void;
    };
    update(args: { metadata?: Record<string, unknown> }): void;
    score(args: { name: string; value: string }): void;
  };
  flushAsync(): Promise<void>;
}

/**
 * Read Langfuse config from the environment.
 *
 * TODO(keys): set these before tracing is live. Without them the harness falls
 * back to a no-op tracer (safe for local dev / CI), but production MUST set:
 *   - LANGFUSE_PUBLIC_KEY
 *   - LANGFUSE_SECRET_KEY
 *   - LANGFUSE_BASE_URL   (e.g. https://cloud.langfuse.com or your self-host)
 * Store the secret key in a secrets manager, never in source. (To use OTel
 * instead, implement {@link Tracer} against your OTLP exporter and skip this.)
 */
export function langfuseConfigFromEnv(): LangfuseConfig | null {
  const publicKey = process.env["LANGFUSE_PUBLIC_KEY"];
  const secretKey = process.env["LANGFUSE_SECRET_KEY"];
  const baseUrl = process.env["LANGFUSE_BASE_URL"];
  if (!publicKey || !secretKey || !baseUrl) return null;
  return { publicKey, secretKey, baseUrl };
}

/**
 * Tracer that records nothing. Used when keys are absent so the harness never
 * crashes for lack of observability config — but emits a one-time warning so a
 * missing prod config is visible.
 */
export class NoopTracer implements Tracer {
  private warned = false;

  private warnOnce(): void {
    if (this.warned) return;
    this.warned = true;
    // eslint-disable-next-line no-console
    console.warn(
      "[@harness/observability] No tracing provider configured (LANGFUSE_* unset). " +
        "Traces are being dropped. See tracing.ts TODO(keys).",
    );
  }

  startTrace(task: Task): Trace {
    this.warnOnce();
    return { id: `noop-${task.id}`, taskId: task.id };
  }

  recordSpan(_trace: Trace, _name: string, _input?: unknown): Span {
    return {
      id: "noop-span",
      setMetadata() {},
      end() {},
    };
  }

  recordCost(_trace: Trace, _costUsd: number): void {}

  recordLabels(_taskId: string, labels: TaskLabels): void {
    // Validate even in no-op mode so contract drift is caught in dev.
    TaskLabelsSchema.parse(labels);
  }

  async flush(): Promise<void> {}
}

/** Production tracer backed by a Langfuse client. */
export class LangfuseTracer implements Tracer {
  private readonly client: LangfuseClient;
  /** Cache the underlying provider trace object keyed by our trace id. */
  private readonly traces = new Map<string, ReturnType<LangfuseClient["trace"]>>();

  constructor(client: LangfuseClient) {
    this.client = client;
  }

  startTrace(task: Task): Trace {
    const t = this.client.trace({
      id: task.id,
      name: `task:${task.packet.intent}`,
      metadata: {
        intent: task.packet.intent,
        source: task.packet.source,
        targetRepo: task.packet.targetRepo,
        status: task.status,
      },
    });
    this.traces.set(t.id, t);
    return { id: t.id, taskId: task.id };
  }

  recordSpan(trace: Trace, name: string, input?: unknown): Span {
    const t = this.traces.get(trace.id);
    if (!t) throw new Error(`recordSpan: unknown trace ${trace.id}`);
    const span = t.span(input === undefined ? { name } : { name, input });
    return {
      id: span.id,
      setMetadata(meta: Record<string, unknown>) {
        span.update({ metadata: meta });
      },
      end(output?: unknown) {
        span.end(output === undefined ? undefined : { output });
      },
    };
  }

  recordCost(trace: Trace, costUsd: number): void {
    const t = this.traces.get(trace.id);
    if (!t) throw new Error(`recordCost: unknown trace ${trace.id}`);
    t.update({ metadata: { costUsd } });
  }

  recordLabels(taskId: string, labels: TaskLabels): void {
    // The trace id == task id (we pass it explicitly in startTrace).
    const t = this.traces.get(taskId);
    const target = t ?? this.client.trace({ id: taskId, name: `task:label` });
    const validated = TaskLabelsSchema.parse(labels);
    for (const score of labelsToScores(validated)) {
      target.score({ name: score.name, value: score.value });
    }
  }

  async flush(): Promise<void> {
    await this.client.flushAsync();
  }
}

/**
 * Build the tracer the harness should use.
 *
 * Pass a constructed {@link LangfuseClient} (the harness owns the `langfuse`
 * dependency and wires it in). If `client` is omitted and no env keys are
 * present, returns a {@link NoopTracer}.
 *
 * TODO(keys): wire the real Langfuse client + LANGFUSE_* env at the call site.
 */
export function createTracer(client?: LangfuseClient): Tracer {
  if (client) return new LangfuseTracer(client);
  const cfg = langfuseConfigFromEnv();
  if (!cfg) return new NoopTracer();
  // Keys exist but no client was injected — caller must construct it. We can't
  // `import "langfuse"` here (source-only workspace), so fall back to no-op and
  // make the misconfiguration loud.
  // eslint-disable-next-line no-console
  console.warn(
    "[@harness/observability] LANGFUSE_* set but no LangfuseClient injected into " +
      "createTracer(). Construct `new Langfuse(cfg)` in the harness and pass it. " +
      "Falling back to NoopTracer.",
  );
  return new NoopTracer();
}
