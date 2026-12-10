// `bun erga audit <host>` on AWS: its reads, and the audit bundle it compares with (posture.ts decides).
//   - The audit bundle (.erga/aws/<stack>-audit/, written by `bun erga register ... --terraform`): verbatim deployed
//     edge JS (`GatePages`, `GatePagesSw`), optional private nginx conf, canonical EC2 `Firewall` ingress rules, and
//     canonical ALB listener rules, plus a `sha256sum -c`-compatible SHA256SUMS and manifest.json with one `bundleHash`;
//     `compareAuditBundle` checks the bundle's integrity and live AWS state byte for byte.
//   - `auditInstance`: the whole audit. Reads (only reads) the live edge units, the deploy record, the machine's running
//     release and plain settings (Systems Manager, machineReleaseScript), Parameter Store names, the load balancer, the
//     machine's public address, the private host's public DNS, GitHub's build of the running commit, and a stranger's
//     requests at the front door (deploy/live/front.ts); posture.ts judges each fact.
//   - `writeEvidence`: the facts and both sides of each comparison into a folder with SHA256SUMS, for a reviewer.

import { createHash } from "node:crypto";
import { Resolver } from "node:dns/promises";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import * as Schema from "effect/Schema";
import { ALB_COOKIE_PREFIX, ALB_SIGN_IN_DAYS_MAX, SIGNED_OUT_AT, SIGNED_OUT_HTML } from "../../../gate/alb.ts";
import { type Fact, factsText, fileList, githubBuild, shown, UNREAD, writeEvidenceFiles } from "../../audit";
import type { AwsEntry } from "../../cli/config";
import type { Release } from "../../deployer/release-format";
import { type FrontAnswer, type FrontProbe, frontProbes } from "../../live/front";
import type { Aws } from "./cli";
import { gateParam, liveParam } from "./deployer/aws";
import {
  ALB_FIXED_BODY_MAX,
  awsDir,
  CELLD_PORT,
  KEPT_RELEASE,
  runOnMachine,
  PRIVATE_AGENT_CONF,
  PRIVATE_AGENT_PORT,
  paramFolder,
  privateAgentNginxConf,
  readPrivateAgentNginxScript,
} from "./machine";
import { judge, type MachineRelease, type Observed, onAlb, releaseFiles } from "./posture";

const isMinified = (code: string) => code.trim().split("\n").length <= 10;

const ALB_SSL_POLICY = "ELBSecurityPolicy-TLS13-1-2-Res-2021-06";

/** OIDC configuration expected on the ALB's `authenticate-oidc` listener rules. */
export interface AwsAuditOidc {
  issuer: string;
  authorize: string;
  token: string;
  userinfo: string;
  clientId: string;
  /** Space-delimited OIDC scopes requested by ALB (default: "openid email profile"). */
  scope?: string;
}

/** Terraform-derived deployment shape used to emit the local `.erga/aws/<stack>-audit/` bundle. */
export interface AwsAuditShape {
  stack: string;
  app: string;
  oidc: AwsAuditOidc;
  sessionHours: number;
  pagesFunction: string;
  pagesSwFunction: string;
  privateAgentHost?: string;
}

const AuditUnitKind = Schema.Literals(["cloudfront-function", "ec2-file", "ec2-firewall", "alb-listeners"]);
type AuditUnitKind = typeof AuditUnitKind.Type;

const AuditUnitSchema = Schema.Struct({
  file: Schema.String,
  kind: AuditUnitKind,
  logicalId: Schema.String,
  name: Schema.optionalKey(Schema.String),
  stack: Schema.String,
  region: Schema.String,
  sha256: Schema.String,
  bytes: Schema.Number,
  minified: Schema.Boolean,
});
export type AuditUnit = typeof AuditUnitSchema.Type;

const AuditManifestSchema = Schema.Struct({
  version: Schema.Literal(1),
  stack: Schema.String,
  host: Schema.String,
  region: Schema.String,
  front: Schema.Literal("alb"),
  bundleHash: Schema.String,
  units: Schema.Array(AuditUnitSchema),
  files: Schema.Record(Schema.String, Schema.String),
});
export type AuditManifest = typeof AuditManifestSchema.Type;

export interface AuditDiff {
  logicalId: string;
  file: string;
  kind: "missing" | "drift";
  expected: string;
  actual: string | null;
  expectedBytes: number;
  actualBytes?: number;
}

export interface AuditCheckResult {
  ok: boolean;
  bundleDir: string;
  bundleHash: string;
  checked: number;
  localErrors: string[];
  diffs: AuditDiff[];
}

export const auditDir = (dir: string, stack: string) => join(awsDir(dir), `${stack}-audit`);
export const manifestPath = (dir: string, stack: string) => join(auditDir(dir, stack), "manifest.json");
export const sha256Hex = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

/** Deterministic `sha256sum -c` lines sorted by filename. */
export const formatChecksums = (files: Record<string, string>) =>
  `${Object.keys(files)
    .sort()
    .map((name) => `${files[name]}  ${name}`)
    .join("\n")}\n`;

// ------------------------------------------------------------------ canonical Firewall & ALB specs (live audit)

interface FirewallAtom {
  protocol: string;
  from: number | null;
  to: number | null;
  source: string;
}

const sortFirewallAtoms = (atoms: FirewallAtom[]): string => {
  atoms.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  return `${JSON.stringify(atoms, null, 2)}\n`;
};

/** Canonical EC2 `Firewall` ingress JSON expected for a Terraform-managed AWS ALB SSO deployment. */
export function canonicalFirewallFor(hasPrivateAgent: boolean): string {
  const atoms: FirewallAtom[] = [
    { protocol: "tcp", from: CELLD_PORT, to: CELLD_PORT, source: "sg:AlbFirewall" },
    ...(hasPrivateAgent ? [{ protocol: "tcp", from: PRIVATE_AGENT_PORT, to: PRIVATE_AGENT_PORT, source: "sg:PrivateNlbFirewall" }] : []),
  ];
  return sortFirewallAtoms(atoms);
}

/** Canonical EC2 `Firewall` ingress JSON normalized from live `ec2 describe-security-groups` `IpPermissions`. */
export function canonicalFirewallFromAws(
  ipPermissions: readonly Record<string, any>[],
  physicalToLogical: ReadonlyMap<string, string>
): string {
  const atoms: FirewallAtom[] = [];
  for (const p of ipPermissions) {
    const protocol = String(p.IpProtocol);
    const from = typeof p.FromPort == "number" ? p.FromPort : null;
    const to = typeof p.ToPort == "number" ? p.ToPort : null;
    const sources: string[] = [];
    for (const pair of (p.UserIdGroupPairs ?? []) as { GroupId: string }[])
      sources.push(`sg:${physicalToLogical.get(pair.GroupId) ?? pair.GroupId}`);
    for (const pl of (p.PrefixListIds ?? []) as { PrefixListId: string }[]) sources.push(`pl:${pl.PrefixListId}`);
    for (const ip of (p.IpRanges ?? []) as { CidrIp: string }[]) sources.push(`cidr:${ip.CidrIp}`);
    for (const ip6 of (p.Ipv6Ranges ?? []) as { CidrIpv6: string }[]) sources.push(`cidr6:${ip6.CidrIpv6}`);
    if (!sources.length) sources.push("none");
    for (const source of sources) atoms.push({ protocol, from, to, source });
  }
  return sortFirewallAtoms(atoms);
}

const sortedStrings = (vals: readonly unknown[]): string[] => vals.map(String).sort();

function normalizeAlbCondition(c: Record<string, any>): Record<string, unknown> {
  const field = String(c.Field);
  if (field == "host-header") return { field, values: sortedStrings(c.HostHeaderConfig.Values) };
  if (field == "path-pattern") return { field, values: sortedStrings(c.PathPatternConfig.Values) };
  if (field == "http-request-method") return { field, values: sortedStrings(c.HttpRequestMethodConfig.Values) };
  if (field == "http-header")
    return { field, name: String(c.HttpHeaderConfig.HttpHeaderName), values: sortedStrings(c.HttpHeaderConfig.Values) };
  return { field, raw: c };
}

function normalizeAlbAction(a: Record<string, any>, physicalToLogical?: ReadonlyMap<string, string>): Record<string, unknown> {
  const type = String(a.Type);
  const mapTarget = (v: unknown) => {
    const raw = String(v);
    return physicalToLogical?.get(raw) ?? raw;
  };
  if (type == "authenticate-oidc") {
    const cfg = a.AuthenticateOidcConfig as Record<string, any>;
    const extra = cfg.AuthenticationRequestExtraParams as Record<string, unknown> | undefined;
    return {
      type,
      issuer: String(cfg.Issuer),
      authorize: String(cfg.AuthorizationEndpoint),
      token: String(cfg.TokenEndpoint),
      userinfo: String(cfg.UserInfoEndpoint),
      clientId: String(cfg.ClientId),
      scope: String(cfg.Scope),
      cookie: String(cfg.SessionCookieName),
      timeout: Number(cfg.SessionTimeout),
      onUnauthenticated: String(cfg.OnUnauthenticatedRequest),
      extraParams: extra && Object.keys(extra).length ? extra : undefined,
    };
  }
  if (type == "forward") {
    const tgs = a.ForwardConfig?.TargetGroups as { TargetGroupArn: unknown; Weight?: number }[] | undefined;
    if (tgs && (tgs.length != 1 || tgs[0].Weight != 1)) {
      return {
        type,
        targets: tgs
          .map((t) => ({ target: mapTarget(t.TargetGroupArn), weight: t.Weight ?? 1 }))
          .sort((x, y) => x.target.localeCompare(y.target) || x.weight - y.weight),
      };
    }
    return { type, target: mapTarget(tgs ? tgs[0].TargetGroupArn : a.TargetGroupArn) };
  }
  if (type == "fixed-response") {
    const cfg = a.FixedResponseConfig as Record<string, any>;
    return {
      type,
      statusCode: String(cfg.StatusCode),
      contentType: String(cfg.ContentType),
      messageBody: String(cfg.MessageBody),
    };
  }
  if (type == "redirect") {
    const cfg = a.RedirectConfig as Record<string, any>;
    const host = cfg.Host && cfg.Host != "#{host}" ? String(cfg.Host) : undefined;
    const path = cfg.Path && cfg.Path != "/#{path}" ? String(cfg.Path) : undefined;
    const query = cfg.Query && cfg.Query != "#{query}" ? String(cfg.Query) : undefined;
    return {
      type,
      protocol: String(cfg.Protocol),
      port: String(cfg.Port),
      statusCode: String(cfg.StatusCode),
      host,
      path,
      query,
    };
  }
  return { type, raw: a };
}

const actionOrder = (a: Record<string, any>) => Number(a.Order ?? 0);

function normalizeAlbActions(actions: readonly Record<string, any>[], physicalToLogical?: ReadonlyMap<string, string>) {
  return [...actions].sort((a, b) => actionOrder(a) - actionOrder(b)).map((a) => normalizeAlbAction(a, physicalToLogical));
}

function normalizeAlbRule(
  priority: string,
  conditions: readonly Record<string, any>[],
  actions: readonly Record<string, any>[],
  physicalToLogical?: ReadonlyMap<string, string>
) {
  const normConds = conditions.map(normalizeAlbCondition).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  return { priority, conditions: normConds, actions: normalizeAlbActions(actions, physicalToLogical) };
}

const prioRank = (p: string) => (p == "default" ? Number.MAX_SAFE_INTEGER : Number(p));

interface CanonicalAlbListener {
  port: number;
  protocol: string;
  sslPolicy?: string;
  rules: ReturnType<typeof normalizeAlbRule>[];
}

const formatCanonicalAlb = (listeners: CanonicalAlbListener[]): string => {
  listeners.sort((a, b) => a.port - b.port || a.protocol.localeCompare(b.protocol));
  return `${JSON.stringify({ listeners }, null, 2)}\n`;
};

/** Canonical ALB listeners & rules JSON expected for a Terraform-managed AWS ALB SSO deployment (`deploy/hosts/aws/terraform/alb.tf`). */
export function canonicalAlbFor(o: { app: string; oidc: AwsAuditOidc; sessionHours: number }): string {
  const most = ALB_SIGN_IN_DAYS_MAX * 24;
  if (!Number.isInteger(o.sessionHours) || o.sessionHours < 1 || o.sessionHours > most)
    throw new Error(`ALB session_hours must be an integer from 1 to ${most} (got ${o.sessionHours}).`);
  if (SIGNED_OUT_HTML.length > ALB_FIXED_BODY_MAX)
    throw new Error(`SIGNED_OUT_HTML (${SIGNED_OUT_HTML.length} chars) exceeds ALB fixed-response limit (${ALB_FIXED_BODY_MAX}).`);
  const host = { Field: "host-header", HostHeaderConfig: { Values: [o.app] } };
  const authForward = (onUnauthenticated: "deny" | "authenticate") => [
    {
      Type: "authenticate-oidc",
      Order: 1,
      AuthenticateOidcConfig: {
        Issuer: o.oidc.issuer,
        AuthorizationEndpoint: o.oidc.authorize,
        TokenEndpoint: o.oidc.token,
        UserInfoEndpoint: o.oidc.userinfo,
        ClientId: o.oidc.clientId,
        Scope: o.oidc.scope ?? "openid email profile",
        SessionCookieName: ALB_COOKIE_PREFIX,
        SessionTimeout: o.sessionHours * 3600,
        OnUnauthenticatedRequest: onUnauthenticated,
      },
    },
    { Type: "forward", Order: 2, TargetGroupArn: "TargetGroup" },
  ];
  const deny = authForward("deny");
  const auth = authForward("authenticate");
  const listeners: CanonicalAlbListener[] = [
    {
      port: 80,
      protocol: "HTTP",
      rules: [
        normalizeAlbRule("default", [], [{ Type: "redirect", RedirectConfig: { Protocol: "HTTPS", Port: "443", StatusCode: "HTTP_301" } }]),
      ],
    },
    {
      port: 443,
      protocol: "HTTPS",
      sslPolicy: ALB_SSL_POLICY,
      rules: [
        normalizeAlbRule(
          "1",
          [{ Field: "http-header", HttpHeaderConfig: { HttpHeaderName: "X-Forwarded-Host", Values: ["?*"] } }],
          [{ Type: "fixed-response", FixedResponseConfig: { StatusCode: "400", ContentType: "text/plain", MessageBody: "Bad request" } }]
        ),
        normalizeAlbRule(
          "10",
          [
            host,
            { Field: "path-pattern", PathPatternConfig: { Values: [SIGNED_OUT_AT] } },
            { Field: "http-request-method", HttpRequestMethodConfig: { Values: ["GET", "HEAD"] } },
          ],
          [
            {
              Type: "fixed-response",
              FixedResponseConfig: { StatusCode: "200", ContentType: "text/html", MessageBody: SIGNED_OUT_HTML },
            },
          ]
        ),
        normalizeAlbRule(
          "20",
          [host, { Field: "path-pattern", PathPatternConfig: { Values: ["/api/*", "/mcp*", "/llms.txt", "/d/*/files/*"] } }],
          deny
        ),
        normalizeAlbRule(
          "21",
          [host, { Field: "http-header", HttpHeaderConfig: { HttpHeaderName: "Upgrade", Values: ["websocket"] } }],
          deny
        ),
        normalizeAlbRule(
          "22",
          [host, { Field: "http-request-method", HttpRequestMethodConfig: { Values: ["POST", "PUT", "PATCH", "DELETE"] } }],
          deny
        ),
        normalizeAlbRule("30", [host], auth),
        normalizeAlbRule(
          "default",
          [],
          [{ Type: "fixed-response", FixedResponseConfig: { StatusCode: "404", ContentType: "text/plain", MessageBody: "Not found" } }]
        ),
      ],
    },
  ];
  return formatCanonicalAlb(listeners);
}

/** Canonical ALB listeners & rules JSON normalized from live `elbv2 describe-listeners` and `describe-rules`. */
export function canonicalAlbFromAws(
  liveListeners: readonly Record<string, any>[],
  rulesByListenerArn: ReadonlyMap<string, readonly Record<string, any>[] | undefined>,
  physicalToLogical: ReadonlyMap<string, string>
): string {
  const listeners: CanonicalAlbListener[] = liveListeners.map((l) => {
    const rawRules = rulesByListenerArn.get(String(l.ListenerArn)) ?? [];
    const rules = rawRules
      .map((r) => normalizeAlbRule(r.IsDefault ? "default" : String(r.Priority), r.Conditions, r.Actions, physicalToLogical))
      .sort((a, b) => prioRank(a.priority) - prioRank(b.priority));
    return {
      port: Number(l.Port),
      protocol: String(l.Protocol),
      ...(l.SslPolicy ? { sslPolicy: String(l.SslPolicy) } : {}),
      rules,
    };
  });
  return formatCanonicalAlb(listeners);
}

/**
 * Writes the per-deployment audit bundle for `shape` into `.erga/aws/<stack>-audit/`.
 * Every deployed CloudFront Function is written verbatim alongside `SHA256SUMS` and `manifest.json`.
 */
export function writeAuditBundle(dir: string, shape: AwsAuditShape, region: string): AuditManifest {
  const outDir = auditDir(dir, shape.stack);
  const units: AuditUnit[] = [];
  const contents: Record<string, string> = {};

  const addUnit = (
    file: string,
    code: string,
    meta: { kind: AuditUnitKind; logicalId: string; name: string; stack: string; region: string }
  ) => {
    contents[file] = code;
    units.push({
      file,
      kind: meta.kind,
      logicalId: meta.logicalId,
      name: meta.name,
      stack: meta.stack,
      region: meta.region,
      sha256: sha256Hex(code),
      bytes: Buffer.byteLength(code),
      minified: isMinified(code),
    });
  };

  addUnit("GatePages.js", shape.pagesFunction, {
    kind: "cloudfront-function",
    logicalId: "GatePages",
    name: `${shape.stack}-pages`,
    stack: shape.stack,
    region,
  });

  addUnit("GatePagesSw.js", shape.pagesSwFunction, {
    kind: "cloudfront-function",
    logicalId: "GatePagesSw",
    name: `${shape.stack}-pages-sw`,
    stack: shape.stack,
    region,
  });

  if (shape.privateAgentHost) {
    addUnit("erga-private-agent.conf", privateAgentNginxConf(shape.privateAgentHost), {
      kind: "ec2-file",
      logicalId: "PrivateAgentNginx",
      name: PRIVATE_AGENT_CONF,
      stack: shape.stack,
      region,
    });
  }

  addUnit("Firewall.json", canonicalFirewallFor(!!shape.privateAgentHost), {
    kind: "ec2-firewall",
    logicalId: "Firewall",
    name: "Firewall",
    stack: shape.stack,
    region,
  });

  addUnit("AlbListeners.json", canonicalAlbFor({ app: shape.app, oidc: shape.oidc, sessionHours: shape.sessionHours }), {
    kind: "alb-listeners",
    logicalId: "AlbListeners",
    name: "Alb",
    stack: shape.stack,
    region,
  });

  const files: Record<string, string> = {};
  for (const name of Object.keys(contents).sort()) files[name] = sha256Hex(contents[name]);
  const sums = formatChecksums(files);
  const bundleHash = sha256Hex(sums);

  const manifest: AuditManifest = {
    version: 1,
    stack: shape.stack,
    host: shape.app,
    region,
    front: "alb",
    bundleHash,
    units,
    files,
  };

  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  for (const [name, text] of Object.entries(contents)) writeFileSync(join(outDir, name), text);
  writeFileSync(join(outDir, "SHA256SUMS"), sums);
  writeFileSync(join(outDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

/** Reads and validates `.erga/aws/<stack>-audit/manifest.json`, or returns null when no bundle exists on disk. */
export function readAuditManifest(dir: string, stack: string): AuditManifest | null {
  const path = manifestPath(dir, stack);
  if (!existsSync(path)) return null;
  return Schema.decodeUnknownSync(AuditManifestSchema)(JSON.parse(readFileSync(path, "utf8")));
}

/**
 * Verifies local bundle integrity (manifest, SHA256SUMS, and every file on disk) and compares each deployed AWS edge
 * unit against its verbatim bundle file. Fails on any missing file, local tamper, missing live resource, or 1-byte drift.
 */
export function compareAuditBundle(bundleDir: string, liveCode: Record<string, string | null>): AuditCheckResult {
  const localErrors: string[] = [];
  const diffs: AuditDiff[] = [];
  const mPath = join(bundleDir, "manifest.json");
  if (!existsSync(mPath)) {
    return { ok: false, bundleDir, bundleHash: "", checked: 0, localErrors: [`missing ${mPath}`], diffs: [] };
  }
  let manifest: AuditManifest;
  try {
    manifest = Schema.decodeUnknownSync(AuditManifestSchema)(JSON.parse(readFileSync(mPath, "utf8")));
  } catch (e) {
    return {
      ok: false,
      bundleDir,
      bundleHash: "",
      checked: 0,
      localErrors: [`invalid manifest.json: ${(e as Error).message}`],
      diffs: [],
    };
  }

  const sumsPath = join(bundleDir, "SHA256SUMS");
  if (!existsSync(sumsPath)) {
    localErrors.push("missing SHA256SUMS");
  } else {
    const sums = readFileSync(sumsPath, "utf8");
    const expectedSums = formatChecksums(manifest.files);
    if (sums != expectedSums) localErrors.push("SHA256SUMS does not match manifest.files");
    const actualBundleHash = sha256Hex(sums);
    if (actualBundleHash != manifest.bundleHash)
      localErrors.push(`bundleHash mismatch (manifest ${manifest.bundleHash.slice(0, 12)}, SHA256SUMS ${actualBundleHash.slice(0, 12)})`);
  }

  for (const [file, wantHash] of Object.entries(manifest.files)) {
    const fPath = join(bundleDir, file);
    if (!existsSync(fPath)) {
      localErrors.push(`missing bundle file ${file}`);
      continue;
    }
    const gotHash = sha256Hex(readFileSync(fPath, "utf8"));
    if (gotHash != wantHash) localErrors.push(`local bundle file ${file} changed (${gotHash.slice(0, 12)} != ${wantHash.slice(0, 12)})`);
  }

  for (const unit of manifest.units) {
    if (manifest.files[unit.file] != unit.sha256)
      localErrors.push(`manifest unit ${unit.logicalId} hash disagrees with manifest.files[${unit.file}]`);
    if (unit.kind == "ec2-file" && unit.name != PRIVATE_AGENT_CONF)
      localErrors.push(`manifest unit ${unit.logicalId} names unexpected EC2 path ${unit.name ?? ""}`);
    const live = Object.hasOwn(liveCode, unit.logicalId) ? liveCode[unit.logicalId] : null;
    if (live == null) {
      diffs.push({
        logicalId: unit.logicalId,
        file: unit.file,
        kind: "missing",
        expected: unit.sha256,
        actual: null,
        expectedBytes: unit.bytes,
      });
      continue;
    }
    const liveHash = sha256Hex(live);
    if (liveHash != unit.sha256) {
      diffs.push({
        logicalId: unit.logicalId,
        file: unit.file,
        kind: "drift",
        expected: unit.sha256,
        actual: liveHash,
        expectedBytes: unit.bytes,
        actualBytes: Buffer.byteLength(live),
      });
    }
  }

  return {
    ok: localErrors.length == 0 && diffs.length == 0,
    bundleDir,
    bundleHash: manifest.bundleHash,
    checked: manifest.units.length,
    localErrors,
    diffs,
  };
}

/** Resolves logical IDs (Firewall, Alb, AlbFirewall, TargetGroup, PrivateNlbFirewall) directly from EC2, ELBv2, and resource tags. */
async function resolveAwsResources(
  mainAws: Aws,
  stack: string,
  machine?: string,
  albArnHint?: string
): Promise<{ logicalToPhysical: Map<string, string>; physicalToLogical: Map<string, string> }> {
  const logicalToPhysical = new Map<string, string>();
  const physicalToLogical = new Map<string, string>();
  const add = (logical: string, physical?: string | null) => {
    if (!physical) return;
    logicalToPhysical.set(logical, physical);
    physicalToLogical.set(physical, logical);
  };
  const [inst, albDesc, tgDesc, privSg] = await Promise.all([
    machine
      ? orNull(
          mainAws<{ Reservations?: { Instances?: { SecurityGroups?: { GroupId: string }[] }[] }[] }>(
            "ec2",
            "describe-instances",
            "--instance-ids",
            machine
          )
        )
      : Promise.resolve(null),
    albArnHint
      ? orNull(
          mainAws<{ LoadBalancers?: { LoadBalancerArn: string; SecurityGroups?: string[] }[] }>(
            "elbv2",
            "describe-load-balancers",
            "--load-balancer-arns",
            albArnHint
          )
        )
      : Promise.resolve(null),
    albArnHint
      ? orNull(
          mainAws<{ TargetGroups?: { TargetGroupArn: string }[] }>("elbv2", "describe-target-groups", "--load-balancer-arn", albArnHint)
        )
      : Promise.resolve(null),
    orNull(
      mainAws<{ SecurityGroups?: { GroupId: string }[] }>(
        "ec2",
        "describe-security-groups",
        "--filters",
        `Name=tag:erga,Values=${stack}`,
        `Name=tag:Name,Values=${stack}-private-nlb`
      )
    ),
  ]);
  add("Firewall", inst?.Reservations?.[0]?.Instances?.[0]?.SecurityGroups?.[0]?.GroupId);
  const lb = albDesc?.LoadBalancers?.[0];
  add("Alb", lb?.LoadBalancerArn);
  add("AlbFirewall", lb?.SecurityGroups?.[0]);
  add("TargetGroup", tgDesc?.TargetGroups?.[0]?.TargetGroupArn);
  add("PrivateNlbFirewall", privSg?.SecurityGroups?.[0]?.GroupId);
  return { logicalToPhysical, physicalToLogical };
}

/** Fetches live deployed state for every unit in `manifest` (CloudFront LIVE functions, EC2 nginx, Firewall SG, and ALB listeners/rules). */
export async function readDeployedEdgeCode(
  mainAws: Aws,
  edgeAws: Aws,
  manifest: AuditManifest,
  machine?: string,
  albArnHint?: string
): Promise<Record<string, string | null>> {
  const live: Record<string, string | null> = {};
  const needsResources = manifest.units.some((u) => u.kind == "ec2-firewall" || u.kind == "alb-listeners");
  const tmp = mkdtempSync(join(tmpdir(), "erga-audit-live-"));
  try {
    const resourcesP = needsResources ? resolveAwsResources(mainAws, manifest.stack, machine, albArnHint) : Promise.resolve(null);

    const directUnits = manifest.units.filter((u) => u.kind == "cloudfront-function" || u.kind == "ec2-file");
    const infraUnits = manifest.units.filter((u) => u.kind == "ec2-firewall" || u.kind == "alb-listeners");

    const fetchDirect = Promise.all(
      directUnits.map(async (unit) => {
        if (unit.kind == "cloudfront-function") {
          const outFile = join(tmp, `${unit.logicalId}.js`);
          const got = await edgeAws("cloudfront", "get-function", "--name", unit.name!, "--stage", "LIVE", outFile).then(
            () => readFileSync(outFile, "utf8"),
            (e: Error) => {
              if (/NoSuchFunctionExists|NotFound|not found/i.test(e.message)) return null;
              throw e;
            }
          );
          live[unit.logicalId] = got;
        } else {
          if (!machine || unit.name != PRIVATE_AGENT_CONF) {
            live[unit.logicalId] = null;
            return;
          }
          const out = (await readOnMachine(mainAws, manifest.stack, machine, "private-agent-conf")).trim();
          live[unit.logicalId] = out == "MISSING" ? null : Buffer.from(out, "base64").toString("utf8");
        }
      })
    );

    const fetchInfra = resourcesP.then(async (resolved) => {
      const logicalToPhysical = resolved?.logicalToPhysical ?? new Map<string, string>();
      const physicalToLogical = resolved?.physicalToLogical ?? new Map<string, string>();
      await Promise.all(
        infraUnits.map(async (unit) => {
          if (unit.kind == "ec2-firewall") {
            const groupId = logicalToPhysical.get(unit.name!);
            if (!groupId) {
              live[unit.logicalId] = null;
              return;
            }
            const sgs = await mainAws<{ SecurityGroups?: { IpPermissions?: Record<string, any>[] }[] }>(
              "ec2",
              "describe-security-groups",
              "--group-ids",
              groupId
            ).catch((e: Error) => {
              if (/InvalidGroup\.NotFound|NotFound/i.test(e.message)) return null;
              throw e;
            });
            const sg = sgs?.SecurityGroups?.[0];
            live[unit.logicalId] = sg ? canonicalFirewallFromAws(sg.IpPermissions ?? [], physicalToLogical) : null;
          } else {
            const albArn = logicalToPhysical.get(unit.name!);
            if (!albArn) {
              live[unit.logicalId] = null;
              return;
            }
            const ls = await mainAws<{ Listeners?: Record<string, any>[] }>(
              "elbv2",
              "describe-listeners",
              "--load-balancer-arn",
              albArn
            ).catch((e: Error) => {
              if (/LoadBalancerNotFound|NotFound/i.test(e.message)) return null;
              throw e;
            });
            if (!ls?.Listeners) {
              live[unit.logicalId] = null;
              return;
            }
            const rulesByArn = new Map<string, readonly Record<string, any>[] | undefined>();
            await Promise.all(
              ls.Listeners.map(async (l) => {
                const arn = String(l.ListenerArn);
                const rr = await mainAws<{ Rules?: Record<string, any>[] }>("elbv2", "describe-rules", "--listener-arn", arn);
                rulesByArn.set(arn, rr.Rules);
              })
            );
            live[unit.logicalId] = canonicalAlbFromAws(ls.Listeners, rulesByArn, physicalToLogical);
          }
        })
      );
    });

    await Promise.all([fetchDirect, fetchInfra]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return live;
}

// ------------------------------------------------------------------ the whole audit: code, settings, network, front door

/**
 * The machine's running release, read on the machine (Systems Manager; it reads and changes nothing): the last line of
 * its list of loads, the version its server's health answer says on the loopback, the sha-256 of each file of the
 * project it kept from its last healthy load, and that project's wrangler.json (plain settings only). One line:
 * gzipped JSON in base64 (Systems Manager gives back 24,000 characters of output at most).
 */
export const machineReleaseScript = () => `set -euo pipefail
d=$(mktemp -d) && trap 'rm -rf "$d"' EXIT
deployed=$(tail -1 /var/lib/erga/deployed 2>/dev/null || true)
health=$(curl -sS -m 10 localhost:${CELLD_PORT}/api/health 2>/dev/null || true)
if [ -f ${KEPT_RELEASE} ]; then tar -xzf ${KEPT_RELEASE} -C "$d"; fi
DEPLOYED="$deployed" HEALTH="$health" python3 - "$d" <<'PY' | gzip -9 | base64 -w0
import hashlib, json, os, sys
root = sys.argv[1]
files, wrangler = {}, None
for d, _, names in os.walk(root):
    for n in names:
        p = os.path.join(d, n)
        rel = os.path.relpath(p, root)
        b = open(p, "rb").read()
        if rel == "wrangler.json":
            wrangler = b.decode()
        else:
            files[rel] = hashlib.sha256(b).hexdigest()
try:
    health = json.loads(os.environ["HEALTH"]).get("version")
except Exception:
    health = None
print(json.dumps({"deployed": os.environ["DEPLOYED"] or None, "health": health, "files": files, "wrangler": wrangler}))
PY
`;

/**
 * The Systems Manager document of the audit's two reads on the machine (Terraform makes it: audit.tf, from
 * generated/audit-document.json): a reviewer may run it, and not AWS-RunShellScript, which runs any command as root.
 */
export const auditDocument = (stack: string) => `${stack}-audit`;
export const AUDIT_READS = ["release", "private-agent-conf"] as const;

/** The document's script: one of the two reads, as its parameter `read` names it; nothing else. */
export function auditDocumentScript(): string {
  const body = (script: string) => script.trim().replace(/^set -euo pipefail\n/, "");
  return `set -euo pipefail
: "\${SSM_read:?The Systems Manager agent of the machine gave the script no parameter. It must be 3.3.2746.0 or newer.}"
if [ "$SSM_read" = release ]; then
${body(machineReleaseScript())}
elif [ "$SSM_read" = private-agent-conf ]; then
${body(readPrivateAgentNginxScript())}
else
echo "not a read of this document" >&2; exit 2
fi
`;
}

/** One of the audit's reads on the machine, through its document. */
const readOnMachine = (aws: Aws, stack: string, machine: string, read: (typeof AUDIT_READS)[number]) =>
  runOnMachine(aws, machine, auditDocument(stack), { read: [read] }, 120).catch((e: Error) => {
    if (/InvalidDocument\b/.test(e.message))
      throw new Error(
        `The audit's Systems Manager document ${auditDocument(stack)} is not in the account: apply the Terraform module (audit.tf).`
      );
    throw e;
  });

/** Decodes machineReleaseScript's output. */
export function parseMachineRelease(out: string): MachineRelease {
  const json = JSON.parse(gunzipSync(Buffer.from(out.trim(), "base64")).toString("utf8")) as MachineRelease;
  return { deployed: json.deployed ?? null, health: json.health ?? null, files: json.files ?? {}, wrangler: json.wrangler ?? null };
}

/** What the audit reads besides AWS: GitHub's build of a commit, the public DNS, and a stranger's request. */
export interface AuditOutside {
  /** GitHub's build of the commit whose first 12 digits are `version`, or null: none (or no such commit). */
  github: (version: string) => Promise<Release | null>;
  /** The IPv4 addresses that public DNS gives for `host`: [] for none. */
  resolve: (host: string) => Promise<string[]>;
  /** One request with no sign-in, never following a redirect. */
  request: (p: FrontProbe) => Promise<FrontAnswer>;
}

/** The real outside: this clone's git for the full commit, ghcr.io, public resolvers, fetch. */
export function realOutside(entry: AwsEntry): AuditOutside {
  return {
    github: (version) => githubBuild(entry.repo, entry.branch, version),
    resolve: async (host) => {
      const r = new Resolver();
      r.setServers(["1.1.1.1", "8.8.8.8"]);
      return r.resolve4(host).catch((e: NodeJS.ErrnoException) => {
        if (e.code == "ENOTFOUND" || e.code == "ENODATA") return [];
        throw e;
      });
    },
    request: async (p) => {
      const r = await fetch(p.url, { method: p.method, headers: p.headers, redirect: "manual", signal: AbortSignal.timeout(15_000) });
      await r.body?.cancel();
      return { status: r.status, location: r.headers.get("location") };
    },
  };
}

const orNull = <T>(p: Promise<T>): Promise<T | null> => p.catch(() => null);

/** Parses `idle_timeout.timeout_seconds` from `elbv2 describe-load-balancer-attributes` (null when absent or invalid). */
export function parseAlbIdleTimeout(attrs?: readonly { Key: string; Value: string }[]): number | null {
  const raw = attrs?.find((a) => a.Key == "idle_timeout.timeout_seconds")?.Value;
  return raw != null && /^\d+$/.test(raw) ? Number(raw) : null;
}

const albSignerOf = (entry: AwsEntry): string | undefined => {
  try {
    const s = JSON.parse(entry.vars.SSO || "null")?.alb?.signer;
    return typeof s == "string" && s ? s : undefined;
  } catch {
    return undefined;
  }
};

/** Reads everything the audit checks for `entry` (only reads: AWS, the machine, GitHub, DNS, the front door). */
export async function readObserved(entry: AwsEntry, mainAws: Aws, probes: FrontProbe[], outside: AuditOutside): Promise<Observed> {
  const param = (name: string) =>
    orNull(mainAws<{ Parameter: { Value: string } }>("ssm", "get-parameter", "--name", name).then((r) => r?.Parameter.Value ?? null));
  const liveP = param(liveParam(entry.aws.stack));
  const signerHint = albSignerOf(entry);
  const albArnP = signerHint
    ? orNull(
        mainAws<{ LoadBalancers?: { LoadBalancerArn: string }[] }>(
          "elbv2",
          "describe-load-balancers",
          "--load-balancer-arns",
          signerHint
        ).then((r) => r?.LoadBalancers?.[0]?.LoadBalancerArn ?? null)
      )
    : Promise.resolve(null);
  const [live, github, gateInstalled, machine, params, albArn, albIdleTimeoutSeconds, publicIp, privateHostAddresses, front] =
    await Promise.all([
      liveP,
      liveP.then((v) => (v ? orNull(outside.github(v)) : null)),
      param(gateParam(entry.aws.stack)),
      orNull(readOnMachine(mainAws, entry.aws.stack, entry.aws.machine, "release").then(parseMachineRelease)),
      orNull(
        mainAws<{ Parameters: { Name: string; Type: string }[] }>(
          "ssm",
          "describe-parameters",
          "--parameter-filters",
          `Key=Path,Option=OneLevel,Values=${paramFolder(entry.aws.stack)}`
        ).then((r) => (r?.Parameters ?? []).map((p) => ({ name: p.Name.split("/").at(-1)!, type: p.Type })))
      ),
      albArnP,
      albArnP.then((arn) =>
        arn
          ? orNull(
              mainAws<{ Attributes?: { Key: string; Value: string }[] }>(
                "elbv2",
                "describe-load-balancer-attributes",
                "--load-balancer-arn",
                arn
              ).then((r) => parseAlbIdleTimeout(r?.Attributes))
            )
          : null
      ),
      orNull(
        mainAws<{ Reservations: { Instances: { PublicIpAddress?: string }[] }[] }>(
          "ec2",
          "describe-instances",
          "--instance-ids",
          entry.aws.machine
        ).then((r) => {
          const i = r?.Reservations?.[0]?.Instances?.[0];
          return i ? (i.PublicIpAddress ?? "") : null;
        })
      ),
      entry.aws.privateAgent ? orNull(outside.resolve(entry.aws.privateAgent.host)) : Promise.resolve([]),
      Promise.all(probes.map(async (p) => [p.id, await orNull(outside.request(p))] as const)).then(Object.fromEntries),
    ]);
  return { live, gateInstalled, machine, github, params, albArn, albIdleTimeoutSeconds, publicIp, privateHostAddresses, front };
}

/** The audit bundle's comparison as facts: each unit's sha-256 beside the live one's, and the bundle's own integrity. */
export function bundleFacts(res: AuditCheckResult, manifest: AuditManifest | null, live: Record<string, string | null>): Fact[] {
  const facts: Fact[] = [];
  const intact = res.localErrors.length ? res.localErrors.join("; ") : "intact";
  facts.push({ id: "edge.setup-bundle", group: "edge", expected: "intact", observed: intact, ok: intact == "intact" });
  if (!manifest) facts.push({ id: "edge.units", group: "edge", expected: "the setup bundle's units", observed: UNREAD, ok: false });
  for (const u of manifest?.units ?? []) {
    const group = u.kind == "ec2-firewall" || u.kind == "alb-listeners" ? "network" : "edge";
    const got = live[u.logicalId];
    const observed = got == null ? UNREAD : sha256Hex(got);
    facts.push({ id: `${group}.${u.logicalId}`, group, expected: u.sha256, observed, ok: observed == u.sha256 });
  }
  return facts;
}

/** The load balancer's sign-in (its authorization endpoint), from the audit bundle's canonical listener rules. */
export function signInAtOf(bundleDir: string): string | null {
  try {
    const alb = JSON.parse(readFileSync(join(bundleDir, "AlbListeners.json"), "utf8")) as {
      listeners: { rules: { actions: { type: string; authorize?: string }[] }[] }[];
    };
    for (const l of alb.listeners)
      for (const r of l.rules) for (const a of r.actions) if (a.type == "authenticate-oidc" && a.authorize) return a.authorize;
  } catch {}
  return null;
}

export interface AuditRun {
  facts: Fact[];
  ok: boolean;
  observed: Observed;
  /** The live edge units, verbatim, by logical id. */
  liveEdge: Record<string, string | null>;
}

/** The whole audit of one AWS instance, from its entry and the audit bundle under `dir`: every fact, and whether all hold. */
export async function auditInstance(
  entry: AwsEntry,
  dir: string,
  mainAws: Aws,
  edgeAws: Aws,
  outside: AuditOutside = realOutside(entry)
): Promise<AuditRun> {
  const bDir = auditDir(dir, entry.aws.stack);
  let manifest: AuditManifest | null = null;
  try {
    manifest = readAuditManifest(dir, entry.aws.stack);
  } catch {}
  const signInAt = signInAtOf(bDir);
  const probes = frontProbes(entry, onAlb(entry), signInAt);
  const [liveEdge, observed] = await Promise.all([
    manifest ? readDeployedEdgeCode(mainAws, edgeAws, manifest, entry.aws.machine, albSignerOf(entry)) : Promise.resolve({}),
    readObserved(entry, mainAws, probes, outside),
  ]);
  const facts = judge(entry, observed, bundleFacts(compareAuditBundle(bDir, liveEdge), manifest, liveEdge), signInAt);
  return { facts, ok: facts.every((f) => f.ok), observed, liveEdge };
}

/** What an audit proves and what it does not: the evidence folder's README.txt (deploy/hosts/aws/README.md says the same). */
export const EVIDENCE_README = `Erga AWS audit evidence (bun erga audit <host>)

Every file here is listed in SHA256SUMS (sha256sum -c SHA256SUMS). facts.json holds each security fact: what it
should be, what the deployment showed, and whether they agree. The audit passes only if every fact agrees; a fact it
could not read fails.

What it proves, at the moment it ran:
- code: the deploy record, the machine's list of loads and the server's health answer name the same commit, and every
  file the machine loaded (server module, assets, migrations, config) is GitHub's own build of that commit
  (ghcr.io, .github/workflows/release.yml). release-machine.sha256 and release-github.sha256 list both sides.
- edge: the documents' CloudFront Functions and the private agent's nginx conf are byte for byte the audit bundle
  (setup/), and the edge build Terraform installed is the one the running release was built with.
- settings: every plain setting the server runs with is what the instance's entry deploys; Parameter Store holds only
  secrets (names and types only here, never values); on company sign-in, external agents are off, the server trusts
  only this deployment's load balancer, and OAuth redirects exist only with the private agent host.
- network: the machine's firewall and the load balancer's listener rules equal the Terraform module's canonical spec;
  the load balancer's idle timeout stays below celld's 30 s keep-alive; the machine has no public address; the private
  agent host has no public DNS answer.
- front: requests with no sign-in from the auditor's network: agent and API paths are refused, pages go to the
  organization's sign-in, a forged host header is refused, plain HTTP goes to HTTPS.

What it does not prove:
- That GitHub's build is the source: rebuild the commit (bun deploy/pipeline/build.ts) and compare release-github.sha256.
- What a signed-in person sees on an agent path: the server's code (proven above) refuses it; bun erga live checks it
  as test people.
- Anything after it ran, or anything AWS's own control plane hides from read-only calls.
`;

/** Writes the evidence of one audit into `out` (a new folder): the facts, both sides of the release, the live edge units, the audit bundle, SHA256SUMS. */
export function writeEvidence(out: string, entry: AwsEntry, run: AuditRun, bundleDir: string, at: Date): string {
  const files: Record<string, string> = {};
  const settings = (() => {
    try {
      return JSON.parse(run.observed.machine?.wrangler ?? "null")?.vars ?? null;
    } catch {
      return null;
    }
  })() as Record<string, string> | null;
  files["facts.json"] = `${JSON.stringify(run.facts, null, 2)}\n`;
  files["facts.txt"] = factsText(run.facts);
  files["release-machine.sha256"] = run.observed.machine ? `${fileList(run.observed.machine.files)}\n` : `${UNREAD}\n`;
  files["release-github.sha256"] = run.observed.github ? `${fileList(releaseFiles(run.observed.github))}\n` : `${UNREAD}\n`;
  files["settings.json"] = `${JSON.stringify(
    {
      vars: settings
        ? Object.fromEntries(
            Object.keys(settings)
              .sort()
              .map((k) => [k, shown(k, settings[k])])
          )
        : UNREAD,
      parameterStore: run.observed.params ?? UNREAD,
    },
    null,
    2
  )}\n`;
  files["front.json"] = `${JSON.stringify(run.observed.front, null, 2)}\n`;
  for (const [id, code] of Object.entries(run.liveEdge)) if (code != null) files[`live/${id}`] = code;
  for (const name of existsSync(bundleDir) ? readdirSync(bundleDir) : [])
    files[`setup/${name}`] = readFileSync(join(bundleDir, name), "utf8");
  files["README.txt"] = EVIDENCE_README;
  files["manifest.json"] = `${JSON.stringify(
    { host: entry.host, app: entry.aws.app, stack: entry.aws.stack, commit: run.observed.live, at: at.toISOString(), ok: run.ok },
    null,
    2
  )}\n`;
  return writeEvidenceFiles(out, files);
}
