import { describe, expect, it } from "vitest";

import {
  hasStatusLabel,
  modeFromLabels,
  parseGateCommand,
  STATUS_LABELS,
  statusLabelForRun,
} from "./labels.js";

/**
 * The label taxonomy is the harness's UI and its dedupe mechanism; the gate
 * parser is how a human approval becomes a recorded decision. Both must be
 * boringly predictable.
 */

describe("modeFromLabels", () => {
  it("maps each trigger label to its mode", () => {
    expect(modeFromLabels(["agent:analyze"])).toBe("analyze");
    expect(modeFromLabels(["agent:plan"])).toBe("plan");
    expect(modeFromLabels(["agent:implement"])).toBe("implement");
    expect(modeFromLabels(["agent:auto"])).toBe("auto");
    expect(modeFromLabels(["agent"])).toBe("implement"); // bare label = gated default
  });

  it("most-specific label wins when humans add several", () => {
    expect(modeFromLabels(["agent", "agent:auto"])).toBe("auto");
    expect(modeFromLabels(["agent:analyze", "agent"])).toBe("analyze");
  });

  it("returns null when no trigger label is present", () => {
    expect(modeFromLabels(["bug", "p1"])).toBeNull();
    expect(modeFromLabels([])).toBeNull();
    // Status labels alone never trigger.
    expect(modeFromLabels([STATUS_LABELS.done])).toBeNull();
  });
});

describe("hasStatusLabel (the dedupe)", () => {
  it("detects daemon-owned status labels", () => {
    expect(hasStatusLabel(["agent", STATUS_LABELS.working])).toBe(true);
    expect(hasStatusLabel(["agent"])).toBe(false);
  });
});

describe("statusLabelForRun", () => {
  it("maps run statuses to the label the ticket should wear", () => {
    expect(statusLabelForRun("done")).toBe(STATUS_LABELS.done);
    expect(statusLabelForRun("failed")).toBe(STATUS_LABELS.failed);
    expect(statusLabelForRun("rejected")).toBe(STATUS_LABELS.rejected);
    expect(statusLabelForRun("needs_human")).toBe(STATUS_LABELS.needsHuman);
    expect(statusLabelForRun("awaiting_plan_approval")).toBe(STATUS_LABELS.awaitingApproval);
    expect(statusLabelForRun("implementing")).toBe(STATUS_LABELS.working);
  });
});

describe("parseGateCommand", () => {
  it("parses /approve with and without guidance", () => {
    expect(parseGateCommand("/approve")).toEqual({ decision: "approved", note: "" });
    expect(parseGateCommand("/approve keep the diff small")).toEqual({
      decision: "approved",
      note: "keep the diff small",
    });
  });

  it("parses /reject with a reason", () => {
    expect(parseGateCommand("/reject wrong module, see ENG-99")).toEqual({
      decision: "rejected",
      note: "wrong module, see ENG-99",
    });
  });

  it("finds the command on any line of a longer comment", () => {
    expect(parseGateCommand("Thought about it overnight.\n/approve\nThanks!")).toMatchObject({
      decision: "approved",
    });
  });

  it("tolerates the casual forms people will actually type", () => {
    expect(parseGateCommand("approve")).toMatchObject({ decision: "approved" });
    expect(parseGateCommand("LGTM")).toMatchObject({ decision: "approved" });
    expect(parseGateCommand("/APPROVE")).toMatchObject({ decision: "approved" });
  });

  it("returns null for ordinary discussion", () => {
    expect(parseGateCommand("I approve of this plan in spirit, but let's discuss")).toBeNull();
    expect(parseGateCommand("what does step 2 mean?")).toBeNull();
    expect(parseGateCommand("")).toBeNull();
  });
});
