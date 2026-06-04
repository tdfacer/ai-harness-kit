###############################################################################
# orchestrator.tf — ECS Fargate service for the @harness/orchestrator API
#
# Long-running, stateless API tier behind an ALB. Durable state lives in RDS
# (rds.tf). Scales horizontally via orchestrator_desired_count.
#
# Routing note: this skeleton fronts the service with an Application Load
# Balancer. An HTTP API Gateway (HTTP API + VPC Link to the ALB/NLB) is a valid
# alternative if you want managed auth/throttling at the edge — see the TODO
# near the listener.
###############################################################################

locals {
  cluster_name          = "${var.name_prefix}-${var.environment}"
  orchestrator_name     = "${var.name_prefix}-${var.environment}-orchestrator"
  effective_alb_subnets = length(var.alb_subnet_ids) > 0 ? var.alb_subnet_ids : var.subnet_ids
}

#######################
# Shared ECS cluster (used by orchestrator service + worker tasks)
#######################

resource "aws_ecs_cluster" "this" {
  name = local.cluster_name

  setting {
    name  = "containerInsights"
    value = "enabled"
  }
}

#######################
# CloudWatch log group — orchestrator
#######################

resource "aws_cloudwatch_log_group" "orchestrator" {
  name              = "/${var.name_prefix}/${var.environment}/orchestrator"
  retention_in_days = 30
}

#######################
# Security groups
#######################

resource "aws_security_group" "alb" {
  name        = "${local.orchestrator_name}-alb"
  description = "Ingress to orchestrator ALB"
  vpc_id      = var.vpc_id

  ingress {
    description = "HTTPS from internet (TODO: restrict to known CIDRs if internal-only)"
    from_port   = 443
    to_port     = 443
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"] # TODO: tighten for non-public deployments
  }

  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

resource "aws_security_group" "orchestrator_task" {
  name        = "${local.orchestrator_name}-task"
  description = "Orchestrator Fargate task SG"
  vpc_id      = var.vpc_id

  ingress {
    description     = "App port from ALB only"
    from_port       = var.orchestrator_container_port
    to_port         = var.orchestrator_container_port
    protocol        = "tcp"
    security_groups = [aws_security_group.alb.id]
  }

  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

#######################
# Application Load Balancer
#######################

resource "aws_lb" "orchestrator" {
  name               = "${var.name_prefix}-${var.environment}-orch"
  load_balancer_type = "application"
  subnets            = local.effective_alb_subnets
  security_groups    = [aws_security_group.alb.id]
}

resource "aws_lb_target_group" "orchestrator" {
  name        = "${var.name_prefix}-${var.environment}-orch"
  port        = var.orchestrator_container_port
  protocol    = "HTTP"
  vpc_id      = var.vpc_id
  target_type = "ip" # required for Fargate awsvpc networking

  health_check {
    path                = "/health" # TODO: confirm orchestrator health route
    healthy_threshold   = 2
    unhealthy_threshold = 3
    interval            = 15
    matcher             = "200"
  }
}

resource "aws_lb_listener" "orchestrator_https" {
  load_balancer_arn = aws_lb.orchestrator.arn
  port              = 443
  protocol          = "HTTPS"
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-2021-06"

  # TODO: provide an ACM cert ARN for your domain via var.orchestrator_acm_certificate_arn.
  # Left as a variable (not a literal) so the skeleton validates without a real ARN.
  certificate_arn = var.orchestrator_acm_certificate_arn

  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.orchestrator.arn
  }

  # Alternative edge: instead of exposing this ALB directly, put an API Gateway
  # HTTP API in front via a VPC Link for managed auth/throttling. TODO if desired.
}

#######################
# Task definition + service
#######################

resource "aws_ecs_task_definition" "orchestrator" {
  family                   = local.orchestrator_name
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.orchestrator_cpu
  memory                   = var.orchestrator_memory
  execution_role_arn       = aws_iam_role.ecs_task_execution.arn
  task_role_arn            = aws_iam_role.orchestrator_task.arn

  container_definitions = jsonencode([
    {
      name      = "orchestrator"
      image     = "${var.image_repository_url}:${var.image_tag}"
      essential = true

      portMappings = [
        {
          containerPort = var.orchestrator_container_port
          protocol      = "tcp"
        }
      ]

      # Non-secret config only. Secrets come via the `secrets` block below.
      environment = [
        { name = "HARNESS_ENV", value = var.environment },
        { name = "PORT", value = tostring(var.orchestrator_container_port) },
        # DB connection assembled from RDS outputs (rds.tf). Password is a secret.
        { name = "PGHOST", value = aws_db_instance.task_state.address },
        { name = "PGPORT", value = tostring(aws_db_instance.task_state.port) },
        { name = "PGDATABASE", value = var.rds_db_name },
        { name = "PGUSER", value = var.rds_master_username },
      ]

      # Injected at boot from Secrets Manager — never baked into the image.
      secrets = [
        { name = "ANTHROPIC_API_KEY", valueFrom = local.secret_anthropic_value_from },
        { name = "GITHUB_TOKEN", valueFrom = local.secret_github_value_from },
        { name = "PGPASSWORD", valueFrom = aws_secretsmanager_secret.rds_password.arn },
      ]

      logConfiguration = {
        logDriver = "awslogs"
        options = {
          "awslogs-group"         = aws_cloudwatch_log_group.orchestrator.name
          "awslogs-region"        = var.region
          "awslogs-stream-prefix" = "orchestrator"
        }
      }
    }
  ])
}

resource "aws_ecs_service" "orchestrator" {
  name            = local.orchestrator_name
  cluster         = aws_ecs_cluster.this.id
  task_definition = aws_ecs_task_definition.orchestrator.arn
  desired_count   = var.orchestrator_desired_count
  launch_type     = "FARGATE"

  network_configuration {
    subnets          = var.subnet_ids
    security_groups  = [aws_security_group.orchestrator_task.id]
    assign_public_ip = false # tasks in private subnets; egress via NAT/VPC endpoints
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.orchestrator.arn
    container_name   = "orchestrator"
    container_port   = var.orchestrator_container_port
  }

  # Let CI roll new image tags without Terraform fighting the deployment.
  lifecycle {
    ignore_changes = [task_definition]
  }

  depends_on = [aws_lb_listener.orchestrator_https]
}

output "orchestrator_alb_dns_name" {
  description = "Public DNS of the orchestrator ALB."
  value       = aws_lb.orchestrator.dns_name
}
