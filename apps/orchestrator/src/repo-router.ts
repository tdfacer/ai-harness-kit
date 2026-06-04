import { type WorkPacket } from "@harness/contracts";

/**
 * Repo routing — the multi-tier fallback chain (Playbook §3, principle 5).
 *
 * "Which repo does this work belong to?" is a routing problem, not a guessing
 * problem. We try increasingly fuzzy resolution tiers, each returning a
 * confidence, and gate on confidence: below {@link CONFIDENCE_THRESHOLD} we
 * refuse to guess and escalate to a human. A wrong repo is worse than a paused
 * task.
 */

/** Minimum confidence required to auto-route without human confirmation. */
export const CONFIDENCE_THRESHOLD = 0.6;

/** Which tier produced the resolution — for observability and tuning. */
export type RouteTier =
  | "explicit"
  | "name_mention"
  | "history"
  | "semantic"
  | "default";

/** A successful (or best-effort) resolution. */
export interface RepoResolution {
  needsHuman: false;
  repo: string;
  confidence: number;
  tier: RouteTier;
  rationale: string;
}

/** The confidence gate tripped — no tier was confident enough. */
export interface RepoNeedsHuman {
  needsHuman: true;
  /** Best guess we *would* have used, for the human prompt. Null if none. */
  bestGuess: string | null;
  confidence: number;
  tier: RouteTier | null;
  rationale: string;
}

export type RouteResult = RepoResolution | RepoNeedsHuman;

/**
 * Static repo registry. In-memory for now: maps human-friendly aliases (lower
 * case) to canonical repo slugs/URLs. The `name_mention` tier scans packet text
 * for any of these aliases.
 *
 * TODO(config): load this from a config file / RDS table so ops can edit the
 * routing map without a deploy.
 */
export interface RepoConfig {
  /** Canonical repo identifier (slug or git URL). */
  repo: string;
  /** Lower-cased aliases that, if mentioned in the packet, select this repo. */
  aliases: string[];
}

export const REPO_REGISTRY: ReadonlyArray<RepoConfig> = [
  {
    repo: "git@github.com:tdfacer/trevor-agents.git",
    aliases: ["trevor-agents", "orchestrator", "harness", "control plane"],
  },
  {
    repo: "git@github.com:tdfacer/trevor-agents-mobile.git",
    aliases: ["mobile", "trevor-agents-mobile", "the app", "expo app"],
  },
];

/** The repo used when nothing else resolves and the gate still wants a value. */
export const DEFAULT_REPO = "git@github.com:tdfacer/trevor-agents.git";

// --- Tier implementations ---------------------------------------------------
// Each tier returns a partial resolution (repo + confidence + tier) or null.
interface TierHit {
  repo: string;
  confidence: number;
  tier: RouteTier;
  rationale: string;
}

/** Tier 1 — explicit config on the packet. Highest confidence. */
function tierExplicit(packet: WorkPacket): TierHit | null {
  if (packet.targetRepo && packet.targetRepo.trim().length > 0) {
    return {
      repo: packet.targetRepo,
      confidence: 1,
      tier: "explicit",
      rationale: "packet.targetRepo was set by the caller",
    };
  }
  // Also honor an explicit constraints.repo hint.
  const hint = packet.constraints["repo"];
  if (typeof hint === "string" && hint.trim().length > 0) {
    return {
      repo: hint,
      confidence: 0.95,
      tier: "explicit",
      rationale: "constraints.repo hint supplied by caller",
    };
  }
  return null;
}

/** Tier 2 — a known repo alias is mentioned in the packet text. */
function tierNameMention(packet: WorkPacket): TierHit | null {
  const haystack =
    `${packet.instructions}\n${packet.acceptanceCriteria.join("\n")}`.toLowerCase();
  let best: TierHit | null = null;
  for (const entry of REPO_REGISTRY) {
    for (const alias of entry.aliases) {
      if (haystack.includes(alias.toLowerCase())) {
        // Longer alias = more specific = higher confidence.
        const confidence = Math.min(0.9, 0.6 + alias.length / 50);
        if (!best || confidence > best.confidence) {
          best = {
            repo: entry.repo,
            confidence,
            tier: "name_mention",
            rationale: `matched repo alias "${alias}" in packet text`,
          };
        }
      }
    }
  }
  return best;
}

/**
 * Tier 3 — historical frequency. STUB.
 *
 * TODO(history): query the run_logs / graph_facts store for the repo most
 * frequently associated with this source/reporter/label combination and return
 * it with a confidence derived from the frequency margin. Returns null today so
 * routing falls through to the semantic tier.
 */
function tierHistory(_packet: WorkPacket): TierHit | null {
  return null;
}

/**
 * Tier 4 — semantic search over a repo catalog. STUB.
 *
 * TODO(semantic): embed packet.instructions and nearest-neighbor against a
 * repo_catalog embeddings table (repo descriptions, READMEs, recent commits).
 * Map cosine similarity to confidence. Returns null today.
 */
function tierSemantic(_packet: WorkPacket): TierHit | null {
  return null;
}

/** Tier 5 — the default repo. Low confidence on purpose. */
function tierDefault(_packet: WorkPacket): TierHit {
  return {
    repo: DEFAULT_REPO,
    confidence: 0.3,
    tier: "default",
    rationale: "no tier resolved a repo; fell back to default",
  };
}

/**
 * Resolve the target repo for a packet, walking tiers from most to least
 * confident and applying the confidence gate.
 *
 * Returns `{ needsHuman: true, ... }` when the best confidence is below
 * {@link CONFIDENCE_THRESHOLD} — the control plane should then park the task in
 * `awaiting_human` and surface `bestGuess` to the operator.
 */
export function resolveRepo(packet: WorkPacket): RouteResult {
  const tiers: ReadonlyArray<(p: WorkPacket) => TierHit | null> = [
    tierExplicit,
    tierNameMention,
    tierHistory,
    tierSemantic,
  ];

  let best: TierHit | null = null;
  for (const tier of tiers) {
    const hit = tier(packet);
    if (hit && (!best || hit.confidence > best.confidence)) {
      best = hit;
      // Explicit config is authoritative — short-circuit.
      if (hit.tier === "explicit") break;
    }
  }

  // Default tier always produces a value but never clears the gate on its own.
  const candidate = best ?? tierDefault(packet);

  if (candidate.confidence < CONFIDENCE_THRESHOLD) {
    return {
      needsHuman: true,
      bestGuess: candidate.repo,
      confidence: candidate.confidence,
      tier: candidate.tier,
      rationale: `best confidence ${candidate.confidence.toFixed(
        2,
      )} < gate ${CONFIDENCE_THRESHOLD}: ${candidate.rationale}`,
    };
  }

  return {
    needsHuman: false,
    repo: candidate.repo,
    confidence: candidate.confidence,
    tier: candidate.tier,
    rationale: candidate.rationale,
  };
}
