resource "aws_acm_certificate" "pages" {
  provider          = aws.us_east_1
  domain_name       = "*.${var.pages_domain}"
  validation_method = "DNS"

  tags = local.common_tags

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_route53_record" "pages_cert_validation" {
  for_each = {
    for dvo in aws_acm_certificate.pages.domain_validation_options : dvo.domain_name => {
      name   = dvo.resource_record_name
      type   = dvo.resource_record_type
      record = dvo.resource_record_value
    }
  }

  zone_id         = var.pages_zone_id
  name            = each.value.name
  type            = each.value.type
  ttl             = 60
  records         = [each.value.record]
  allow_overwrite = true
}

resource "aws_acm_certificate_validation" "pages" {
  provider                = aws.us_east_1
  certificate_arn         = aws_acm_certificate.pages.arn
  validation_record_fqdns = [for r in aws_route53_record.pages_cert_validation : r.fqdn]
}

resource "aws_cloudfront_function" "gate_pages" {
  name    = "${var.stack}-pages"
  runtime = "cloudfront-js-2.0"
  comment = "Erga: inline parent-fetch pages loader"
  publish = true
  code    = local.gate_pages_code
}

resource "aws_cloudfront_function" "gate_pages_sw" {
  name    = "${var.stack}-pages-sw"
  runtime = "cloudfront-js-2.0"
  comment = "Erga: inline parent-fetch service worker"
  publish = true
  code    = local.gate_pages_sw_code
}

resource "aws_cloudfront_distribution" "pages" {
  comment         = "${var.stack} pages"
  enabled         = true
  is_ipv6_enabled = true
  http_version    = "http2and3"
  price_class     = "PriceClass_100"
  aliases         = ["*.${var.pages_domain}"]

  origin {
    origin_id   = "none"
    domain_name = local.pages_no_origin

    custom_origin_config {
      http_port              = 80
      https_port             = 443
      origin_protocol_policy = "https-only"
      origin_ssl_protocols   = ["TLSv1.2"]
    }
  }

  default_cache_behavior {
    target_origin_id       = "none"
    viewer_protocol_policy = "redirect-to-https"
    allowed_methods        = ["GET", "HEAD", "OPTIONS"]
    cached_methods         = ["GET", "HEAD"]
    compress               = true
    cache_policy_id        = local.cloudfront_no_cache

    function_association {
      event_type   = "viewer-request"
      function_arn = aws_cloudfront_function.gate_pages.arn
    }
  }

  ordered_cache_behavior {
    path_pattern           = local.pages_sw_path
    target_origin_id       = "none"
    viewer_protocol_policy = "redirect-to-https"
    allowed_methods        = ["GET", "HEAD", "OPTIONS"]
    cached_methods         = ["GET", "HEAD"]
    compress               = true
    cache_policy_id        = local.cloudfront_no_cache

    function_association {
      event_type   = "viewer-request"
      function_arn = aws_cloudfront_function.gate_pages_sw.arn
    }
  }

  viewer_certificate {
    acm_certificate_arn      = aws_acm_certificate_validation.pages.certificate_arn
    ssl_support_method       = "sni-only"
    minimum_protocol_version = "TLSv1.2_2021"
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  tags = local.common_tags
}

resource "aws_route53_record" "pages_a" {
  zone_id = var.pages_zone_id
  name    = "*.${var.pages_domain}"
  type    = "A"

  alias {
    name                   = aws_cloudfront_distribution.pages.domain_name
    zone_id                = local.cloudfront_zone_id
    evaluate_target_health = false
  }
}

resource "aws_route53_record" "pages_aaaa" {
  zone_id = var.pages_zone_id
  name    = "*.${var.pages_domain}"
  type    = "AAAA"

  alias {
    name                   = aws_cloudfront_distribution.pages.domain_name
    zone_id                = local.cloudfront_zone_id
    evaluate_target_health = false
  }
}

# Records which GatePages edge build is installed so Erga deploys catch edge drift.
resource "aws_ssm_parameter" "gate_installed" {
  name  = "/erga-gate/${var.stack}/installed"
  type  = "String"
  value = local.pages_inline.gate_hash

  tags = local.common_tags
}
