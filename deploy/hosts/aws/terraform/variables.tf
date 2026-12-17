variable "stack" {
  description = "Instance name and prefix for all resources, SSM paths (/erga/<stack>/*), and KMS alias (alias/erga-<stack>)."
  type        = string

  validation {
    condition     = can(regex("^[A-Za-z][A-Za-z0-9-]{0,53}$", var.stack))
    error_message = "stack must start with a letter and contain at most 54 ASCII letters, digits, or hyphens."
  }
}

variable "app_host" {
  description = "App hostname served by the Application Load Balancer (for example, erga.example.com)."
  type        = string
}

variable "app_zone_id" {
  description = "Route 53 hosted zone ID for app_host."
  type        = string
}

variable "pages_domain" {
  description = "Separate registrable domain for isolated document pages (*.<pages_domain>). Must not share a registrable domain with app_host."
  type        = string
}

variable "pages_zone_id" {
  description = "Route 53 hosted zone ID for pages_domain."
  type        = string
}

variable "oidc" {
  description = "OIDC identity provider configuration for AWS ALB authenticate-oidc rules and Erga SSO verification."
  type = object({
    issuer                 = string
    authorization_endpoint = string
    token_endpoint         = string
    user_info_endpoint     = string
    client_id              = string
    scope                  = optional(string, "openid email profile")
    session_hours          = optional(number, 168)
    end_session_endpoint   = optional(string, null)
    logout_param           = optional(string, null)
    email_claim = optional(object({
      claim  = string
      prefix = string
    }), null)
  })

  validation {
    condition     = floor(var.oidc.session_hours) == var.oidc.session_hours && var.oidc.session_hours >= 1 && var.oidc.session_hours <= 168
    error_message = "oidc.session_hours must be an integer between 1 and 168 (AWS ALB's 7-day maximum)."
  }
}

variable "oidc_client_secret" {
  description = "OIDC client secret configured on ALB authenticate-oidc listener rules. Passed out-of-band from the caller's secret store."
  type        = string
  sensitive   = true
}

variable "egress" {
  description = "How the private EC2 machine reaches the internet: nat-gateway (AWS-managed) or nat-instance (t4g.micro)."
  type        = string
  default     = "nat-gateway"

  validation {
    condition     = contains(["nat-gateway", "nat-instance"], var.egress)
    error_message = "egress must be either \"nat-gateway\" or \"nat-instance\"."
  }
}

variable "vpc_cidr" {
  description = "IPv4 CIDR block for Erga's dedicated VPC (must be /16 or larger so three /24 subnets can be allocated)."
  type        = string
  default     = "10.80.0.0/16"
}

variable "machine_instance_type" {
  description = "ARM64 Graviton EC2 instance type for celld and headless Chrome."
  type        = string
  default     = "t4g.small"
}

variable "machine_disk_gb" {
  description = "Root gp3 EBS volume size in GiB for celld's local state and asset cache."
  type        = number
  default     = 16
}

variable "machine_ami_ssm_parameter" {
  description = "SSM Parameter Store path resolving the ARM64 Amazon Linux 2023 AMI."
  type        = string
  default     = "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64"
}

variable "nat_instance_type" {
  description = "ARM64 EC2 instance type for the NAT instance when egress is nat-instance (minimum t4g.micro)."
  type        = string
  default     = "t4g.micro"
}

variable "private_agent" {
  description = "Optional AWS PrivateLink listener for internal private agents (internal NLB TLS :443 -> EC2 :8082)."
  type = object({
    host                          = string
    zone_id                       = string
    allowed_principal_account_ids = optional(list(string), [])
  })
  default = null
}

variable "enable_deployer" {
  description = "Whether to provision the least-privilege in-account auto-deployer Lambda (<stack>-deployer), SSM document, and 1-minute EventBridge schedule."
  type        = bool
  default     = false
}

variable "bucket_force_destroy" {
  description = "Whether Terraform may delete a non-empty S3 state bucket on destroy. Keep false in production."
  type        = bool
  default     = false
}

variable "deletion_protection" {
  description = "Whether the KMS key's policy denies everybody its deletion. Without the key nobody reads the bucket or the secrets. Set false and apply before a destroy."
  type        = bool
  default     = true
}

variable "kms_deletion_window_in_days" {
  description = "KMS key deletion waiting period in days (7 to 30)."
  type        = number
  default     = 30
}

variable "tags" {
  description = "Additional tags applied to all taggable resources alongside provider default_tags and erga = var.stack."
  type        = map(string)
  default     = {}
}
