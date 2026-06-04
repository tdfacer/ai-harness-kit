###############################################################################
# worker.tf — ECS Fargate TASK DEFINITION for ephemeral backend workers
#
# This is a task DEFINITION, not a service. The orchestrator launches one task
# run per WorkPacket (ecs:RunTask, granted in iam.tf). Each run:
#   - runs with readonlyRootFilesystem = true (immutable container image),
#   - mounts a single writable ephemeral /workspace volume for the cloned repo
#     + build artifacts,
#   - uses the least-priv worker_task role (read scoped secrets, write own logs),
#   - logs to aws_cloudwatch_log_group.worker.
#
# LOG STREAM CONVENTION (documented + enforced operationally):
#   The CloudWatch log STREAM NAME for each worker run == the Task `id`
#   (the same `id` from @harness/contracts' Task). The awslogs driver below sets
#   only a stream PREFIX; the orchestrator overrides the full stream name to the
#   task id when it calls RunTask (containerOverrides + a launch-time env), so a
#   single task id maps to exactly one log stream:
#
#       aws logs tail "/<prefix>/<env>/worker" --log-stream-names "<task-id>"
#
#   TODO: in the worker entrypoint / RunTask call, set the awslogs stream to the
#   task id (e.g. via `awslogs-stream-prefix` = "" + a logging shim, or a
#   per-task task definition override). The prefix here is the safe default.
###############################################################################

locals {
  worker_name = "${var.name_prefix}-${var.environment}-worker"
}

#######################
# CloudWatch log group — worker (stream name == task id, see header)
#######################

resource "aws_cloudwatch_log_group" "worker" {
  name              = "/${var.name_prefix}/${var.environment}/worker"
  retention_in_days = 30
}

#######################
# Security group — worker egress only (clone repos, call Anthropic, push PRs)
#######################

resource "aws_security_group" "worker_task" {
  name        = "${local.worker_name}-task"
  description = "Ephemeral backend worker SG (egress only)"
  vpc_id      = var.vpc_id

  # No ingress: workers are not addressable; they pull work and report back out.

  egress {
    description = "Outbound HTTPS (git clone, Anthropic API, package registries)"
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

#######################
# Worker task definition
#######################

resource "aws_ecs_task_definition" "worker" {
  family                   = local.worker_name
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.worker_cpu
  memory                   = var.worker_memory
  execution_role_arn       = aws_iam_role.ecs_task_execution.arn
  task_role_arn            = aws_iam_role.worker_task.arn

  # Writable scratch space for the worker. Root fs is read-only (see below), so
  # all mutable state (cloned repo, build outputs) goes here.
  ephemeral_storage {
    size_in_gib = var.worker_workspace_size_gib
  }

  container_definitions = jsonencode([
    {
      name      = "worker"
      image     = "${var.image_repository_url}:${var.image_tag}"
      essential = true

      # HARD ISOLATION: the container's root filesystem is immutable at runtime.
      readonlyRootFilesystem = true

      # Single writable mount. Everything mutable lives under /workspace.
      mountPoints = [
        {
          sourceVolume  = "workspace"
          containerPath = "/workspace"
          readOnly      = false
        }
      ]

      # Non-secret config. WORKER_MODE flips the entrypoint to worker behavior.
      environment = [
        { name = "HARNESS_ENV", value = var.environment },
        { name = "WORKER_MODE", value = "1" },
        { name = "WORKSPACE_DIR", value = "/workspace" },
        # The orchestrator overrides these per task at RunTask time:
        # TASK_ID (== log stream name), WORK_PACKET (JSON of @harness/contracts WorkPacket).
      ]

      # Secrets injected at boot — never baked into the image. The worker role is
      # scoped (iam.tf) to read only these two secret ARNs.
      secrets = [
        { name = "ANTHROPIC_API_KEY", valueFrom = local.secret_anthropic_value_from },
        { name = "GITHUB_TOKEN", valueFrom = local.secret_github_value_from },
      ]

      logConfiguration = {
        logDriver = "awslogs"
        options = {
          "awslogs-group"  = aws_cloudwatch_log_group.worker.name
          "awslogs-region" = var.region
          # Prefix is the default; the orchestrator sets the real stream == task id.
          # (awslogs builds stream as "<prefix>/<container>/<task-uuid>" unless
          #  overridden — see header TODO for forcing stream == task id.)
          "awslogs-stream-prefix" = "task"
        }
      }
    }
  ])

  # Declare the writable ephemeral volume mounted at /workspace above.
  volume {
    name = "workspace"
    # Fargate uses task-level ephemeral_storage for this; no host/EBS volume.
  }
}

output "worker_task_definition_arn" {
  description = "ARN of the ephemeral worker task definition (orchestrator RunTask target)."
  value       = aws_ecs_task_definition.worker.arn
}

output "worker_log_group_name" {
  description = "Worker CloudWatch log group. Stream name == Task id."
  value       = aws_cloudwatch_log_group.worker.name
}
