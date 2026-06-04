###############################################################################
# iam.tf — least-privilege task/execution roles
#
# Three roles:
#   1. ecs_task_execution  — shared ECS *execution* role (pull image, write logs,
#                            pull the secrets ECS injects at boot). Used by both
#                            the orchestrator and worker task definitions.
#   2. orchestrator_task   — the orchestrator app role (read both secrets, talk to RDS
#                            via IAM-less password; here scoped to logs + secrets).
#   3. worker_task         — the ephemeral worker role. CAN read only its scoped
#                            secrets and write only its own logs. Nothing else.
#
# No account IDs or ARNs are hardcoded; secret ARNs come from variables.
###############################################################################

data "aws_caller_identity" "current" {}
data "aws_region" "current" {}

locals {
  account_id = data.aws_caller_identity.current.account_id
  region     = data.aws_region.current.name
}

#######################
# Trust policy shared by all ECS task roles
#######################

data "aws_iam_policy_document" "ecs_tasks_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ecs-tasks.amazonaws.com"]
    }
  }
}

###############################################################################
# 1. ECS task EXECUTION role (image pull + log creation + boot-time secret pull)
###############################################################################

resource "aws_iam_role" "ecs_task_execution" {
  name               = "${var.name_prefix}-${var.environment}-ecs-exec"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_assume.json
}

# Standard managed policy: ECR pull + CloudWatch Logs create/put.
resource "aws_iam_role_policy_attachment" "ecs_task_execution_managed" {
  role       = aws_iam_role.ecs_task_execution.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

# The execution role also needs to read the secrets that ECS injects at boot
# (the `secrets` mapping in a task def is resolved by the execution role).
data "aws_iam_policy_document" "exec_secrets_read" {
  statement {
    sid     = "ReadBootSecrets"
    actions = ["secretsmanager:GetSecretValue"]
    resources = [
      var.anthropic_api_key_secret_arn,
      var.github_token_secret_arn,
      # The orchestrator task def also injects PGPASSWORD from this secret at boot;
      # the execution role resolves ALL `secrets` mappings, so it must read it too.
      aws_secretsmanager_secret.rds_password.arn,
    ]
  }
}

resource "aws_iam_role_policy" "exec_secrets_read" {
  name   = "boot-secrets-read"
  role   = aws_iam_role.ecs_task_execution.id
  policy = data.aws_iam_policy_document.exec_secrets_read.json
}

###############################################################################
# 2. ORCHESTRATOR task role (app-level perms)
###############################################################################

resource "aws_iam_role" "orchestrator_task" {
  name               = "${var.name_prefix}-${var.environment}-orchestrator-task"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_assume.json
}

data "aws_iam_policy_document" "orchestrator_task" {
  # Orchestrator may need to read both secrets at runtime (not only at boot),
  # e.g. to mint per-task scoped material.
  statement {
    sid     = "ReadSecrets"
    actions = ["secretsmanager:GetSecretValue"]
    resources = [
      var.anthropic_api_key_secret_arn,
      var.github_token_secret_arn,
    ]
  }

  # Write to its own log group only.
  statement {
    sid = "WriteOwnLogs"
    actions = [
      "logs:CreateLogStream",
      "logs:PutLogEvents",
    ]
    resources = [
      "${aws_cloudwatch_log_group.orchestrator.arn}:*",
    ]
  }

  # Launch worker tasks. Scoped to the worker task definition family + this cluster.
  statement {
    sid     = "RunWorkerTasks"
    actions = ["ecs:RunTask"]
    resources = [
      # Wildcard on revision so new task-def revisions don't break the grant.
      "${replace(aws_ecs_task_definition.worker.arn, "/:[0-9]+$/", "")}:*",
    ]
    condition {
      test     = "ArnEquals"
      variable = "ecs:cluster"
      values   = [aws_ecs_cluster.this.arn]
    }
  }

  # Pass the worker task + execution roles to ECS when launching workers.
  statement {
    sid     = "PassWorkerRoles"
    actions = ["iam:PassRole"]
    resources = [
      aws_iam_role.worker_task.arn,
      aws_iam_role.ecs_task_execution.arn,
    ]
    condition {
      test     = "StringEquals"
      variable = "iam:PassedToService"
      values   = ["ecs-tasks.amazonaws.com"]
    }
  }
}

resource "aws_iam_role_policy" "orchestrator_task" {
  name   = "orchestrator-task"
  role   = aws_iam_role.orchestrator_task.id
  policy = data.aws_iam_policy_document.orchestrator_task.json
}

###############################################################################
# 3. WORKER task role — read scoped secrets + write its own logs. Nothing else.
###############################################################################

resource "aws_iam_role" "worker_task" {
  name               = "${var.name_prefix}-${var.environment}-worker-task"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_assume.json
}

data "aws_iam_policy_document" "worker_task" {
  # Read ONLY the secrets a worker legitimately needs: Anthropic key + GitHub token.
  statement {
    sid     = "ReadScopedSecrets"
    actions = ["secretsmanager:GetSecretValue"]
    resources = [
      var.anthropic_api_key_secret_arn,
      var.github_token_secret_arn,
    ]
  }

  # Write ONLY to the worker log group. Note: worker stream name == Task id
  # (see worker.tf). No CreateLogGroup, no read, no other group.
  statement {
    sid = "WriteWorkerLogs"
    actions = [
      "logs:CreateLogStream",
      "logs:PutLogEvents",
    ]
    resources = [
      "${aws_cloudwatch_log_group.worker.arn}:*",
    ]
  }

  # NOTE: intentionally NO ecs:*, ec2:*, s3:*, secretsmanager:List*, kms:* etc.
  # A worker is a blast-radius-contained executor of a single WorkPacket.
}

resource "aws_iam_role_policy" "worker_task" {
  name   = "worker-task"
  role   = aws_iam_role.worker_task.id
  policy = data.aws_iam_policy_document.worker_task.json
}
