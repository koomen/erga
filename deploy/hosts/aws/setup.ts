// `bun erga setup <host>` for an instance on AWS (deploy/own/ keeps the flow; this file does the AWS side). In order:
//
//   1. What setup observes: the AWS CLI's profiles and login, the account's Route 53 zones, the stack, and the server.
//   2. The plan: the templates into .erga/aws/, from the answers (the review shows their resources).
//   3. The build: AWS's change sets, applied (us-east-1 certificates first on create, or main first when
//      retiring outputs from us-east-1); the entry from the stack's outputs; the secrets into Parameter Store
//      (encrypted with the stack's key); the programs into the bucket and onto the machine (`prepareMachine`); then
//      `bun erga deploy`'s code, with the first rows. With the organization's sign-in (AWS ALB SSO), the sign-in's
//      endpoints come from its issuer and its client secret goes into AWS Secrets Manager in the instance's region.

import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildPagesFunctions } from "../../../gate/build.ts";
import { type AwsEntry, type Config, entryOf, readConfig, withEntry, writeConfig } from "../../cli/config";
import { type DeployOptions, deployInstance } from "../../cli/deploy";
import type { Fetch } from "../../deployer/http";
import type { Seen } from "../../own/flow";
import {
  albHours,
  type Answers,
  emailClaimOf,
  embeddedAgentConfig,
  type Endpoints,
  isAlb,
  pagesOf,
  sso,
  ssoSetting,
  stackOf,
  varsOf,
} from "../../own/plan";
import { DIR } from "../../own/store";
import { gateHash } from "../../release";
import { forbidRealErga } from "../../root";
import { auditDir, readAuditManifest, writeAuditBundle } from "./audit";
import { type Aws, awsCli, awsNow, whoAmI, type Where } from "./cli";
import { factsOnAws, healthOnAws, liveOnAws } from "./deploy";
import { hasDeployer } from "./deployer";
import { gateParam } from "./deployer/aws";
import { onMachine, provisionScript, putPrograms, sqlScript, syncPrivateAgentNginxScript, untilReachable } from "./machine";
import {
  applyStack,
  CERT_REGION,
  type Change,
  changeLines,
  cloudFrontPrefixList,
  deleteChangeSet,
  destructiveChanges,
  hostedZones,
  pinnedImageOf,
  type Planned,
  planStack,
  refuseDestructive,
  stackMigrationOrder,
  type StackState,
  stackState,
  templatePath,
  writeTemplates,
  zoneIn,
  zoneOf,
} from "./stack";
import { AL2023_ARM64_PARAM, albIdpSecretName, type AwsShape, type Oidc, paramPath } from "./template";

/** The AWS CLI's place for the answers: the profile (default: the CLI's own) and the region. */
export const whereOf = (a: Answers): Where => ({
  profile: a.profile && a.profile != "default" ? a.profile : undefined,
  region: a.region || "us-east-1",
});

/** The templates of the instance's stacks: the certificates' (us-east-1), then the main one. */
const templatesOf = (dir: string, a: Answers) => {
  const stack = stackOf(a);
  return [templatePath(dir, stack, true), templatePath(dir, stack)];
};

/**
 * The sign-in's endpoints, as its issuer publishes them (OpenID Connect discovery): the gate sends each user
 * to them, so each must be https, and the document must be this issuer's.
 */
export async function discoverOidc(issuer: string, net: Fetch = fetch): Promise<Omit<Oidc, "clientId">> {
  const url = `${issuer}/.well-known/openid-configuration`;
  const r = await net(url, { signal: AbortSignal.timeout(10_000) }).catch(() => null);
  const d = r?.ok ? ((await r.json().catch(() => null)) as Record<string, unknown> | null) : null;
  if (!d) throw new Error(`The sign-in's issuer didn't answer at ${url}${r ? ` (${r.status})` : ""}: is ${issuer} the issuer's URL?`);
  const https = (key: string) => {
    const v = d[key];
    if (typeof v != "string" || !v.startsWith("https://")) throw new Error(`${url} names no https ${key}.`);
    return v;
  };
  if (d.issuer != issuer) throw new Error(`${url} is the document of another issuer (${String(d.issuer)}).`);
  const end = d.end_session_endpoint;
  const userinfo = d.userinfo_endpoint;
  return {
    issuer,
    authorize: https("authorization_endpoint"),
    token: https("token_endpoint"),
    ...(typeof userinfo == "string" && userinfo.startsWith("https://") ? { userinfo } : {}),
    ...(typeof end == "string" && end.startsWith("https://") ? { end } : {}),
  };
}

/** OIDC discovery for AWS ALB: requires an https userinfo_endpoint in addition to authorize and token. */
async function discoverAlbOidc(issuer: string, net: Fetch = fetch): Promise<Omit<Oidc, "clientId"> & { userinfo: string }> {
  const d = await discoverOidc(issuer, net);
  if (!d.userinfo) throw new Error(`${issuer}/.well-known/openid-configuration names no https userinfo_endpoint (required by AWS ALB).`);
  return { ...d, userinfo: d.userinfo };
}

/**
 * Resolves the literal AL2023 ARM64 AMI ID for `stack`: keeps the stack's currently pinned/resolved AMI on routine
 * setup runs so CloudFormation never silently replaces EC2 instances when AWS publishes a new image; reads AWS's
 * latest SSM parameter only for a new stack or when `refreshImage` is explicitly requested.
 */
export async function resolveMachineImage(
  aws: Aws,
  stack: string,
  opts?: { refreshImage?: boolean; existing?: StackState }
): Promise<string> {
  if (!opts?.refreshImage) {
    const pinned = pinnedImageOf(opts?.existing ?? (await stackState(aws, stack)));
    if (pinned) return pinned;
  }
  const r = await aws<{ Parameter?: { Value?: string } }>("ssm", "get-parameter", "--name", AL2023_ARM64_PARAM);
  const ami = r?.Parameter?.Value ?? "";
  if (!/^ami-[0-9a-f]{8,}$/.test(ami)) throw new Error(`AWS returned no valid AMI ID for ${AL2023_ARM64_PARAM} (got "${ami}").`);
  return ami;
}

/**
 * The shape of the instance's stack, from the answers and what the account has (its zones, CloudFront's prefix list,
 * and pinned MachineImage AMI), and with the organization's sign-in what its issuer publishes.
 */
export async function shapeOf(a: Answers, net: Fetch = fetch, opts?: { refreshImage?: boolean }): Promise<AwsShape> {
  const aws = awsCli(whereOf(a));
  const [vpcId, subnetId] = a.egress.includes("/") ? a.egress.split("/") : [];
  const alb = isAlb(a);
  const stack = stackOf(a);
  const [zones, { pages: pagesFunction, sw: pagesSwFunction }, edgeExtra, machineImage] = await Promise.all([
    hostedZones(aws),
    buildPagesFunctions({ shell: a.host, https: true }),
    alb ? discoverAlbOidc(a.issuer, net) : cloudFrontPrefixList(aws),
    resolveMachineImage(aws, stack, opts),
  ]);
  const app = zoneIn(zones, a.host),
    pages = zoneIn(zones, pagesOf(a));
  if (!app || !pages) throw new Error(`${!app ? a.host : pagesOf(a)} has no Route 53 hosted zone in this account.`);
  const domains = { app: a.host, appZone: app.id, pages: pagesOf(a), pagesZone: pages.id };
  let privateAgent: AwsShape["privateAgent"];
  if (a.privateMcp) {
    const privZone = zoneIn(zones, a.privateMcp);
    if (!privZone) throw new Error(`${a.privateMcp} has no Route 53 hosted zone in this account.`);
    privateAgent = { host: a.privateMcp, zone: privZone.id, principals: a.privatePrincipals };
  }
  const egress: AwsShape["egress"] = vpcId ? { kind: "vpc", vpcId, subnetId } : { kind: a.egress as "nat-instance" | "nat-gateway" };
  if (alb) {
    const oidc = edgeExtra as Awaited<ReturnType<typeof discoverAlbOidc>>;
    return {
      stack,
      egress,
      domains,
      machineImage,
      edge: {
        kind: "alb",
        oidc: {
          issuer: oidc.issuer,
          authorize: oidc.authorize,
          token: oidc.token,
          userinfo: oidc.userinfo,
          clientId: a.client,
          secretId: albIdpSecretName(stack),
        },
        sessionHours: albHours(a),
        pagesFunction,
        pagesSwFunction,
      },
      ...(privateAgent ? { privateAgent } : {}),
    };
  }
  return {
    stack,
    egress,
    domains,
    machineImage,
    edge: { kind: "cloudfront", prefixList: edgeExtra as string, pagesFunction, pagesSwFunction },
  };
}

// ------------------------------------------------------------------ what setup observes

/** What the AWS CLI's configuration says, or "": no AWS call, so it works before the login. */
export const configured = (key: string, profile: string) => {
  const r = awsNow("configure", "get", key, "--profile", profile);
  return r.exitCode == 0 ? r.stdout.trim() : "";
};

/** The CLI's profiles, each with its account if its configuration names one (an SSO profile's). */
function profiles(): Seen["choices"] {
  const r = awsNow("configure", "list-profiles");
  const names =
    r.exitCode == 0
      ? r.stdout
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean)
      : [];
  return names.map((id) => ({ id, name: configured("sso_account_id", id) }));
}

/** What the flow decides from, on AWS: the profiles, the login, the zones, the stack and the server. */
export async function observeAws(dir: string, a: Answers, seen: Seen): Promise<Seen> {
  seen.choices = profiles();
  if (!a.profile) return seen;
  seen.region = configured("region", a.profile);
  const where = whereOf(a);
  const me = await whoAmI(where);
  if ("why" in me) return { ...seen, login: { ok: false, why: me.why } };
  seen.login = { ok: true };
  seen.account = me.account;
  const aws = awsCli(where);
  const readZones = () =>
    aws<{ HostedZones: { Name: string; Config: { PrivateZone: boolean } }[] }>("route53", "list-hosted-zones")
      .catch(() => ({ HostedZones: [] }))
      .then((r) => r.HostedZones.filter((z) => !z.Config.PrivateZone).map((z) => z.Name.replace(/\.$/, "")));
  if (!a.region) {
    seen.zones = await readZones();
    return seen;
  }
  const name = stackOf(a);
  const [zones, st, params, oidcRes, appSecret] = await Promise.all([
    readZones(),
    stackState(aws, name),
    aws<{ Parameters: { Name: string }[] }>("ssm", "get-parameters-by-path", "--path", paramPath(name)).catch(() => null),
    isAlb(a) && a.issuer
      ? discoverAlbOidc(a.issuer).then(
          ({ authorize, token, userinfo, end }) => ({ authorize, token, userinfo, ...(end ? { end } : {}) }),
          (e: Error) => ({ why: e.message })
        )
      : Promise.resolve(undefined),
    sso(a) ? idpSecretThere(a) : Promise.resolve(false),
  ]);
  seen.zones = zones;
  const files = templatesOf(dir, a);
  seen.stack = {
    status: st.status,
    outputs: st.outputs,
    resources: files.flatMap(resourcesOf),
  };
  if (oidcRes !== undefined) seen.oidc = oidcRes;
  seen.held = (params?.Parameters ?? []).map((p) => p.Name.split("/").at(-1)!);
  seen.app = appSecret;
  if (!st.outputs.Machine) return seen;
  // The server as AWS shows it: deployer presence, release on record, health check, and deploy facts.
  const machine = { machine: st.outputs.Machine, bucket: st.outputs.Bucket, region: where.region };
  const [deployer, version] = await Promise.all([hasDeployer(aws, name).catch(() => false), liveOnAws(aws, name).catch(() => null)]);
  seen.deployer = deployer;
  if (!version) return { ...seen, live: { version: null, healthy: false, signIn: null } };
  const [h, facts, admin] = await Promise.all([
    healthOnAws(aws, machine.machine).catch(() => null),
    factsOnAws(aws, name, machine).catch(() => null),
    adminOnAws(aws, machine).catch(() => null),
  ]);
  const vars = (facts?.facts as { vars?: Record<string, string> } | null)?.vars;
  const { signInOf } = await import("../../own/facts");
  const oidc = seen.oidc && "authorize" in seen.oidc ? seen.oidc : null;
  seen.live = {
    version,
    healthy: !!h?.ok && h.version == version,
    signIn: vars ? signInOf(a, seen.github || undefined, vars, oidc, st.outputs.AlbArn) : null,
  };
  if (seen.live.healthy) seen.admin = !!admin;
  return seen;
}

/**
 * The login of an admin in the instance's database, or null: none yet. The machine asks its own database (Systems
 * Manager), and marks the row so that celld's other words can't look like one.
 */
export async function adminOnAws(aws: Aws, o: { machine: string; bucket: string; region: string }): Promise<string | null> {
  return adminIn(await onMachine(aws, o.machine, sqlScript({ bucket: o.bucket, region: o.region, sql: ADMIN_SQL }), 120));
}
export const ADMIN_SQL = "SELECT 'admin:' || login AS who FROM users WHERE role = 'admin' LIMIT 1";
/** The admin's login in celld's output of ADMIN_SQL (a table or JSON: the mark is in both), or null. */
export const adminIn = (out: string) => /admin:([^\s"'|,]+)/.exec(out)?.[1] ?? null;

/** Each resource of a template on disk, as "Name (Type)": what the stack makes. */
function resourcesOf(file: string): string[] {
  try {
    const r = JSON.parse(readFileSync(file, "utf8")).Resources as Record<string, { Type: string }>;
    return Object.entries(r).map(([name, v]) => `${name} (${v.Type})`);
  } catch {
    return [];
  }
}

/** Whether AWS Secrets Manager in `cli`'s region has an active (non-deleted) OIDC client secret for AWS ALB SSO. */
const hasAlbIdpSecret = (cli: Aws, stack: string) =>
  cli<{ DeletedDate?: unknown }>("secretsmanager", "describe-secret", "--secret-id", albIdpSecretName(stack)).then(
    (r) => !r.DeletedDate,
    () => false
  );

/** Whether the sign-in's client secret is present in AWS Secrets Manager. */
const idpSecretThere = (a: Answers) => hasAlbIdpSecret(awsCli(whereOf(a)), stackOf(a));

/** Records which `GatePages` edge build setup installed: the cloud deployer checks it before putting a release (D7). */
export async function putGateHash(aws: Aws, stack: string, hash = gateHash()): Promise<void> {
  await aws("ssm", "put-parameter", "--name", gateParam(stack), "--value", hash, "--type", "String", "--overwrite");
}

/**
 * The client secret of the organization's sign-in: into AWS Secrets Manager (where CloudFormation resolves
 * `{{resolve:secretsmanager:...}}` into ALB listener rules). Goes through a mode-0600 file only, never a command line,
 * and the file is removed immediately.
 */
export async function putOidcSecret(a: Answers, value: string, dir = DIR) {
  const file = join(dir, `oidc-${process.pid}.tmp`);
  writeFileSync(file, value, { mode: 0o600 });
  try {
    const cli = awsCli(whereOf(a));
    const stack = stackOf(a);
    const name = albIdpSecretName(stack);
    try {
      await cli(
        "secretsmanager",
        "create-secret",
        "--name",
        name,
        "--description",
        `Erga ${stack}: OIDC client secret for AWS ALB`,
        "--secret-string",
        `file://${file}`,
        "--tags",
        `Key=erga,Value=${stack}`
      );
    } catch (e) {
      if (!/ResourceExistsException|already exists|scheduled for deletion/i.test((e as Error).message)) throw e;
      const desc = await cli<{ DeletedDate?: unknown }>("secretsmanager", "describe-secret", "--secret-id", name).catch(() => null);
      if (desc?.DeletedDate) await cli("secretsmanager", "restore-secret", "--secret-id", name);
      await cli("secretsmanager", "put-secret-value", "--secret-id", name, "--secret-string", `file://${file}`);
    }
  } finally {
    rmSync(file, { force: true });
  }
}

// ------------------------------------------------------------------ the stacks

/** The plan: the templates of the answers into .erga/aws/ and the verbatim edge audit bundle into .erga/aws/<stack>-audit/. */
export const writePlan = async (dir: string, a: Answers, log?: (l: string) => void, opts?: { refreshImage?: boolean }) => {
  forbidRealErga(dir, "aws plan");
  const shape = await shapeOf(a, fetch, opts);
  const paths = writeTemplates(dir, shape);
  const manifest = writeAuditBundle(dir, shape, whereOf(a).region);
  log?.(`Audit bundle: ${auditDir(dir, shape.stack)} (sha256:${manifest.bundleHash})`);
  return paths;
};

/** Reads the planned templates on disk, current CloudFormation stack states, safe update order, and main parameters. */
async function stackContext(dir: string, a: Answers) {
  const stack = stackOf(a);
  const where = whereOf(a);
  const edgeWhere: Where = { ...where, region: CERT_REGION };
  const mainAws = awsCli(where);
  const edgeAws = awsCli(edgeWhere);
  const alb = isAlb(a);
  const certsFile = templatePath(dir, stack, true);
  const mainFile = templatePath(dir, stack);
  const certsDoc = JSON.parse(readFileSync(certsFile, "utf8")) as {
    Resources?: Record<string, unknown>;
    Outputs?: Record<string, unknown>;
  };
  const mainDoc = JSON.parse(readFileSync(mainFile, "utf8")) as {
    Resources?: Record<string, unknown>;
    Parameters?: Record<string, { Default?: string }>;
  };
  const certParamKeys = new Set<string>(["AppCertificate", "PagesCertificate"]);
  const wantedCertOutputs = Object.keys(certsDoc.Outputs ?? {});
  const neededParams = Object.keys(mainDoc.Parameters ?? {}).filter((k) => certParamKeys.has(k));
  const pinnedImage = mainDoc.Parameters?.MachineImage?.Default;
  const [existingCerts, existingMain] = await Promise.all([stackState(edgeAws, `${stack}-certs`), stackState(mainAws, stack)]);
  const migration = stackMigrationOrder({
    mainExists: !!existingMain.status && existingMain.status != "REVIEW_IN_PROGRESS",
    existingCertOutputs: existingCerts.outputs,
    wantedCertOutputs,
    neededParams,
  });
  const paramsFrom = (outputs: Record<string, string>) => {
    const p: Record<string, string> = {};
    for (const name of neededParams) {
      if (!outputs[name]) throw new Error(`The stack ${stack}-certs has no output ${name}.`);
      p[name] = outputs[name];
    }
    if (pinnedImage && /^ami-[0-9a-f]{8,}$/.test(pinnedImage)) p.MachineImage = pinnedImage;
    return p;
  };
  return {
    stack,
    where,
    edgeWhere,
    mainAws,
    alb,
    certsFile,
    mainFile,
    certsDoc,
    mainDoc,
    existingCerts,
    existingMain,
    migration,
    paramsFrom,
    certsTitle: alb ? "The pages certificate, validated by DNS" : "The certificates, validated by DNS",
    mainTitle: "The stack: network, machine, bucket and addresses",
  };
}

/**
 * Dry-run inspection via real CloudFormation change sets on existing stacks (deleted immediately after inspection so
 * AWS state stays untouched). Reports every planned change including `replaced: True` and returns any destructive ones.
 */
export async function dryRunStacks(dir: string, a: Answers, log: (l: string) => void): Promise<{ destructive: Change[] }> {
  const ctx = await stackContext(dir, a);
  const destructive: Change[] = [];
  const inspect = async (
    w: Where,
    name: string,
    file: string,
    title: string,
    doc: { Resources?: Record<string, unknown> },
    paramsOf: () => Record<string, string>,
    existing: StackState
  ) => {
    if (!existing.status || existing.status == "REVIEW_IN_PROGRESS") {
      log(`${title}: new stack (${Object.keys(doc.Resources ?? {}).length} resources)`);
      return;
    }
    const plan = await planStack(w, name, file, paramsOf(), existing);
    try {
      log(`${title}:`);
      for (const l of changeLines(plan)) log(`  ${l}`);
      destructive.push(...destructiveChanges(plan));
    } finally {
      if (plan.changeSet) await deleteChangeSet(w, name, plan.changeSet);
    }
  };
  const mainExists = !!ctx.existingMain.status && ctx.existingMain.status != "REVIEW_IN_PROGRESS";
  const inspectMain = () =>
    inspect(
      ctx.where,
      ctx.stack,
      ctx.mainFile,
      ctx.mainTitle,
      ctx.mainDoc,
      () => ctx.paramsFrom(ctx.existingCerts.outputs),
      ctx.existingMain
    );
  const inspectCerts = () =>
    inspect(ctx.edgeWhere, `${ctx.stack}-certs`, ctx.certsFile, ctx.certsTitle, ctx.certsDoc, () => ({}), ctx.existingCerts);
  if (ctx.migration.order == "main-first") {
    await inspectMain();
    await inspectCerts();
  } else {
    await inspectCerts();
    if (mainExists && ctx.migration.added.length > 0)
      log(`${ctx.mainTitle}: waits for ${ctx.stack}-certs outputs (${ctx.migration.added.join(", ")})`);
    else await inspectMain();
  }
  return { destructive };
}

/**
 * The stacks, after the user's yes: each change set, shown in the log and applied. Refuses destructive changes
 * (`Remove` or `Replacement: True`) by default unless `vet` allows them, cleaning up unexecuted change sets on refusal.
 */
export async function applyStacks(
  dir: string,
  a: Answers,
  log: (l: string) => void,
  vet: ((plan: Planned) => void) | { allowReplace?: boolean } = {}
) {
  const stack = stackOf(a),
    where = whereOf(a);
  if (isAlb(a) && !(await hasAlbIdpSecret(awsCli(where), stack)))
    throw new Error(
      `The sign-in's client secret isn't in AWS Secrets Manager (${where.region}) as ${albIdpSecretName(stack)}: setup's page puts it there.`
    );
  const ctx = await stackContext(dir, a);
  const check = typeof vet == "function" ? vet : (plan: Planned) => refuseDestructive(plan, vet.allowReplace);

  const apply = async (w: Where, name: string, file: string, title: string, p: Record<string, string> = {}, existing?: StackState) => {
    log(`${title}...`);
    const plan = await planStack(w, name, file, p, existing);
    for (const l of changeLines(plan)) log(`  ${l}`);
    try {
      check(plan);
    } catch (e) {
      if (plan.changeSet) await deleteChangeSet(w, name, plan.changeSet);
      throw e;
    }
    const st = await applyStack(plan, log);
    log(`${title}: done`);
    return st;
  };

  let outputs: Record<string, string>;
  if (ctx.migration.order == "main-first") {
    log(
      `Migrating ${ctx.stack}: updating the main stack before ${ctx.stack}-certs so CloudFront detaches ${ctx.migration.retired.join(", ")} first.`
    );
    outputs = (await apply(ctx.where, ctx.stack, ctx.mainFile, ctx.mainTitle, ctx.paramsFrom(ctx.existingCerts.outputs), ctx.existingMain))
      .outputs;
    await apply(ctx.edgeWhere, `${ctx.stack}-certs`, ctx.certsFile, ctx.certsTitle, {}, ctx.existingCerts);
  } else {
    const edge = await apply(ctx.edgeWhere, `${ctx.stack}-certs`, ctx.certsFile, ctx.certsTitle, {}, ctx.existingCerts);
    outputs = (await apply(ctx.where, ctx.stack, ctx.mainFile, ctx.mainTitle, ctx.paramsFrom(edge.outputs), ctx.existingMain)).outputs;
  }
  await Promise.all([
    a.privateMcp && outputs.PrivateEndpointServiceId
      ? verifyPrivateDns(ctx.mainAws, a.privateMcp, outputs.PrivateEndpointServiceId, log)
      : Promise.resolve(),
    // Record which GatePages edge build is installed so the cloud deployer refuses out-of-sync releases (D7).
    putGateHash(ctx.mainAws, ctx.stack),
  ]);
  const manifest = readAuditManifest(dir, ctx.stack);
  if (manifest) log(`Audit bundle: ${auditDir(dir, ctx.stack)} (sha256:${manifest.bundleHash})`);
  return outputs;
}

/** Writes templates + audit bundle and runs a read-only CloudFormation change-set dry run. */
export async function planAndDryRunStacks(
  dir: string,
  a: Answers,
  log: (l: string) => void,
  opts?: { refreshImage?: boolean }
): Promise<{ destructive: Change[] }> {
  await writePlan(dir, a, log, opts);
  return dryRunStacks(dir, a, log);
}

/** Writes templates + audit bundle and applies the CloudFormation stacks with destructive-change protection. */
export async function planAndApplyStacks(
  dir: string,
  a: Answers,
  log: (l: string) => void,
  opts?: { refreshImage?: boolean; allowReplace?: boolean }
) {
  await writePlan(dir, a, undefined, opts);
  return applyStacks(dir, a, log, { allowReplace: opts?.allowReplace });
}

/**
 * Publishes the Route 53 TXT ownership record for a PrivateLink VPC Endpoint Service's PrivateDnsName and starts
 * verification if not already verified. Safe to run repeatedly.
 */
export async function verifyPrivateDns(aws: Aws, host: string, serviceId: string, log: (l: string) => void): Promise<void> {
  const cfg = (
    await aws<{
      ServiceConfigurations?: { PrivateDnsNameConfiguration?: { State?: string; Name?: string; Value?: string; Type?: string } }[];
    }>("ec2", "describe-vpc-endpoint-service-configurations", "--service-ids", serviceId)
  ).ServiceConfigurations?.[0]?.PrivateDnsNameConfiguration;
  if (!cfg || cfg.State == "verified" || !cfg.Name || !cfg.Value) return;
  const zone = await zoneOf(aws, host);
  if (!zone) throw new Error(`${host} has no Route 53 hosted zone in this account.`);
  const recordName = cfg.Name.includes(".") ? cfg.Name : `${cfg.Name}.${host}`;
  const batch = {
    Changes: [
      {
        Action: "UPSERT",
        ResourceRecordSet: { Name: recordName, Type: cfg.Type || "TXT", TTL: 60, ResourceRecords: [{ Value: JSON.stringify(cfg.Value) }] },
      },
    ],
  };
  await aws("route53", "change-resource-record-sets", "--hosted-zone-id", zone.id, "--change-batch", JSON.stringify(batch));
  await aws("ec2", "start-vpc-endpoint-service-private-dns-verification", "--service-id", serviceId).catch(() => {});
  log(`Published PrivateLink DNS verification TXT record ${recordName} and started verification for ${serviceId}.`);
}

// ------------------------------------------------------------------ the first deploy

/**
 * Merges explicitly given deploy settings (`--agents`, `--oauth-redirect`, `--trusted-redirect`, `--embedded-agent`,
 * and refreshed `privateAgent` stack outputs) and, behind the load balancer, its session's hours into an existing AWS
 * entry without touching `repo`, `branch`, `live`, or unrelated vars. Reports which fields changed so setup updates `.erga/config.json` and redeploys only when needed.
 */
export function syncAwsEntry(
  existing: AwsEntry,
  a: Answers,
  outputs?: Record<string, string>,
  oidc?: Endpoints | null
): { entry: AwsEntry; changed: string[] } {
  const vars: Record<string, string> = { ...existing.vars };
  const changed: string[] = [];
  const setVar = (key: string, value: string) => {
    if (vars[key] != value) {
      vars[key] = value;
      changed.push(key);
    }
  };
  if (a.given.includes("agents") && a.agents) setVar("EXTERNAL_AGENTS", a.agents);
  if (isAlb(a)) {
    const prev = (() => {
      try {
        return JSON.parse(vars.SSO || "null") as { alb?: Record<string, unknown> } | null;
      } catch {
        return null;
      }
    })();
    if (!prev?.alb) {
      const next = ssoSetting(a, oidc, outputs?.AlbArn);
      if (next) setVar("SSO", next);
      else if (!vars.SSO) changed.push("SSO");
      if (!a.given.includes("agents") && !vars.EXTERNAL_AGENTS) setVar("EXTERNAL_AGENTS", "off");
    } else {
      // The session's hours on every run: this run gave the stack the same hours (plan.ts, albHours). Keys as ssoSetting orders them.
      const { email: had, hours: _, ...rest } = prev.alb;
      const email = (a.given.includes("emailClaim") && emailClaimOf(a)) || had;
      setVar("SSO", JSON.stringify({ alb: { ...rest, ...(email ? { email } : {}), hours: albHours(a) } }));
    }
  }
  if (a.oauthRedirects.length) setVar("OAUTH_REDIRECTS", JSON.stringify(a.oauthRedirects));
  if (a.trustedRedirects.length) setVar("OAUTH_TRUSTED_REDIRECTS", JSON.stringify(a.trustedRedirects));
  const embedded = embeddedAgentConfig(a);
  if (Object.keys(embedded).length) {
    const prev = (() => {
      try {
        return JSON.parse(vars.SERVER_CONFIG || "{}") as Record<string, unknown>;
      } catch {
        return {};
      }
    })();
    setVar("SERVER_CONFIG", JSON.stringify({ ...prev, ...embedded }));
  }
  let aws = existing.aws;
  if (outputs?.Machine && outputs.Machine != aws.machine) {
    aws = { ...aws, machine: outputs.Machine };
    changed.push("machine");
  }
  if (outputs?.Bucket && outputs.Bucket != aws.bucket) {
    aws = { ...aws, bucket: outputs.Bucket };
    changed.push("bucket");
  }
  if (outputs?.AppHost && outputs.AppHost != aws.app) {
    aws = { ...aws, app: outputs.AppHost };
    changed.push("app");
  }
  if (outputs?.PrivateHost && outputs?.PrivateAgentKey) {
    const nextPriv = {
      host: outputs.PrivateHost,
      key: outputs.PrivateAgentKey,
      ...(outputs.PrivateEndpointService ? { service: outputs.PrivateEndpointService } : {}),
    };
    if (JSON.stringify(aws.privateAgent) != JSON.stringify(nextPriv)) {
      aws = { ...aws, privateAgent: nextPriv };
      changed.push("privateAgent");
    }
  }
  return { entry: { ...existing, aws, vars }, changed };
}

/** Applies synced AWS entry changes, keeps EC2 private-agent nginx in sync, and deploys with `--write-spec` when needed. */
export async function updateAwsEntry(
  dir: string,
  cur: AwsEntry,
  a: Answers,
  outputs: Record<string, string>,
  o: {
    oidc?: Endpoints | null;
    noTests?: boolean;
    print: (line: string) => void;
    syncNginx?: (entry: AwsEntry, print: (line: string) => void) => Promise<"updated" | "unchanged">;
    reprovision?: (entry: AwsEntry, print: (line: string) => void) => Promise<void>;
    deploy?: (o: DeployOptions) => Promise<string>;
  }
): Promise<{ entry: AwsEntry; changed: string[] }> {
  const res = syncAwsEntry(cur, a, outputs, o.oidc);
  const syncNginx = o.syncNginx ?? syncPrivateAgentNginx;
  if (!res.changed.length) {
    if (res.entry.aws.privateAgent) await syncNginx(res.entry, o.print);
    return res;
  }
  writeConfig(dir, withEntry(readConfig(dir), res.entry));
  if (res.changed.includes("machine") || res.changed.includes("privateAgent"))
    await (o.reprovision ?? reprovisionMachine)(res.entry, o.print);
  else if (res.entry.aws.privateAgent) await syncNginx(res.entry, o.print);
  await (o.deploy ?? deployInstance)({
    dir,
    host: a.host,
    command: `bun erga setup ${a.host}`,
    noTests: o.noTests,
    print: o.print,
    writeSpec: true,
  });
  return res;
}

/** The instance's entry, from the answers and the stack's outputs. */
export function awsEntry(
  a: Answers,
  account: string,
  outputs: Record<string, string>,
  github: string | undefined,
  oidc?: Endpoints | null
): AwsEntry {
  return {
    host: a.host,
    repo: a.repo,
    branch: a.branch,
    ...(whereOf(a).profile ? { profile: a.profile } : {}),
    aws: {
      account,
      region: a.region,
      stack: stackOf(a),
      bucket: outputs.Bucket,
      machine: outputs.Machine,
      app: outputs.AppHost,
      // Optional PrivateLink agent listener: its host, secret ARN (PRIVATE_AGENT_KEY), and endpoint service name.
      ...(outputs.PrivateHost && outputs.PrivateAgentKey
        ? {
            privateAgent: {
              host: outputs.PrivateHost,
              key: outputs.PrivateAgentKey,
              ...(outputs.PrivateEndpointService ? { service: outputs.PrivateEndpointService } : {}),
            },
          }
        : {}),
      pages: { kind: "domain", domain: pagesOf(a) },
    },
    vars: varsOf(a, github, oidc, outputs.AlbArn),
  };
}

/** Each secret the server doesn't hold, into Parameter Store under the stack's path, encrypted with the stack's key. */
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

export interface FirstAws {
  dir: string;
  answers: Answers;
  /** The AWS account's id, and the main stack's outputs. */
  account: string;
  outputs: Record<string, string>;
  github?: string;
  oidc?: Endpoints | null;
  /** The secrets the server doesn't hold yet (deploy/own/first.ts, secretsFor). */
  secrets: Record<string, string>;
  print: (line: string) => void;
  noTests?: boolean;
  suite?: DeployOptions["suite"];
}

/**
 * Rewrites `/etc/nginx/erga-private-agent.conf` on an existing EC2 machine via SSM and reloads nginx when it differs
 * from `privateAgentNginxConf(host)`. Returns `"updated"` or `"unchanged"`.
 */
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

/** Runs the idempotent machine provision script (celld, Chrome, and optional PrivateLink `:8082` nginx proxy). */
export async function reprovisionMachine(entry: AwsEntry, print: (line: string) => void) {
  const aws = awsCli({ profile: entry.profile, region: entry.aws.region });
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

/**
 * A new stack's machine, ready for its first release: the secrets into Parameter Store, the programs into the bucket,
 * then celld and Chrome onto the machine, with their services. Each part only when it isn't done.
 */
export async function prepareMachine(entry: AwsEntry, secrets: Record<string, string>, print: (line: string) => void) {
  const aws = awsCli({ profile: entry.profile, region: entry.aws.region });
  print("The machine's secrets and programs...");
  await Promise.all([putSecrets(aws, entry.aws.stack, secrets, print), putPrograms(aws, entry.aws.bucket, print)]);
  await reprovisionMachine(entry, print);
  print("The machine's secrets and programs: done");
}

/** The first deploy of the instance on AWS, onto the stack's machine. The result: the commit it deployed. */
export async function firstDeployAws(o: FirstAws): Promise<string> {
  const a = o.answers;
  if (!o.outputs.Machine) throw new Error("The stack has no machine yet.");
  const had = entryOf(readConfig(o.dir), a.host);
  if (had && !("aws" in had)) throw new Error(`${a.host} is registered already, on Cloudflare. Setup makes a new instance.`);
  const config: Config = withEntry(readConfig(o.dir), awsEntry(a, o.account, o.outputs, o.github, o.oidc));
  writeConfig(o.dir, config);
  await prepareMachine(entryOf(config, a.host) as AwsEntry, o.secrets, o.print);
  return deployInstance({
    dir: o.dir,
    host: a.host,
    command: `bun erga setup ${a.host}`,
    noTests: o.noTests,
    suite: o.suite,
    print: o.print,
    // (The entry is setup's, from the answers: it becomes the instance's spec. deploy/own/first.ts does the same.)
    writeSpec: true,
  });
}
