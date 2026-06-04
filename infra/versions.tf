###############################################################################
# versions.tf — Terraform & provider version constraints
#
# Pin everything so plans are reproducible across machines and CI.
###############################################################################

terraform {
  required_version = ">= 1.6.0, < 2.0.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.40"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.6"
    }
  }

  # TODO: configure remote state. Example (uncomment + fill in):
  #
  # backend "s3" {
  #   bucket         = "TODO-your-tf-state-bucket"
  #   key            = "ai-harness-kit/infra/terraform.tfstate"
  #   region         = "us-east-1"
  #   dynamodb_table = "TODO-your-tf-lock-table"
  #   encrypt        = true
  # }
}

provider "aws" {
  region = var.region

  # TODO: if you assume a role for deploys, configure it here or via env/CI.
  # assume_role {
  #   role_arn = "arn:aws:iam::TODO-ACCOUNT-ID:role/TODO-deploy-role"
  # }

  default_tags {
    tags = {
      Project   = "ai-harness-kit"
      ManagedBy = "terraform"
      Component = "infra"
    }
  }
}
