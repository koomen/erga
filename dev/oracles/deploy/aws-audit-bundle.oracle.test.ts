// Oracle: per-deployment AWS edge audit bundle determinism, CloudFront JS-2.0 compliance,
// and fail-closed deployed-drift detection (`deploy/hosts/aws/audit.ts`, `gate/build.ts`).

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Arbitrary, Schema } from "effect";
import {
  auditDir,
  auditProblems,
  canonicalAlbFromAws,
  canonicalAlbFromTemplate,
  canonicalFirewallFromAws,
  canonicalFirewallFromTemplate,
  compareAuditBundle,
  readAuditManifest,
  readDeployedEdgeCode,
  sha256Hex,
  verifyDeployedAuditBundle,
  writeAuditBundle,
} from "../../../deploy/hosts/aws/audit.ts";
import type { Aws } from "../../../deploy/hosts/aws/cli.ts";
import { PRIVATE_AGENT_CONF } from "../../../deploy/hosts/aws/machine.ts";
import { type AwsShape, stackTemplate } from "../../../deploy/hosts/aws/template.ts";
import { buildPagesFunctions, FUNCTION_MAX, refused } from "../../../gate/build.ts";
import { defineOracle, differs, pass } from "../index.ts";
import "./aws-cloudfront-functions.ts";
import "./aws-template-edge.ts";

const con = <H>(name: string, enters: readonly string[], build: () => H) => ({ name, bases: 1, enters, build });

const DOMAINS = { app: "erga.example.com", appZone: "Z1", pages: "pages.example.net", pagesZone: "Z2" };
const OIDC = {
  issuer: "https://idp.example.com",
  authorize: "https://idp.example.com/auth",
  token: "https://idp.example.com/token",
  userinfo: "https://idp.example.com/userinfo",
  clientId: "cid-1",
  secretId: "arn:aws:secretsmanager:us-west-2:1:secret:x",
};

const shapeCache = new Map<string, Promise<AwsShape>>();
function getShape(front: AuditPlan["front"]): Promise<AwsShape> {
  let pending = shapeCache.get(front);
  if (!pending) {
    pending = (async (): Promise<AwsShape> => {
      const stack = `erga-${front}`;
      const priv = front == "alb-priv" ? { host: "mcp.erga.example.com", zone: "Z1", principals: ["111122223333"] } : undefined;
      const { pages: pagesFunction, sw: pagesSwFunction } = await buildPagesFunctions({ shell: DOMAINS.app, https: true });
      if (front == "cloudfront") {
        return {
          stack,
          egress: { kind: "nat-instance" },
          domains: DOMAINS,
          edge: {
            kind: "cloudfront",
            prefixList: "pl-1234",
            pagesFunction,
            pagesSwFunction,
          },
        };
      }
      return {
        stack,
        egress: { kind: "nat-instance" },
        domains: DOMAINS,
        edge: {
          kind: "alb",
          oidc: OIDC,
          sessionHours: 168,
          pagesFunction,
          pagesSwFunction,
        },
        ...(priv ? { privateAgent: priv } : {}),
      };
    })();
    shapeCache.set(front, pending);
  }
  return pending;
}

const AuditPlan = Schema.Struct({
  front: Schema.Literals(["cloudfront", "alb", "alb-priv"]),
  tamper: Schema.Literals([
    "none",
    "live-cf-1byte",
    "live-cf-sw-1byte",
    "live-ec2-1byte",
    "live-fw-open-cidr",
    "live-fw-missing",
    "live-alb-rule-drift",
    "live-alb-missing",
    "live-stack-missing",
    "live-missing-cf",
    "live-missing-cf-sw",
    "live-missing-ec2",
    "live-ec2-no-machine",
    "local-file",
    "local-sums",
    "local-manifest-hash",
    "local-missing-file",
    "local-missing-sums",
    "local-missing-manifest",
    "local-bad-json",
    "local-unit-hash-mismatch",
    "local-ec2-bad-path",
  ]),
});
type AuditPlan = typeof AuditPlan.Type;

interface AuditOutcome {
  deterministic: boolean;
  edgeValid: boolean;
  manifestFront: "cloudfront" | "alb";
  manifestHost: string;
  hasPrivateConf: boolean;
  unitIds: string[];
  ok: boolean;
  hasLocalError: boolean;
  diffKind: "none" | "drift" | "missing";
  problemsNonEmptyMatchesFail: boolean;
  checked: number;
}

function toyAudit(p: AuditPlan): AuditOutcome {
  const isAlb = p.front == "alb" || p.front == "alb-priv";
  const hasPrivateConf = p.front == "alb-priv";
  const unitIds = [
    ...(isAlb ? ["AlbListeners"] : []),
    "Firewall",
    "GatePages",
    "GatePagesSw",
    ...(hasPrivateConf ? ["PrivateAgentNginx"] : []),
  ];
  const base: AuditOutcome = {
    deterministic: true,
    edgeValid: true,
    manifestFront: isAlb ? "alb" : "cloudfront",
    manifestHost: DOMAINS.app,
    hasPrivateConf,
    unitIds,
    ok: true,
    hasLocalError: false,
    diffKind: "none",
    problemsNonEmptyMatchesFail: true,
    checked: unitIds.length,
  };
  if (p.tamper == "none") return base;
  if (p.tamper == "live-cf-1byte" || p.tamper == "live-cf-sw-1byte" || p.tamper == "live-fw-open-cidr")
    return { ...base, ok: false, diffKind: "drift" };
  if (
    p.tamper == "live-missing-cf" ||
    p.tamper == "live-missing-cf-sw" ||
    p.tamper == "live-fw-missing" ||
    p.tamper == "live-stack-missing"
  )
    return { ...base, ok: false, diffKind: "missing" };
  if (p.tamper == "live-alb-rule-drift") return isAlb ? { ...base, ok: false, diffKind: "drift" } : base;
  if (p.tamper == "live-alb-missing") return isAlb ? { ...base, ok: false, diffKind: "missing" } : base;
  if (p.tamper == "live-ec2-1byte") return hasPrivateConf ? { ...base, ok: false, diffKind: "drift" } : base;
  if (p.tamper == "live-missing-ec2" || p.tamper == "live-ec2-no-machine")
    return hasPrivateConf ? { ...base, ok: false, diffKind: "missing" } : base;
  if (p.tamper == "local-ec2-bad-path") return hasPrivateConf ? { ...base, ok: false, hasLocalError: true, diffKind: "missing" } : base;
  if (p.tamper == "local-missing-manifest" || p.tamper == "local-bad-json") {
    return { ...base, ok: false, hasLocalError: true, checked: 0 };
  }
  if (p.tamper == "local-unit-hash-mismatch") return { ...base, ok: false, hasLocalError: true, diffKind: "drift" };
  return { ...base, ok: false, hasLocalError: true };
}

/** Synthesizes realistic live AWS API payloads (physical IDs, shuffled orders, default redirect fields, ForwardConfig) from a stack template. */
function makeLiveInfraFromShape(shape: AwsShape) {
  const resources = ((stackTemplate(shape) as { Resources?: Record<string, any> }).Resources ?? {}) as Record<string, any>;
  const physByLogical = new Map<string, string>([
    ["Firewall", "sg-fw-1111"],
    ["AlbFirewall", "sg-alb-2222"],
    ["PrivateNlbFirewall", "sg-nlb-3333"],
    ["Alb", "arn:aws:elasticloadbalancing:us-west-2:1:loadbalancer/app/erga/abc"],
    ["TargetGroup", "arn:aws:elasticloadbalancing:us-west-2:1:targetgroup/erga/def"],
    ["HttpListener", "arn:aws:elasticloadbalancing:us-west-2:1:listener/app/erga/abc/http80"],
    ["HttpsListener", "arn:aws:elasticloadbalancing:us-west-2:1:listener/app/erga/abc/https443"],
  ]);
  const stackResources = [...physByLogical.entries()]
    .filter(([logical]) => logical in resources)
    .map(([LogicalResourceId, PhysicalResourceId]) => ({ LogicalResourceId, PhysicalResourceId }));

  const fwIngress = (resources.Firewall?.Properties?.SecurityGroupIngress ?? []) as Record<string, any>[];
  const ipPermissions = fwIngress.map((r) => ({
    IpProtocol: r.IpProtocol,
    FromPort: r.FromPort,
    ToPort: r.ToPort,
    UserIdGroupPairs: r.SourceSecurityGroupId
      ? [{ GroupId: physByLogical.get(r.SourceSecurityGroupId.Ref) ?? r.SourceSecurityGroupId.Ref }]
      : [],
    PrefixListIds: r.SourcePrefixListId ? [{ PrefixListId: r.SourcePrefixListId }] : [],
    IpRanges: r.CidrIp ? [{ CidrIp: r.CidrIp }] : [],
    Ipv6Ranges: r.CidrIpv6 ? [{ CidrIpv6: r.CidrIpv6 }] : [],
  }));

  const mapAction = (a: Record<string, any>) => {
    if (a.Type == "authenticate-oidc") {
      const { ClientSecret: _, ...rest } = a.AuthenticateOidcConfig;
      return { Type: a.Type, Order: a.Order, AuthenticateOidcConfig: rest };
    }
    if (a.Type == "forward") {
      const arn = physByLogical.get(a.TargetGroupArn.Ref) ?? a.TargetGroupArn.Ref;
      return { Type: a.Type, Order: a.Order, TargetGroupArn: arn, ForwardConfig: { TargetGroups: [{ TargetGroupArn: arn, Weight: 1 }] } };
    }
    if (a.Type == "redirect") {
      return {
        Type: a.Type,
        RedirectConfig: { ...a.RedirectConfig, Host: "#{host}", Path: "/#{path}", Query: "#{query}" },
      };
    }
    return a;
  };

  const listeners: Record<string, any>[] = [];
  const rulesByArn = new Map<string, Record<string, any>[]>();
  for (const [id, res] of Object.entries(resources) as [string, { Type?: string; Properties?: Record<string, any> }][]) {
    if (res?.Type != "AWS::ElasticLoadBalancingV2::Listener") continue;
    const p = res.Properties ?? {};
    if (p.LoadBalancerArn?.Ref != "Alb") continue;
    const arn = physByLogical.get(id)!;
    listeners.push({ ListenerArn: arn, Port: p.Port, Protocol: p.Protocol, ...(p.SslPolicy ? { SslPolicy: p.SslPolicy } : {}) });
    const listRules: Record<string, any>[] = [];
    for (const rRes of Object.values(resources) as { Type?: string; Properties?: Record<string, any> }[]) {
      if (rRes?.Type != "AWS::ElasticLoadBalancingV2::ListenerRule" || rRes.Properties?.ListenerArn?.Ref != id) continue;
      // Reverse Conditions, Values, and Actions to prove normalization is order-independent while honoring Action.Order.
      const conds = [...(rRes.Properties.Conditions ?? [])].reverse().map((c: Record<string, any>) => {
        if (c.HttpRequestMethodConfig)
          return { ...c, HttpRequestMethodConfig: { Values: [...c.HttpRequestMethodConfig.Values].reverse() } };
        if (c.PathPatternConfig) return { ...c, PathPatternConfig: { Values: [...c.PathPatternConfig.Values].reverse() } };
        return c;
      });
      listRules.push({
        Priority: String(rRes.Properties.Priority),
        IsDefault: false,
        Conditions: conds,
        Actions: [...(rRes.Properties.Actions ?? [])].reverse().map(mapAction),
      });
    }
    listRules.push({
      Priority: "default",
      IsDefault: true,
      Conditions: [],
      Actions: (p.DefaultActions ?? []).map(mapAction),
    });
    rulesByArn.set(arn, listRules);
  }
  return { stackResources, ipPermissions, listeners, rulesByArn, physByLogical };
}

defineOracle<AuditPlan, AuditPlan, AuditOutcome>({
  id: "deploy.aws-audit-bundle-integrity",
  owns: ["deploy/hosts/aws/audit.ts", "gate/build.ts"],
  law: {
    id: "deploy.aws-audit-bundle-integrity",
    statement:
      "writeAuditBundle produces deterministic SHA-256 bundles covering GatePages, GatePagesSw, private nginx, EC2 Firewall ingress, and ALB listener rules, and verifyDeployedAuditBundle/compareAuditBundle passes iff local files and live AWS state match byte-for-byte.",
    authority: "deploy/hosts/aws/audit.ts, gate/build.ts",
  },
  arbitrary: Arbitrary.schema(AuditPlan),
  histories: {
    fixedSeeds: [0, 1],
    runs: 50,
    constructed: [
      con("clean-open-cloudfront", ["clean"], () => ({ front: "cloudfront", tamper: "none" })),
      con("clean-alb", ["clean"], () => ({ front: "alb", tamper: "none" })),
      con("clean-alb-priv", ["clean"], () => ({ front: "alb-priv", tamper: "none" })),
      con("drift-live-cf", ["drift"], () => ({ front: "alb-priv", tamper: "live-cf-1byte" })),
      con("drift-live-cf-sw", ["drift"], () => ({ front: "alb", tamper: "live-cf-sw-1byte" })),
      con("drift-live-ec2", ["drift"], () => ({ front: "alb-priv", tamper: "live-ec2-1byte" })),
      con("drift-live-fw-cidr", ["drift"], () => ({ front: "alb-priv", tamper: "live-fw-open-cidr" })),
      con("drift-live-alb-rule", ["drift"], () => ({ front: "alb", tamper: "live-alb-rule-drift" })),
      con("missing-live-cf", ["missing"], () => ({ front: "cloudfront", tamper: "live-missing-cf" })),
      con("missing-live-cf-sw", ["missing"], () => ({ front: "cloudfront", tamper: "live-missing-cf-sw" })),
      con("missing-live-ec2", ["missing"], () => ({ front: "alb-priv", tamper: "live-missing-ec2" })),
      con("missing-live-ec2-no-machine", ["missing"], () => ({ front: "alb-priv", tamper: "live-ec2-no-machine" })),
      con("missing-live-fw", ["missing"], () => ({ front: "cloudfront", tamper: "live-fw-missing" })),
      con("missing-live-alb", ["missing"], () => ({ front: "alb", tamper: "live-alb-missing" })),
      con("missing-live-stack", ["missing"], () => ({ front: "alb", tamper: "live-stack-missing" })),
      con("tamper-local-ec2-path", ["local-error"], () => ({ front: "alb-priv", tamper: "local-ec2-bad-path" })),
      con("tamper-local-file", ["local-error"], () => ({ front: "alb-priv", tamper: "local-file" })),
      con("tamper-local-sums", ["local-error"], () => ({ front: "alb", tamper: "local-sums" })),
      con("tamper-local-manifest-hash", ["local-error"], () => ({ front: "alb", tamper: "local-manifest-hash" })),
      con("missing-local-file", ["local-error"], () => ({ front: "alb", tamper: "local-missing-file" })),
      con("missing-local-sums", ["local-error"], () => ({ front: "alb", tamper: "local-missing-sums" })),
      con("missing-local-manifest", ["local-error"], () => ({ front: "alb", tamper: "local-missing-manifest" })),
      con("corrupt-local-manifest", ["local-error"], () => ({ front: "alb", tamper: "local-bad-json" })),
      con("tamper-unit-hash", ["local-error"], () => ({ front: "alb", tamper: "local-unit-hash-mismatch" })),
    ],
  },
  states: ["clean", "drift", "missing", "local-error"],
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (p, observe) => {
        const shape = await getShape(p.front);
        const dir = mkdtempSync(join(tmpdir(), "erga-audit-oracle-"));
        try {
          const m1 = writeAuditBundle(dir, shape, "us-west-2");
          const m2 = writeAuditBundle(dir, shape, "us-west-2");
          const deterministic = m1.bundleHash == m2.bundleHash && JSON.stringify(m1) == JSON.stringify(m2);
          const bDir = auditDir(dir, shape.stack);

          let edgeValid = true;
          for (const u of m1.units) {
            const code = readFileSync(join(bDir, u.file), "utf8");
            if (u.kind == "cloudfront-function") {
              if (Buffer.byteLength(code) > FUNCTION_MAX || refused(code).length > 0) edgeValid = false;
            } else if (u.kind == "ec2-file") {
              if (u.minified || u.name != PRIVATE_AGENT_CONF) edgeValid = false;
            } else {
              JSON.parse(code);
            }
          }

          const liveInfra = makeLiveInfraFromShape(shape);
          // Independently verify exact parsed Firewall.json and AlbListeners.json structure (not just hash equality)
          // so mutants breaking condition/action/priority/port/source normalization are killed immediately.
          if (p.tamper == "none") {
            const fwActual = JSON.parse(readFileSync(join(bDir, "Firewall.json"), "utf8"));
            const fwExpected =
              p.front == "cloudfront"
                ? [{ protocol: "tcp", from: 8080, to: 8080, source: "pl:pl-1234" }]
                : p.front == "alb-priv"
                  ? [
                      { protocol: "tcp", from: 8080, to: 8080, source: "sg:AlbFirewall" },
                      { protocol: "tcp", from: 8082, to: 8082, source: "sg:PrivateNlbFirewall" },
                    ]
                  : [{ protocol: "tcp", from: 8080, to: 8080, source: "sg:AlbFirewall" }];
            if (JSON.stringify(fwActual) != JSON.stringify(fwExpected)) edgeValid = false;

            if (shape.edge.kind == "alb") {
              const albActual = JSON.parse(readFileSync(join(bDir, "AlbListeners.json"), "utf8")) as {
                listeners: { port: number; protocol: string; sslPolicy?: string; rules: any[] }[];
              };
              const l80 = albActual.listeners[0];
              const l443 = albActual.listeners[1];
              const auth = (onUnauthenticated: string) => ({
                type: "authenticate-oidc",
                issuer: OIDC.issuer,
                authorize: OIDC.authorize,
                token: OIDC.token,
                userinfo: OIDC.userinfo,
                clientId: OIDC.clientId,
                scope: "openid email profile",
                cookie: "AWSELBAuthSessionCookie",
                timeout: 168 * 3600,
                onUnauthenticated,
              });
              const r1 = l443?.rules[0];
              const r10 = l443?.rules[1];
              const r20 = l443?.rules[2];
              const r21 = l443?.rules[3];
              const r22 = l443?.rules[4];
              const r30 = l443?.rules[5];
              const rDef = l443?.rules[6];
              const albShapeOk =
                albActual.listeners.length == 2 &&
                l80?.port == 80 &&
                l80?.protocol == "HTTP" &&
                l80?.sslPolicy === undefined &&
                JSON.stringify(l80?.rules) ==
                  JSON.stringify([
                    {
                      priority: "default",
                      conditions: [],
                      actions: [{ type: "redirect", protocol: "HTTPS", port: "443", statusCode: "HTTP_301" }],
                    },
                  ]) &&
                l443?.port == 443 &&
                l443?.protocol == "HTTPS" &&
                l443?.sslPolicy == "ELBSecurityPolicy-TLS13-1-2-Res-2021-06" &&
                l443?.rules.map((r) => r.priority).join(",") == "1,10,20,21,22,30,default" &&
                JSON.stringify(r1?.conditions) == JSON.stringify([{ field: "http-header", name: "X-Forwarded-Host", values: ["?*"] }]) &&
                JSON.stringify(r1?.actions) ==
                  JSON.stringify([{ type: "fixed-response", statusCode: "400", contentType: "text/plain", messageBody: "Bad request" }]) &&
                JSON.stringify(r10?.conditions) ==
                  JSON.stringify([
                    { field: "host-header", values: [DOMAINS.app] },
                    { field: "http-request-method", values: ["GET", "HEAD"] },
                    { field: "path-pattern", values: ["/auth/signed-out"] },
                  ]) &&
                r10?.actions[0]?.statusCode == "200" &&
                r10?.actions[0]?.contentType == "text/html" &&
                String(r10?.actions[0]?.messageBody).includes("You signed out") &&
                JSON.stringify(r20?.conditions) ==
                  JSON.stringify([
                    { field: "host-header", values: [DOMAINS.app] },
                    { field: "path-pattern", values: ["/api/*", "/d/*/files/*", "/llms.txt", "/mcp*"] },
                  ]) &&
                JSON.stringify(r20?.actions) == JSON.stringify([auth("deny"), { type: "forward", target: "TargetGroup" }]) &&
                JSON.stringify(r21?.conditions) ==
                  JSON.stringify([
                    { field: "host-header", values: [DOMAINS.app] },
                    { field: "http-header", name: "Upgrade", values: ["websocket"] },
                  ]) &&
                JSON.stringify(r22?.conditions) ==
                  JSON.stringify([
                    { field: "host-header", values: [DOMAINS.app] },
                    { field: "http-request-method", values: ["DELETE", "PATCH", "POST", "PUT"] },
                  ]) &&
                JSON.stringify(r30?.actions) == JSON.stringify([auth("authenticate"), { type: "forward", target: "TargetGroup" }]) &&
                JSON.stringify(rDef?.actions) ==
                  JSON.stringify([{ type: "fixed-response", statusCode: "404", contentType: "text/plain", messageBody: "Not found" }]);
              if (!albShapeOk) edgeValid = false;
            }

            // Exercise direct canonicalizer edge branches (IPv6 CIDR, unknown SG, weighted TG, custom redirect host/path/query, extra OIDC param, unknown condition/action, default rule order, non-Listener CFN resource, readDeployedEdgeCode stack-need & non-NotFound rethrow).
            const p2l = new Map<string, string>();
            const fwEmpty = canonicalFirewallFromTemplate({ Firewall: { Properties: {} } });
            const fwWithCidr = canonicalFirewallFromAws(
              [
                { IpProtocol: "tcp", FromPort: 8080, ToPort: 8080, Ipv6Ranges: [{ CidrIpv6: "::/0" }] },
                { IpProtocol: "tcp", FromPort: 22, ToPort: 22, IpRanges: [{ CidrIp: "0.0.0.0/0" }] },
                { IpProtocol: "tcp", FromPort: 443, ToPort: 443, UserIdGroupPairs: [{ GroupId: "sg-rogue" }] },
                { IpProtocol: "-1" },
              ],
              p2l
            );
            const fwFromTmpl = canonicalFirewallFromTemplate({
              Firewall: {
                Properties: {
                  SecurityGroupIngress: [
                    { IpProtocol: "tcp", FromPort: 22, ToPort: 22, CidrIp: "0.0.0.0/0" },
                    { IpProtocol: "tcp", FromPort: 8080, ToPort: 8080, CidrIpv6: "::/0" },
                    { IpProtocol: "tcp", FromPort: 443, ToPort: 443, SourceSecurityGroupId: "sg-rogue" },
                    { IpProtocol: "-1" },
                  ],
                },
              },
            });
            const albNonListener = JSON.parse(
              canonicalAlbFromTemplate({
                NotAListener: {
                  Type: "AWS::Other::Resource",
                  Properties: { LoadBalancerArn: { Ref: "Alb" }, Port: 99, Protocol: "HTTP", DefaultActions: [] },
                },
                L: {
                  Type: "AWS::ElasticLoadBalancingV2::Listener",
                  Properties: {
                    LoadBalancerArn: { Ref: "Alb" },
                    Port: 443,
                    Protocol: "HTTPS",
                    DefaultActions: [
                      { Type: "fixed-response", FixedResponseConfig: { StatusCode: "404", ContentType: "text/plain", MessageBody: "x" } },
                    ],
                  },
                },
                R10: {
                  Type: "AWS::ElasticLoadBalancingV2::ListenerRule",
                  Properties: {
                    ListenerArn: { Ref: "L" },
                    Priority: 10,
                    Conditions: [],
                    Actions: [{ Type: "forward", ForwardConfig: { TargetGroups: [{ TargetGroupArn: "tg-w", Weight: 2 }] } }],
                  },
                },
                R2: {
                  Type: "AWS::ElasticLoadBalancingV2::ListenerRule",
                  Properties: {
                    ListenerArn: { Ref: "L" },
                    Priority: 2,
                    Conditions: [],
                    Actions: [
                      { Type: "forward", TargetGroupArn: "tg-a" },
                      { Type: "authenticate-cognito", Order: 1 },
                    ],
                  },
                },
              })
            ) as { listeners: any[] };
            const albCustom = JSON.parse(
              canonicalAlbFromAws(
                [
                  { ListenerArn: "l2", Port: 443, Protocol: "HTTPS", SslPolicy: "p1" },
                  { ListenerArn: "l0", Port: 80, Protocol: "HTTPS" },
                  { ListenerArn: "l1", Port: 80, Protocol: "HTTP" },
                ],
                new Map([
                  [
                    "l1",
                    [
                      {
                        Priority: "999",
                        IsDefault: true,
                        Conditions: [],
                        Actions: [
                          {
                            Type: "redirect",
                            Order: 1,
                            RedirectConfig: {
                              Protocol: "HTTPS",
                              Port: "443",
                              Host: "#{host}",
                              Path: "/#{path}",
                              Query: "#{query}",
                              StatusCode: "HTTP_301",
                            },
                          },
                          {
                            Type: "forward",
                            ForwardConfig: { TargetGroups: [{ TargetGroupArn: "tg-only", Weight: 1 }] },
                          },
                        ],
                      },
                    ],
                  ],
                  [
                    "l2",
                    [
                      {
                        Priority: "999",
                        IsDefault: true,
                        Conditions: [],
                        Actions: [
                          {
                            Type: "authenticate-oidc",
                            AuthenticateOidcConfig: {
                              Issuer: "https://i",
                              AuthorizationEndpoint: "https://a",
                              TokenEndpoint: "https://t",
                              UserInfoEndpoint: "https://u",
                              ClientId: "c",
                              Scope: "openid",
                              SessionCookieName: "AWSELBAuthSessionCookie",
                              SessionTimeout: 3600,
                              OnUnauthenticatedRequest: "deny",
                              AuthenticationRequestExtraParams: {},
                            },
                          },
                        ],
                      },
                      {
                        Priority: "10",
                        IsDefault: false,
                        Conditions: [],
                        Actions: [
                          { Type: "authenticate-cognito", Order: 2 },
                          {
                            Type: "redirect",
                            Order: 1,
                            RedirectConfig: {
                              Protocol: "HTTPS",
                              Port: "443",
                              Host: "evil.example",
                              Path: "/x",
                              Query: "a=1",
                              StatusCode: "HTTP_302",
                            },
                          },
                        ],
                      },
                      {
                        Priority: "2",
                        IsDefault: false,
                        Conditions: [{ Field: "source-ip", SourceIpConfig: { Values: ["1.2.3.4/32"] } }],
                        Actions: [
                          {
                            Type: "forward",
                            Order: 2,
                            ForwardConfig: { TargetGroups: [{ TargetGroupArn: "tg-b" }, { TargetGroupArn: "tg-a", Weight: 2 }] },
                          },
                          {
                            Type: "authenticate-oidc",
                            Order: 1,
                            AuthenticateOidcConfig: {
                              Issuer: "https://i",
                              AuthorizationEndpoint: "https://a",
                              TokenEndpoint: "https://t",
                              UserInfoEndpoint: "https://u",
                              ClientId: "c",
                              Scope: "openid",
                              SessionCookieName: "AWSELBAuthSessionCookie",
                              SessionTimeout: 3600,
                              OnUnauthenticatedRequest: "deny",
                              AuthenticationRequestExtraParams: { prompt: "login" },
                            },
                          },
                        ],
                      },
                    ],
                  ],
                ]),
                p2l
              )
            ) as { listeners: any[] };
            const customOk =
              fwEmpty == "[]\n" &&
              fwWithCidr == fwFromTmpl &&
              JSON.parse(fwWithCidr).length == 4 &&
              fwWithCidr.includes("sg:sg-rogue") &&
              albNonListener.listeners.length == 1 &&
              albNonListener.listeners[0]?.rules.map((r: any) => r.priority).join(",") == "2,10,default" &&
              albNonListener.listeners[0]?.rules[0]?.actions[0]?.type == "forward" &&
              JSON.stringify(albNonListener.listeners[0]?.rules[1]?.actions[0]?.targets) ==
                JSON.stringify([{ target: "tg-w", weight: 2 }]) &&
              albCustom.listeners.length == 3 &&
              albCustom.listeners[0]?.port == 80 &&
              albCustom.listeners[0]?.protocol == "HTTP" &&
              albCustom.listeners[0]?.rules[0]?.priority == "default" &&
              albCustom.listeners[0]?.rules[0]?.actions[0]?.type == "forward" &&
              albCustom.listeners[0]?.rules[0]?.actions[0]?.target == "tg-only" &&
              albCustom.listeners[0]?.rules[0]?.actions[1]?.host === undefined &&
              albCustom.listeners[1]?.port == 80 &&
              albCustom.listeners[1]?.protocol == "HTTPS" &&
              albCustom.listeners[1]?.rules.length == 0 &&
              albCustom.listeners[2]?.port == 443 &&
              albCustom.listeners[2]?.rules.map((r: any) => r.priority).join(",") == "2,10,default" &&
              albCustom.listeners[2]?.rules[0]?.conditions[0]?.field == "source-ip" &&
              albCustom.listeners[2]?.rules[0]?.actions[0]?.extraParams?.prompt == "login" &&
              JSON.stringify(albCustom.listeners[2]?.rules[0]?.actions[1]?.targets) ==
                JSON.stringify([
                  { target: "tg-a", weight: 2 },
                  { target: "tg-b", weight: 1 },
                ]) &&
              albCustom.listeners[2]?.rules[1]?.actions[0]?.host == "evil.example" &&
              albCustom.listeners[2]?.rules[1]?.actions[0]?.path == "/x" &&
              albCustom.listeners[2]?.rules[1]?.actions[0]?.query == "a=1" &&
              albCustom.listeners[2]?.rules[1]?.actions[1]?.type == "authenticate-cognito" &&
              !Object.hasOwn(albCustom.listeners[2]?.rules[2]?.actions[0] ?? {}, "extraParams");
            if (!customOk) edgeValid = false;

            // Exercise readDeployedEdgeCode stack-lookup gating, empty AWS fields, and non-NotFound error propagation.
            let cfnCalledOnCfOnly = false;
            await readDeployedEdgeCode(
              (async () => {
                cfnCalledOnCfOnly = true;
                return {};
              }) as Aws,
              (async (...args: string[]) => {
                writeFileSync(args[args.length - 1]!, "ok");
                return {};
              }) as Aws,
              { ...m1, units: m1.units.filter((u) => u.kind == "cloudfront-function") }
            );
            if (cfnCalledOnCfOnly) edgeValid = false;

            const albUnit = m1.units.find((u) => u.kind == "alb-listeners");
            if (albUnit) {
              const albOnlyLive = await readDeployedEdgeCode(
                (async (...args: string[]) => {
                  if (args[0] == "cloudformation") return { StackResources: [{ LogicalResourceId: "Alb", PhysicalResourceId: "arn:alb" }] };
                  if (args[1] == "describe-listeners") return { Listeners: [{ ListenerArn: "arn:l", Port: 443, Protocol: "HTTPS" }] };
                  if (args[1] == "describe-rules") return {};
                  throw new Error(`unexpected ${args.join(" ")}`);
                }) as Aws,
                (async () => ({})) as Aws,
                { ...m1, units: [albUnit] }
              );
              const parsedAlbOnly = JSON.parse(albOnlyLive[albUnit.logicalId] ?? "null") as { listeners?: any[] } | null;
              if (!parsedAlbOnly || parsedAlbOnly.listeners?.length != 1 || parsedAlbOnly.listeners[0]?.rules.length != 0)
                edgeValid = false;
            }
            const fwUnit = m1.units.find((u) => u.kind == "ec2-firewall");
            if (fwUnit) {
              const fwEmptyLive = await readDeployedEdgeCode(
                (async (...args: string[]) => {
                  if (args[0] == "cloudformation")
                    return { StackResources: [{ LogicalResourceId: "Firewall", PhysicalResourceId: "sg-1" }] };
                  if (args[1] == "describe-security-groups") return { SecurityGroups: [{}] };
                  throw new Error(`unexpected ${args.join(" ")}`);
                }) as Aws,
                (async () => ({})) as Aws,
                { ...m1, units: [fwUnit] }
              );
              if (fwEmptyLive[fwUnit.logicalId] != "[]\n") edgeValid = false;
              const rejectsOnDenied = async (failAt: "cfn" | "ec2" | "elbv2") => {
                const units = failAt == "elbv2" && albUnit ? [albUnit] : [fwUnit];
                try {
                  await readDeployedEdgeCode(
                    (async (...args: string[]) => {
                      if (args[0] == "cloudformation") {
                        if (failAt == "cfn") throw new Error("AccessDeniedException");
                        return {
                          StackResources: [
                            { LogicalResourceId: "Firewall", PhysicalResourceId: "sg-1" },
                            { LogicalResourceId: "Alb", PhysicalResourceId: "arn:alb" },
                          ],
                        };
                      }
                      if (args[0] == "ec2" && failAt == "ec2") throw new Error("AccessDeniedException");
                      if (args[0] == "elbv2" && failAt == "elbv2") throw new Error("AccessDeniedException");
                      return {};
                    }) as Aws,
                    (async () => ({})) as Aws,
                    { ...m1, units }
                  );
                  return false;
                } catch {
                  return true;
                }
              };
              if (!(await rejectsOnDenied("cfn")) || !(await rejectsOnDenied("ec2")) || (albUnit && !(await rejectsOnDenied("elbv2"))))
                edgeValid = false;
            }
          }

          const liveByLogical: Record<string, string | null> = {};
          for (const u of m1.units) liveByLogical[u.logicalId] = readFileSync(join(bDir, u.file), "utf8");

          if (p.tamper == "live-cf-1byte") {
            liveByLogical.GatePages = `${liveByLogical.GatePages} `;
          } else if (p.tamper == "live-cf-sw-1byte") {
            liveByLogical.GatePagesSw = `${liveByLogical.GatePagesSw} `;
          } else if (p.tamper == "live-missing-cf") {
            liveByLogical.GatePages = null;
          } else if (p.tamper == "live-missing-cf-sw") {
            liveByLogical.GatePagesSw = null;
          } else if (p.tamper == "live-ec2-1byte") {
            const ec2 = m1.units.find((u) => u.kind == "ec2-file");
            if (ec2) liveByLogical[ec2.logicalId] = `${liveByLogical[ec2.logicalId]}# stale /oauth/refresh\n`;
          } else if (p.tamper == "live-missing-ec2") {
            const ec2 = m1.units.find((u) => u.kind == "ec2-file");
            if (ec2) liveByLogical[ec2.logicalId] = null;
          } else if (p.tamper == "local-ec2-bad-path") {
            const hasEc2 = m1.units.some((u) => u.kind == "ec2-file");
            if (hasEc2) {
              const edited = { ...m1, units: m1.units.map((u) => (u.kind == "ec2-file" ? { ...u, name: "/etc/shadow" } : u)) };
              writeFileSync(join(bDir, "manifest.json"), JSON.stringify(edited));
            }
          } else if (p.tamper == "local-file") {
            writeFileSync(join(bDir, m1.units[0]!.file), `${readFileSync(join(bDir, m1.units[0]!.file), "utf8")} `);
          } else if (p.tamper == "local-sums") {
            const badSums = `${readFileSync(join(bDir, "SHA256SUMS"), "utf8")}00  extra.js\n`;
            writeFileSync(join(bDir, "SHA256SUMS"), badSums);
            writeFileSync(join(bDir, "manifest.json"), JSON.stringify({ ...m1, bundleHash: sha256Hex(badSums) }));
          } else if (p.tamper == "local-manifest-hash") {
            writeFileSync(join(bDir, "manifest.json"), JSON.stringify({ ...m1, bundleHash: "0".repeat(64) }));
          } else if (p.tamper == "local-missing-file") {
            rmSync(join(bDir, m1.units[0]!.file));
          } else if (p.tamper == "local-missing-sums") {
            rmSync(join(bDir, "SHA256SUMS"));
          } else if (p.tamper == "local-missing-manifest") {
            rmSync(join(bDir, "manifest.json"));
          } else if (p.tamper == "local-bad-json") {
            writeFileSync(join(bDir, "manifest.json"), "{not-json");
          } else if (p.tamper == "local-unit-hash-mismatch") {
            const edited = { ...m1, units: m1.units.map((u, i) => (i == 0 ? { ...u, sha256: "f".repeat(64) } : u)) };
            writeFileSync(join(bDir, "manifest.json"), JSON.stringify(edited));
          }

          let result;
          if (p.tamper == "local-bad-json" || p.tamper == "local-missing-manifest") {
            result = await verifyDeployedAuditBundle(dir, shape.stack, (async () => ({})) as Aws, (async () => ({})) as Aws);
            const direct = compareAuditBundle(bDir, liveByLogical);
            if (direct.ok || direct.localErrors.length == 0 || direct.checked != 0) edgeValid = false;
          } else {
            const edgeAws = (async (...args: string[]) => {
              if (args[0] == "cloudfront" && args[1] == "get-function") {
                const name = args[args.indexOf("--name") + 1];
                const stageIdx = args.indexOf("--stage");
                if (stageIdx < 0 || args[stageIdx + 1] != "LIVE") throw new Error("expected --stage LIVE");
                const outFile = args[args.length - 1]!;
                const unit = m1.units.find((u) => u.name == name);
                if (!unit) throw new Error(`unexpected cloudfront function ${name}`);
                const code = liveByLogical[unit.logicalId];
                if (code == null) throw new Error("NoSuchFunctionExists");
                writeFileSync(outFile, code);
                return { ETag: "etag-1" };
              }
              throw new Error(`unexpected edgeAws ${args.join(" ")}`);
            }) as Aws;
            const mainAws = (async (...args: string[]) => {
              if (args[0] == "ssm" && args[1] == "send-command") {
                const inst = args[args.indexOf("--instance-ids") + 1];
                if (inst != "i-0123456789abcdef0") throw new Error(`unexpected instance ${inst}`);
                const params = JSON.parse(args[args.indexOf("--parameters") + 1]) as { commands: string[] };
                if (!params.commands[0]?.includes(PRIVATE_AGENT_CONF)) throw new Error("expected PRIVATE_AGENT_CONF read");
                return { Command: { CommandId: "cmd-audit-ec2" } };
              }
              if (args[0] == "ssm" && args[1] == "get-command-invocation") {
                const ec2Code = liveByLogical.PrivateAgentNginx;
                const out = ec2Code == null ? "MISSING\n" : `${Buffer.from(ec2Code, "utf8").toString("base64")}\n`;
                return { Status: "Success", StandardOutputContent: out, StandardErrorContent: "" };
              }
              if (args[0] == "cloudformation" && args[1] == "describe-stack-resources") {
                if (args[2] != "--stack-name" || args[3] != shape.stack)
                  throw new Error(`unexpected stack-resources args ${args.join(" ")}`);
                if (p.tamper == "live-stack-missing") throw new Error("ValidationError: Stack does not exist");
                return { StackResources: liveInfra.stackResources };
              }
              if (args[0] == "ec2" && args[1] == "describe-security-groups") {
                if (args[2] != "--group-ids" || args[3] != "sg-fw-1111") throw new Error(`unexpected sg args ${args.join(" ")}`);
                if (p.tamper == "live-fw-missing") throw new Error("InvalidGroup.NotFound");
                const perms =
                  p.tamper == "live-fw-open-cidr"
                    ? [...liveInfra.ipPermissions, { IpProtocol: "tcp", FromPort: 22, ToPort: 22, IpRanges: [{ CidrIp: "0.0.0.0/0" }] }]
                    : liveInfra.ipPermissions;
                return { SecurityGroups: [{ IpPermissions: perms }] };
              }
              if (args[0] == "elbv2" && args[1] == "describe-listeners") {
                if (args[2] != "--load-balancer-arn" || args[3] != liveInfra.physByLogical.get("Alb"))
                  throw new Error(`unexpected listeners args ${args.join(" ")}`);
                if (p.tamper == "live-alb-missing") throw new Error("LoadBalancerNotFound");
                return { Listeners: liveInfra.listeners };
              }
              if (args[0] == "elbv2" && args[1] == "describe-rules") {
                if (args[2] != "--listener-arn") throw new Error(`unexpected rules args ${args.join(" ")}`);
                const arn = args[3]!;
                const rules = (liveInfra.rulesByArn.get(arn) ?? []).map((r) => {
                  if (p.tamper == "live-alb-rule-drift" && r.Priority == "30") {
                    return {
                      ...r,
                      Actions: r.Actions.map((a: Record<string, any>) =>
                        a.Type == "authenticate-oidc"
                          ? { ...a, AuthenticateOidcConfig: { ...a.AuthenticateOidcConfig, OnUnauthenticatedRequest: "allow" } }
                          : a
                      ),
                    };
                  }
                  return r;
                });
                return { Rules: rules };
              }
              throw new Error(`unexpected mainAws ${args.join(" ")}`);
            }) as Aws;

            const machine = p.tamper == "live-ec2-no-machine" ? undefined : "i-0123456789abcdef0";
            result = await verifyDeployedAuditBundle(dir, shape.stack, mainAws, edgeAws, machine);
            if (p.tamper == "none") {
              const reread = readAuditManifest(dir, shape.stack);
              if (!reread || reread.bundleHash != sha256Hex(readFileSync(join(bDir, "SHA256SUMS"), "utf8"))) edgeValid = false;
            }
          }

          const probs = auditProblems(result);
          const diffKind: AuditOutcome["diffKind"] =
            result.diffs.length == 0 ? "none" : result.diffs.some((d) => d.kind == "drift") ? "drift" : "missing";
          const state = result.ok ? "clean" : result.localErrors.length > 0 ? "local-error" : diffKind;
          observe("reach", state);
          observe("outcome", {
            deterministic,
            edgeValid,
            manifestFront: m1.front,
            manifestHost: m1.host,
            hasPrivateConf: "erga-private-agent.conf" in m1.files,
            unitIds: m1.units.map((u) => u.logicalId).sort(),
            ok: result.ok,
            hasLocalError: result.localErrors.length > 0,
            diffKind,
            problemsNonEmptyMatchesFail: result.ok ? probs.length == 0 : probs.length > 0,
            checked: result.checked,
          } satisfies AuditOutcome);
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      },
    },
  ],
  model: toyAudit,
  check: (_plan, trace, expected) =>
    differs("deploy.aws-audit-bundle-integrity", "outcome", trace.find((o) => o.checkpoint == "outcome")?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches 1-byte deployed CloudFront drift",
      law: "deploy.aws-audit-bundle-integrity",
      history: "drift-live-cf",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "outcome" ? { checkpoint: o.checkpoint, value: { ...(o.value as AuditOutcome), ok: true, diffKind: "none" } } : o
        ),
    },
    {
      name: "catches missing live CloudFront Function",
      law: "deploy.aws-audit-bundle-integrity",
      history: "missing-live-cf",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "outcome" ? { checkpoint: o.checkpoint, value: { ...(o.value as AuditOutcome), ok: true, diffKind: "none" } } : o
        ),
    },
    {
      name: "catches live EC2 private-agent nginx drift",
      law: "deploy.aws-audit-bundle-integrity",
      history: "drift-live-ec2",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "outcome" ? { checkpoint: o.checkpoint, value: { ...(o.value as AuditOutcome), ok: true, diffKind: "none" } } : o
        ),
    },
    {
      name: "catches live EC2 Firewall 0.0.0.0/0 ingress drift",
      law: "deploy.aws-audit-bundle-integrity",
      history: "drift-live-fw-cidr",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "outcome" ? { checkpoint: o.checkpoint, value: { ...(o.value as AuditOutcome), ok: true, diffKind: "none" } } : o
        ),
    },
    {
      name: "catches live ALB unauthenticated-allow rule drift",
      law: "deploy.aws-audit-bundle-integrity",
      history: "drift-live-alb-rule",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "outcome" ? { checkpoint: o.checkpoint, value: { ...(o.value as AuditOutcome), ok: true, diffKind: "none" } } : o
        ),
    },
    {
      name: "catches local bundle tampering",
      law: "deploy.aws-audit-bundle-integrity",
      history: "tamper-local-file",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "outcome"
            ? { checkpoint: o.checkpoint, value: { ...(o.value as AuditOutcome), ok: true, hasLocalError: false } }
            : o
        ),
    },
  ],
  determinism: true,
});
