// The AWS world the audit oracles drive (aws-audit-bundle.oracle.test.ts, aws-audit-posture.oracle.test.ts): one stack
// shape for each front door, and the live AWS answers that its template gives.

import { type AwsShape, stackTemplate } from "../../../deploy/hosts/aws/template.ts";
import { buildPagesFunctions } from "../../../gate/build.ts";

export type AuditFront = "cloudfront" | "alb" | "alb-priv";

export const DOMAINS = { app: "erga.example.com", appZone: "Z1", pages: "pages.example.net", pagesZone: "Z2" };
export const OIDC = {
  issuer: "https://idp.example.com",
  authorize: "https://idp.example.com/auth",
  token: "https://idp.example.com/token",
  userinfo: "https://idp.example.com/userinfo",
  clientId: "cid-1",
  secretId: "arn:aws:secretsmanager:us-west-2:1:secret:x",
};

const shapeCache = new Map<string, Promise<AwsShape>>();
export function getShape(front: AuditFront): Promise<AwsShape> {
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

/** Synthesizes realistic live AWS API payloads (physical IDs, shuffled orders, default redirect fields, ForwardConfig) from a stack template. */
export function makeLiveInfraFromShape(shape: AwsShape) {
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
  const albAttributes = (resources.Alb?.Properties?.LoadBalancerAttributes ?? []) as { Key: string; Value: string }[];
  return { stackResources, ipPermissions, listeners, rulesByArn, albAttributes, physByLogical };
}
