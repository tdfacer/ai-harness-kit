# `@harness` — Infrastructure (Terraform)

This module provisions the AWS infrastructure for the AI harness control plane and
its execution surfaces. It is a **skeleton**: it encodes the playbook's isolation +
compute model in idiomatic, modular Terraform, but every account/VPC/ARN-specific
value is a variable with a `TODO`. Nothing here contains real account IDs or ARNs.

> **Strict-TS contracts note.** The application layer (`@harness/orchestrator`,
> workers, verifiers) is wired to `@harness/contracts`. This infra layer does not
> import those TypeScript types, but the *runtime convention* it enforces — e.g.
> "worker CloudWatch log stream name == Task `id`" — mirrors the `Task.id` field
> from `@harness/contracts`'s `TaskSchema`.

---

## What gets provisioned

| File | Resource(s) | Purpose |
|------|-------------|---------|
| `versions.tf` | terraform + aws provider constraints | Pin versions; declare default region |
| `variables.tf` | all input variables | VPC, subnets, secret ARNs, image tag, sizing |
| `orchestrator.tf` | ECS Fargate service + ALB + log group | The long-running `@harness/orchestrator` API |
| `worker.tf` | ECS Fargate **task definition** + log group | Ephemeral backend workers (read-only rootfs) |
| `ios-mac.tf` | EC2 **Dedicated Host** + `mac2.metal` launch template | iOS build/verify surface |
| `rds.tf` | RDS PostgreSQL instance + subnet/security groups | Durable task state (prod `InMemoryTaskStore` replacement) |
| `secrets.tf` | Secrets Manager **references** (data sources) | `ANTHROPIC_API_KEY`, GitHub token — referenced, never created with values here |
| `iam.tf` | task/execution roles + least-priv policies | Scoped per role; workers read scoped secrets + write logs only |

---

## Compute split

The harness deliberately uses **two different compute substrates** because the two
workloads have incompatible requirements:

### 1. Fargate — orchestrator API + backend workers

- **Orchestrator** (`orchestrator.tf`): a long-running ECS Fargate **service** behind an
  ALB. Stateless app tier; durable state lives in RDS Postgres. Scales horizontally.
- **Backend workers** (`worker.tf`): ECS Fargate **task definitions** launched on demand,
  one task run per `WorkPacket`. They:
  - run with **`readonlyRootFilesystem = true`** (the container image is immutable at
    runtime — code is never written into the image),
  - mount a single **writable ephemeral `/workspace` volume** for the cloned repo and
    build artifacts,
  - assume a **least-privilege task role** that can read only its scoped secrets and
    write only its own log stream,
  - log to a CloudWatch group where the **log stream name == the Task `id`** (see below).

Fargate is correct here: no host to manage, sub-minute cold starts, per-second billing,
and per-task network/IAM isolation. Linux backend builds (Node/Python/Go) run fine on it.

### 2. EC2 Mac (`mac2.metal`) — iOS build/verify

iOS builds require macOS + Xcode, which **cannot** run on Fargate or normal Linux EC2.
This is the expensive, special-cased surface (`ios-mac.tf`):

- macOS instances are **only** launchable on an **EC2 Dedicated Host**.
- **Cost caveat (loud):** an `mac2` Dedicated Host has a **24-hour minimum allocation
  period** — once allocated you are billed for at least 24h **even if you release it
  sooner**. Allocate/release deliberately; do not treat it like an on-demand instance.
- We **warm-pool a single host**: keep one allocated host running a pre-baked Xcode AMI
  (`var.ios_mac_ami_id`) so the iOS verify surface (`VerificationSurface = "ios"` in
  `@harness/contracts`) has a fast, ready executor instead of paying the 24h+provisioning
  tax on every task.

---

## Log stream convention (worker observability)

Every backend worker writes to the CloudWatch log group `aws_cloudwatch_log_group.worker`
with **the log stream name set to the Task `id`** (the same `id` field from
`@harness/contracts`'s `Task`). This is the single most useful operational convention in
the system: given a task id, you can pull exactly that task's logs with no guessing.

```hcl
# In worker.tf — awslogs driver, stream prefix only; the worker process sets the
# actual stream to the task id at launch (see awslogs-stream-prefix + TODO note).
```

```bash
# Tail one task's logs by id:
aws logs tail "/harness/<env>/worker" --log-stream-names "<task-id>" --follow
```

---

## Deploy

```bash
cd ai-harness-kit/infra
terraform init        # TODO: configure your S3 backend (see versions.tf TODO)
terraform plan  -var-file=env/dev.tfvars
terraform apply -var-file=env/dev.tfvars
```

> **Before first apply** fill in every `TODO` in `variables.tf` (or a `*.tfvars`):
> `vpc_id`, `subnet_ids`, `anthropic_api_key_secret_arn`, `github_token_secret_arn`,
> and the pre-baked `ios_mac_ami_id`.

---

## Secret handling (summary — see `secrets.tf`)

Secrets are **referenced, not created** in this module. `ANTHROPIC_API_KEY` and the
GitHub token live in Secrets Manager (created out-of-band / by a bootstrap module).
Here we only grant scoped read access to the task roles and inject them **at boot via
ECS `secrets` mappings** — they are **never baked into container images** and never
appear in the task definition's plaintext `environment`.
