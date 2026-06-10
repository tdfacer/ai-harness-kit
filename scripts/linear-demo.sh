#!/usr/bin/env bash
# linear-demo.sh — the whole Linear-native pipeline, offline, in ~30 seconds.
#
# No Linear workspace, no API key, no network. The model calls are synthesized
# (dry-run) but EVERYTHING deterministic is real: a real git repo is created,
# really cloned into an isolated workspace, a real agent/ branch is cut, a real
# diff is produced, the verify commands really execute and their transcripts
# become evidence files, the plan-approval gate really parks the run until the
# (scripted) human replies "/approve", and the run bundle lands on disk.
#
# What to watch for in the output:
#   1. the plan comment + "⏸ Waiting for approval"
#   2. the scripted human's "/approve" and the gate decision record
#   3. verify command transcripts captured as evidence (exit codes shown)
#   4. the independent review's policy checks
#   5. the final run summary with the per-stage model/cost breakdown
set -euo pipefail
cd "$(dirname "$0")/.."

WORK="$(mktemp -d /tmp/harness-demo.XXXXXX)"
trap 'rm -rf "$WORK"' EXIT

# A real target repo for the run to clone and change.
DEMO_REPO="$WORK/demo-repo"
git init -q -b main "$DEMO_REPO"
git -C "$DEMO_REPO" -c user.name=demo -c user.email=demo@local commit -q --allow-empty -m "init"
echo "# demo service" > "$DEMO_REPO/README.md"
git -C "$DEMO_REPO" add -A
git -C "$DEMO_REPO" -c user.name=demo -c user.email=demo@local commit -q -m "add readme"

# Route the fixture ticket's team (DEMO) at the repo; verify commands prove the
# acceptance criteria mechanically.
cat > "$WORK/harness.config.json" <<EOF
{
  "repos": {
    "DEMO": {
      "url": "$DEMO_REPO",
      "baseBranch": "main",
      "verifyCommands": ["test -f HARNESS_DEMO.md", "grep -q DEMO-42 HARNESS_DEMO.md"],
      "lintCommand": null
    }
  },
  "pollIntervalMs": 1000
}
EOF

export HARNESS_DRY_RUN=1
export HARNESS_ONCE=1
export HARNESS_CONFIG="$WORK/harness.config.json"
export HARNESS_RUNS_DIR="$WORK/runs"
export GIT_AUTHOR_NAME=harness GIT_AUTHOR_EMAIL=harness@local
export GIT_COMMITTER_NAME=harness GIT_COMMITTER_EMAIL=harness@local

npx tsx apps/daemon/src/main.ts

echo
echo "Proof-of-work bundle contents:"
find "$HARNESS_RUNS_DIR" -type f | grep -v '/workspace/' | sed "s|$HARNESS_RUNS_DIR|  runs|"
echo
echo "✔ demo complete. To run against a real Linear workspace + repo:"
echo "    cp harness.config.example.json harness.config.json   # fill in repos"
echo "    LINEAR_API_KEY=... ANTHROPIC_API_KEY=... make daemon"
