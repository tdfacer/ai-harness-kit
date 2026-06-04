###############################################################################
# ios-mac.tf — EC2 Mac (mac2.metal) for the iOS build/verify surface
#
# This is the expensive, special-cased compute substrate. iOS builds need macOS
# + Xcode, which cannot run on Fargate or Linux EC2. It maps to the "ios"
# VerificationSurface in @harness/contracts.
#
# ############################################################################
# # !!! COST CAVEAT — READ BEFORE APPLYING !!!                                #
# #                                                                           #
# # macOS instances run ONLY on an EC2 DEDICATED HOST, and a mac2 Dedicated   #
# # Host has a 24-HOUR MINIMUM ALLOCATION PERIOD. Once allocated you are      #
# # billed for AT LEAST 24 hours even if you release the host sooner. There   #
# # is no per-second/per-hour escape inside that window.                      #
# #                                                                           #
# # => Do NOT allocate/release a Mac host per task. Allocate deliberately,    #
# #    keep ONE warm (ios_mac_warm_pool_size = 1), and reuse it across many   #
# #    iOS verify runs. Releasing early does not save money inside the 24h.   #
# ############################################################################
###############################################################################

#######################
# Dedicated Host(s) — warm pool (default 1)
#######################

resource "aws_ec2_host" "ios_mac" {
  count = var.ios_mac_warm_pool_size

  instance_type     = var.ios_mac_instance_type # mac2.metal pairs with the mac2 host family
  availability_zone = var.ios_mac_availability_zone
  auto_placement    = "off" # require explicit host targeting so tasks land on the warm host

  # NOTE: even `terraform destroy` cannot dodge the 24h minimum billing window.
  tags = {
    Name    = "${var.name_prefix}-${var.environment}-ios-mac-host"
    Surface = "ios"
  }
}

#######################
# macOS instance(s) on the dedicated host — pre-baked Xcode AMI
#######################

resource "aws_security_group" "ios_mac" {
  name        = "${var.name_prefix}-${var.environment}-ios-mac"
  description = "iOS Mac build host SG (egress only)"
  vpc_id      = var.vpc_id

  egress {
    description = "Outbound HTTPS (clone, Anthropic, Apple toolchain, artifact upload)"
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
  # No ingress: reach it via SSM Session Manager, not inbound SSH.
}

resource "aws_instance" "ios_mac" {
  count = var.ios_mac_warm_pool_size

  ami           = var.ios_mac_ami_id # TODO: pre-baked macOS + Xcode + iOS toolchain AMI
  instance_type = var.ios_mac_instance_type

  # Pin onto the warm dedicated host (1:1 — mac2.metal fills the whole host).
  host_id                = aws_ec2_host.ios_mac[count.index].id
  tenancy                = "host"
  subnet_id              = element(var.subnet_ids, count.index)
  vpc_security_group_ids = [aws_security_group.ios_mac.id]

  # TODO: attach an instance profile for SSM access + scoped secret/artifact perms
  #       (mirror the least-priv worker role). Not created here to avoid coupling.
  # iam_instance_profile = "TODO-ios-mac-instance-profile"

  root_block_device {
    volume_size = 200 # macOS + Xcode need headroom
    volume_type = "gp3"
    encrypted   = true
  }

  tags = {
    Name    = "${var.name_prefix}-${var.environment}-ios-mac"
    Surface = "ios"
  }

  # Stopping a Mac instance does NOT release the host or stop the 24h clock.
  # Keep it warm; the verify executor connects on demand.
  lifecycle {
    ignore_changes = [ami] # roll the AMI deliberately, not on every plan
  }
}

output "ios_mac_instance_ids" {
  description = "Warm iOS Mac build/verify instance IDs."
  value       = aws_instance.ios_mac[*].id
}

output "ios_mac_host_ids" {
  description = "Allocated Mac Dedicated Host IDs (24h min billing — see cost caveat)."
  value       = aws_ec2_host.ios_mac[*].id
}
