// Governs an AWS Erga instance whose infrastructure is managed by Terraform (deploy/hosts/aws/terraform/):
// parses `terraform output -json erga_bootstrap`, syncs `.erga/config.json` and `.erga/aws/<stack>-audit/`,
// bootstraps or reprovisions the EC2 machine (`celld`, headless Chrome, optional PrivateLink nginx and its key, and missing
// Parameter Store secrets), and reconciles the cloud deployer Lambda's code, `ERGA_MACHINE`, and IAM instance ARN.

import { randomBytes } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as Schema from "effect/Schema";
import { buildPagesFunctions } from "../../../gate/build.ts";
import { SECRETS_REQUIRED } from "../../audit.ts";
import { type AwsEntry, DEFAULT_BRANCH, DEFAULT_REPO } from "../../cli/config.ts";
import { DIR, loadSecrets, saveSecrets } from "../../own/store.ts";
import { type AwsAuditShape, writeAuditBundle } from "./audit.ts";
import { type Aws, awsCli, type Where } from "./cli.ts";
import { type SyncDeployerResult, syncDeployer } from "./deployer.ts";
import { onMachine, provisionScript, putPrograms, syncPrivateAgentNginxScript, untilReachable } from "./machine.ts";
import { albIdpSecretName, paramPath } from "./machine.ts";

const EmailClaimSchema = Schema.Struct({
  claim: Schema.String,
  prefix: Schema.String,
});

const TerraformOidcSchema = Schema.Struct({
  issuer: Schema.String,
  authorization_endpoint: Schema.String,
  token_endpoint: Schema.String,
  user_info_endpoint: Schema.String,
  client_id: Schema.String,
  scope: Schema.optionalKey(Schema.String),
  session_hours: Schema.Number,
  end_session_endpoint: Schema.NullOr(Schema.String),
  logout_param: Schema.NullOr(Schema.String),
  email_claim: Schema.NullOr(EmailClaimSchema),
});

const TerraformPrivateAgentSchema = Schema.Struct({
  host: Schema.String,
  key: Schema.String,
  service: Schema.NullOr(Schema.String),
});

export const TerraformBootstrapSchema = Schema.Struct({
  account: Schema.String,
  region: Schema.String,
  stack: Schema.String,
  bucket: Schema.String,
  machine: Schema.String,
  app: Schema.String,
  pages: Schema.String,
  alb: Schema.Struct({
    arn: Schema.String,
    oidc: TerraformOidcSchema,
  }),
  private_agent: Schema.NullOr(TerraformPrivateAgentSchema),
  deployer: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
export type TerraformBootstrap = typeof TerraformBootstrapSchema.Type;

/** Parses either `terraform output -json erga_bootstrap` or full `terraform output -json` containing `erga_bootstrap.value`. */
export function parseTerraformBootstrap(text: string): TerraformBootstrap {
  const raw = JSON.parse(text) as Record<string, unknown>;
  const inner =
    raw && typeof raw == "object" && "erga_bootstrap" in raw && raw.erga_bootstrap && typeof raw.erga_bootstrap == "object"
      ? ((raw.erga_bootstrap as { value?: unknown }).value ?? raw.erga_bootstrap)
      : raw;
  return Schema.decodeUnknownSync(TerraformBootstrapSchema)(inner);
}

/** Builds the `.erga/config.json` entry from fresh Terraform outputs (always replacing stale AWS outputs, preserving custom vars). */
export function awsEntryFromTerraform(
  b: TerraformBootstrap,
  o: { repo?: string; branch?: string; profile?: string; existing?: AwsEntry | null } = {}
): AwsEntry {
  const oidc = b.alb.oidc;
  const alb: Record<string, unknown> = {
    signer: b.alb.arn,
    issuer: oidc.issuer,
    client: oidc.client_id,
    ...(oidc.end_session_endpoint ? { end: oidc.end_session_endpoint } : {}),
    ...(oidc.logout_param ? { logoutParam: oidc.logout_param } : {}),
    ...(oidc.email_claim ? { email: oidc.email_claim } : {}),
    hours: oidc.session_hours,
  };
  const vars: Record<string, string> = {
    GITHUB_CLIENT_ID: "",
    SERVER_DEFAULTS: JSON.stringify({ public_sharing: false, delete_docs_after_hours: null }),
    ...(o.existing?.vars ?? {}),
    SSO: JSON.stringify({ alb }),
    EXTERNAL_AGENTS: "off",
  };
  const profile = o.profile && o.profile != "default" ? o.profile : o.existing?.profile;
  return {
    host: b.app,
    repo: o.repo ?? o.existing?.repo ?? DEFAULT_REPO,
    branch: o.branch ?? o.existing?.branch ?? DEFAULT_BRANCH,
    ...(o.existing?.upstream ? { upstream: o.existing.upstream } : {}),
    ...(o.existing?.live ? { live: true as const } : {}),
    ...(profile ? { profile } : {}),
    aws: {
      account: b.account,
      region: b.region,
      stack: b.stack,
      bucket: b.bucket,
      machine: b.machine,
      app: b.app,
      ...(b.private_agent
        ? {
            privateAgent: {
              host: b.private_agent.host,
              key: b.private_agent.key,
              ...(b.private_agent.service ? { service: b.private_agent.service } : {}),
            },
          }
        : {}),
      pages: { kind: "domain", domain: b.pages },
    },
    vars,
  };
}

/** Summarizes AWS infrastructure output changes between a previously registered entry and fresh Terraform outputs. */
export function terraformDiff(
  existing: AwsEntry | null,
  next: AwsEntry
): { machineChanged: boolean; oldMachine: string | null; changed: string[] } {
  if (!existing) return { machineChanged: false, oldMachine: null, changed: [] };
  const changed: string[] = [];
  const machineChanged = existing.aws.machine != next.aws.machine;
  if (machineChanged) changed.push(`machine (${existing.aws.machine} -> ${next.aws.machine})`);
  if (existing.aws.bucket != next.aws.bucket) changed.push(`bucket (${existing.aws.bucket} -> ${next.aws.bucket})`);
  if (existing.aws.stack != next.aws.stack) changed.push(`stack (${existing.aws.stack} -> ${next.aws.stack})`);
  if (existing.aws.pages.domain != next.aws.pages.domain) changed.push(`pages (${existing.aws.pages.domain} -> ${next.aws.pages.domain})`);
  if (JSON.stringify(existing.aws.privateAgent ?? null) != JSON.stringify(next.aws.privateAgent ?? null)) changed.push("privateAgent");
  if (existing.vars.SSO != next.vars.SSO) changed.push("SSO");
  return { machineChanged, oldMachine: machineChanged ? existing.aws.machine : null, changed };
}

/** Builds the `AwsAuditShape` used to emit `.erga/aws/<stack>-audit/` for a Terraform-managed AWS ALB SSO instance. */
export function auditShapeFromTerraform(b: TerraformBootstrap, pages: { pages: string; sw: string }): AwsAuditShape {
  const oidc = b.alb.oidc;
  return {
    stack: b.stack,
    app: b.app,
    oidc: {
      issuer: oidc.issuer,
      authorize: oidc.authorization_endpoint,
      token: oidc.token_endpoint,
      userinfo: oidc.user_info_endpoint,
      clientId: oidc.client_id,
      ...(oidc.scope ? { scope: oidc.scope } : {}),
    },
    sessionHours: oidc.session_hours,
    pagesFunction: pages.pages,
    pagesSwFunction: pages.sw,
    ...(b.private_agent ? { privateAgentHost: b.private_agent.host } : {}),
  };
}

/** Generates random 32-byte hex values only for required Parameter Store secrets not already present on AWS. */
export function missingBootstrapSecrets(held: readonly string[], existingLocal: Record<string, string> = {}): Record<string, string> {
  const present = new Set(held);
  const out: Record<string, string> = {};
  for (const name of SECRETS_REQUIRED) {
    if (!present.has(name)) out[name] = existingLocal[name] || randomBytes(32).toString("hex");
  }
  return out;
}

/**
 * Computes missing required Parameter Store secrets and persists newly generated values in `.erga/secrets.json` (when
 * `dir` is given) so retries reuse the same secrets and a fresh instance retains `SESSION_SECRET` for first-admin setup.
 */
export function secretsForBootstrap(dir: string | undefined, host: string, held: readonly string[]): Record<string, string> {
  if (!dir) return missingBootstrapSecrets(held);
  const file = loadSecrets(dir);
  const own = (file[host] ??= {});
  const out = missingBootstrapSecrets(held, own);
  let dirty = false;
  for (const [k, v] of Object.entries(out)) {
    if (own[k] != v) {
      own[k] = v;
      dirty = true;
    }
  }
  if (dirty) saveSecrets(file, dir);
  return out;
}

/** Writes the verbatim `.erga/aws/<stack>-audit/` bundle for a Terraform-managed deployment. */
export async function writeTerraformAuditBundle(dir: string, b: TerraformBootstrap) {
  const pages = await buildPagesFunctions({ shell: b.app, https: true });
  return writeAuditBundle(dir, auditShapeFromTerraform(b, pages), b.region);
}

/** Runs `use` with `file://<path>` of a mode-0600 temp file that holds `value`: a secret is never a command-line argument. */
async function withSecretFile<T>(dir: string, value: string, use: (uri: string) => Promise<T>): Promise<T> {
  const file = join(dir, `secret-${process.pid}-${randomBytes(4).toString("hex")}.tmp`);
  writeFileSync(file, value, { mode: 0o600 });
  try {
    return await use(`file://${file}`);
  } finally {
    rmSync(file, { force: true });
  }
}

/**
 * Writes the OIDC client secret into AWS Secrets Manager (`erga-gate/<stack>/idp-secret`) via a mode-0600 temp file
 * (never a command-line argument). Used by `bun erga live setup` for AWS test instances.
 */
export async function putOidcSecret(where: Where, stack: string, value: string, dir = DIR): Promise<void> {
  const cli = awsCli(where);
  const name = albIdpSecretName(stack);
  await withSecretFile(dir, value, async (uri) => {
    try {
      await cli(
        "secretsmanager",
        "create-secret",
        "--name",
        name,
        "--description",
        `Erga ${stack}: OIDC client secret for AWS ALB`,
        "--secret-string",
        uri,
        "--tags",
        `Key=erga,Value=${stack}`
      );
    } catch (e) {
      if (!/ResourceExistsException|already exists|scheduled for deletion/i.test((e as Error).message)) throw e;
      const desc = await cli<{ DeletedDate?: unknown }>("secretsmanager", "describe-secret", "--secret-id", name).catch(() => null);
      if (desc?.DeletedDate) await cli("secretsmanager", "restore-secret", "--secret-id", name);
      await cli("secretsmanager", "put-secret-value", "--secret-id", name, "--secret-string", uri);
    }
  });
}

/**
 * Whether the PrivateLink key's secret (Terraform makes it empty, so a plan needs no write) has no value yet. Any
 * version counts as a value. An error of the read throws: a bootstrap that can not read never writes.
 */
async function privateAgentKeyMissing(aws: Aws, arn: string): Promise<boolean> {
  const d = await aws<{ VersionIdsToStages?: Record<string, string[]> }>("secretsmanager", "describe-secret", "--secret-id", arn);
  return Object.keys(d?.VersionIdsToStages ?? {}).length == 0;
}

/** A random PRIVATE_AGENT_KEY into its empty secret. */
async function putPrivateAgentKey(aws: Aws, arn: string, dir: string, log: (l: string) => void) {
  await withSecretFile(dir, randomBytes(32).toString("hex"), (uri) =>
    aws("secretsmanager", "put-secret-value", "--secret-id", arn, "--secret-string", uri)
  );
  log(`PRIVATE_AGENT_KEY is in Secrets Manager (${arn}).`);
}

/** Each missing secret into Parameter Store under `/erga/<stack>/`, encrypted with `alias/erga-<stack>`. */
async function putSecrets(aws: Aws, stack: string, secrets: Record<string, string>, log: (l: string) => void) {
  await Promise.all(
    Object.entries(secrets).map(async ([name, value]) => {
      await aws(
        "ssm",
        "put-parameter",
        "--name",
        `${paramPath(stack)}${name}`,
        "--type",
        "SecureString",
        "--key-id",
        `alias/erga-${stack}`,
        "--overwrite",
        "--value",
        value
      );
      log(`${name} is in Parameter Store (${paramPath(stack)}${name}), encrypted with alias/erga-${stack}.`);
    })
  );
}

/** Rewrites `/etc/nginx/erga-private-agent.conf` on an EC2 machine via SSM when it differs from expected config. */
export async function syncPrivateAgentNginx(
  entry: AwsEntry,
  print: (line: string) => void,
  aws: Aws = awsCli({ profile: entry.profile, region: entry.aws.region })
): Promise<"updated" | "unchanged"> {
  if (!entry.aws.privateAgent) return "unchanged";
  await untilReachable(aws, entry.aws.machine, print);
  const out = (await onMachine(aws, entry.aws.machine, syncPrivateAgentNginxScript(entry.aws.privateAgent.host))).trim().split("\n").at(-1);
  if (out == "updated") {
    print("Private agent nginx config updated and reloaded.");
    return "updated";
  }
  print("Private agent nginx config is up to date.");
  return "unchanged";
}

/** Runs the idempotent machine provision script (`celld`, Chrome, and optional PrivateLink `:8082` nginx proxy). */
export async function reprovisionMachine(
  entry: AwsEntry,
  print: (line: string) => void,
  aws: Aws = awsCli({ profile: entry.profile, region: entry.aws.region })
): Promise<void> {
  await untilReachable(aws, entry.aws.machine, print);
  print(
    `the machine: ${(
      await onMachine(
        aws,
        entry.aws.machine,
        provisionScript({
          bucket: entry.aws.bucket,
          region: entry.aws.region,
          ...(entry.aws.privateAgent ? { privateAgent: { host: entry.aws.privateAgent.host, key: entry.aws.privateAgent.key } } : {}),
        })
      )
    )
      .trim()
      .split("\n")
      .at(-1)}`
  );
}

/** Uploads missing secrets and programs (`celld`, Chrome), then provisions the EC2 machine over SSM. */
export async function prepareMachine(
  entry: AwsEntry,
  secrets: Record<string, string>,
  print: (line: string) => void,
  aws: Aws = awsCli({ profile: entry.profile, region: entry.aws.region })
): Promise<void> {
  print("The machine's secrets and programs...");
  await Promise.all([putSecrets(aws, entry.aws.stack, secrets, print), putPrograms(aws, entry.aws.bucket, print)]);
  await reprovisionMachine(entry, print, aws);
  print("The machine's secrets and programs: done");
}

export interface BootstrapOptions {
  dir?: string;
  aws?: Aws;
  deployerCodeBytes?: Uint8Array;
}

/**
 * Bootstraps or reconciles a Terraform-provisioned AWS instance:
 *   1. Reads existing Parameter Store secrets under `/erga/<stack>/` (failing closed on AWS errors so existing
 *      `SECRETS_KEY`/`SESSION_SECRET` are never overwritten).
 *   2. Generates and uploads only absent required secrets (persisting generated values to `.erga/secrets.json`), and
 *      a random PRIVATE_AGENT_KEY when its secret has no value (never over a value; a read error stops it too).
 *   3. Uploads `celld`/Chrome programs if absent and runs idempotent machine provisioning over SSM on `entry.aws.machine`.
 *   4. If the `<stack>-deployer` Lambda exists, uploads current deployer code and updates `ERGA_MACHINE`/`ERGA_BUCKET`
 *      and the IAM role's `ssm:SendCommand` EC2 instance ARN to match `entry.aws.machine`.
 */
export async function bootstrapTerraformMachine(
  entry: AwsEntry,
  print: (line: string) => void,
  o: BootstrapOptions | Aws = {}
): Promise<{ secretsWritten: string[]; deployer: SyncDeployerResult }> {
  const opts: BootstrapOptions = typeof o == "function" ? { aws: o } : o;
  const aws = opts.aws ?? awsCli({ profile: entry.profile, region: entry.aws.region });
  // Never swallow SSM read errors: an auth/permission/network error must fail closed rather than overwriting SECRETS_KEY.
  const params = await aws<{ Parameters?: { Name: string }[] }>("ssm", "get-parameters-by-path", "--path", paramPath(entry.aws.stack));
  const held = (params?.Parameters ?? []).map((p) => p.Name.split("/").at(-1)!);
  const key = entry.aws.privateAgent?.key;
  const keyMissing = key ? await privateAgentKeyMissing(aws, key) : false;
  const secrets = secretsForBootstrap(opts.dir, entry.host, held);
  if (key && keyMissing) await putPrivateAgentKey(aws, key, opts.dir ?? DIR, print);
  await prepareMachine(entry, secrets, print, aws);
  const deployer = await syncDeployer(entry, print, aws, opts.deployerCodeBytes);
  return { secretsWritten: [...Object.keys(secrets), ...(keyMissing ? ["PRIVATE_AGENT_KEY"] : [])].sort(), deployer };
}
