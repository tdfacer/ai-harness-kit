###############################################################################
# variables.tf — all inputs for the @harness infra module
#
# Every account/VPC/ARN-specific value is here as a variable with a TODO.
# No real account IDs or ARNs appear anywhere in this module.
###############################################################################

#######################
# Core / placement
#######################

variable "region" {
  description = "AWS region for all resources."
  type        = string
  default     = "us-east-1"
}

variable "environment" {
  description = "Deployment environment name (dev|staging|prod). Used in resource names + log group paths."
  type        = string
  default     = "dev"

  validation {
    condition     = contains(["dev", "staging", "prod"], var.environment)
    error_message = "environment must be one of: dev, staging, prod."
  }
}

variable "name_prefix" {
  description = "Prefix for all named resources."
  type        = string
  default     = "harness"
}

variable "vpc_id" {
  description = "Existing VPC ID to deploy into. TODO: set to your VPC."
  type        = string
  # TODO: e.g. "vpc-0123456789abcdef0"
}

variable "subnet_ids" {
  description = <<-EOT
    Subnet IDs for Fargate tasks, ALB, RDS, and the Mac host ENI.
    Private subnets recommended for tasks/RDS; public (or via NAT) needed for ALB.
    TODO: provide at least two subnets in different AZs.
  EOT
  type        = list(string)
  # TODO: e.g. ["subnet-aaa", "subnet-bbb"]
}

variable "alb_subnet_ids" {
  description = <<-EOT
    Subnets for the orchestrator ALB. Often public subnets. If empty, falls back
    to subnet_ids. TODO: set if ALB needs different (public) subnets than tasks.
  EOT
  type        = list(string)
  default     = []
}

#######################
# Secrets (referenced, never created with values here)
#######################

variable "anthropic_api_key_secret_arn" {
  description = <<-EOT
    ARN of the Secrets Manager secret holding ANTHROPIC_API_KEY.
    Referenced (read) by task roles; injected at boot via ECS secrets mapping.
    TODO: arn:aws:secretsmanager:<region>:<account>:secret:harness/anthropic-api-key-XXXXXX
  EOT
  type        = string
}

variable "github_token_secret_arn" {
  description = <<-EOT
    ARN of the Secrets Manager secret holding the GitHub token (for clone/PR).
    Referenced (read) by the worker role only; injected at boot.
    TODO: arn:aws:secretsmanager:<region>:<account>:secret:harness/github-token-XXXXXX
  EOT
  type        = string
}

#######################
# Container image
#######################

variable "image_repository_url" {
  description = "ECR (or other registry) repository URL for the orchestrator/worker image. TODO: set to your ECR repo."
  type        = string
  # TODO: e.g. "<account>.dkr.ecr.<region>.amazonaws.com/harness"
}

variable "image_tag" {
  description = "Image tag to deploy (e.g. git sha or 'latest'). Set by CI on deploy."
  type        = string
  default     = "latest"
}

#######################
# Orchestrator (Fargate service) sizing
#######################

variable "orchestrator_cpu" {
  description = "Fargate CPU units for the orchestrator task (256|512|1024|2048|4096)."
  type        = number
  default     = 1024
}

variable "orchestrator_memory" {
  description = "Fargate memory (MiB) for the orchestrator task."
  type        = number
  default     = 2048
}

variable "orchestrator_desired_count" {
  description = "Number of orchestrator service replicas."
  type        = number
  default     = 2
}

variable "orchestrator_container_port" {
  description = "Port the orchestrator API listens on inside the container."
  type        = number
  default     = 8080
}

variable "orchestrator_acm_certificate_arn" {
  description = <<-EOT
    ACM certificate ARN for the orchestrator ALB HTTPS listener.
    TODO: arn:aws:acm:<region>:<account>:certificate/REPLACE-ME
  EOT
  type        = string
  # No default: must be provided. Kept as a variable so the module validates
  # without a real ARN literal in source.
}

#######################
# Worker (Fargate task) sizing
#######################

variable "worker_cpu" {
  description = "Fargate CPU units for an ephemeral backend worker task."
  type        = number
  default     = 2048
}

variable "worker_memory" {
  description = "Fargate memory (MiB) for an ephemeral backend worker task."
  type        = number
  default     = 4096
}

variable "worker_workspace_size_gib" {
  description = "Size of the ephemeral writable /workspace volume (GiB). Fargate ephemeral storage range 21-200."
  type        = number
  default     = 50
}

#######################
# iOS Mac (EC2 Dedicated Host) — see ios-mac.tf cost caveat
#######################

variable "ios_mac_ami_id" {
  description = <<-EOT
    AMI ID of the pre-baked macOS image with Xcode + iOS toolchain installed.
    Build this out-of-band (e.g. Packer) and pin it. TODO: set to your AMI.
  EOT
  type        = string
  # TODO: e.g. "ami-0123456789abcdef0"
}

variable "ios_mac_instance_type" {
  description = "macOS instance type. Must match the Dedicated Host family (mac2 => mac2.metal)."
  type        = string
  default     = "mac2.metal"
}

variable "ios_mac_availability_zone" {
  description = "AZ to allocate the Mac Dedicated Host in. TODO: pick an AZ that offers mac2."
  type        = string
  # TODO: e.g. "us-east-1a"
}

variable "ios_mac_warm_pool_size" {
  description = "Number of warm Mac hosts to keep allocated. Keep at 1 to bound cost (see 24h min)."
  type        = number
  default     = 1
}

#######################
# RDS Postgres (task state)
#######################

variable "rds_instance_class" {
  description = "RDS instance class for the orchestrator state DB."
  type        = string
  default     = "db.t4g.small"
}

variable "rds_allocated_storage_gib" {
  description = "Allocated storage (GiB) for the RDS instance."
  type        = number
  default     = 20
}

variable "rds_engine_version" {
  description = "PostgreSQL engine version."
  type        = string
  default     = "16.3"
}

variable "rds_db_name" {
  description = "Initial database name."
  type        = string
  default     = "harness"
}

variable "rds_master_username" {
  description = "Master username for the RDS instance."
  type        = string
  default     = "harness_admin"
}

variable "rds_multi_az" {
  description = "Enable Multi-AZ for the RDS instance (recommend true in prod)."
  type        = bool
  default     = false
}

variable "rds_deletion_protection" {
  description = "Protect the RDS instance from deletion (recommend true in prod)."
  type        = bool
  default     = false
}
