# Worker runner image — the ephemeral "dumb runner".
#
# One container = one task = one CloudWatch log stream (stream name = TASK_ID).
# The container is launched with a task's env, runs the agent inside /workspace,
# opens a draft PR, and is then thrown away. Nothing persists.
#
# Isolation model:
#   - Read-only root filesystem friendly: the ONLY writable path is /workspace
#     (mount it tmpfs or an ephemeral volume; run with `--read-only`).
#   - No inbound networking required — the worker only reaches OUT to the
#     orchestrator and to git/Anthropic. SIGTERM is honored for clean cancel.
#
# Run example:
#   docker run --rm --read-only \
#     --tmpfs /workspace:rw,exec,size=4g \
#     -e TASK_ID -e ORCHESTRATOR_URL -e ORCHESTRATOR_API_KEY -e ANTHROPIC_API_KEY \
#     harness-worker

FROM node:20-slim

# git is required for clone/branch/commit/push; ca-certificates for HTTPS to
# the orchestrator + GitHub. gh (GitHub CLI) is used by openDraftPr().
RUN apt-get update \
    && apt-get install -y --no-install-recommends git ca-certificates curl gnupg \
    && mkdir -p -m 755 /etc/apt/keyrings \
    && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
        | tee /etc/apt/keyrings/githubcli-archive-keyring.gpg > /dev/null \
    && chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg \
    && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
        > /etc/apt/sources.list.d/github-cli.list \
    && apt-get update \
    && apt-get install -y --no-install-recommends gh \
    && rm -rf /var/lib/apt/lists/*

# tsx lets us run the source-only TypeScript (contracts + worker) without a build.
RUN npm install -g tsx@4

WORKDIR /app

# Install deps first for layer caching. The worker depends on @harness/contracts
# (a workspace package) and the Claude Agent SDK.
COPY apps/worker/package.json ./apps/worker/package.json
COPY packages/contracts/package.json ./packages/contracts/package.json
# A root package.json/workspace manifest wires the @harness/* link.
# TODO(account): if you don't use a root workspace manifest, replace this with
# an explicit `npm install` of the SDK plus a file: link to contracts.
COPY package.json ./package.json
RUN npm install --omit=dev || npm install --omit=dev --workspaces

# Copy source (source-only packages — no build step).
COPY packages/contracts ./packages/contracts
COPY apps/worker ./apps/worker

# Workspace is the only writable path on a read-only root.
RUN mkdir -p /workspace
ENV WORKSPACE_ROOT=/workspace

# Run as the unprivileged node user (image default uid 1000).
USER node

# TASK_ID / ORCHESTRATOR_URL / ORCHESTRATOR_API_KEY / ANTHROPIC_API_KEY come
# from the environment at launch (never baked in).
ENTRYPOINT ["tsx", "apps/worker/src/entrypoint.ts"]
