// `bun erga audit <host>` on AWS: its reads, and the setup bundle it compares with (posture.ts decides).
//   - The setup bundle (.erga/aws/<stack>-audit/, written by setup): verbatim deployed edge JS (`GatePages`,
//     `GatePagesSw`), optional private nginx conf, canonical EC2 `Firewall` ingress rules, and (for ALB fronts) canonical
//     ALB listener rules, plus a `sha256sum -c`-compatible SHA256SUMS and manifest.json with one `bundleHash`;
//     `compareAuditBundle` checks the bundle's integrity and live AWS state byte for byte.
//   - `auditInstance`: the whole audit. Reads (only reads) the live edge units, the deploy record, the machine's running
//     release and plain settings (Systems Manager, machineReleaseScript), Parameter Store names, the stack's load
//     balancer, the machine's public address, the private host's public DNS, GitHub's build of the running commit, and a
//     stranger's requests at the front door (deploy/live/front.ts); posture.ts judges each fact.
//   - `writeEvidence`: the facts and both sides of each comparison into a folder with SHA256SUMS, for a reviewer.

import { createHash } from "node:crypto";
import { Resolver } from "node:dns/promises";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { AwsEntry } from "../../cli/config";
import { fetchRelease } from "../../deployer/registry";
import type { Release } from "../../deployer/release-format";
import { type FrontAnswer, type FrontProbe, frontProbes } from "../../live/front";
import { git } from "../../root";
import type { Aws } from "./cli";
import { gateParam, liveParam } from "./deployer/aws";
import { KEPT_RELEASE, onMachine, PRIVATE_AGENT_CONF, privateAgentNginxConf, readPrivateAgentNginxScript } from "./machine";
import { type Fact, fileList, judge, type MachineRelease, type Observed, onAlb, releaseFiles, shown, UNREAD } from "./posture";
import { templatesDir } from "./stack";
import { type AwsShape, CELLD_PORT, paramFolder, stackTemplate } from "./template";

const isMinified = (code: string) => code.trim().split("\n").length <= 10;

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
  front: Schema.Literals(["cloudfront", "alb"]),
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

export const auditDir = (dir: string, stack: string) => join(templatesDir(dir), `${stack}-audit`);
export const manifestPath = (dir: string, stack: string) => join(auditDir(dir, stack), "manifest.json");
export const sha256Hex = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

/** Deterministic `sha256sum -c` lines sorted by filename. */
export const formatChecksums = (files: Record<string, string>) =>
  `${Object.keys(files)
    .sort()
    .map((name) => `${files[name]}  ${name}`)
    .join("\n")}\n`;

// ------------------------------------------------------------------ canonical Firewall & ALB specs (Q4 live audit)

interface FirewallAtom {
  protocol: string;
  from: number | null;
  to: number | null;
  source: string;
}

const refName = (v: unknown): string => (v && typeof v == "object" && "Ref" in v ? String((v as { Ref: unknown }).Ref) : String(v));

const sortFirewallAtoms = (atoms: FirewallAtom[]): string => {
  atoms.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  return `${JSON.stringify(atoms, null, 2)}\n`;
};

/** Canonical EC2 `Firewall` ingress JSON derived from a CloudFormation template's `Resources`. */
export function canonicalFirewallFromTemplate(resources: Record<string, any>): string {
  const ingress = (resources.Firewall.Properties.SecurityGroupIngress ?? []) as Record<string, any>[];
  const atoms: FirewallAtom[] = ingress.map((r) => {
    const source = r.SourceSecurityGroupId
      ? `sg:${refName(r.SourceSecurityGroupId)}`
      : r.SourcePrefixListId
        ? `pl:${String(r.SourcePrefixListId)}`
        : r.CidrIp
          ? `cidr:${String(r.CidrIp)}`
          : r.CidrIpv6
            ? `cidr6:${String(r.CidrIpv6)}`
            : "none";
    return {
      protocol: String(r.IpProtocol),
      from: typeof r.FromPort == "number" ? r.FromPort : null,
      to: typeof r.ToPort == "number" ? r.ToPort : null,
      source,
    };
  });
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
    const raw = refName(v);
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

/** Canonical ALB listeners & rules JSON derived from a CloudFormation template's `Resources`. */
export function canonicalAlbFromTemplate(resources: Record<string, any>): string {
  const byListener = new Map<string, ReturnType<typeof normalizeAlbRule>[]>();
  for (const res of Object.values(resources) as { Type: string; Properties: Record<string, any> }[]) {
    if (res.Type != "AWS::ElasticLoadBalancingV2::ListenerRule") continue;
    const p = res.Properties;
    const id = refName(p.ListenerArn);
    const list = byListener.get(id) ?? [];
    list.push(normalizeAlbRule(String(p.Priority), p.Conditions, p.Actions));
    byListener.set(id, list);
  }
  const listeners: CanonicalAlbListener[] = [];
  for (const [id, res] of Object.entries(resources) as [string, { Type: string; Properties: Record<string, any> }][]) {
    if (res.Type != "AWS::ElasticLoadBalancingV2::Listener") continue;
    const p = res.Properties;
    if (refName(p.LoadBalancerArn) != "Alb") continue;
    const rules = [...(byListener.get(id) ?? []), normalizeAlbRule("default", [], p.DefaultActions)].sort(
      (a, b) => prioRank(a.priority) - prioRank(b.priority)
    );
    listeners.push({
      port: Number(p.Port),
      protocol: String(p.Protocol),
      ...(p.SslPolicy ? { sslPolicy: String(p.SslPolicy) } : {}),
      rules,
    });
  }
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
export function writeAuditBundle(dir: string, shape: AwsShape, region: string): AuditManifest {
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

  addUnit("GatePages.js", shape.edge.pagesFunction, {
    kind: "cloudfront-function",
    logicalId: "GatePages",
    name: `${shape.stack}-pages`,
    stack: shape.stack,
    region,
  });

  addUnit("GatePagesSw.js", shape.edge.pagesSwFunction, {
    kind: "cloudfront-function",
    logicalId: "GatePagesSw",
    name: `${shape.stack}-pages-sw`,
    stack: shape.stack,
    region,
  });

  if (shape.privateAgent) {
    addUnit("erga-private-agent.conf", privateAgentNginxConf(shape.privateAgent.host), {
      kind: "ec2-file",
      logicalId: "PrivateAgentNginx",
      name: PRIVATE_AGENT_CONF,
      stack: shape.stack,
      region,
    });
  }

  const resources = (stackTemplate(shape) as { Resources: Record<string, any> }).Resources;
  addUnit("Firewall.json", canonicalFirewallFromTemplate(resources), {
    kind: "ec2-firewall",
    logicalId: "Firewall",
    name: "Firewall",
    stack: shape.stack,
    region,
  });

  if (shape.edge.kind == "alb") {
    addUnit("AlbListeners.json", canonicalAlbFromTemplate(resources), {
      kind: "alb-listeners",
      logicalId: "AlbListeners",
      name: "Alb",
      stack: shape.stack,
      region,
    });
  }

  const files: Record<string, string> = {};
  for (const name of Object.keys(contents).sort()) files[name] = sha256Hex(contents[name]);
  const sums = formatChecksums(files);
  const bundleHash = sha256Hex(sums);

  const manifest: AuditManifest = {
    version: 1,
    stack: shape.stack,
    host: shape.domains.app,
    region,
    front: shape.edge.kind == "alb" ? "alb" : "cloudfront",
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

/** Fetches live deployed state for every unit in `manifest` (CloudFront LIVE functions, EC2 nginx, Firewall SG, and ALB listeners/rules). */
export async function readDeployedEdgeCode(
  mainAws: Aws,
  edgeAws: Aws,
  manifest: AuditManifest,
  machine?: string
): Promise<Record<string, string | null>> {
  const live: Record<string, string | null> = {};
  const needsStack = manifest.units.some((u) => u.kind == "ec2-firewall" || u.kind == "alb-listeners");
  const tmp = mkdtempSync(join(tmpdir(), "erga-audit-live-"));
  try {
    const stackResP = needsStack
      ? mainAws<{ StackResources?: { LogicalResourceId: string; PhysicalResourceId: string }[] }>(
          "cloudformation",
          "describe-stack-resources",
          "--stack-name",
          manifest.stack
        ).catch((e: Error) => {
          if (/does not exist|ValidationError/i.test(e.message)) return null;
          throw e;
        })
      : Promise.resolve(null);

    const directUnits = manifest.units.filter((u) => u.kind == "cloudfront-function" || u.kind == "ec2-file");
    const stackUnits = manifest.units.filter((u) => u.kind == "ec2-firewall" || u.kind == "alb-listeners");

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
          const out = (await onMachine(mainAws, machine, readPrivateAgentNginxScript())).trim();
          live[unit.logicalId] = out == "MISSING" ? null : Buffer.from(out, "base64").toString("utf8");
        }
      })
    );

    const fetchStack = stackResP.then(async (stackRes) => {
      const logicalToPhysical = new Map<string, string>();
      const physicalToLogical = new Map<string, string>();
      for (const r of stackRes?.StackResources ?? []) {
        logicalToPhysical.set(r.LogicalResourceId, r.PhysicalResourceId);
        physicalToLogical.set(r.PhysicalResourceId, r.LogicalResourceId);
      }
      await Promise.all(
        stackUnits.map(async (unit) => {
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

    await Promise.all([fetchDirect, fetchStack]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return live;
}

/** Formats an AuditCheckResult into concise human-readable problem lines (empty when `ok`). */
export function auditProblems(result: AuditCheckResult): string[] {
  const out = [...result.localErrors];
  for (const d of result.diffs) {
    if (d.kind == "missing") out.push(`${d.logicalId} (${d.file}): missing on AWS (expected sha256:${d.expected.slice(0, 12)})`);
    else
      out.push(
        `${d.logicalId} (${d.file}): deployed code differs from bundle (live sha256:${d.actual!.slice(0, 12)} ${d.actualBytes} B != bundle sha256:${d.expected.slice(0, 12)} ${d.expectedBytes} B)`
      );
  }
  return out;
}

/** End-to-end drift check against live AWS for an instance whose audit bundle lives under `dir`. */
export async function verifyDeployedAuditBundle(
  dir: string,
  stack: string,
  mainAws: Aws,
  edgeAws: Aws,
  machine?: string
): Promise<AuditCheckResult> {
  const bDir = auditDir(dir, stack);
  let manifest: AuditManifest | null;
  try {
    manifest = readAuditManifest(dir, stack);
  } catch {
    return compareAuditBundle(bDir, {});
  }
  if (!manifest) {
    return {
      ok: false,
      bundleDir: bDir,
      bundleHash: "",
      checked: 0,
      localErrors: [`no audit bundle at ${bDir} — run bun erga setup first`],
      diffs: [],
    };
  }
  const live = await readDeployedEdgeCode(mainAws, edgeAws, manifest, machine);
  return compareAuditBundle(bDir, live);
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
    github: async (version) => {
      const full = git("rev-parse", "--verify", "--quiet", `${version}^{commit}`);
      if (!full.ok || !full.out.startsWith(version)) return null;
      return Effect.runPromise(fetchRelease(fetch, { repo: entry.repo, branch: entry.branch }, full.out));
    },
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

/** Reads everything the audit checks for `entry` (only reads: AWS, the machine, GitHub, DNS, the front door). */
export async function readObserved(entry: AwsEntry, mainAws: Aws, probes: FrontProbe[], outside: AuditOutside): Promise<Observed> {
  const param = (name: string) =>
    orNull(mainAws<{ Parameter: { Value: string } }>("ssm", "get-parameter", "--name", name).then((r) => r?.Parameter.Value ?? null));
  const [live, gateInstalled, machine, params, albArn, publicIp, privateHostAddresses, front] = await Promise.all([
    param(liveParam(entry.aws.stack)),
    param(gateParam(entry.aws.stack)),
    orNull(onMachine(mainAws, entry.aws.machine, machineReleaseScript(), 120).then(parseMachineRelease)),
    orNull(
      mainAws<{ Parameters: { Name: string; Type: string }[] }>(
        "ssm",
        "describe-parameters",
        "--parameter-filters",
        `Key=Path,Option=OneLevel,Values=${paramFolder(entry.aws.stack)}`
      ).then((r) => (r?.Parameters ?? []).map((p) => ({ name: p.Name.split("/").at(-1)!, type: p.Type })))
    ),
    orNull(
      mainAws<{ StackResources?: { LogicalResourceId: string; PhysicalResourceId: string }[] }>(
        "cloudformation",
        "describe-stack-resources",
        "--stack-name",
        entry.aws.stack,
        "--logical-resource-id",
        "Alb"
      ).then((r) => r?.StackResources?.[0]?.PhysicalResourceId ?? null)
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
  const github = live ? await orNull(outside.github(live)) : null;
  return { live, gateInstalled, machine, github, params, albArn, publicIp, privateHostAddresses, front };
}

/** The setup bundle's comparison as facts: each unit's sha-256 beside the live one's, and the bundle's own integrity. */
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

/** The load balancer's sign-in (its authorization endpoint), from the setup bundle's canonical listener rules. */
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

/** The whole audit of one AWS instance, from its entry and the setup bundle under `dir`: every fact, and whether all hold. */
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
    manifest ? readDeployedEdgeCode(mainAws, edgeAws, manifest, entry.aws.machine) : Promise.resolve({}),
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
- edge: the documents' CloudFront Functions and the private agent's nginx conf are byte for byte the setup bundle
  (setup/), and the edge build setup installed is the one the running release was built with.
- settings: every plain setting the server runs with is what the instance's entry deploys; Parameter Store holds only
  secrets (names and types only here, never values); on company sign-in, external agents are off, the server trusts
  only this stack's load balancer, and OAuth redirects exist only with the private agent host.
- network: the machine's firewall and the load balancer's listener rules equal the stack's template; the machine has
  no public address; the private agent host has no public DNS answer.
- front: requests with no sign-in from the auditor's network: agent and API paths are refused, pages go to the
  organization's sign-in, a forged host header is refused, plain HTTP goes to HTTPS.

What it does not prove:
- That GitHub's build is the source: rebuild the commit (bun deploy/pipeline/build.ts) and compare release-github.sha256.
- What a signed-in person sees on an agent path: the server's code (proven above) refuses it; bun erga live checks it
  as test people.
- Anything after it ran, or anything AWS's own control plane hides from read-only calls.
`;

/** Writes the evidence of one audit into `out` (a new folder): the facts, both sides of the release, the live edge units, the setup bundle, SHA256SUMS. */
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
  files["facts.txt"] =
    `${run.facts.map((f) => `${f.ok ? "PASS" : "FAIL"}  ${f.id}\n      expected ${f.expected}\n      observed ${f.observed}`).join("\n")}\n`;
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
  mkdirSync(join(out, "live"), { recursive: true });
  mkdirSync(join(out, "setup"), { recursive: true });
  const sums: Record<string, string> = {};
  for (const [name, text] of Object.entries(files)) {
    writeFileSync(join(out, name), text);
    sums[name] = sha256Hex(text);
  }
  const all = formatChecksums(sums);
  writeFileSync(join(out, "SHA256SUMS"), all);
  return sha256Hex(all);
}
