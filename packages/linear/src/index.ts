/**
 * @harness/linear — Linear integration for the harness.
 *
 * The label taxonomy (the human "UI"), the LinearPort seam, the real
 * @linear/sdk adapter, and an offline mock. The engine and daemon import ONLY
 * from here — never from @linear/sdk directly.
 */

export {
  TRIGGER_LABELS,
  STATUS_LABEL_PREFIX,
  STATUS_LABELS,
  ALL_HARNESS_LABELS,
  modeFromLabels,
  hasStatusLabel,
  statusLabelForRun,
  parseGateCommand,
  type StatusLabel,
  type GateCommand,
} from "./labels.js";

export { type LinearPort } from "./port.js";
export { LinearApiPort, type LinearApiPortOptions } from "./linear-api.js";
export { MockLinearPort, type MockLinearPortOptions, type MockComment } from "./mock.js";
