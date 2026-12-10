resource "aws_acm_certificate" "app" {
  domain_name       = var.app_host
  validation_method = "DNS"

  tags = local.common_tags

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_route53_record" "app_cert_validation" {
  for_each = {
    for dvo in aws_acm_certificate.app.domain_validation_options : dvo.domain_name => {
      name   = dvo.resource_record_name
      type   = dvo.resource_record_type
      record = dvo.resource_record_value
    }
  }

  zone_id         = var.app_zone_id
  name            = each.value.name
  type            = each.value.type
  ttl             = 60
  records         = [each.value.record]
  allow_overwrite = true
}

resource "aws_acm_certificate_validation" "app" {
  certificate_arn         = aws_acm_certificate.app.arn
  validation_record_fqdns = [for r in aws_route53_record.app_cert_validation : r.fqdn]
}

resource "aws_security_group" "alb" {
  name_prefix = "${var.stack}-alb-"
  description = "Erga ${var.stack}: internet-facing Application Load Balancer"
  vpc_id      = aws_vpc.main.id

  tags = merge(local.common_tags, {
    Name = "${var.stack}-alb"
  })

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_vpc_security_group_ingress_rule" "alb_http" {
  security_group_id = aws_security_group.alb.id
  description       = "HTTP redirect to HTTPS"
  ip_protocol       = "tcp"
  from_port         = 80
  to_port           = 80
  cidr_ipv4         = "0.0.0.0/0"
}

resource "aws_vpc_security_group_ingress_rule" "alb_https" {
  security_group_id = aws_security_group.alb.id
  description       = "HTTPS"
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  cidr_ipv4         = "0.0.0.0/0"
}

resource "aws_vpc_security_group_egress_rule" "alb_all" {
  security_group_id = aws_security_group.alb.id
  description       = "Forward to EC2 and reach OIDC token/userinfo endpoints"
  ip_protocol       = "-1"
  cidr_ipv4         = "0.0.0.0/0"
}

resource "aws_lb" "app" {
  name_prefix                = substr(replace(lower(var.stack), "/[^a-z0-9]/", ""), 0, 6)
  load_balancer_type         = "application"
  internal                   = false
  ip_address_type            = "ipv4"
  subnets                    = [aws_subnet.public_a.id, aws_subnet.public_b.id]
  security_groups            = [aws_security_group.alb.id]
  idle_timeout               = local.alb_idle_timeout_secs
  drop_invalid_header_fields = true

  tags = merge(local.common_tags, {
    Name = "${var.stack}-alb"
  })
}

resource "aws_lb_target_group" "app" {
  name_prefix = substr(replace(lower(var.stack), "/[^a-z0-9]/", ""), 0, 6)
  protocol    = "HTTP"
  port        = local.celld_port
  target_type = "instance"
  vpc_id      = aws_vpc.main.id

  health_check {
    protocol            = "HTTP"
    port                = "traffic-port"
    path                = "/api/health"
    interval            = 30
    timeout             = 5
    healthy_threshold   = 2
    unhealthy_threshold = 3
    matcher             = "200"
  }

  tags = merge(local.common_tags, {
    Name = "${var.stack}-tg"
  })

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_lb_target_group_attachment" "machine" {
  target_group_arn = aws_lb_target_group.app.arn
  target_id        = aws_instance.machine.id
  port             = local.celld_port
}

resource "aws_lb_listener" "http" {
  load_balancer_arn = aws_lb.app.arn
  protocol          = "HTTP"
  port              = 80

  default_action {
    type = "redirect"

    redirect {
      protocol    = "HTTPS"
      port        = "443"
      status_code = "HTTP_301"
    }
  }
}

resource "aws_lb_listener" "https" {
  load_balancer_arn = aws_lb.app.arn
  protocol          = "HTTPS"
  port              = 443
  ssl_policy        = local.alb_ssl_policy
  certificate_arn   = aws_acm_certificate_validation.app.certificate_arn

  default_action {
    type = "fixed-response"

    fixed_response {
      status_code  = "404"
      content_type = "text/plain"
      message_body = "Not found"
    }
  }
}

# Rule 1: refuse any client-supplied X-Forwarded-Host header to prevent host spoofing.
resource "aws_lb_listener_rule" "block_forwarded_host" {
  listener_arn = aws_lb_listener.https.arn
  priority     = 1

  condition {
    http_header {
      http_header_name = "X-Forwarded-Host"
      values           = ["?*"]
    }
  }

  action {
    type = "fixed-response"

    fixed_response {
      status_code  = "400"
      content_type = "text/plain"
      message_body = "Bad request"
    }
  }
}

# Rule 10: static signed-out landing page served directly by the ALB (never hits EC2).
resource "aws_lb_listener_rule" "signed_out" {
  listener_arn = aws_lb_listener.https.arn
  priority     = 10

  condition {
    host_header {
      values = [var.app_host]
    }
  }

  condition {
    path_pattern {
      values = ["/auth/signed-out"]
    }
  }

  condition {
    http_request_method {
      values = ["GET", "HEAD"]
    }
  }

  action {
    type = "fixed-response"

    fixed_response {
      status_code  = "200"
      content_type = "text/html"
      message_body = local.pages_inline.signed_out_html
    }
  }
}

# Rule 20: API, agent, and document file paths return 401 when unauthenticated (never 302).
resource "aws_lb_listener_rule" "api_deny" {
  listener_arn = aws_lb_listener.https.arn
  priority     = 20

  condition {
    host_header {
      values = [var.app_host]
    }
  }

  condition {
    path_pattern {
      values = ["/api/*", "/mcp*", "/llms.txt", "/d/*/files/*"]
    }
  }

  action {
    type  = "authenticate-oidc"
    order = 1

    authenticate_oidc {
      issuer                     = var.oidc.issuer
      authorization_endpoint     = var.oidc.authorization_endpoint
      token_endpoint             = var.oidc.token_endpoint
      user_info_endpoint         = var.oidc.user_info_endpoint
      client_id                  = var.oidc.client_id
      client_secret              = var.oidc_client_secret
      scope                      = var.oidc.scope
      session_cookie_name        = local.alb_cookie_prefix
      session_timeout            = var.oidc.session_hours * 3600
      on_unauthenticated_request = "deny"
    }
  }

  action {
    type             = "forward"
    order            = 2
    target_group_arn = aws_lb_target_group.app.arn
  }

  lifecycle {
    ignore_changes = [action[0].authenticate_oidc[0].client_secret]
  }
}

# Rule 21: WebSocket upgrades return 401 when unauthenticated.
resource "aws_lb_listener_rule" "websocket_deny" {
  listener_arn = aws_lb_listener.https.arn
  priority     = 21

  condition {
    host_header {
      values = [var.app_host]
    }
  }

  condition {
    http_header {
      http_header_name = "Upgrade"
      values           = ["websocket"]
    }
  }

  action {
    type  = "authenticate-oidc"
    order = 1

    authenticate_oidc {
      issuer                     = var.oidc.issuer
      authorization_endpoint     = var.oidc.authorization_endpoint
      token_endpoint             = var.oidc.token_endpoint
      user_info_endpoint         = var.oidc.user_info_endpoint
      client_id                  = var.oidc.client_id
      client_secret              = var.oidc_client_secret
      scope                      = var.oidc.scope
      session_cookie_name        = local.alb_cookie_prefix
      session_timeout            = var.oidc.session_hours * 3600
      on_unauthenticated_request = "deny"
    }
  }

  action {
    type             = "forward"
    order            = 2
    target_group_arn = aws_lb_target_group.app.arn
  }

  lifecycle {
    ignore_changes = [action[0].authenticate_oidc[0].client_secret]
  }
}

# Rule 22: non-GET/HEAD mutations return 401 when unauthenticated.
resource "aws_lb_listener_rule" "mutations_deny" {
  listener_arn = aws_lb_listener.https.arn
  priority     = 22

  condition {
    host_header {
      values = [var.app_host]
    }
  }

  condition {
    http_request_method {
      values = ["POST", "PUT", "PATCH", "DELETE"]
    }
  }

  action {
    type  = "authenticate-oidc"
    order = 1

    authenticate_oidc {
      issuer                     = var.oidc.issuer
      authorization_endpoint     = var.oidc.authorization_endpoint
      token_endpoint             = var.oidc.token_endpoint
      user_info_endpoint         = var.oidc.user_info_endpoint
      client_id                  = var.oidc.client_id
      client_secret              = var.oidc_client_secret
      scope                      = var.oidc.scope
      session_cookie_name        = local.alb_cookie_prefix
      session_timeout            = var.oidc.session_hours * 3600
      on_unauthenticated_request = "deny"
    }
  }

  action {
    type             = "forward"
    order            = 2
    target_group_arn = aws_lb_target_group.app.arn
  }

  lifecycle {
    ignore_changes = [action[0].authenticate_oidc[0].client_secret]
  }
}

# Rule 30: remaining GET/HEAD page navigations redirect to OIDC sign-in.
resource "aws_lb_listener_rule" "pages_auth" {
  listener_arn = aws_lb_listener.https.arn
  priority     = 30

  condition {
    host_header {
      values = [var.app_host]
    }
  }

  action {
    type  = "authenticate-oidc"
    order = 1

    authenticate_oidc {
      issuer                     = var.oidc.issuer
      authorization_endpoint     = var.oidc.authorization_endpoint
      token_endpoint             = var.oidc.token_endpoint
      user_info_endpoint         = var.oidc.user_info_endpoint
      client_id                  = var.oidc.client_id
      client_secret              = var.oidc_client_secret
      scope                      = var.oidc.scope
      session_cookie_name        = local.alb_cookie_prefix
      session_timeout            = var.oidc.session_hours * 3600
      on_unauthenticated_request = "authenticate"
    }
  }

  action {
    type             = "forward"
    order            = 2
    target_group_arn = aws_lb_target_group.app.arn
  }

  lifecycle {
    ignore_changes = [action[0].authenticate_oidc[0].client_secret]
  }
}

resource "aws_route53_record" "app_a" {
  zone_id = var.app_zone_id
  name    = var.app_host
  type    = "A"

  alias {
    name                   = aws_lb.app.dns_name
    zone_id                = aws_lb.app.zone_id
    evaluate_target_health = false
  }
}
