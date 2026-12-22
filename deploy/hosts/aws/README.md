# Erga on AWS

AWS deployments are provisioned with Terraform (`deploy/hosts/aws/terraform/`) and governed by `bun erga`:
`register --terraform --bootstrap`, `deploy`, `rollback`, `status`, `audit`, `live`, and the ops page.

On AWS, [celld](https://github.com/denoland/celld) (Deno, Apache-2.0) runs Erga's own Cloudflare release, with no
change to Erga's code: `deploy/hosts/aws/deployer/celld.ts` turns the release into a celld project. celld takes one
module: the release carries the Worker as one (`deploy/release.ts`), so no deploy bundles. The code fixes no account,
region, name or domain: Terraform takes those as module variables, and the AWS CLI's profile names the account.

AWS runs company single sign-in (**ALB OIDC**): an internet-facing AWS Application Load Balancer terminates OIDC
directly against the organization's identity provider (`authenticate-oidc`, with the client secret in AWS Secrets
Manager) and forwards verified requests with `x-amzn-oidc-data` to a private EC2 machine (`t4g.small`). Zero custom
sign-in code runs at the edge. Local internet agents stay `EXTERNAL_AGENTS=off` on ALB (zero unauthenticated internet
traffic reaches EC2), while optional private internal agents connect over AWS PrivateLink (`private_agent`). Documents
render on a separate registrable domain (`*.<pages>`) behind an origin-less CloudFront distribution.

## Security review map (ALB SSO)

Every source file a platform security engineer needs to audit an AWS Application Load Balancer deployment end to end,
grouped by trust boundary. Notice that `gate/core.ts`, `gate/agents.ts`, `gate/mounts/web.ts`, `gate/port.ts`, and
`gate/access.ts` are **not executed** on AWS ALB or PrivateLink requests.

### 1. Internet edge (ALB & isolated documents host)

| File | Role |
| --- | --- |
| `deploy/hosts/aws/terraform/alb.tf` | Internet-facing ALB, TLS policy, HTTP->HTTPS 301, six declarative HTTPS :443 rules (`authenticate-oidc`, signed-out HTML), `AlbFirewall`, and Route 53 alias |
| `deploy/hosts/aws/terraform/pages.tf` | Origin-less CloudFront `PagesDistribution` (`no-origin.invalid`, `NO_CACHE`), `GatePages` (`*`) and `GatePagesSw` (`/erga-sw.js`) CloudFront Functions, and `*.<pages>` Route 53 aliases |
| `deploy/hosts/aws/terraform/generated/pages-inline.json` | Compiled ES5 `GatePages`/`GatePagesSw` snippets and `gate_hash`, synced by `deploy/hosts/aws/terraform-sync.ts` |
| `gate/build.ts` | Builds the readable ES5 `GatePages` and `GatePagesSw` functions (checking CloudFront JS-2.0 compatibility and 10,240 B cap) |
| `client/inline/parent-fetch-loader.ts` | Public isolated-document loader served by `GatePages` (zero cookies, zero document bytes; fetches document files via parent app origin) |
| `client/inline/parent-fetch-sw.ts` | Public offline service worker served by `GatePagesSw` at `/erga-sw.js` with `Service-Worker-Allowed: /` |
| `shared/offline.ts` | Shared parent-fetch channel message types and offline constants |

### 2. Server admission & agent boundaries (EC2 `:8080` and optional PrivateLink `:8082`)

| File | Role |
| --- | --- |
| `worker/index.ts` | Worker `fetch` entry point (routes every HTTP/WebSocket request through `server/identity/mount.ts`) |
| `shared/http.ts` | `overHttps` canonical URL normalization (deployed servers always treat external URLs as `https://`) |
| `worker/platform.ts` | Parses runtime settings (`SSO`, `EXTERNAL_AGENTS`, `PRIVATE_AGENT_HOST`/`PRIVATE_AGENT_KEY`, `OAUTH_REDIRECTS`) into `Platform` |
| `gate/caller.ts` | Zero-import in-memory `WeakMap<Request, Proven>` attaching verified callers (`person`, `agent`, `none`) without HTTP headers |
| `gate/alb.ts` | Direct EC2 `:8080` ALB admission boundary: VPC/loopback `/api/health`, `x-amzn-oidc-data` ES256 verification against AWS regional keys, `SameSite=None` cross-site guard, header/cookie scrubbing, and 4-shard cookie clearing (`Max-Age=-1`) |
| `gate/private.ts` | Standalone zero-dependency agent OAuth 2.1 + PKCE and Bearer verification module: PrivateLink `:8082` (`fromPrivate`) and browser `/oauth/authorize` code/deny signing |
| `server/identity/mount.ts` | Request entry router: dispatches PrivateLink (`:8082`) to `gate/private.ts`, ALB (`:8080`) to `gate/alb.ts`, and open/Cloudflare modes to `gate/mounts/web.ts` |
| `server/identity/mode.ts` | Parses `SSO` (`alb`, `access`, `oidc`), `EXTERNAL_AGENTS`, `frontSignInDays`, `allowsPrivateAgent`, `privateAgentOf`, and `pastedTokensOn` (always off behind ALB) |
| `server/identity/caller.ts` | Reads in-memory verified caller from `gate/caller.ts`, derives `edgeKey` (HMAC-SHA256 of `SESSION_SECRET`), and marks `x-erga-gate` directives |
| `server/identity/admit.ts` | Resolves verified caller to `Session`: enforces live DB user membership, `users.sessions` sign-out cutoff, grant liveness/scope on every agent request, and in-memory `viewRequest` isolation |

### 3. PrivateLink, shared infrastructure, machine provisioning & live audit

| File | Role |
| --- | --- |
| `deploy/hosts/aws/terraform/private_agent.tf` | Optional AWS PrivateLink infrastructure: internal NLB (`preserve_client_ip=false`), empty-ingress `PrivateNlbFirewall`, VPC Endpoint Service (`acceptance_required = true`, `allowed_principals`), regional ACM cert, and `PrivateAgentKey` in Secrets Manager |
| `deploy/hosts/aws/terraform/network.tf`, `storage.tf`, `machine.tf` | Shared VPC/subnets/NAT, KMS key & policy, S3 bucket & deny-non-machine policy, IAM `Role`, EC2 `Firewall`, and ARM64 EC2 machine (`ignore_changes = [ami]`) |
| `deploy/hosts/aws/machine.ts` | EC2 provisioning, `celld` + headless Chrome startup, Systems Manager command scripts, and `erga-private-agent.conf` nginx listener (`:8082` path allowlist + `x-erga-private` secret injection) |
| `deploy/hosts/aws/terraform.ts` | Parses Terraform `erga_bootstrap` output, writes `.erga/config.json` and `.erga/aws/<stack>-audit/`, runs fail-closed SSM secret generation and EC2 provisioning (`--bootstrap`), and syncs the deployer Lambda on EC2 replacement |
| `deploy/hosts/aws/terraform/audit.tf` | The audit's Systems Manager document (`<stack>-audit`: its two reads on the machine, nothing else) and the auditor IAM policy a reviewer gets |
| `deploy/hosts/aws/audit.ts` | Per-deployment SHA-256 audit bundle writer (`.erga/aws/<stack>-audit/`) and the reads of `bun erga audit <host>`: CloudFront LIVE functions, EC2 nginx config, EC2 `Firewall` ingress, ALB listeners/rules, the machine's running release and settings, Parameter Store names, and the front door; writes the evidence folder |
| `deploy/hosts/aws/posture.ts` | What the audit decides: each security fact's expected and observed value (see Auditing a deployment) |
| `deploy/live/front.ts` | The front door requests the audit makes with no sign-in, and what each must get |

## Other files in this folder

| File | What it does |
| --- | --- |
| `deploy/hosts/aws/terraform/deployer.tf` | Optional in-account Lambda auto-deployer (IAM role, Lambda function, 1-minute EventBridge schedule, fixed Systems Manager document) |
| `deploy/hosts/aws/terraform-sync.ts` | Regenerates `generated/pages-inline.json`, `generated/deployer-document.json`, and `generated/deployer-stub.zip` |
| `deploy/hosts/aws/deploy.ts` | `bun erga deploy` and `rollback` of an instance on AWS |
| `deploy/hosts/aws/deployer.ts` | Bundles and syncs the Lambda deployer code, `ERGA_MACHINE` env var, and scoped IAM role policy |
| `deploy/hosts/aws/cli.ts` | AWS CLI wrapper with instance profile and region |

## What runs where

| Part of Erga | On Cloudflare | On AWS |
| --- | --- | --- |
| The Worker (`worker/index.ts`) | Workers | celld, on one EC2 machine (`t4g.small`) in a private subnet |
| Each document, each domain's published site, each user's agent, the news hub | Durable Objects | celld cells: SQLite on the machine's disk, copied to S3 |
| The database (users, settings, the directory) | D1 | celld's D1: a cell, copied to S3 |
| Blobs (`FILES`) | R2 | celld's R2: the instance's bucket, under `fleet/r2/` |
| The editor's files (`ASSETS`) | Static assets | celld's static assets: the bucket, cached on the disk |
| A page's own API (`LOADER`) | Worker Loader | celld's Dynamic Workers |
| HTTPS & app front door | Cloudflare's edge | AWS ALB (`deploy/hosts/aws/terraform/alb.tf`, regional ACM cert) |
| The gate, with company SSO | Inside the Worker (`gate/sso.ts`: Cloudflare Access or OIDC issuer) | AWS ALB native `authenticate-oidc` (`deploy/hosts/aws/terraform/alb.tf`) + EC2 `gate/alb.ts` |
| Each document's pages origin (`*.<pages>`) | A Worker route and wildcard DNS record on a separate domain | Origin-less CloudFront `PagesDistribution` (`deploy/hosts/aws/terraform/pages.tf`) with `GatePages` (`*`) and `GatePagesSw` (`/erga-sw.js`) on a separate registrable domain |
| `view_page`'s browser (`BROWSER`) | Browser Rendering | Headless Chrome on the same machine (`ERGA_CHROME`), loopback only |
| The Cache API | Cloudflare's cache | celld's KV, namespace `EDGE_CACHE` (`worker/kv-cache.ts`): celld's own Cache API always misses |
| Secrets | Worker secrets | Parameter Store (`/erga/<stack>/*`, KMS-encrypted); ALB OIDC client secret in Secrets Manager |

## Provisioning with Terraform

See `deploy/hosts/aws/terraform/README.md` for full module usage. After `terraform apply`:

```sh
terraform output -json erga_bootstrap > erga-bootstrap.json
bun erga register <host> --host aws --profile <profile> --terraform erga-bootstrap.json --bootstrap
bun erga deploy <host>
bun erga setup <host>     # opens the server's setup page: there you become its first admin
```

- **Domains.** Both `app_host` and `pages_domain` must be on Route 53 hosted zones in the AWS account, and
  `pages_domain` must be a separate registrable domain from `app_host` so untrusted document scripts never share the
  app's site. CloudFront's ACM certificate lives in `us-east-1`; ALB and PrivateLink ACM certificates live in the
  instance's region.
- **The network.** A dedicated two-AZ VPC with a private subnet for EC2 and public subnets with a NAT machine
  (`egress = "nat-instance"`, `t4g.micro`) or NAT gateway (`egress = "nat-gateway"`).
- **The machine.** No public IP address and no SSH (`AmazonSSMManagedInstanceCore` only). Its `Firewall` security group
  allows ingress on `celld`'s port (`8080`) strictly from `AlbFirewall`, plus `8082` strictly from `PrivateNlbFirewall`
  when `private_agent` is enabled. `lifecycle { ignore_changes = [ami] }` prevents routine AMI refreshes from replacing
  the machine.
- **EC2 replacement & output sync.** If Terraform replaces the EC2 instance or outputs change, export `erga_bootstrap`
  again and re-run `bun erga register <host> --host aws --profile <profile> --terraform erga-bootstrap.json --bootstrap`.
  It overwrites stale config values in `.erga/config.json` with fresh Terraform outputs, reprovisions `celld`/Chrome/nginx
  on the new instance over SSM without rotating existing SSM secrets (failing closed if SSM read fails), refreshes
  `.erga/aws/<stack>-audit/`, and updates the deployer Lambda's `ERGA_MACHINE` environment variable and scoped IAM policy
  to point at the new instance ARN.
- **ALB OIDC.**
  - The ALB terminates OIDC (`authenticate-oidc`) against the issuer's endpoints with the client secret passed from
    Secrets Manager (never readable by EC2).
  - The ALB's `idle_timeout` is `25` seconds (below `celld`'s hard-coded 30 s `header_read_timeout`, so the ALB closes
    idle target keep-alive connections before `celld` does; browser and bridge WebSockets ping every 15 s).
  - The HTTPS :443 listener emits 6 declarative rules (`1` block `X-Forwarded-Host`, `10` fixed `/auth/signed-out`,
    `20–22` `authenticate-oidc` deny on APIs/WebSockets/mutations, `30` `authenticate-oidc` authenticate on pages) and
    default fixed `404` — zero unauthenticated internet requests reach EC2 (`EXTERNAL_AGENTS=off`, pasted tokens disabled).
  - Optional private internal agents (`private_agent`) expose a separate PrivateLink internal NLB -> EC2 nginx `:8082`
    -> `gate/private.ts` path restricted strictly to the default agent (see The default agent) and the agents of
    `OAUTH_REDIRECTS`, which each person approves.
  - A sign-in lasts `oidc.session_hours` (1 to 168, default `168`: AWS ALB's `SessionTimeout` and its maximum). The
    server shows it, in days, as "A sign-in lasts" on its Sign-in page, locked, and no agent's token lasts longer but
    the default agent's.
- **Isolated documents host (`*.<pages>`).** Origin-less `PagesDistribution` (`no-origin.invalid`, `NO_CACHE`) with
  two CloudFront Functions: `GatePages` (`*`, loader HTML + `/erga-clear` with `frame-ancestors https://<app>`) and
  `GatePagesSw` (`/erga-sw.js` with `Service-Worker-Allowed: /`). Zero cookies and zero document bytes ever touch the
  pages origin.
- **Per-deployment audit bundle & live drift check.** `bun erga register --terraform` writes verbatim `GatePages.js`,
  `GatePagesSw.js`, optional `erga-private-agent.conf`, canonical `Firewall.json`, canonical `AlbListeners.json`,
  `SHA256SUMS`, and `manifest.json` into `.erga/aws/<stack>-audit/`. `bun erga audit <host>` reads live CloudFront
  `LIVE` functions, EC2 nginx config (via SSM), EC2 `Firewall` ingress (`ec2 describe-security-groups`), and every ALB
  listener and rule (`elbv2 describe-listeners` and `describe-rules`) and fails on any missing resource, local tamper,
  or 1-byte drift.
- **The bucket.** Holds celld's state, releases, and programs. Encrypted with the stack's KMS key; its bucket policy
  denies reads to any principal except EC2's `Role` and denies non-TLS transport. It is versioned: a changed or
  deleted object stays for 30 days, and `Role` has no right over versions (`terraform/README.md`, "Keeping what you
  can not get back").

## The default agent

The agent in the sidebar is Erga's own, or your organization's Quartermaster. An admin chooses it under Agents and
models, or the deploy does, in `vars` of the instance's entry in `.erga/config.json`:

```json
"SERVER_CONFIG": "{\"embedded_agent\":\"quartermaster\",\"agent_service_url\":\"https://agents.example.com\",\"agent_service_connector\":\"erga\"}"
```

- **Set all three here.** They are then locked on the admin page. Whoever can change the address can send people's
  document access to another service.
- **What the choice gives.** It approves Quartermaster for everyone: each person presses Connect once, and it may read
  and edit the documents they can, never with admin power. That access has no end of its own.
- **`agent_service_connector`** is the ID that Quartermaster's admin gave Erga there (`erga` if you leave it out).
  `agent_service_url` must be the address that Quartermaster signs people in at (its `PUBLIC_URL`): Erga accepts only
  `<agent_service_url>/v1/connectors/oauth/<agent_service_connector>/callback`.
- **What ends the access.** At once: the person revokes it in Settings; an admin removes the person
  (`set_user`, `remove`; an admin stops being one first); an admin or a deploy changes one of the three values, which
  ends it for everyone. Signing out of Erga does not end it, and neither does the end of a person's company sign-in.
- **When someone leaves,** remove them from Erga as well. With single sign-on the Access page has no list of people, so
  this is the operation `set_user` only, not a button.
- **A deploy that puts back** the same three values gives back the access that an earlier deploy's change stopped, but
  not what an admin's change or a revoke ended.
- **From an earlier version,** take `OAUTH_TRUSTED_REDIRECTS` out of the entry, and `agent_service_kind` and
  `agent_service_connect` out of `SERVER_CONFIG`; `"embedded_agent": "service"` is now `"quartermaster"`. A deploy with
  one of the old values in `SERVER_CONFIG` stops and names it. Each person connects one more time. Access that
  Quartermaster got before the upgrade keeps its end (30 days at most); until then only a revoke in Settings ends it
  sooner.

## Auditing a deployment

`bun erga audit <host> [--out <dir>]` answers one question for an outside reviewer: does this AWS instance run exactly
what the code and its entry say, with the security posture the code claims? It only reads. A reviewer needs the
Terraform module's auditor policy (`terraform/audit.tf`, output `auditor_policy_arn`) on their own role or user: read
access to the account's EC2, ELB, CloudFront, and Parameter Store metadata, and the right to run one Systems Manager
document (`<stack>-audit`) on the machine, which holds the audit's two reads and nothing else (never
`AWS-RunShellScript`, which runs any command as root). They also need a clone of the repository with the running commit,
and the Terraform module's `erga_bootstrap` output (no secrets), from which
`bun erga register <host> --host aws --terraform <file>` writes the entry and the audit bundle on their own disk only.
It prints each fact and writes an evidence folder with `SHA256SUMS`; any fact that differs, or that it could not read,
fails the command.

What it proves, at the moment it runs:

- **Code.** The deploy record, the machine's list of loads, and the server's health answer name the same commit. Every
  file the machine loaded (the server module, which includes the ALB gate, the assets, the migrations, and the
  configuration around the settings) is byte for byte GitHub's build of that commit in `ghcr.io`
  (`.github/workflows/release.yml`). A commit GitHub did not build fails.
- **Edge.** The documents' CloudFront Functions and the private agent's nginx configuration equal the audit bundle,
  and the edge build recorded in `/erga-gate/<stack>/installed` is the one the running release was built with.
- **Settings.** Every plain setting the server runs with is what the entry deploys (`awsVars`). Parameter Store holds
  only secrets, as `SecureString` (the machine loads every parameter there as a setting, so any other name fails).
  `EXTERNAL_AGENTS` is explicitly `off` (unset means `oauth`), the server trusts only this deployment's load balancer,
  and OAuth redirects exist only with the private agent host. Secrets appear only as `(set)`.
- **Network.** The machine's firewall and the load balancer's rules equal the expected posture; the load balancer's
  idle timeout stays below `celld`'s 30 s keep-alive; the machine has no public address; the private agent host has no
  public DNS answer.
- **Front door.** Requests with no sign-in from the reviewer's network: `/mcp`, `/api/agent/bridge`, `/tokens/new` and
  `/oauth/token` are refused (401); pages and OAuth metadata go to the organization's sign-in; a forged
  `X-Forwarded-Host` is refused (400); plain HTTP goes to HTTPS.

What it does not prove: that GitHub's build is the source (rebuild the commit with `bun deploy/pipeline/build.ts` and
compare `release-github.sha256`); what a signed-in person gets on an agent path (the gate refuses it in code, which
the release hashes prove, and `bun erga live` checks it as test people); anything after it ran. A Cloudflare instance
has its own audit (`deploy/hosts/cloudflare/README.md`).

## Nothing from outside AWS

The machine reaches only its bucket (S3 gateway endpoint), Parameter Store, Systems Manager, Secrets Manager (only
`PrivateAgentKey` when PrivateLink is enabled), and — for Erga's own features — model APIs and sign-in providers.
`celld` and Chrome are downloaded once on the operator's machine, SHA-256 verified, and uploaded to the instance's S3
bucket. No outside DNS, certificate authority, or reverse-proxy daemon is used for the public app front.

## Deploy and rollback

- `bun erga deploy [<commit>] <host>`: packs the release into a celld project in S3 (`releases/<version>.tgz`), then via
  Systems Manager runs migrations, `celld deploy`, and waits up to 3 minutes for the new release to pass its loopback
  `/api/health` check with a unique load token. On failure, the machine automatically rolls back to the last healthy
  load. `bun erga status` reads live health over Systems Manager from loopback.
- `bun erga rollback <host>`: restores the previous release from S3; the database stays as it is.
- Secrets are injected from Parameter Store on the machine at deploy time; S3 release archives contain no secrets.

## The deployer in the cloud

Setting `enable_deployer = true` in the Terraform module creates `<stack>-deployer` (Lambda
`deploy/hosts/aws/deployer/lambda.ts`, 1769 MB, no URL, 1-minute EventBridge schedule) with a narrow IAM role scoped
strictly to `s3:PutObject` on `releases/*.tgz`, `kms:GenerateDataKey` via S3, `ssm:SendCommand` using only the
deployment's fixed Systems Manager document and current EC2 instance ARN, `ssm:GetCommandInvocation`,
`ssm:PutParameter` on `/erga-live/<stack>`, and `ssm:GetParameter` on `/erga-gate/<stack>/installed`.

- **Code & machine sync.** Terraform deploys the stub zip (`ignore_changes = [filename, source_code_hash]`), and
  `bun erga register ... --terraform ... --bootstrap` uploads the real bundled code and reconciles `ERGA_MACHINE` and
  the scoped IAM policy without causing Terraform drift.
- **Fixed SSM document (`deploy/hosts/aws/machine.ts`).** Exposes only `load`, `back`, `deployed`, and constrained `sql`
  on the three deploy tables (`deploy_spec`, `deploy_jobs`, `deploy_control`) — the deployer cannot run arbitrary shells,
  read secrets, or read user/document data.
- **Edge hash guard (`deploy/gate-hash.ts`, `gateHash`).** Terraform records the edge-build hash in
  `/erga-gate/<stack>/installed`. The cloud deployer refuses to deploy any release whose `gateHash` differs until an
  operator updates the Terraform module ref and applies.

## Cost (us-west-2, approximate monthly)

| Part | Cost |
| --- | --- |
| EC2 `t4g.small` and 24 GB gp3 disk | ~$14.18 |
| NAT machine (`t4g.micro`, disk, public IP) | ~$10.40 (or NAT gateway ~$33) |
| Application Load Balancer | ~$16–20 |
| Secrets Manager secret(s) | $0.40–0.80 |
| S3, KMS key, KV edge cache writes, Route 53 hosted zones | ~$5 |
| CloudFront (`PagesDistribution`) | $0 within free tier |
| Optional PrivateLink internal NLB | ~$16 + LCU |

Total: ~$46–55/month for ALB SSO with `nat-instance` (plus PrivateLink NLB hours if enabled).

## Limits

- A secret updated in Parameter Store takes effect on the next deploy; the ALB OIDC client secret in Secrets Manager
  takes effect on the next `terraform apply`.
- Single EC2 machine: each durable write flushes to S3 (~90 ms per celld docs).
- A deploy nudges celld's loopback operator endpoint (`POST http://127.0.0.1:8081/reload`) right after `celld deploy` so
  adoption finishes in < 1 s instead of waiting up to 30 s for celld's pointer poll; an open editor during that swap
  recovers on reload.
- Erga's sign-out ends the organization's IdP session only when the issuer publishes `end_session_endpoint` and allows
  `https://<host>/auth/signed-out` as a post-logout redirect URI (set `oidc.logout_param` when the issuer uses a
  different query parameter such as `logout_uri`).
