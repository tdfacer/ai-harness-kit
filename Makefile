# ai-harness-kit — common tasks.
# `make help` lists targets. The kit is source-only (tsx runs .ts directly);
# there is no build step for the TypeScript packages.

.DEFAULT_GOAL := help
.PHONY: help install typecheck dev demo real-run orchestrator worker fmt deploy plan destroy clean

help: ## List available targets
	@grep -E '^[a-zA-Z_-]+:.*?## .*$$' $(MAKEFILE_LIST) | \
		awk 'BEGIN {FS = ":.*?## "}; {printf "  \033[36m%-14s\033[0m %s\n", $$1, $$2}'

install: ## Install all workspace dependencies
	npm install

typecheck: ## Type-check every workspace (the kit's main quality gate)
	npm run typecheck

dev: ## Run the orchestrator control plane with hot reload
	npm run dev:orchestrator

demo: ## Run the whole loop offline (no AWS, no API key) — boot, submit, dry-run worker, show result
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
