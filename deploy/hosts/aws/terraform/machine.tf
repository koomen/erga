data "aws_ssm_parameter" "machine_ami" {
  name = var.machine_ami_ssm_parameter
}

data "aws_iam_policy_document" "machine_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ec2.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "machine" {
  name_prefix        = substr("${var.stack}-machine-", 0, 38)
  assume_role_policy = data.aws_iam_policy_document.machine_assume.json

  tags = local.common_tags
}

resource "aws_iam_role_policy_attachment" "machine_ssm" {
  role       = aws_iam_role.machine.name
  policy_arn = "arn:${data.aws_partition.current.partition}:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

data "aws_iam_policy_document" "machine" {
  # No right over versions: the machine can not remove what a restore needs (storage.tf).
  statement {
    sid       = "InstanceBucketList"
    actions   = ["s3:ListBucket", "s3:GetBucketLocation"]
    resources = [aws_s3_bucket.main.arn]
  }

  statement {
    sid       = "InstanceBucketObjects"
    actions   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject", "s3:AbortMultipartUpload"]
    resources = ["${aws_s3_bucket.main.arn}/*"]
  }

  statement {
    sid       = "InstanceSecrets"
    actions   = ["ssm:GetParametersByPath"]
    resources = ["arn:${data.aws_partition.current.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter${local.param_folder}"]
  }

  dynamic "statement" {
    for_each = var.private_agent != null ? [1] : []
    content {
      sid       = "PrivateAgentKey"
      actions   = ["secretsmanager:GetSecretValue"]
      resources = [aws_secretsmanager_secret.private_agent_key[0].arn]
    }
  }
}

resource "aws_iam_role_policy" "machine" {
  name   = "erga"
  role   = aws_iam_role.machine.id
  policy = data.aws_iam_policy_document.machine.json
}

resource "aws_iam_instance_profile" "machine" {
  name_prefix = substr("${var.stack}-machine-", 0, 38)
  role        = aws_iam_role.machine.name

  tags = local.common_tags
}

resource "aws_security_group" "machine" {
  name_prefix = "${var.stack}-machine-"
  description = "Erga ${var.stack}: celld, from ALB${var.private_agent != null ? " and private agent NLB" : ""} only"
  vpc_id      = aws_vpc.main.id

  tags = merge(local.common_tags, {
    Name = "${var.stack}-machine"
  })

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_vpc_security_group_ingress_rule" "machine_celld" {
  security_group_id            = aws_security_group.machine.id
  description                  = "Application Load Balancer"
  ip_protocol                  = "tcp"
  from_port                    = local.celld_port
  to_port                      = local.celld_port
  referenced_security_group_id = aws_security_group.alb.id
}

resource "aws_vpc_security_group_ingress_rule" "machine_private_agent" {
  count                        = var.private_agent != null ? 1 : 0
  security_group_id            = aws_security_group.machine.id
  description                  = "Private agent NLB"
  ip_protocol                  = "tcp"
  from_port                    = local.private_agent_port
  to_port                      = local.private_agent_port
  referenced_security_group_id = aws_security_group.private_nlb[0].id
}

resource "aws_vpc_security_group_egress_rule" "machine_all" {
  security_group_id = aws_security_group.machine.id
  description       = "Outbound via NAT and S3 gateway endpoint"
  ip_protocol       = "-1"
  cidr_ipv4         = "0.0.0.0/0"
}

resource "aws_instance" "machine" {
  ami                         = nonsensitive(data.aws_ssm_parameter.machine_ami.value)
  instance_type               = var.machine_instance_type
  iam_instance_profile        = aws_iam_instance_profile.machine.name
  subnet_id                   = aws_subnet.private.id
  vpc_security_group_ids      = [aws_security_group.machine.id]
  associate_public_ip_address = false

  metadata_options {
    http_tokens   = "required"
    http_endpoint = "enabled"
  }

  root_block_device {
    volume_size = var.machine_disk_gb
    volume_type = "gp3"
    encrypted   = true
  }

  volume_tags = merge(local.volume_base_tags, {
    Name = "${var.stack}-machine"
  })

  tags = merge(local.common_tags, {
    Name = "${var.stack}-machine"
  })

  depends_on = [
    aws_route.private_default_nat_gateway,
    aws_route.private_default_nat_instance,
  ]

  # Avoid replacing the running instance whenever AWS publishes a newer AL2023 AMI.
  lifecycle {
    ignore_changes = [ami]
  }
}
