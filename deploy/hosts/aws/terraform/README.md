# Erga on AWS (Terraform Module)

Public, organization-agnostic Terraform module for deploying an AWS ALB SSO Erga instance. It creates the full AWS
infrastructure (VPC, NAT gateway or NAT instance, KMS key, private S3 bucket with deny-non-machine policy, private
ARM64 EC2 machine with IMDSv2 and SSM, internet-facing ALB with 6 declarative OIDC rules, origin-less CloudFront
`PagesDistribution` with inline `GatePages`/`GatePagesSw` functions, optional AWS PrivateLink agent listener, and
optional in-account Lambda auto-deployer) so organizations can audit, tag, and apply every AWS resource through their
own Terraform repository.

## Usage

Pin the module to a specific commit SHA in your infrastructure repository:

```hcl
provider "aws" {
  region = "us-west-2"
  default_tags {
    tags = {
      environment = "production"
      application = "erga"
    }
  }
}

provider "aws" {
  alias  = "us_east_1"
  region = "us-east-1"
  default_tags {
    tags = {
      environment = "production"
      application = "erga"
    }
  }
}

module "erga" {
  source = "github.com/koomen/erga//deploy/hosts/aws/terraform?ref=<commit-sha>"

  providers = {
    aws           = aws
    aws.us_east_1 = aws.us_east_1
  }

  stack         = "erga-example-com"
  app_host      = "erga.example.com"
  app_zone_id   = aws_route53_zone.app.zone_id
  pages_domain  = "erga-pages.example.net"
  pages_zone_id = aws_route53_zone.pages.zone_id

  oidc = {
    issuer                 = "https://idp.example.com"
    authorization_endpoint = "https://idp.example.com/oauth2/authorize"
    token_endpoint         = "https://idp.example.com/oauth2/token"
    user_info_endpoint     = "https://idp.example.com/oauth2/userInfo"
    client_id              = "your-client-id"
    end_session_endpoint   = "https://idp.example.com/logout"
    logout_param           = "logout_uri"
  }
  oidc_client_secret = data.aws_secretsmanager_secret_version.erga_oidc.secret_string

  # Optional: create the in-account auto-deployer Lambda (1-minute EventBridge schedule + fixed SSM document).
  enable_deployer = true
}
```

## Governing a Terraform-managed deployment with `bun erga`

Terraform owns the AWS infrastructure (including the CloudFront edge functions and `/erga-gate/<stack>/installed`);
`bun erga` owns machine bootstrap, deployer code upload, app deploys, rollbacks, status, and live audits:

1. Apply Terraform and export the non-secret bootstrap descriptor:
   ```sh
   terraform output -json erga_bootstrap > erga-bootstrap.json
   ```
2. Register the instance and write its local audit bundle (add `--bootstrap` on a fresh machine — or after Terraform
   replaces the EC2 instance — to install `celld`, headless Chrome, optional PrivateLink nginx, generate missing
   `SESSION_SECRET`/`SECRETS_KEY` in Parameter Store and a missing `PRIVATE_AGENT_KEY` in its Secrets Manager secret,
   and sync the Lambda deployer code/policy if `enable_deployer = true`):
   ```sh
   bun erga register erga.example.com --host aws --profile <profile> --terraform erga-bootstrap.json --bootstrap
   ```
3. Deploy releases, inspect status, and run end-to-end audits as usual:
   ```sh
   bun erga deploy erga.example.com
   bun erga status
   bun erga audit erga.example.com
   ```
4. The first admin: `bun erga setup erga.example.com` opens the server's setup page in your browser, with a link
   that works one time. The page passes your organization's sign-in first; then one button makes you the admin.
5. A reviewer audits with their own AWS access: attach the `auditor_policy_arn` output's policy to their role or user
   (reads, and the `<stack>-audit` Systems Manager document on the machine; nothing that changes anything), and give
   them `erga-bootstrap.json`. They run `bun erga register erga.example.com --host aws --profile <theirs> --terraform
   erga-bootstrap.json` (without `--bootstrap`: it writes only their own disk) and `bun erga audit erga.example.com`.

## Handling EC2 replacements and Terraform output changes

The module pins `lifecycle { ignore_changes = [ami] }` on the EC2 machine so routine AMI updates never replace the
instance unexpectedly. When you intentionally replace the EC2 instance or change module outputs, re-export
`erga-bootstrap.json` and re-run `bun erga register ... --terraform erga-bootstrap.json --bootstrap`. That updates
`.erga/config.json` from the fresh Terraform outputs, reprovisions the new instance over SSM (preserving existing
Parameter Store secrets and failing closed if SSM read fails), refreshes `.erga/aws/<stack>-audit/`, and updates the
deployer Lambda's `ERGA_MACHINE` environment variable and scoped IAM policy to the new instance ARN. Because the
deployer Lambda has `lifecycle { ignore_changes = [filename, source_code_hash] }`, subsequent `terraform plan` runs
report zero drift after code uploads.

## Planning with a read-only role

The module generates no secret and writes nothing at plan time, so `terraform plan` works with AWS's `ReadOnlyAccess`
policy (CI). Terraform makes the PrivateLink key's secret empty; `bun erga register ... --bootstrap` fills it with a
random value when it has none, and never overwrites one. `ReadOnlyAccess` cannot read a secret's value, so the root
module passes `oidc_client_secret` in from CI's own secret store, not from an `aws_secretsmanager_secret_version` data
source. With an S3 backend's lock, add `-lock=false` (or give the role the lock's write).

## Keeping what you can not get back

- **Older versions of the bucket's objects.** The bucket is versioned. A changed or deleted object stays as an older
  version for 30 days; then a lifecycle rule removes it. To restore, delete the newer versions of the object (or its
  delete marker) with `aws s3api delete-object --version-id`: the older version is current again, and you read
  nothing. The machine's role gets, puts, deletes and lists objects, and has no right over versions, so the machine
  can not remove what a restore needs. The cost is the storage of what changed in the last 30 days, at the bucket's
  storage price. It does not help when the bucket or the KMS key is gone.
- **The KMS key.** Without it nobody reads the bucket or the secrets. With `deletion_protection = true` (the default)
  the key's policy denies everybody `kms:ScheduleKeyDeletion`, also Terraform and the console. Before a destroy, set
  `deletion_protection = false` and apply. A key whose deletion is scheduled stays for `kms_deletion_window_in_days`
  (30 by default), and `kms:CancelKeyDeletion` brings it back in that time.
- **Sign-in after a new client secret.** The four listener rules that sign people in take `oidc_client_secret` at
  every apply: a new value there changes the rules in the same plan.

## Reviewing the generated inputs

Terraform reads `generated/`; code elsewhere in this repository writes it. To review a generated field, read its source:

| File | Field | Source |
| --- | --- | --- |
| `pages-inline.json` | `loader_fn` | `client/inline/parent-fetch-loader.ts`, minified by Bun |
| `pages-inline.json` | `sw_script` | `client/inline/parent-fetch-sw.ts`, minified by Bun |
| `pages-inline.json` | `signed_out_html` | `SIGNED_OUT_HTML` in `gate/alb.ts` |
| `pages-inline.json` | `pages_vary` | `PAGES_VARY` in `shared/offline.ts` |
| `pages-inline.json` | `gate_hash` | `gateHash` in `deploy/gate-hash.ts`, over the files of `gate/` |
| `deployer-document.json` | `script_without_private_agent`, `script_with_private_agent` | `documentScript` in `deploy/hosts/aws/machine.ts` |
| `deployer-document.json` | `sql_pattern` | `DEPLOYER.shape` in `deploy/hosts/aws/deployer/aws-cloud.ts` |
| `audit-document.json` | `reads`, `script` | `AUDIT_READS` and `auditDocumentScript` in `deploy/hosts/aws/audit.ts` |
| `deployer-stub.zip` | the file | `DEPLOYER_STUB` in `deploy/hosts/aws/deployer.ts` |

`bun deploy/hosts/aws/terraform-sync.ts` writes all four files again, and `tests/unit/deploy/aws-terraform.test.ts`
fails when a file differs from a new build of its source. Callers bump `?ref=<commit-sha>` in their Terraform repo to
roll out a change through their normal plan/review/apply process.
