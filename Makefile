# ai-harness-kit — common tasks.
# `make help` lists targets. The kit is source-only (tsx runs .ts directly);
# there is no build step for the TypeScript packages.

.DEFAULT_GOAL := help
.PHONY: help install typecheck demo daemon dev demo-v1 real-run orchestrator worker fmt deploy plan destroy clean

help: ## Show common workflow + all targets
	@printf '\n  \033[1mai-harness-kit\033[0m — label a Linear ticket, get verifiable work back.\n\n'
	@printf '  \033[1mQuick start (v2 — Linear-native, stage-gated)\033[0m\n'
	@printf '    make install                                  # once\n'
	@printf '    make demo                                     # whole pipeline offline: plan → gate → implement → verify → review\n'
	@printf '    cp harness.config.example.json harness.config.json   # route teams → repos\n'
	@printf '    LINEAR_API_KEY=... ANTHROPIC_API_KEY=... make daemon  # watch real tickets\n\n'
	@printf '  \033[1mTrigger labels\033[0m  (the autonomy ladder — put one on a ticket)\n'
	@printf '    agent:analyze    read-only investigation → findings comment\n'
	@printf '    agent:plan       heavy-model plan posted as a comment, then stop\n'
	@printf '    agent (default)  plan → \033[1mhuman /approve gate\033[0m → implement → verify → review → draft PR\n'
	@printf '    agent:auto       same, but the plan gate auto-approves (trusted ticket shapes only)\n\n'
	@printf '  \033[1mDocs:\033[0m docs/LINEAR.md (setup + taxonomy) · docs/ARCHITECTURE.md · v1 control plane: docs/USAGE.md\n\n'
	@printf '  \033[1mTargets\033[0m\n'
	@grep -E '^[a-zA-Z_-]+:.*?## .*$$' $(MAKEFILE_LIST) | \
		awk 'BEGIN {FS = ":.*?## "}; {printf "    \033[36m%-12s\033[0m %s\n", $$1, $$2}'
	@printf '\n'

install: ## Install all workspace dependencies
	npm install

typecheck: ## Type-check every workspace (the kit's main quality gate)
	npm run typecheck

demo: ## v2: whole Linear pipeline offline (no key) — plan, /approve gate, implement, verify evidence, review
	./scripts/linear-demo.sh

daemon: ## v2: watch real Linear tickets (needs LINEAR_API_KEY, ANTHROPIC_API_KEY, harness.config.json)
	npm run start --workspace @harness/daemon

dev: ## v1: run the orchestrator control plane with hot reload
	npm run dev:orchestrator

demo-v1: ## v1: the original submit→worker loop offline
	./scripts/local-demo.sh

real-run: ## Submit+run a task against a running `make dev`. Args: REPO= INSTRUCTIONS= [INTENT=investigate] [AC="a||b"] [BRANCH=main] [DRY=1]
	@REPO='$(REPO)' INSTRUCTIONS='$(INSTRUCTIONS)' INTENT='$(INTENT)' AC='$(AC)' BRANCH='$(BRANCH)' DRY='$(DRY)' ./scripts/real-run.sh

orchestrator: ## Start the orchestrator (no watch)
	npm run start:orchestrator

worker: ## Run a single task in the worker (set TASK_ID + ORCHESTRATOR_URL)
	npm run worker:run

# ─── Infrastructure (Terraform, in infra/) ───────────────────────────────────
plan: ## terraform plan (provisions Fargate + EC2 Mac + RDS + secrets)
	cd infra && terraform plan

deploy: ## terraform apply
	cd infra && terraform apply

destroy: ## terraform destroy
	cd infra && terraform destroy

clean: ## Remove node_modules and lockfile-derived artifacts
	rm -rf node_modules apps/*/node_modules packages/*/node_modules
