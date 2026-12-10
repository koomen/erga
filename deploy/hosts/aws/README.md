# Erga on AWS

`bun erga` deploys Erga to Cloudflare or to AWS. The user chooses the host one time, in `bun erga setup`
(`--host aws`). After that, `bun erga deploy`, `rollback`, `status`, `audit`, and the ops page work on AWS.

On AWS, [celld](https://github.com/denoland/celld) (Deno, Apache-2.0) runs Erga's own Cloudflare release, with no
change to Erga's code: `deploy/hosts/aws/deployer/celld.ts` turns the release into a celld project. celld takes one
module: the release carries the Worker as one (`deploy/release.ts`), so no deploy bundles. The code fixes no account,
region, name or domain: each instance takes its names from its hostname in setup, and the AWS CLI's profile names the
account.

AWS supports two sign-in shapes, both sharing the same private EC2 machine, KMS-encrypted S3 bucket, and isolated
documents host (`*.<pages>`):

1. **Company single sign-in (ALB OIDC, `--sign-in sso`).** An internet-facing AWS Application Load Balancer terminates
   OIDC directly against the organization's identity provider (`authenticate-oidc`, with the client secret in AWS
   Secrets Manager) and forwards verified requests with `x-amzn-oidc-data` to EC2. Zero custom sign-in code runs at the
   edge. Local internet agents stay `--agents off` on ALB (zero unauthenticated internet traffic reaches EC2), while
   optional private internal agents connect over AWS PrivateLink (`--private-mcp`).
2. **Open sign-in (Google / GitHub, no `--sign-in`).** A plain CloudFront distribution sits in front of the private
   EC2 machine over a VPC origin, and Erga runs its own in-process gate (`gate/mounts/web.ts`) for Google/GitHub sign-in.

## Security review map (ALB SSO)

Every source file a platform security engineer needs to audit an AWS Application Load Balancer deployment end to end,
grouped by trust boundary. Notice that `gate/core.ts`, `gate/agents.ts`, `gate/mounts/web.ts`, `gate/port.ts`, and
`gate/access.ts` are **not executed** on AWS ALB or PrivateLink requests.

### 1. Internet edge (ALB & isolated documents host)

| File | Role |
| --- | --- |
| `deploy/hosts/aws/template-alb.ts` | Internet-facing ALB, TLS policy, HTTP->HTTPS 301, six declarative HTTPS :443 rules (`authenticate-oidc`, `SIGNED_OUT_HTML`), `AlbFirewall`, and Route 53 alias |
| `deploy/hosts/aws/template-pages.ts` | Origin-less CloudFront `PagesDistribution` (`no-origin.invalid`, `NO_CACHE`), `GatePages` (`*`) and `GatePagesSw` (`/erga-sw.js`) CloudFront Functions, and `*.<pages>` Route 53 aliases |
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
| `server/identity/mode.ts` | Parses `SSO` (`alb`, `access`, `oidc`), `EXTERNAL_AGENTS`, `frontSessionHours`, `allowsPrivateAgent`, `privateAgentOf`, and `pastedTokensOn` (always off behind ALB) |
| `server/identity/caller.ts` | Reads in-memory verified caller from `gate/caller.ts`, derives `edgeKey` (HMAC-SHA256 of `SESSION_SECRET`), and marks `x-erga-gate` directives |
| `server/identity/admit.ts` | Resolves verified caller to `Session`: enforces live DB user membership, `users.sessions` sign-out cutoff, grant liveness/scope on every agent request, and in-memory `viewRequest` isolation |

### 3. PrivateLink, shared infrastructure, machine provisioning & live audit

| File | Role |
| --- | --- |
| `deploy/hosts/aws/template-private.ts` | Optional AWS PrivateLink stack: internal NLB (`preserve_client_ip=false`), empty-ingress `PrivateNlbFirewall`, VPC Endpoint Service (`AcceptanceRequired: true`, `AllowedPrincipals`), regional ACM cert, and `PrivateAgentKey` in Secrets Manager |
| `deploy/hosts/aws/template.ts` | Shared VPC/subnets/NAT, KMS key & policy, S3 bucket & deny-non-machine policy, IAM `Role`, EC2 `Firewall`, and open-AWS CloudFront app distribution |
| `deploy/hosts/aws/machine.ts` | EC2 provisioning, `celld` + headless Chrome startup, Systems Manager command scripts, and `erga-private-agent.conf` nginx listener (`:8082` path allowlist + `x-erga-private` secret injection) |
| `deploy/hosts/aws/setup.ts` | `bun erga setup` on AWS: OIDC discovery, Secrets Manager client secret CRUD (`erga-gate/<stack>/idp-secret`), pinned `MachineImage` resolution, change-set dry runs & applies, SSM `gateHash` recording, and entry sync |
| `deploy/hosts/aws/audit.ts` | Per-deployment SHA-256 audit bundle writer (`.erga/aws/<stack>-audit/`) and the reads of `bun erga audit <host>`: CloudFront LIVE functions, EC2 nginx config, EC2 `Firewall` ingress, ALB listeners/rules, the machine's running release and settings, Parameter Store names, and the front door; writes the evidence folder |
| `deploy/hosts/aws/posture.ts` | What the audit decides: each security fact's expected and observed value (see Auditing a deployment) |
| `deploy/live/front.ts` | The front door requests the audit makes with no sign-in, and what each must get |

## Other files in this folder

| File | What it does |
| --- | --- |
| `deploy/hosts/aws/stack.ts` | Writes CloudFormation templates into `.erga/aws/`, creates/deletes/executes change sets, guards against destructive replacements (`--allow-replace`), and determines safe migration order |
| `deploy/hosts/aws/deploy.ts` | `bun erga deploy` and `rollback` of an instance on AWS |
| `deploy/hosts/aws/deployer.ts` | Cloud auto-deployer stack (role, Lambda function, 1-minute EventBridge schedule, Systems Manager document) |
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
| HTTPS & app front door | Cloudflare's edge | Company SSO: AWS ALB (`template-alb.ts`, regional ACM cert). Open sign-in: CloudFront (`template.ts`, `us-east-1` ACM cert) |
| The gate, with company SSO | Inside the Worker (`gate/sso.ts`: Cloudflare Access or OIDC issuer) | AWS ALB native `authenticate-oidc` (`template-alb.ts`) + EC2 `gate/alb.ts` |
| Each document's pages origin (`*.<pages>`) | A Worker route and wildcard DNS record on a separate domain | Origin-less CloudFront `PagesDistribution` (`template-pages.ts`) with `GatePages` (`*`) and `GatePagesSw` (`/erga-sw.js`) on a separate registrable domain |
| `view_page`'s browser (`BROWSER`) | Browser Rendering | Headless Chrome on the same machine (`ERGA_CHROME`), loopback only |
| The Cache API | Cloudflare's cache | celld's KV, namespace `EDGE_CACHE` (`worker/kv-cache.ts`): celld's own Cache API always misses |
| Secrets | Worker secrets | Parameter Store (`/erga/<stack>/*`, KMS-encrypted); ALB OIDC client secret in Secrets Manager (`erga-gate/<stack>/idp-secret`) |

## The stack

`bun erga setup <host> --host aws ...` writes `.erga/aws/<stack>.json`, `<stack>-certs.json`, and the audit bundle
`.erga/aws/<stack>-audit/` from the user's answers. `--dry-run` prints the planned resources, audit bundle hash, and
(for existing stacks) a real CloudFormation change set — deleted immediately after inspection — showing any resource
modifications or replacements (`replaced: True`). Without `--dry-run`, setup creates and executes CloudFormation change
sets and refuses any change set that deletes or replaces resources unless `--allow-replace` is passed. `MachineImage`
is pinned to a literal `ami-...` ID from the running stack (never drifting silently when AWS publishes a new AL2023 AMI);
updating the base image is an explicit `--refresh-image --allow-replace` run, after which setup syncs the new `Machine`
instance ID from stack outputs into `.erga/config.json`, reprovisions the machine, deploys, and updates the deployer.

- **Domains.** Both `<host>` and `--pages <domain>` must be on Route 53 hosted zones in the AWS account, and `--pages`
  must be a separate registrable domain from `<host>` so untrusted document scripts never share the app's site.
  CloudFront's ACM certificates live in `<stack>-certs` in `us-east-1`; ALB and PrivateLink ACM certificates live in
  the main stack in the instance's region.
- **The network.** A dedicated VPC with a private subnet for EC2 and public subnets (two AZs for ALB, one AZ for open
  CloudFront) with a NAT machine (`t4g.micro`) or NAT gateway (`--egress nat-instance|nat-gateway`). Open CloudFront
  deploys also support bring-your-own VPC (`--egress vpc-.../subnet-...`).
- **The machine.** No public IP address and no SSH (`AmazonSSMManagedInstanceCore` only). Its `Firewall` security group
  allows ingress on `celld`'s port (`8080`) strictly from `AlbFirewall` (ALB SSO) or AWS's managed CloudFront
  origin-facing prefix list (open CloudFront), plus `8082` strictly from `PrivateNlbFirewall` when PrivateLink is
  enabled.
- **Company SSO (ALB OIDC, `--sign-in sso --issuer <URL> --client <ID>`).**
  - The Application Load Balancer terminates OIDC (`authenticate-oidc`) against the issuer's discovered
    `authorization_endpoint`, `token_endpoint`, and `userinfo_endpoint`, storing the client secret in AWS Secrets Manager
    (`erga-gate/<stack>/idp-secret`, never readable by EC2).
  - The ALB's `idle_timeout.timeout_seconds` is `25` (below `celld`'s hard-coded 30 s `header_read_timeout`, so the
    ALB closes idle target keep-alive connections before `celld` does; browser and bridge WebSockets ping every 15 s).
  - The HTTPS :443 listener emits 6 declarative rules (`1` block `X-Forwarded-Host`, `10` fixed `/auth/signed-out`,
    `20–22` `authenticate-oidc` deny on APIs/WebSockets/mutations, `30` `authenticate-oidc` authenticate on pages) and
    default fixed `404` — zero unauthenticated internet requests reach EC2 (`--agents off`, pasted tokens disabled).
  - Optional private internal agents (`--private-mcp <host> --private-principal <account-id>`) expose a separate
    PrivateLink internal NLB -> EC2 nginx `:8082` -> `gate/private.ts` path restricted strictly to configured
    `--oauth-redirect` URIs (with optional silent document-scope approval via `--trusted-redirect`).
  - Session re-check is controlled by `--recheck-hours <1 to 168>` (default `168`, AWS ALB's `SessionTimeout` maximum);
    setup writes the hours into both the ALB listener rules and `SSO`, locking the server's `sign_in_recheck_hours`.
  - Pass `--email-claim <claim>:<prefix>` when an OIDC issuer encodes verified email in a custom claim (for example
    `username:idp_`), and `--logout-param <name>` if the issuer's `end_session_endpoint` expects a parameter other than
    `post_logout_redirect_uri`.
- **Open sign-in (CloudFront, no `--sign-in`).** `AppDistribution` forwards to EC2 via a CloudFront VPC origin with a
  viewer-request function overwriting `X-Forwarded-Host` with the viewer's `Host`. `celld` hears plain HTTP over the VPC
  and `shared/http.ts` (`overHttps`) treats deployed external URLs as `https://`.
- **Isolated documents host (`*.<pages>`).** Both AWS modes deploy the same origin-less `PagesDistribution`
  (`no-origin.invalid`, `NO_CACHE`) with two CloudFront Functions: `GatePages` (`*`, loader HTML + `/erga-clear` with
  `frame-ancestors https://<app>`) and `GatePagesSw` (`/erga-sw.js` with `Service-Worker-Allowed: /`). Zero cookies and
  zero document bytes ever touch the pages origin.
- **Per-deployment audit bundle & live drift check (part of `bun erga audit <host>`).** `bun erga setup` writes verbatim
  `GatePages.js`, `GatePagesSw.js`, optional `erga-private-agent.conf`, canonical `Firewall.json`, canonical
  `AlbListeners.json` (on ALB), `SHA256SUMS`, and `manifest.json` into `.erga/aws/<stack>-audit/`. `bun erga audit
  <host>` (the live round, `bun erga live <host>`, runs the whole audit) reads live CloudFront `LIVE` functions, EC2 nginx config (via SSM),
  EC2 `Firewall` ingress (`ec2 describe-security-groups`), and every ALB listener and rule (`elbv2 describe-listeners`
  and `describe-rules`) and fails on any missing resource, local tamper, or 1-byte drift.
- **The bucket.** Holds celld's state, releases, and programs. Encrypted with the stack's KMS key; its bucket policy
  denies reads to any principal except EC2's `Role` and denies non-TLS transport. Retained when the stack is deleted.

## Auditing a deployment

`bun erga audit <host> [--out <dir>]` answers one question for an outside reviewer: does this AWS instance run exactly
what the code and its entry say, with the security posture the code claims? It only reads. It needs read access to the
stack's account (CloudFormation, EC2, ELB, CloudFront, Parameter Store metadata) plus `ssm:SendCommand` with
`AWS-RunShellScript` on the instance, for two read-only scripts; a clone of the repository with the running commit;
and the instance's entry and setup bundle (`.erga/config.json`, `.erga/aws/<stack>-audit/`: no secrets in either),
which the operator hands over. It prints each fact and writes an evidence folder with `SHA256SUMS`; any fact that
differs, or that it could not read, fails the command.

What it proves, at the moment it runs:

- **Code.** The deploy record, the machine's list of loads, and the server's health answer name the same commit. Every
  file the machine loaded (the server module, which includes the ALB gate, the assets, the migrations, and the
  configuration around the settings) is byte for byte GitHub's build of that commit in `ghcr.io`
  (`.github/workflows/release.yml`). A commit GitHub did not build fails.
- **Edge.** The documents' CloudFront Functions and the private agent's nginx configuration equal the setup bundle,
  and the edge build that setup installed is the one the running release was built with.
- **Settings.** Every plain setting the server runs with is what the entry deploys (`awsVars`). Parameter Store holds
  only secrets, as `SecureString` (the machine loads every parameter there as a setting, so any other name fails).
  On company sign-in: `EXTERNAL_AGENTS` is explicitly `off` (unset means `oauth`), the server trusts only this stack's
  load balancer, and OAuth redirects exist only with the private agent host. Secrets appear only as `(set)`.
- **Network.** The machine's firewall and the load balancer's rules equal the stack's template; the load balancer's
  idle timeout stays below `celld`'s 30 s keep-alive; the machine has no public address; the private agent host has no
  public DNS answer.
- **Front door.** Requests with no sign-in from the reviewer's network: `/mcp`, `/api/agent/bridge`, `/tokens/new` and
  `/oauth/token` are refused (401); pages and OAuth metadata go to the organization's sign-in; a forged
  `X-Forwarded-Host` is refused (400); plain HTTP goes to HTTPS.

What it does not prove: that GitHub's build is the source (rebuild the commit with `bun deploy/pipeline/build.ts` and
compare `release-github.sha256`); what a signed-in person gets on an agent path (the gate refuses it in code, which
the release hashes prove, and `bun erga live` checks it as test people); anything after it ran. A Cloudflare instance
has its own audit (deploy/hosts/cloudflare/README.md).

## Nothing from outside AWS

The machine reaches only its bucket (S3 gateway endpoint), Parameter Store, Systems Manager, Secrets Manager (only
`PrivateAgentKey` when PrivateLink is enabled), and — for Erga's own features — model APIs and sign-in providers.
`celld` and Chrome are downloaded once on the operator's machine, SHA-256 verified, and uploaded to the instance's S3
bucket. No outside DNS, certificate authority, or reverse-proxy daemon is used for the public app front.

## Deploy and rollback

- `bun erga deploy <commit> <name>`: packs the release into a celld project in S3 (`releases/<version>.tgz`), then via
  Systems Manager runs migrations, `celld deploy`, and waits up to 3 minutes for the new release to pass its loopback
  `/api/health` check with a unique load token. On failure, the machine automatically rolls back to the last healthy
  load. `bun erga status` reads live health over Systems Manager from loopback.
- `bun erga rollback <name>`: restores the previous release from S3; the database stays as it is.
- Secrets are injected from Parameter Store on the machine at deploy time; S3 release archives contain no secrets.

## The deployer in the cloud

`bun erga setup ... --deploys cloud` installs `<stack>-deployer` (Lambda `deploy/hosts/aws/deployer/lambda.ts`, 512 MB,
no URL, 1-minute EventBridge schedule) with a narrow IAM role scoped strictly to `s3:PutObject` on `releases/*.tgz`,
`kms:GenerateDataKey` via S3, `ssm:SendCommand` using only the stack's fixed Systems Manager document,
`ssm:GetCommandInvocation`, `ssm:PutParameter` on `/erga-live/<stack>`, and `ssm:GetParameter` on
`/erga-gate/<stack>/installed`.

- **Fixed SSM document (`deploy/hosts/aws/machine.ts`).** Exposes only `load`, `back`, `deployed`, and constrained `sql`
  on the three deploy tables (`deploy_spec`, `deploy_jobs`, `deploy_control`) — the deployer cannot run arbitrary shells,
  read secrets, or read user/document data.
- **Edge hash guard (`deploy/release.ts`, `gateHash`).** Setup records the edge-build hash in
  `/erga-gate/<stack>/installed`. The cloud deployer refuses to deploy any release whose `gateHash` differs until an
  operator runs `bun erga setup`.

## Cost (us-west-2, approximate monthly)

| Part | Cost |
| --- | --- |
| EC2 `t4g.small` and 16 GB disk | ~$13.54 |
| NAT machine (`t4g.micro`, disk, public IP) | ~$10.40 (or NAT gateway ~$33) |
| Application Load Balancer (ALB SSO only) | ~$16–20 |
| Secrets Manager secret (`erga-gate/<stack>/idp-secret`, ALB SSO only) | $0.40 |
| S3, KMS key, KV edge cache writes, Route 53 hosted zones | ~$5 |
| CloudFront (`PagesDistribution`, plus `AppDistribution` for open sign-in) | $0 within free tier |

Total: ~$29/month for open sign-in, ~$46–50/month for ALB SSO (plus PrivateLink NLB/VPC endpoint hours if enabled).

## Limits

- A secret updated in Parameter Store takes effect on the next deploy; the ALB OIDC client secret in Secrets Manager
  takes effect on the next `bun erga setup`.
- Single EC2 machine: each durable write flushes to S3 (~90 ms per celld docs).
- A deploy nudges celld's loopback operator endpoint (`POST http://127.0.0.1:8081/reload`) right after `celld deploy` so adoption finishes in < 1 s instead of waiting up to 30 s for celld's pointer poll; an open editor during that swap recovers on reload.
- Erga's sign-out ends the organization's IdP session only when the issuer publishes `end_session_endpoint` and allows
  `https://<host>/auth/signed-out` as a post-logout redirect URI (use `--logout-param <name>` when the issuer uses a
  different query parameter such as `logout_uri`).
