/**
 * @harness/observability — tracing + the learning loop.
 *
 * "You can't improve what you don't trace." This package gives the harness:
 *   - tracing.ts          — a thin Langfuse/OTel wrapper; labels → categorical scores
 *   - labeling.ts         — set/derive TaskLabels; human corrections → candidate rules
 *   - dashboard-metrics.ts — the trust dashboard leaders look at
 *
 * Re-exports are explicit so the public surface is auditable.
 */

// Tracing.
export {
  type Span,
  type Trace,
  type Tracer,
  SCORE_NAMES,
  type CategoricalScore,
  labelsToScores,
  type LangfuseConfig,
  type LangfuseClient,
  langfuseConfigFromEnv,
  NoopTracer,
  LangfuseTracer,
  createTracer,
} from "./tracing.js";

// Labeling + the closed loop.
export {
  emptyLabels,
  setLabels,
  withOutcome,
  type PrWebhookSignal,
  deriveOutcomeFromPr,
  deriveEscalationQuality,
  deriveReviewAccuracy,
  type CorrectionRecord,
  extractCorrections,
  type CandidateRule,
  clusterCorrections,
} from "./labeling.js";

// Trust dashboard.
export {
  type DashboardMetrics,
  type RateMetric,
  computeDashboardMetrics,
  formatDashboardMetrics,
} from "./dashboard-metrics.js";
