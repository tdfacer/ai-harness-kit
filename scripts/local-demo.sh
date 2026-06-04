#!/usr/bin/env bash
# local-demo.sh — run the WHOLE harness loop on your laptop, offline.
#
# No AWS, no Docker, no database, no ANTHROPIC_API_KEY, no gh auth. It:
#   1. boots the orchestrator (InMemoryTaskStore) on a local port
#   2. submits a task over HTTP (intent classified by the keyword fallback)
#   3. runs the worker in HARNESS_DRY_RUN mode (mock agent + mock git)
#   4. prints the final task — status=completed with a (mock) draft PR url
#   5. tears the orchestrator down
#
# Usage:  ./scripts/local-demo.sh        (or: make demo)
set -euo pipefail

cd "$(dirname "$0")/.."
PORT="${PORT:-3990}"
BASE="http://localhost:${PORT}"
LOG="$(mktemp)"

note() { printf '\n\033[1;36m== %s ==\033[0m\n' "$1"; }
field() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const o=JSON.parse(s);console.log(o[process.argv[1]]??"")})' "$1"; }

note "1/5  Booting orchestrator on :${PORT} (InMemoryTaskStore, no key, no AWS)"
PORT="$PORT" npx --no-install tsx apps/orchestrator/src/server.ts >"$LOG" 2>&1 &
SRV=$!
trap 'kill "$SRV" 2>/dev/null || true; rm -f "$LOG"' EXIT

# Wait for liveness.
for _ in $(seq 1 30); do
  if curl -fsS "$BASE/healthz" >/dev/null 2>&1; then break; fi
  sleep 0.3
done
curl -fsS "$BASE/healthz" >/dev/null || { echo "orchestrator failed to start:"; cat "$LOG"; exit 1; }
echo "orchestrator up: $(curl -s "$BASE/healthz")"

note "2/5  Submitting a task (intent will be classified)"
TASK=$(curl -fsS -X POST "$BASE/tasks" -H 'content-type: application/json' -d '{
  "instructions": "Fix the crash when an expired login token is used",
  "acceptanceCriteria": ["an expired token returns 401, not 500"],
  "targetRepo": "git@github.com:example/api.git"
}')
ID=$(printf '%s' "$TASK" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).task.id))')
echo "task id     : $ID"
echo "intent      : $(printf '%s' "$TASK" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).task.packet.intent))')"
echo "status      : $(printf '%s' "$TASK" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).task.status))')"

note "3/5  Running the worker (HARNESS_DRY_RUN=1 — mock agent, mock git)"
TASK_ID="$ID" \
ORCHESTRATOR_URL="$BASE" \
ORCHESTRATOR_API_KEY="dev" \
WORKSPACE_ROOT="$(mktemp -d)" \
HARNESS_DRY_RUN=1 \
  npx --no-install tsx apps/worker/src/entrypoint.ts

note "4/5  Final task state (pulled from the orchestrator)"
FINAL=$(curl -fsS "$BASE/tasks/$ID")
printf '%s' "$FINAL" | node -e '
let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
  const t=JSON.parse(s).task;
  console.log("status   :", t.status);
  console.log("cost     : $"+t.costUsd);
  console.log("prUrl    :", t.prUrl);
  console.log("verdict  :", t.verdict ? t.verdict.surface+"/"+t.verdict.status : "none");
  console.log("result   :", t.result ?? "(none)");
  console.log("events   :");
  for (const e of t.events) console.log("   -", e.kind.padEnd(18), e.message);
});'

note "5/5  Done — full loop ran offline, no API key. Shutting down."
