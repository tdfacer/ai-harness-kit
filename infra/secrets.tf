###############################################################################
# secrets.tf — Secrets Manager REFERENCES (not creation)
#
# We deliberately do NOT create the secret *values* here. ANTHROPIC_API_KEY and
# the GitHub token are managed out-of-band (bootstrap module / manual rotation),
# so their plaintext never lands in Terraform state.
#
# Access model (enforced in iam.tf):
#   - The ECS *execution* role reads these at task boot to populate the container's
#     `secrets` env mapping (see orchestrator.tf / worker.tf `secrets` blocks).
#   - The worker *task* role can read ONLY these two scoped ARNs at runtime.
#   - Secrets are injected at boot, NEVER baked into container images, and never
#     placed in the task definition's plaintext `environment`.
###############################################################################

# Reference the existing secrets by ARN so we can (a) validate they exist and
# (b) expose name/arn outputs for the task definitions.
data "aws_secretsmanager_secret" "anthropic_api_key" {
  arn = var.anthropic_api_key_secret_arn
  # TODO: ensure this secret exists before apply; create via your bootstrap flow,
  #       e.g. `aws secretsmanager create-secret --name harness/anthropic-api-key ...`
}

data "aws_secretsmanager_secret" "github_token" {
  arn = var.github_token_secret_arn
  # TODO: ensure this secret exists before apply.
}

locals {
  # Convenience handles for the ECS `secrets` mappings in the task definitions.
  # `valueFrom` accepts the secret ARN (optionally :json-key:: for a single field).
  secret_anthropic_value_from = data.aws_secretsmanager_secret.anthropic_api_key.arn
  secret_github_value_from    = data.aws_secretsmanager_secret.github_token.arn
}

output "anthropic_secret_arn" {
  description = "ARN of the referenced ANTHROPIC_API_KEY secret."
  value       = data.aws_secretsmanager_secret.anthropic_api_key.arn
}

output "github_token_secret_arn" {
  description = "ARN of the referenced GitHub token secret."
  value       = data.aws_secretsmanager_secret.github_token.arn
}
