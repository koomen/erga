# Install Erga on AWS

Terraform creates the AWS resources. The Erga command line prepares
the server, deploys the app and opens a private page. The installer
signs in on that page to become the first admin.

## 1. Confirm the destination

Use the hostname from the request. For https://example.com, use
`example.com` in commands. Substitute the user's values in every
example below. Ask one question at a time and skip answered questions.

- Which AWS account, CLI profile, region and Terraform project should
  hold Erga? Verify the account before planning. Check the hostname
  for an existing service. Stop before changing anything already in use.
- Which second domain can hold document pages? Both domains need Route 53
  zones in this account. Use a separate site like example.net because
  documents can run scripts. A subdomain of example.com won't work.
- Which organization sign-in should the AWS load balancer use? Get the
  OpenID Connect issuer, authorization, token and user info endpoints
  and client ID. Register https://example.com/oauth2/idpresponse as
  the callback. Have the installer configure the client secret through
  their secret store. Keep secrets, private links and tokens out of chat.
  Never create a token for the installer.
- Which repository and branch should Erga follow? Confirm `koomen/erga`
  on `main` or the chosen fork and branch. Ask whether the user wants
  manual updates, automatic releases or every new commit.

Check Git, Bun, Node.js, GitHub access, the AWS CLI, Terraform 1.11 or
newer and AWS provider 6.0 or newer. Keep two folders straight.

- In the Erga clone, run `bun install`. For a new default clone use
  `git clone https://github.com/koomen/erga.git` and `cd erga` first.
  The first deploy runs the tests. Install missing test browsers with
  `bun run test:browsers` after `bun install`.
- In the infrastructure repository, use the Terraform root for this
  environment. Run Terraform commands there. Stop on any failed command.

## 2. Prepare and review the infrastructure

Before creating paid resources, check that the repository's release
workflow has published a public build of the chosen branch's head to
GitHub Container Registry. Check forks and custom branches in particular.
A local build won't pass the audit.

Review that commit and record its full SHA. Check it out in the Erga
clone and use the same SHA for the Terraform module and first deploy.
For a fork, also change the repository in the module source.

Use the app's region for the default provider and us-east-1 for the
pages certificate. Reuse existing
provider definitions if the project already has them. Replace the example
domains, zone IDs, region, stack name, commit and sign-in values below.

Have the project supply `oidc_client_secret` as a sensitive input from
its secret store. Protect Terraform state and saved plans. Never paste
the secret into source, a command or an agent conversation. Set
`enable_deployer` to true only if the user chose automatic updates.

```hcl
variable "oidc_client_secret" {
  type      = string
  sensitive = true
}

provider "aws" {
  region = "us-west-2"
}

provider "aws" {
  alias  = "us_east_1"
  region = "us-east-1"
}

module "erga" {
  source = "github.com/koomen/erga//deploy/hosts/aws/terraform?ref=<commit-sha>"
  providers = {
    aws           = aws
    aws.us_east_1 = aws.us_east_1
  }

  stack         = "erga-example"
  app_host      = "example.com"
  app_zone_id   = "<app-zone-id>"
  pages_domain  = "example.net"
  pages_zone_id = "<pages-zone-id>"

  oidc = {
    issuer                 = "https://idp.example.org"
    authorization_endpoint = "https://idp.example.org/authorize"
    token_endpoint         = "https://idp.example.org/token"
    user_info_endpoint     = "https://idp.example.org/userinfo"
    client_id              = "<client-id>"
  }
  oidc_client_secret = var.oidc_client_secret
  enable_deployer    = false
}

output "erga_bootstrap" {
  value = module.erga.erga_bootstrap
}

output "auditor_policy_arn" {
  value = module.erga.auditor_policy_arn
}
```

Use the project's normal review and apply process. For a local run
with the selected AWS profile and secret input already configured:

```sh
terraform init
terraform validate
terraform plan
```

Show the user the account, region, DNS changes, sign-in, network,
compute, storage, expected paid resources and update choice. Investigate
unexpected replacements or deletions. Ask them to approve the plan.
Only then apply it. With `terraform apply`, check the final plan still
matches what they approved before accepting it.

Export the project's non-secret output after the apply succeeds. Use
a fresh file and keep its absolute path for the next step.

```sh
terraform output -json erga_bootstrap > erga-bootstrap.json
```

## 3. Prepare the machine and deploy Erga

Return to the Erga clone. Replace PROFILE and the sample absolute path.
For a fork or another branch, add `--repo github.com/OWNER/REPO` and
`--branch BRANCH` to the registration command.

```sh
bun erga register example.com --host aws --profile PROFILE --terraform /path/to/erga-bootstrap.json --bootstrap
```

Registration records the server in this clone. Bootstrap prepares the
machine and saves the information needed to open the first-admin page.
Keep the clone's `.erga` folder private. If registration reports a changed
machine or configuration, review the differences before following its
NEXT instruction.

On a fresh install, replace COMMIT with the SHA from step 2. Run each
command in order. Stop on failure.

```sh
bun erga deploy COMMIT example.com
bun erga status
bun erga audit example.com
```

Check that this host runs the expected release, is healthy and passes
the audit. Stop and report any failure. The installer still needs to
claim the admin account.

## 4. Make the installer the first admin

If the installer is on another computer or there's no local browser,
skip directly to the remote command below. Otherwise, run this from
the Erga clone used in step 3 and check the output for errors.

```sh
bun erga setup example.com
```

If no page opens or the link is lost or expired, have the installer
run the following command in their own interactive terminal in that
clone.

```sh
bun erga setup example.com --remote
```

If the command says it lacks the local secret, check that this is the
clone that prepared the machine. Don't ask anyone to send the secret.
If the original clone is unavailable, stop and ask the operator about
their backup.

Ask the installer whether the page opened, even if the command printed
DONE. Only the installer opens the full private link. It works once
for 30 minutes. Agents must never open it. Keep it out of chat, files and logs.
Typing `/setup` by itself won't start setup. Seeing that path after
opening the link is normal.

Have the installer sign in through their organization, check the
account shown and choose “Become the admin”. Ask them to confirm
they can open the admin settings. If Erga says it already has an admin,
check who has access before reporting success.

## 5. Enable updates if requested

Terraform creates the optional deployer, but a new server starts with
automatic updates off. If the installer chose automatic releases and
enabled the deployer, run `bun erga track example.com --auto-deploy releases`.
Use `commits` instead of `releases` only if they chose every commit.
For manual updates, leave automatic updates off and use
`bun erga deploy example.com` when requested.

## Independent review

Give the reviewer the non-secret `erga-bootstrap.json` and attach the
policy named by the `auditor_policy_arn` output to their role or user.
It allows reads and the audit document on the machine. The reviewer
uses their own AWS profile and Erga clone. Fetch and check out the
deployed commit in that clone. For a fork or custom branch, add the
same `--repo` and `--branch` as in step 3. Omit `--bootstrap` so registration
only writes to the reviewer's disk.

```sh
bun erga register example.com --host aws --profile REVIEWER --terraform /path/to/erga-bootstrap.json
bun erga audit example.com
```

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
  every apply: a new value there changes the rules in the same plan. Rotate it as the next section says.

## Rotating the sign-in client's secret

Keep the client and change only its secret. Erga accepts sign-ins from one client ID, the one it was deployed with. If
you replace the client, everyone gets a 401 until you register and deploy Erga again.

Your provider must accept the old and new secrets at the same time. Cognito allows
[two secrets on one client](https://docs.aws.amazon.com/cognito/latest/developerguide/user-pool-settings-client-apps.html).
Try these steps with a test instance and its own client first:

1. Add a second secret to the client (Cognito: `aws cognito-idp add-user-pool-client-secret`). Cognito shows a secret
   that it generates only in that answer. Save it straight to the secret store that supplies `oidc_client_secret`, and
   keep it out of logs and chat. Keep the old secret in the store too, as an earlier version, until the end of step 5.
2. Wait until the provider accepts the new secret. Cognito took two minutes in our test: an apply before that breaks
   sign-in. To check, POST to the token endpoint with `grant_type=authorization_code`, the client's ID, the new secret,
   `redirect_uri=https://<app host>/oauth2/idpresponse` and a made-up `code`. `invalid_client` means wait;
   `invalid_grant` means that the secret works.
3. Plan and apply. The plan must change exactly the four listener rules. If it changes nothing, the new secret did not
   reach Terraform: stop, because sign-in still uses the old one.
4. Sign in from a private browser window. If that fails, supply the old secret again and apply.
5. Delete the old secret at the provider. In Cognito it is the one with the earlier date in
   `aws cognito-idp list-user-pool-client-secrets`; `delete-user-pool-client-secret` takes its ID. Wait until the token
   endpoint answers `invalid_client` for it (Cognito: two minutes again). Sign in from a new private window, then remove
   the old secret from the store.

With Cognito, don't take `oidc_client_secret` from Terraform's `aws_cognito_user_pool_client.client_secret` after this.
AWS returns only the client's first secret there, and nothing once that secret is deleted.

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
