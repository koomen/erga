ephemeral "aws_secretsmanager_random_password" "private_agent_key" {
  count               = var.private_agent != null ? 1 : 0
  password_length     = 64
  exclude_punctuation = true
}

resource "aws_secretsmanager_secret" "private_agent_key" {
  count       = var.private_agent != null ? 1 : 0
  name_prefix = "erga-private-key-${var.stack}-"
  description = "Erga ${var.stack}: the key that the EC2 private agent listener proves itself to Erga with (PRIVATE_AGENT_KEY)"

  tags = local.common_tags
}

resource "aws_secretsmanager_secret_version" "private_agent_key" {
  count                    = var.private_agent != null ? 1 : 0
  secret_id                = aws_secretsmanager_secret.private_agent_key[0].id
  secret_string_wo         = ephemeral.aws_secretsmanager_random_password.private_agent_key[0].random_password
  secret_string_wo_version = var.private_agent_key_version
}

resource "aws_acm_certificate" "private_agent" {
  count             = var.private_agent != null ? 1 : 0
  domain_name       = var.private_agent.host
  validation_method = "DNS"

  tags = local.common_tags

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_route53_record" "private_agent_cert_validation" {
  for_each = var.private_agent != null ? {
    for dvo in aws_acm_certificate.private_agent[0].domain_validation_options : dvo.domain_name => {
      name   = dvo.resource_record_name
      type   = dvo.resource_record_type
      record = dvo.resource_record_value
    }
  } : {}

  zone_id         = var.private_agent.zone_id
  name            = each.value.name
  type            = each.value.type
  ttl             = 60
  records         = [each.value.record]
  allow_overwrite = true
}

resource "aws_acm_certificate_validation" "private_agent" {
  count                   = var.private_agent != null ? 1 : 0
  certificate_arn         = aws_acm_certificate.private_agent[0].arn
  validation_record_fqdns = [for r in aws_route53_record.private_agent_cert_validation : r.fqdn]
}

# Empty ingress: PrivateLink traffic bypasses SG ingress (gated by endpoint service + allowed principals).
resource "aws_security_group" "private_nlb" {
  count       = var.private_agent != null ? 1 : 0
  name_prefix = "${var.stack}-private-nlb-"
  description = "Erga ${var.stack}: internal NLB for private agent listener"
  vpc_id      = aws_vpc.main.id

  tags = merge(local.common_tags, {
    Name = "${var.stack}-private-nlb"
  })

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_vpc_security_group_egress_rule" "private_nlb_to_machine" {
  count                        = var.private_agent != null ? 1 : 0
  security_group_id            = aws_security_group.private_nlb[0].id
  description                  = "Private agent listener on EC2"
  ip_protocol                  = "tcp"
  from_port                    = local.private_agent_port
  to_port                      = local.private_agent_port
  referenced_security_group_id = aws_security_group.machine.id
}

resource "aws_lb" "private_agent" {
  count              = var.private_agent != null ? 1 : 0
  name_prefix        = substr("p${replace(lower(var.stack), "/[^a-z0-9]/", "")}", 0, 6)
  load_balancer_type = "network"
  internal           = true
  subnets            = [aws_subnet.private.id]
  security_groups    = [aws_security_group.private_nlb[0].id]

  enforce_security_group_inbound_rules_on_private_link_traffic = "off"

  tags = merge(local.common_tags, {
    Name = "${var.stack}-private-nlb"
  })
}

resource "aws_lb_target_group" "private_agent" {
  count              = var.private_agent != null ? 1 : 0
  name_prefix        = substr("p${replace(lower(var.stack), "/[^a-z0-9]/", "")}", 0, 6)
  protocol           = "TCP"
  port               = local.private_agent_port
  target_type        = "instance"
  vpc_id             = aws_vpc.main.id
  preserve_client_ip = "false"

  health_check {
    protocol = "TCP"
    port     = "traffic-port"
  }

  tags = merge(local.common_tags, {
    Name = "${var.stack}-private-tg"
  })

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_lb_target_group_attachment" "private_agent" {
  count            = var.private_agent != null ? 1 : 0
  target_group_arn = aws_lb_target_group.private_agent[0].arn
  target_id        = aws_instance.machine.id
  port             = local.private_agent_port
}

resource "aws_lb_listener" "private_agent" {
  count             = var.private_agent != null ? 1 : 0
  load_balancer_arn = aws_lb.private_agent[0].arn
  protocol          = "TLS"
  port              = 443
  ssl_policy        = local.alb_ssl_policy
  certificate_arn   = aws_acm_certificate_validation.private_agent[0].certificate_arn

  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.private_agent[0].arn
  }

  tags = merge(local.common_tags, {
    Name = "${var.stack}-private-listener"
  })
}

resource "aws_vpc_endpoint_service" "private_agent" {
  count                      = var.private_agent != null ? 1 : 0
  acceptance_required        = true
  network_load_balancer_arns = [aws_lb.private_agent[0].arn]
  private_dns_name           = var.private_agent.host
  allowed_principals = [
    for id in var.private_agent.allowed_principal_account_ids :
    "arn:${data.aws_partition.current.partition}:iam::${id}:root"
  ]

  tags = merge(local.common_tags, {
    Name = "${var.stack}-private-vpce"
  })
}

resource "aws_route53_record" "private_agent_dns_verification" {
  count           = var.private_agent != null ? 1 : 0
  zone_id         = var.private_agent.zone_id
  name            = strcontains(aws_vpc_endpoint_service.private_agent[0].private_dns_name_configuration[0].name, ".") ? aws_vpc_endpoint_service.private_agent[0].private_dns_name_configuration[0].name : "${aws_vpc_endpoint_service.private_agent[0].private_dns_name_configuration[0].name}.${var.private_agent.host}"
  type            = aws_vpc_endpoint_service.private_agent[0].private_dns_name_configuration[0].type
  ttl             = 60
  records         = [aws_vpc_endpoint_service.private_agent[0].private_dns_name_configuration[0].value]
  allow_overwrite = true
}

resource "aws_vpc_endpoint_service_private_dns_verification" "private_agent" {
  count      = var.private_agent != null ? 1 : 0
  service_id = aws_vpc_endpoint_service.private_agent[0].id

  depends_on = [aws_route53_record.private_agent_dns_verification]
}
