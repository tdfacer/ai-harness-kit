import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { INTENT_TYPES, IntentTypeSchema, type IntentType } from "@harness/contracts";

/**
 * The result of classifying free-text into a harness intent.
 *
 * `confidence` is a 0..1 score. The control plane uses it both for logging and
 * as a gate (e.g. low-confidence classifications could escalate to a human or
 * to an LLM tiebreaker before a preset is locked in).
 */
export interface IntentClassification {
  intent: IntentType;
  confidence: number;
  /** How the decision was made — useful in events/observability. */
  rationale: string;
}

/**
 * Pluggable classifier interface. The control plane depends on this shape, not
 * on the concrete implementation, so the LLM-backed classifier and the keyword
 * fallback are interchangeable. Async so an implementation may call out to a
 * model; the keyword one just resolves immediately.
 */
export interface IntentClassifier {
  classify(text: string): Promise<IntentClassification>;
}

// --- Keyword heuristic (deterministic, zero-dependency, no network) ---------
// Ordered by specificity. Each intent has weighted keyword signals; the highest
// total score wins. Weights are deliberately simple — this is a placeholder that
// is good enough for the common cases and fully deterministic for tests.
const SIGNALS: Record<IntentType, ReadonlyArray<readonly [RegExp, number]>> = {
  run_tests: [
    [/\b(run|execute|re-?run)\b.*\b(tests?|suite|spec)\b/i, 3],
    [/\b(test suite|unit tests?|integration tests?|e2e)\b/i, 2],
    [/\bci (is )?(red|failing|green)\b/i, 2],
  ],
  fix_bug: [
    [/\b(fix|repair|resolve|patch)\b/i, 3],
    [/\b(bug|defect|regression|broken|error|crash|exception|stack ?trace)\b/i, 2],
    [/\b(not working|doesn'?t work|fails?|failing)\b/i, 2],
    [/\b(hotfix)\b/i, 3],
  ],
  implement_feature: [
    [/\b(implement|add|create|build|introduce|support|enable)\b/i, 3],
    [/\b(feature|endpoint|component|capability|integration|page|screen)\b/i, 2],
    [/\b(new )\b/i, 1],
  ],
  investigate: [
    [/\b(investigate|explore|research|analyze|understand|why|how|what|where)\b/i, 3],
    [/\b(look into|find out|figure out|root ?cause|diagnose|audit|review)\b/i, 2],
    [/\?\s*$/, 1],
  ],
};

const INTENT_ORDER: ReadonlyArray<IntentType> = [
  "run_tests",
  "fix_bug",
  "implement_feature",
  "investigate",
];

/**
 * Deterministic keyword classifier — the default.
 *
 * TODO(llm): swap this for a Claude Haiku call. Implement {@link IntentClassifier}
 * with a small structured-output prompt:
 *
 *   const r = await anthropic.messages.create({
 *     model: "claude-haiku",                       // cheap; intent is a routing call
 *     max_tokens: 64,
 *     system: "Classify the work request into exactly one of: " +
 *             INTENT_TYPES.join(", ") + ". Reply as JSON {intent, confidence}.",
 *     messages: [{ role: "user", content: text }],
 *   });
 *
 * Validate the JSON against IntentTypeSchema before trusting it, and fall back
 * to KeywordIntentClassifier on parse failure. Keep this heuristic as the
 * offline/no-API-key fallback.
 */
export class KeywordIntentClassifier implements IntentClassifier {
  async classify(text: string): Promise<IntentClassification> {
    return this.classifySync(text);
  }

  /** Synchronous core — also used as the LLM classifier's offline fallback. */
  classifySync(text: string): IntentClassification {
    const scores = new Map<IntentType, number>();
    for (const intent of INTENT_ORDER) {
      let score = 0;
      for (const [re, weight] of SIGNALS[intent]) {
        if (re.test(text)) score += weight;
      }
      scores.set(intent, score);
    }

    let best: IntentType = "investigate"; // safest default: read-only, cheap.
    let bestScore = 0;
    let total = 0;
    for (const intent of INTENT_ORDER) {
      const s = scores.get(intent) ?? 0;
      total += s;
      if (s > bestScore) {
        bestScore = s;
        best = intent;
      }
    }

    // Confidence: best score's share of total signal, floored when there is any
    // signal at all, and a low fixed value when nothing matched (defaulted).
    const confidence =
      total === 0
        ? 0.25
        : Math.min(0.95, Math.max(0.4, bestScore / total));

    const rationale =
      total === 0
        ? "no keyword signals matched; defaulted to investigate (safest)"
        : `keyword heuristic: ${best} scored ${bestScore}/${total}`;

    return { intent: best, confidence, rationale };
  }
}

// ---------------------------------------------------------------------------
// LLM classifier (the real worked example)
// ---------------------------------------------------------------------------

/** Validation schema for the model's tool input. Reuses the contract enum. */
const ClassificationSchema = z.object({
  intent: IntentTypeSchema,
  confidence: z.number().min(0).max(1),
  rationale: z.string().max(280),
});

/**
 * The classifier tool. Plain JSON Schema (not a zod helper) so it's independent
 * of the SDK's zod version; we validate the model's `input` with our own zod
 * schema above. Forcing this single tool guarantees structured output.
 */
const CLASSIFY_TOOL: Anthropic.Tool = {
  name: "classify_intent",
  description: "Record the chosen execution intent for this work request.",
  input_schema: {
    type: "object",
    properties: {
      intent: { type: "string", enum: [...INTENT_TYPES] },
      confidence: { type: "number", minimum: 0, maximum: 1 },
      rationale: { type: "string", description: "one sentence" },
    },
    required: ["intent", "confidence", "rationale"],
    additionalProperties: false,
  },
};

/**
 * The classifier system prompt is FROZEN and listed first so it caches cleanly.
 * Keep the volatile bit (the ticket text) in the user turn, after the cached
 * prefix — see prompt-caching prefix-stability rules. No timestamps / ids here.
 */
const CLASSIFIER_SYSTEM = [
  "You route software work requests to exactly one execution intent.",
  `The intents are: ${INTENT_TYPES.join(", ")}.`,
  "Definitions:",
  "- investigate: read-only analysis, research, root-causing, answering a question. No code changes.",
  "- fix_bug: a targeted change to repair a defect/regression/crash.",
  "- implement_feature: build new capability — endpoint, component, screen, integration.",
  "- run_tests: (re)run an existing test suite and report results; no source authoring.",
  "Choose the SAFEST applicable intent when ambiguous (investigate < run_tests < fix_bug < implement_feature in blast radius).",
  "Return confidence in [0,1] and a one-sentence rationale.",
].join("\n");

/**
 * LlmIntentClassifier — a single cheap structured-output call (Playbook Stage 2).
 *
 * Uses Claude Haiku (intent routing is a cheap, high-volume call — the preset's
 * plannerModel tier), `messages.parse` with a Zod output format for guaranteed
 * shape, and prompt caching on the frozen system prompt. Falls back to the
 * keyword heuristic on ANY error (no key, network, parse miss) so the control
 * plane never hard-fails on classification — it degrades.
 */
export class LlmIntentClassifier implements IntentClassifier {
  private readonly client: Anthropic;
  private readonly fallback: KeywordIntentClassifier;
  private readonly model: string;

  constructor(opts: { apiKey?: string; model?: string; fallback?: KeywordIntentClassifier } = {}) {
    // The SDK reads ANTHROPIC_API_KEY from the env by default; allow an override.
    this.client = new Anthropic(opts.apiKey ? { apiKey: opts.apiKey } : {});
    this.fallback = opts.fallback ?? new KeywordIntentClassifier();
    // Haiku: intent is a cheap routing decision, not the expensive execution model.
    this.model = opts.model ?? "claude-haiku-4-5";
  }

  async classify(text: string): Promise<IntentClassification> {
    try {
      const res = await this.client.messages.create({
        model: this.model,
        max_tokens: 256,
        // Frozen instruction first → caches cleanly; volatile ticket text goes
        // in the user turn after the cached prefix.
        system: [
          { type: "text", text: CLASSIFIER_SYSTEM, cache_control: { type: "ephemeral" } },
        ],
        messages: [{ role: "user", content: `Work request:\n\n${text}` }],
        tools: [CLASSIFY_TOOL],
        // Force the tool so we always get structured output, never prose.
        tool_choice: { type: "tool", name: CLASSIFY_TOOL.name },
      });
      const block = res.content.find((b) => b.type === "tool_use");
      if (!block || block.type !== "tool_use") {
        throw new Error("classifier produced no tool_use block");
      }
      // Validate the model's input with our own (zod v3) schema — never trust
      // the wire shape, and never raw-string-match tool input.
      const parsed = ClassificationSchema.parse(block.input);
      return {
        intent: parsed.intent,
        confidence: parsed.confidence,
        rationale: `llm(${this.model}): ${parsed.rationale}`,
      };
    } catch (err) {
      // Degrade, don't fail. A missing key or a flaky network must not stop intake.
      const reason = err instanceof Error ? err.message : String(err);
      const kw = this.fallback.classifySync(text);
      return { ...kw, rationale: `${kw.rationale} [llm fallback: ${reason}]` };
    }
  }
}

/**
 * The default classifier used by the control plane.
 *
 * Picks the LLM classifier when an API key is present, else the offline keyword
 * heuristic — so the kit runs end-to-end with no credentials, and gets the
 * smarter classifier the moment a key is configured. No code change required.
 */
export const defaultIntentClassifier: IntentClassifier = process.env["ANTHROPIC_API_KEY"]
  ? new LlmIntentClassifier()
  : new KeywordIntentClassifier();

/** Convenience wrapper over {@link defaultIntentClassifier}. */
export function classifyIntent(text: string): Promise<IntentClassification> {
  return defaultIntentClassifier.classify(text);
}
