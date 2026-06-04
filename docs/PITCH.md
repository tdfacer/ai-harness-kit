# Adopting an AI Development Harness Org-Wide

**The model is a commodity. The system around it is the moat.**

A one-pager for engineering leadership. Stack: TypeScript backend · iOS frontend · AWS.

---

## The problem with where we are today

Cursor and Copilot make **one developer faster at one task**. That is real, but it does not
compound into org throughput. A new AI agent faces the exact same day-one problems as a new
hire: install the tools, find the right repo, learn how to run and test the app, know who to
ask. **None of those problems are solved by a better model** — they are solved by the system
wrapped around it. Buying more model is not the unlock.

## The reframe: a harness is a pipeline with two load-bearing endcaps

```
1 INTAKE → 2 PLAN → 3 ISOLATE → 4 EXECUTE → 5 VERIFY → 6 REVIEW → 7 SHIP → 8 LEARN
   ▲                                            ▲
   garbage in, garbage out          no independent verification ⇒
   (hardest INPUT problem)          a human must run the app on every
                                    PR ⇒ velocity capped (hardest OUTPUT problem)
```

Everything between the endcaps is mostly engineering. The leverage is in **Intake** (a vague
ticket produces plausible-but-wrong code) and **Verification** (without it, a human babysits
every task and the whole system collapses back to "fancy autocomplete").

## What makes it a *system*, not a tool — the closed loop

1. **Independent review** — a separate LLM pass evaluates every diff. The executor never grades its own homework.
2. **Acceptance-criteria verification** — an independent agent builds the branch and tests the *original* AC end-to-end, not just unit tests.
3. **HiC corrections become rules** — when a human fixes a systemic mistake, that correction is promoted to a global skill so it never recurs.
4. **Friction flagging** — agents surface missing tools / unclear instructions on the way out; good ones become policy.

Every human interaction makes the system smarter. That is the difference from any IDE plugin.

## The differentiators worth scaling

- **Intents as presets — constraint is a feature.** Each kind of work bundles `{ model, budget, max_turns, allowed_tools, can_open_pr }`. A narrow tool surface shrinks blast radius and stops wandering.
- **Confidence-gated routing.** Below a 0.6 threshold the router escalates instead of guessing. A confident wrong repo is worse than an honest escalation.
- **Dumb runner, smart orchestrator.** The thing that runs the agent stays thin and swappable; the value (routing, policy, verdicts, learning) lives in the control plane.
- **Skills as the proprietary moat.** Versioned markdown conventions in a registry, PR'd and owned by teams — one team's hard-won conventions become every agent's default.

## Governance / risk — three human-oversight boundaries (EU AI Act Article 14)

| Boundary | Pattern | How |
|----------|---------|-----|
| Task execution | Human-**on**-the-loop | Runs autonomously, escalates on exceptions |
| System governance | Human-**in**-command | Humans own policy, scope, stop conditions |
| Merge / deploy | Human-**in**-the-loop | **Agents open PRs, never merge.** Nothing ships without approval. |

This de-risks the "autonomous agents" conversation: agents never touch protected branches.

## Our stack fit

- **TS backend → ECS Fargate**, read-only root filesystem, scale to zero. Same Claude Agent SDK (TypeScript) the team can read and extend.
- **State → RDS Postgres.** Secrets → Secrets Manager. Everything Terraform, auto-deploy on merge.
- **iOS → the one genuinely net-new line item: EC2 Mac (`mac2.metal`) with a baked Xcode AMI** for build + simulator verification. Flagged as a planned, pooled cost line (24h min allocation) — not a Phase-3 surprise.

## Evidence it works (from the origin system, `trevor-agents`)

- **~3× cost reduction** from prompt caching, at 93–98% cache hit rates.
- **170 initiatives t-shirt-sized in ~20 minutes** (vs. ~3 days) via fan-out child agents on a structured rubric.
- **Parallel throughput**: one developer supervising 5 agents on 5 tickets = 5 things in parallel, not 5× faster at one thing.

## The phased rollout — fund Phase N, prove the metric, earn Phase N+1

| Phase | Goal | Success metric |
|-------|------|----------------|
| **0 — Pilot** | One repo, one intent (`fix_bug`), humans review every line | A **merged agent PR** |
| **1 — Constrain + Review** | 2–3 intent presets + independent review | **% of PRs passing review with zero human edits** (trend up) |
| **2 — Org knowledge + observability** | Skill registry + Langfuse tracing + multi-repo routing | **Routing accuracy** + a dashboard leaders actually open |
| **3 — Verification endcap** | Backend AC verify, then iOS-on-macOS (the velocity unlock) | **% of PRs approvable without a human running the app** |
| **4 — Closed loop + scale** | Corrections→rules, warm pools, multi-channel intake | **Escalation rate trending down** as rules accumulate |

## What we have already

Not slide-ware — a working, **typechecked** starter kit (`ai-harness-kit`): real compilable
TypeScript + Terraform with the 8-stage architecture and contracts wired, `zod` schemas as the
single source of truth, and clearly-marked `TODO(...)`s at every account-specific seam. Clone
it, fill the TODOs, run the control loop locally today.

## The ask

Fund **Phase 0** (one champion repo, `fix_bug`, human on everything) and adopt the trust
dashboard from day one. Trust is earned with numbers, not demos.

**Trust dashboard:** merge rate · human-edit rate · escalation rate · cost/task.
