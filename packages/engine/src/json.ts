import type { z } from "zod";

/**
 * json.ts — pull a schema-valid JSON artifact out of a model's final message.
 *
 * Stage agents are instructed to end with a single JSON object. Models wrap
 * JSON in prose and fences anyway, so we extract the first balanced object and
 * validate it against the stage's contract schema. A stage artifact that does
 * not validate FAILS the stage — gates check shapes, not vibes.
 */

export interface ParsedArtifact<T> {
  ok: boolean;
  value: T | null;
  error: string | null;
}

export function parseJsonArtifact<S extends z.ZodTypeAny>(
  raw: string,
  schema: S,
): ParsedArtifact<z.infer<S>> {
  const jsonText = extractJsonObject(raw);
  if (!jsonText) {
    return { ok: false, value: null, error: "no JSON object found in model output" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (err) {
    return { ok: false, value: null, error: `JSON.parse failed: ${String(err)}` };
  }
  const result = schema.safeParse(parsed);
  if (!result.success) {
    return {
      ok: false,
      value: null,
      error: `schema validation failed: ${result.error.issues
        .map((i) => `${i.path.join(".")}: ${i.message}`)
        .join("; ")}`,
    };
  }
  return { ok: true, value: result.data, error: null };
}

/** First balanced top-level JSON object (or array) in a string, fences and all. */
export function extractJsonObject(text: string): string | null {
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
