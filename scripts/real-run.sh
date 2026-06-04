#!/usr/bin/env bash
# real-run.sh — submit one task to a RUNNING orchestrator and execute it with
# the worker, end to end. Driven by `make real-run` (see its --help line).
#
# Prereqs:
#   - the orchestrator is already up (in another terminal: `make dev`)
#   - for a REAL run: ANTHROPIC_API_KEY exported, repo cloneable, `gh auth` done
#     if the intent opens a PR. For an offline run, pass DRY=1 (no key needed).
#
# Inputs (env, set by the Makefile from `make VAR=...`):
#   REPO          (required) clone URL of the target repo
#   INSTRUCTIONS  (required) what to do
#   INTENT        (default investigate) investigate | fix_bug | implement_feature | run_tests
#   AC            (optional) acceptance criteria, "||"-separated: "crit one||crit two"
#   BRANCH        (default main) base branch to branch off / PR into
#   DRY           (optional) "1" → HARNESS_DRY_RUN (mock agent + git, no key)
#   ORCHESTRATOR_URL      (default http://localhost:3000)
#   ORCHESTRATOR_API_KEY  (default dev)
set -euo pipefail
cd "$(dirname "$0")/.."

INTENT="${INTENT:-investigate}"
BRANCH="${BRANCH:-main}"
ORCHESTRATOR_URL="${ORCHESTRATOR_URL:-http://localhost:3000}"
ORCHESTRATOR_API_KEY="${ORCHESTRATOR_API_KEY:-dev}"

note() { printf '\n\033[1;36m== %s ==\033[0m\n' "$1"; }
die()  { printf '\033[1;31m✗ %s\033[0m\n' "$1" >&2; exit 1; }

# --- validate ----------------------------------------------------------------
[ -n "${REPO:-}" ]         || die "REPO is required.  e.g. make real-run REPO=git@github.com:you/repo.git INSTRUCTIONS='...'"
[ -n "${INSTRUCTIONS:-}" ] || die "INSTRUCTIONS is required."
if [ -z "${DRY:-}" ] && [ -z "${ANTHROPIC_API_KEY:-}" ]; then
  die "ANTHROPIC_API_KEY not set (needed for a real run). Export it, or pass DRY=1 for an offline run."
fi
curl -fsS "$ORCHESTRATOR_URL/healthz" >/dev/null 2>&1 \
  || die "orchestrator not reachable at $ORCHESTRATOR_URL — start it in another terminal: make dev"

# --- 1. build the payload (via node, so quotes/specials in args are safe) ----
PAYLOAD=$(INSTRUCTIONS="$INSTRUCTIONS" REPO="$REPO" INTENT="$INTENT" BRANCH="$BRANCH" AC="${AC:-}" node -e '
const ac = (process.env.AC || "").split("||").map(s => s.trim()).filter(Boolean);
process.stdout.write(JSON.stringify({
  instructions: process.env.INSTRUCTIONS,
  targetRepo: process.env.REPO,
  intent: process.env.INTENT,
  branch: process.env.BRANCH,
  acceptanceCriteria: ac,
}));
')

note "1/3  Submitting task  (intent=$INTENT, repo=$REPO${DRY:+, DRY-RUN})"
RESP=$(curl -fsS -X POST "$ORCHESTRATOR_URL/tasks" -H 'content-type: application/json' -d "$PAYLOAD")
ID=$(printf '%s' "$RESP" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).task.id)}catch{process.exit(0)}})')
[ -n "$ID" ] || { echo "$RESP"; die "submit failed — no task id returned (see response above)."; }
printf '%s' "$RESP" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const t=JSON.parse(s).task;console.log("  id     :",t.id);console.log("  intent :",t.packet.intent);console.log("  status :",t.status);})'

# A task parked for a human (routing gate) cannot be run by the worker yet.
STATUS=$(printf '%s' "$RESP" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).task.status))')
[ "$STATUS" = "awaiting_human" ] && die "task is awaiting_human (routing below confidence) — confirm the repo via POST /tasks/$ID/respond first."

note "2/3  Running the worker${DRY:+ (DRY-RUN: mock agent + git)}"
# Use `env` (not bare VAR=val prefixes) so the conditional ${DRY:+...} assignment
# is parsed by env, not mistaken for a command word by the shell.
env \
  TASK_ID="$ID" \
  ORCHESTRATOR_URL="$ORCHESTRATOR_URL" \
  ORCHESTRATOR_API_KEY="$ORCHESTRATOR_API_KEY" \
  WORKSPACE_ROOT="$(mktemp -d)" \
  ${DRY:+HARNESS_DRY_RUN=1} \
  npx --no-install tsx apps/worker/src/entrypoint.ts

note "3/3  Final task state"
curl -fsS "$ORCHESTRATOR_URL/tasks/$ID" | node -e '
let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
  const t=JSON.parse(s).task;
  console.log("  status :", t.status);
  console.log("  cost   : $"+t.costUsd);
  console.log("  prUrl  :", t.prUrl ?? "none");
  console.log("  verdict:", t.verdict ? t.verdict.surface+"/"+t.verdict.status : "none");
  const turns = t.events.filter(e => e.kind==="tool_use" || e.kind==="agent_text").length;
  console.log("  turns  :", turns, "logged activity events");
  if (t.result) {
    console.log("\n  ── agent result ──");
    console.log(t.result.split("\n").map(l => "  "+l).join("\n"));
  } else {
    console.log("  result : (none)");
  }
});'
echo
echo "Full activity + result: curl -s $ORCHESTRATOR_URL/tasks/$ID | jq '.task | {result, events}'"
