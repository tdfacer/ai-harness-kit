import { describe, expect, it } from "vitest";
import { z } from "zod";

import { extractAcceptanceCriteria } from "./intake.js";
import { extractJsonObject, parseJsonArtifact } from "./json.js";

describe("extractAcceptanceCriteria", () => {
  it("reads bullets under an Acceptance Criteria heading", () => {
    const body = [
      "Some context first.",
      "",
      "## Acceptance Criteria",
      "- returns 200 on /healthz",
      "- body includes the git sha",
      "",
      "## Notes",
      "- this bullet is NOT a criterion",
    ].join("\n");
    expect(extractAcceptanceCriteria(body)).toEqual([
      "returns 200 on /healthz",
      "body includes the git sha",
    ]);
  });

  it("reads checklist items anywhere in the body", () => {
    const body = "Fix the thing.\n\n- [ ] error no longer thrown\n- [x] regression test added";
    expect(extractAcceptanceCriteria(body)).toEqual([
      "error no longer thrown",
      "regression test added",
    ]);
  });

  it("supports a bold pseudo-heading", () => {
    const body = "**Acceptance Criteria**\n- it compiles";
    expect(extractAcceptanceCriteria(body)).toEqual(["it compiles"]);
  });

  it("returns empty for a body with no criteria (planner derives them)", () => {
    expect(extractAcceptanceCriteria("just prose, no lists")).toEqual([]);
  });

  it("dedupes repeated criteria", () => {
    const body = "## Acceptance Criteria\n- same thing\n- same thing";
    expect(extractAcceptanceCriteria(body)).toEqual(["same thing"]);
  });
});

describe("JSON artifact extraction (stage outputs are schemas, not vibes)", () => {
  const schema = z.object({ name: z.string(), count: z.number() });

  it("pulls a fenced JSON object out of model prose", () => {
    const raw = 'Here is my answer:\n```json\n{ "name": "x", "count": 3 }\n```\nDone!';
    const parsed = parseJsonArtifact(raw, schema);
    expect(parsed.ok).toBe(true);
    expect(parsed.value).toEqual({ name: "x", count: 3 });
  });

  it("handles nested braces and braces inside strings", () => {
    const raw = 'prefix { "name": "has { weird } chars", "count": 1 } suffix';
    expect(parseJsonArtifact(raw, schema).value).toEqual({
      name: "has { weird } chars",
      count: 1,
    });
  });

  it("fails closed on schema mismatch with a useful error", () => {
    const parsed = parseJsonArtifact('{ "name": "x", "count": "three" }', schema);
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toMatch(/count/);
  });

  it("fails closed when no JSON is present", () => {
    expect(parseJsonArtifact("I could not produce a plan.", schema).ok).toBe(false);
    expect(extractJsonObject("nothing here")).toBeNull();
  });
});
