// `bun erga setup <host>` for an instance on AWS (deploy/own/ keeps the flow; this file does the AWS side). In order:
//
//   1. What setup observes: the AWS CLI's profiles and login, the account's Route 53 zones, the stack, and the server.
//   2. The plan: the templates into .erga/aws/, from the answers (the review shows their resources).
//   3. The build: AWS's change sets, applied (us-east-1 certificates/functions first on create, or main first when
//      retiring outputs from us-east-1); the entry from the stack's outputs; the secrets into Parameter Store
//      (encrypted with the stack's key); the programs into the bucket and onto the machine (`prepareMachine`); then
//      `bun erga deploy`'s code, with the first rows. With the organization's sign-in, the gate is in front
//      (deploy/hosts/aws/gate.ts): the sign-in's endpoints come from its issuer, its client's secret is in Parameter
//      Store in the instance's region (the page that setup opens puts it there: deploy/own/browser.ts), and the gate's
//      edge key goes into its store after the us-east-1 stack.

import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type AwsEntry, type Config, entryOf, readConfig, withEntry, writeConfig } from "../../cli/config";
import { type DeployOptions, deployInstance } from "../../cli/deploy";
import type { Fetch } from "../../deployer/http";
import type { Seen } from "../../own/flow";
import {
  ALB_SIGN_IN_DAYS_MAX,
  agentsOf,
  type Answers,
  emailClaimOf,
  embeddedAgentConfig,
  type Endpoints,
  firstRows,
  isAlb,
  pagesOf,
  sso,
  stackOf,
  varsOf,
} from "../../own/plan";
import { DIR } from "../../own/store";
import { type Aws, awsCli, awsNow, whoAmI, type Where } from "./cli";
import { factsOnAws, healthOnAws, liveOnAws } from "./deploy";
import { hasDeployer } from "./deployer";
import { buildPagesFunction } from "../../../gate/build.ts";
import { auditDir, readAuditManifest, writeAuditBundle } from "./audit";
import { gateCode, putEdgeKey, putGateHash } from "./gate";
import { provisionScript, putPrograms, onMachine, sqlScript, untilReachable } from "./machine";
import {
  applyStack,
  CERT_REGION,
  changeLines,
  cloudFrontPrefixList,
  type Planned,
  planStack,
  stackMigrationOrder,
  stackState,
  templatePath,
  writeTemplates,
  zoneOf,
} from "./stack";
import { albIdpSecretName, type AwsShape, GATE_FUNCTIONS, idpSecretParam, type Oidc, paramPath } from "./template";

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
 * The shape of the instance's stack, from the answers and what the account has (its zones, CloudFront's prefix list),
 * and with the organization's sign-in what its issuer publishes.
 */
export async function shapeOf(a: Answers, net: Fetch = fetch): Promise<AwsShape> {
  const aws = awsCli(whereOf(a));
  const [vpcId, subnetId] = a.egress.includes("/") ? a.egress.split("/") : [];
  const app = await zoneOf(aws, a.host),
    pages = await zoneOf(aws, pagesOf(a));
  if (!app || !pages) throw new Error(`${!app ? a.host : pagesOf(a)} has no Route 53 hosted zone in this account.`);
  const stack = stackOf(a);
  const domains = { app: a.host, appZone: app.id, pages: pagesOf(a), pagesZone: pages.id };
  const alb = isAlb(a);
  let privateAgent: AwsShape["privateAgent"];
  if (a.privateMcp) {
    const privZone = await zoneOf(aws, a.privateMcp);
    if (!privZone) throw new Error(`${a.privateMcp} has no Route 53 hosted zone in this account.`);
    privateAgent = { host: a.privateMcp, zone: privZone.id, principals: a.privatePrincipals };
  }
  const egress: AwsShape["egress"] = vpcId ? { kind: "vpc", vpcId, subnetId } : { kind: a.egress as "nat-instance" | "nat-gateway" };
  if (alb) {
    const oidc = await discoverAlbOidc(a.issuer, net);
    return {
      stack,
      egress,
      domains,
      edge: {
        kind: "alb",
        oidc: {
          ...oidc,
          clientId: a.client,
          ...(a.logoutParam ? { logoutParam: a.logoutParam } : {}),
          secretId: albIdpSecretName(stack),
        },
        signInDays: Number(a.signInDays) || ALB_SIGN_IN_DAYS_MAX,
        pagesFunction: await buildPagesFunction({ shell: domains.app, https: true }),
      },
      ...(privateAgent ? { privateAgent } : {}),
    };
  }
  const prefixList = await cloudFrontPrefixList(aws);
  return {
    stack,
    egress,
    domains,
    // With the organization's sign-in: the gate in front, built for this instance's hosts and its issuer.
    edge: sso(a)
      ? {
          kind: "gate",
          prefixList,
          code: await gateCode(
            stack,
            domains,
            {
              ...(await discoverOidc(a.issuer, net)),
              clientId: a.client,
              ...(a.logoutParam ? { logoutParam: a.logoutParam } : {}),
            },
            whereOf(a).region,
            Number(a.signInDays) || undefined,
            agentsOf(a),
            {
              redirects: a.oauthRedirects,
              trustedRedirects: a.trustedRedirects,
              privateHost: a.privateMcp || undefined,
            }
          ),
        }
      : { kind: "cloudfront", prefixList, pagesFunction: await buildPagesFunction({ shell: domains.app, https: true }) },
    ...(privateAgent ? { privateAgent } : {}),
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
  seen.zones = (
    await aws<{ HostedZones: { Name: string; Config: { PrivateZone: boolean } }[] }>("route53", "list-hosted-zones").catch(() => ({
      HostedZones: [],
    }))
  ).HostedZones.filter((z) => !z.Config.PrivateZone).map((z) => z.Name.replace(/\.$/, ""));
  if (!a.region) return seen;
  const name = stackOf(a);
  const st = await stackState(aws, name);
  const files = templatesOf(dir, a);
  seen.stack = {
    status: st.status,
    outputs: st.outputs,
    resources: files.flatMap(resourcesOf),
  };
  const params = await aws<{ Parameters: { Name: string }[] }>("ssm", "get-parameters-by-path", "--path", paramPath(name)).catch(
    () => null
  );
  if (isAlb(a) && a.issuer)
    seen.oidc = await discoverAlbOidc(a.issuer).then(
      ({ authorize, token, userinfo, end }) => ({ authorize, token, userinfo, ...(end ? { end } : {}) }),
      (e: Error) => ({ why: e.message })
    );
  seen.held = (params?.Parameters ?? []).map((p) => p.Name.split("/").at(-1)!);
  seen.app = sso(a) && (await idpSecretThere(a));
  if (!st.outputs.Machine) return seen;
  seen.deployer = await hasDeployer(aws, name).catch(() => false);
  // The server as AWS shows it: the release on record, the machine's own health check, and the release's settings.
  const machine = { machine: st.outputs.Machine, bucket: st.outputs.Bucket, region: where.region };
  const version = await liveOnAws(aws, name).catch(() => null);
  if (!version) return { ...seen, live: { version: null, healthy: false, signIn: null } };
  const [h, facts] = await Promise.all([
    healthOnAws(aws, machine.machine, st.outputs.GateKey ? { key: st.outputs.GateKey, region: where.region } : undefined).catch(() => null),
    factsOnAws(aws, name, machine).catch(() => null),
  ]);
  const vars = (facts?.facts as { vars?: Record<string, string> } | null)?.vars;
  const { signInOf } = await import("../../own/facts");
  const oidc = seen.oidc && "authorize" in seen.oidc ? seen.oidc : null;
  seen.live = {
    version,
    healthy: !!h?.ok && h.version == version,
    signIn: vars ? signInOf(a, seen.github || undefined, vars, oidc, st.outputs.AlbArn) : null,
  };
  if (seen.live.healthy) seen.admin = !!(await adminOnAws(aws, machine).catch(() => null));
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

/** The AWS CLI for us-east-1 (ACM certificates, CloudFront Functions and KeyValueStore). */
const edgeCli = (a: Answers) => awsCli({ ...whereOf(a), region: CERT_REGION });

/** Whether Parameter Store in `cli`'s region has the sign-in's client secret (its description only: never its value). */
const hasIdpSecretIn = (cli: Aws, stack: string) =>
  cli<{ Parameters: unknown[] }>("ssm", "describe-parameters", "--parameter-filters", `Key=Name,Values=${idpSecretParam(stack)}`).then(
    (r) => r.Parameters.length > 0,
    () => false
  );

/** Whether AWS Secrets Manager in `cli`'s region has an active (non-deleted) OIDC client secret for an ALB front door. */
const hasAlbIdpSecret = (cli: Aws, stack: string) =>
  cli<{ DeletedDate?: unknown }>("secretsmanager", "describe-secret", "--secret-id", albIdpSecretName(stack)).then(
    (r) => !r.DeletedDate,
    () => false
  );

/** Whether the sign-in's client secret is present (Secrets Manager for ALB; Parameter Store for CloudFront gate). */
const idpSecretThere = async (a: Answers) => {
  const stack = stackOf(a);
  if (isAlb(a)) return hasAlbIdpSecret(awsCli(whereOf(a)), stack);
  if (await hasIdpSecretIn(awsCli(whereOf(a)), stack)) return true;
  return whereOf(a).region != CERT_REGION && hasIdpSecretIn(edgeCli(a), stack);
};

/**
 * The client secret of the organization's sign-in: into AWS Secrets Manager (for `--front alb`, where CloudFormation
 * resolves `{{resolve:secretsmanager:...}}` into ALB listener rules) or Parameter Store (for CloudFront's regional
 * callback Lambda). Goes through a mode-0600 file only, never a command line, and the file is removed immediately.
 */
export async function putOidcSecret(a: Answers, value: string, dir = DIR) {
  const file = join(dir, `oidc-${process.pid}.tmp`);
  writeFileSync(file, value, { mode: 0o600 });
  try {
    const cli = awsCli(whereOf(a));
    const stack = stackOf(a);
    if (isAlb(a)) {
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
      return;
    }
    await cli(
      "ssm",
      "put-parameter",
      "--name",
      idpSecretParam(stack),
      "--type",
      "SecureString",
      "--overwrite",
      "--value",
      `file://${file}`
    );
  } finally {
    rmSync(file, { force: true });
  }
}

// ------------------------------------------------------------------ the stacks

/** The plan: the templates of the answers into .erga/aws/ and the verbatim edge audit bundle into .erga/aws/<stack>-audit/. */
export const writePlan = async (dir: string, a: Answers, log?: (l: string) => void) => {
  const shape = await shapeOf(a);
  const paths = writeTemplates(dir, shape);
  const manifest = writeAuditBundle(dir, shape, whereOf(a).region);
  log?.(`Audit bundle: ${auditDir(dir, shape.stack)} (sha256:${manifest.bundleHash})`);
  return paths;
};

/**
 * The stacks, after the user's yes: each change set, shown in the log and applied. On create or additive updates the
 * us-east-1 stack comes first (the main one takes its certificates' ARNs, and with the gate in front its functions'
 * ARNs). When migrating an existing stack and retiring us-east-1 outputs (such as EdgeVersion or GateAgents), the main
 * stack updates first so CloudFront releases those references before us-east-1 deletes them, and rollback of the main
 * stack leaves us-east-1 untouched. With the gate, its edge key goes into its store before the main stack runs. The
 * result: the main stack's outputs. `vet` sees each change set before AWS applies it, and throws to stop there.
 */
export async function applyStacks(dir: string, a: Answers, log: (l: string) => void, vet: (plan: Planned) => void = () => {}) {
  const stack = stackOf(a);
  const where = whereOf(a);
  const edgeWhere: Where = { ...where, region: CERT_REGION };
  const mainAws = awsCli(where);
  const edgeAws = awsCli(edgeWhere);
  const alb = isAlb(a);
  const cfGate = sso(a) && !alb;
  if (alb) {
    if (!(await hasAlbIdpSecret(mainAws, stack)))
      throw new Error(
        `The sign-in's client secret isn't in AWS Secrets Manager (${where.region}) as ${albIdpSecretName(stack)}: setup's page puts it there.`
      );
  } else if (cfGate) {
    const inRegion = await hasIdpSecretIn(mainAws, stack);
    if (!inRegion) {
      // Migrating an existing stack from Lambda@Edge (us-east-1 secret) to regional Lambda: copy the secret into the
      // instance's region first and keep the us-east-1 copy until the old Lambda@Edge is gone, so rollback stays live.
      if (where.region != CERT_REGION && (await hasIdpSecretIn(edgeAws, stack))) {
        const got = await edgeAws<{ Parameter: { Value: string } }>(
          "ssm",
          "get-parameter",
          "--name",
          idpSecretParam(stack),
          "--with-decryption"
        );
        await putOidcSecret(a, got.Parameter.Value, dir);
        log(`Copied the sign-in's client secret from ${CERT_REGION} to ${where.region}.`);
      } else {
        throw new Error(
          `The sign-in's client secret isn't in Parameter Store (${where.region}) as ${idpSecretParam(stack)}: setup's page puts it there.`
        );
      }
    }
  }
  const certsFile = templatePath(dir, stack, true);
  const mainFile = templatePath(dir, stack);
  const certsDoc = JSON.parse(readFileSync(certsFile, "utf8")) as { Outputs?: Record<string, unknown> };
  const mainDoc = JSON.parse(readFileSync(mainFile, "utf8")) as { Parameters?: Record<string, unknown> };
  const certParamKeys = new Set<string>(["AppCertificate", "PagesCertificate", ...Object.values(GATE_FUNCTIONS)]);
  const wantedCertOutputs = Object.keys(certsDoc.Outputs ?? {});
  const neededParams = Object.keys(mainDoc.Parameters ?? {}).filter((k) => certParamKeys.has(k));

  const [existingCerts, existingMain] = await Promise.all([stackState(edgeAws, `${stack}-certs`), stackState(mainAws, stack)]);
  const migration = stackMigrationOrder({
    mainExists: !!existingMain.status && existingMain.status != "REVIEW_IN_PROGRESS",
    existingCertOutputs: existingCerts.outputs,
    wantedCertOutputs,
    neededParams,
  });

  const apply = async (w: Where, name: string, file: string, title: string, p: Record<string, string> = {}) => {
    log(`${title}...`);
    const plan = await planStack(w, name, file, p);
    for (const l of changeLines(plan)) log(`  ${l}`);
    vet(plan);
    const st = await applyStack(plan, log);
    log(`${title}: done`);
    return st;
  };
  const paramsFrom = (outputs: Record<string, string>) => {
    const p: Record<string, string> = {};
    for (const name of neededParams) {
      if (!outputs[name]) throw new Error(`The stack ${stack}-certs has no output ${name}.`);
      p[name] = outputs[name];
    }
    return p;
  };
  const certsTitle = alb
    ? "The pages certificate, validated by DNS"
    : cfGate
      ? "The certificates, validated by DNS, and the gate's code"
      : "The certificates, validated by DNS";
  const mainTitle = "The stack: network, machine, bucket and addresses";
  const ensureEdgeKey = async (store: string | undefined) => {
    if (!cfGate) return;
    if (!store) throw new Error(`The stack ${stack}-certs has no output Store.`);
    const created = await putEdgeKey(edgeAws, store);
    log(created ? "The gate's edge key is in its store: a new one." : "The gate's edge key is in its store already.");
  };

  let outputs: Record<string, string>;
  if (migration.order == "main-first") {
    log(`Migrating ${stack}: updating the main stack before ${stack}-certs so CloudFront detaches ${migration.retired.join(", ")} first.`);
    await ensureEdgeKey(existingCerts.outputs.Store);
    outputs = (await apply(where, stack, mainFile, mainTitle, paramsFrom(existingCerts.outputs))).outputs;
    try {
      await apply(edgeWhere, `${stack}-certs`, certsFile, certsTitle);
    } catch (e) {
      if (migration.retired.includes("EdgeVersion") && /replicated function/i.test((e as Error).message))
        throw new Error(
          `${stack} is now on the regional Lambda, but CloudFront is still draining old Lambda@Edge replicas in ${CERT_REGION}. Wait ~20 minutes and run setup again to finish cleaning up ${stack}-certs. (${(e as Error).message})`
        );
      throw e;
    }
    if (cfGate && migration.retired.includes("EdgeVersion") && where.region != CERT_REGION)
      await edgeAws("ssm", "delete-parameter", "--name", idpSecretParam(stack)).catch(() => {});
  } else {
    const edge = await apply(edgeWhere, `${stack}-certs`, certsFile, certsTitle);
    await ensureEdgeKey(edge.outputs.Store);
    outputs = (await apply(where, stack, mainFile, mainTitle, paramsFrom(edge.outputs))).outputs;
  }
  if (a.privateMcp && outputs.PrivateEndpointServiceId)
    await verifyPrivateDns(mainAws, a.privateMcp, outputs.PrivateEndpointServiceId, log);
  // Which gate the stacks have now: the deployer in the cloud deploys only a release with this gate (deploy/hosts/aws/gate.ts).
  if (cfGate) await putGateHash(mainAws, stack);
  const manifest = readAuditManifest(dir, stack);
  if (manifest) log(`Audit bundle: ${auditDir(dir, stack)} (sha256:${manifest.bundleHash})`);
  return outputs;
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
 * and refreshed `privateAgent` stack outputs) into an existing AWS entry without touching `repo`, `branch`, `live`,
 * or unrelated vars. Reports which fields changed so setup updates `.erga/config.json` and redeploys only when needed.
 */
export function syncAwsEntry(existing: AwsEntry, a: Answers, outputs?: Record<string, string>): { entry: AwsEntry; changed: string[] } {
  const vars: Record<string, string> = { ...existing.vars };
  const changed: string[] = [];
  const setVar = (key: string, value: string) => {
    if (vars[key] != value) {
      vars[key] = value;
      changed.push(key);
    }
  };
  if (a.given.includes("agents") && a.agents) setVar("EXTERNAL_AGENTS", a.agents);
  if (isAlb(a) && a.given.includes("emailClaim")) {
    const email = emailClaimOf(a);
    const prev = (() => {
      try {
        return JSON.parse(vars.SSO || "null") as { alb?: Record<string, unknown> } | null;
      } catch {
        return null;
      }
    })();
    if (prev?.alb && email) setVar("SSO", JSON.stringify({ alb: { ...prev.alb, email } }));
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
  if (outputs?.PrivateHost && outputs?.PrivateAgentKey) {
    const nextPriv = {
      host: outputs.PrivateHost,
      key: outputs.PrivateAgentKey,
      ...(outputs.PrivateEndpointService ? { service: outputs.PrivateEndpointService } : {}),
    };
    if (JSON.stringify(existing.aws.privateAgent) != JSON.stringify(nextPriv)) {
      aws = { ...existing.aws, privateAgent: nextPriv };
      changed.push("privateAgent");
    }
  }
  return { entry: { ...existing, aws, vars }, changed };
}

/** Applies synced AWS entry changes, reprovisions EC2 when PrivateLink changes, and deploys with `--write-spec`. */
export async function updateAwsEntry(
  dir: string,
  cur: AwsEntry,
  a: Answers,
  outputs: Record<string, string>,
  o: { noTests?: boolean; print: (line: string) => void }
): Promise<{ entry: AwsEntry; changed: string[] }> {
  const res = syncAwsEntry(cur, a, outputs);
  if (!res.changed.length) return res;
  writeConfig(dir, withEntry(readConfig(dir), res.entry));
  if (res.changed.includes("privateAgent")) await reprovisionMachine(res.entry, o.print);
  await deployInstance({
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
      // With the gate in front: where the machine reads the key that the gate sends it (the stack's secret).
      ...(outputs.GateKey ? { gate: outputs.GateKey } : {}),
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
  for (const [name, value] of Object.entries(secrets)) {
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
  }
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

/** SQL quoting of a value checked already (an organization, a domain): ' doubled. */
const q = (v: string) => `'${v.replace(/'/g, "''")}'`;

/**
 * The first rows (deploy/own/plan.ts, firstRows) as one SQL text for the machine to run after the release answers. The
 * machine can't ask first whether the database has an admin, so each statement says so itself.
 */
export const firstSql = (a: Answers): string =>
  firstRows(a)
    .map(({ table, row, onConflict }) => {
      const values = Object.values(row)
        .map((v) => (typeof v == "number" ? String(v) : q(v)))
        .join(", ");
      return `INSERT INTO ${table} (${Object.keys(row).join(", ")}) SELECT ${values} WHERE NOT EXISTS (SELECT 1 FROM users WHERE role = 'admin') ON CONFLICT ${onConflict}`;
    })
    .join("; ");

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
  await putSecrets(aws, entry.aws.stack, secrets, print);
  await putPrograms(aws, entry.aws.bucket, print);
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
    first: firstSql(a),
  });
}
