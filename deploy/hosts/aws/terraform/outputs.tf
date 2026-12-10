output "stack" {
  description = "Instance stack prefix."
  value       = var.stack
}

output "account_id" {
  description = "AWS account ID hosting this instance."
  value       = data.aws_caller_identity.current.account_id
}

output "region" {
  description = "AWS region hosting this instance."
  value       = data.aws_region.current.region
}

output "vpc_id" {
  description = "Dedicated VPC ID."
  value       = aws_vpc.main.id
}

output "private_subnet_id" {
  description = "Private subnet ID running the EC2 machine."
  value       = aws_subnet.private.id
}

output "public_subnet_ids" {
  description = "Public subnet IDs across two AZs fronting the ALB."
  value       = [aws_subnet.public_a.id, aws_subnet.public_b.id]
}

output "bucket" {
  description = "KMS-encrypted S3 bucket holding celld state, releases, and programs."
  value       = aws_s3_bucket.main.bucket
}

output "machine" {
  description = "EC2 instance ID running celld and headless Chrome."
  value       = aws_instance.machine.id
}

output "kms_key_arn" {
  description = "KMS key ARN encrypting the S3 bucket and SSM Parameter Store secrets."
  value       = aws_kms_key.main.arn
}

output "kms_key_alias" {
  description = "KMS key alias (alias/erga-<stack>)."
  value       = aws_kms_alias.main.name
}

output "alb_arn" {
  description = "Application Load Balancer ARN (SSO signer verified by gate/alb.ts)."
  value       = aws_lb.app.arn
}

output "alb_dns_name" {
  description = "Application Load Balancer DNS name."
  value       = aws_lb.app.dns_name
}

output "alb_zone_id" {
  description = "Application Load Balancer canonical Route 53 hosted zone ID."
  value       = aws_lb.app.zone_id
}

output "app_host" {
  description = "App hostname."
  value       = var.app_host
}

output "pages_domain" {
  description = "Isolated document pages root domain."
  value       = var.pages_domain
}

output "pages_distribution_id" {
  description = "Origin-less CloudFront distribution ID serving *.<pages_domain>."
  value       = aws_cloudfront_distribution.pages.id
}

output "pages_distribution_domain_name" {
  description = "Origin-less CloudFront distribution domain name."
  value       = aws_cloudfront_distribution.pages.domain_name
}

output "firewall_security_group_id" {
  description = "EC2 machine security group ID."
  value       = aws_security_group.machine.id
}

output "alb_security_group_id" {
  description = "ALB security group ID."
  value       = aws_security_group.alb.id
}

output "target_group_arn" {
  description = "ALB HTTP :8080 target group ARN."
  value       = aws_lb_target_group.app.arn
}

output "private_agent_host" {
  description = "PrivateLink agent hostname, or null when disabled."
  value       = var.private_agent != null ? var.private_agent.host : null
}

output "private_agent_key_arn" {
  description = "Secrets Manager ARN for PRIVATE_AGENT_KEY, or null when disabled."
  value       = var.private_agent != null ? aws_secretsmanager_secret.private_agent_key[0].arn : null
}

output "private_endpoint_service_name" {
  description = "AWS PrivateLink VPC Endpoint Service name, or null when disabled."
  value       = var.private_agent != null ? aws_vpc_endpoint_service.private_agent[0].service_name : null
}

output "private_endpoint_service_id" {
  description = "AWS PrivateLink VPC Endpoint Service ID, or null when disabled."
  value       = var.private_agent != null ? aws_vpc_endpoint_service.private_agent[0].id : null
}

output "private_nlb_security_group_id" {
  description = "PrivateLink internal NLB security group ID, or null when disabled."
  value       = var.private_agent != null ? aws_security_group.private_nlb[0].id : null
}

output "deployer_function_name" {
  description = "In-account auto-deployer Lambda function name, or null when enable_deployer is false."
  value       = var.enable_deployer ? aws_lambda_function.deployer[0].function_name : null
}

output "deployer_document_name" {
  description = "Systems Manager document name permitted for the deployer role, or null when enable_deployer is false."
  value       = var.enable_deployer ? aws_ssm_document.deployer[0].name : null
}

output "gate_hash" {
  description = "Edge build SHA-256 recorded at /erga-gate/<stack>/installed."
  value       = local.pages_inline.gate_hash
}

output "erga_bootstrap" {
  description = "Non-secret deployment descriptor consumed by `bun erga register <host> --host aws --terraform <file>`."
  value = {
    account = data.aws_caller_identity.current.account_id
    region  = data.aws_region.current.region
    stack   = var.stack
    bucket  = aws_s3_bucket.main.bucket
    machine = aws_instance.machine.id
    app     = var.app_host
    pages   = var.pages_domain
    alb = {
      arn = aws_lb.app.arn
      oidc = {
        issuer                 = var.oidc.issuer
        authorization_endpoint = var.oidc.authorization_endpoint
        token_endpoint         = var.oidc.token_endpoint
        user_info_endpoint     = var.oidc.user_info_endpoint
        client_id              = var.oidc.client_id
        scope                  = var.oidc.scope
        session_hours          = var.oidc.session_hours
        end_session_endpoint   = var.oidc.end_session_endpoint
        logout_param           = var.oidc.logout_param
        email_claim            = var.oidc.email_claim
      }
    }
    private_agent = var.private_agent != null ? {
      host    = var.private_agent.host
      key     = aws_secretsmanager_secret.private_agent_key[0].arn
      service = aws_vpc_endpoint_service.private_agent[0].service_name
    } : null
    deployer = var.enable_deployer ? aws_lambda_function.deployer[0].function_name : null
  }
}

output "audit_document_name" {
  description = "The Systems Manager document of bun erga audit's reads on the machine (audit.tf)."
  value       = aws_ssm_document.audit.name
}

output "auditor_policy_arn" {
  description = "The IAM policy that lets a reviewer run bun erga audit and change nothing: attach it to their role or user."
  value       = aws_iam_policy.auditor.arn
}
