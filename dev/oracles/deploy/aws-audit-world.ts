// The AWS world the audit oracles drive (aws-audit-bundle.oracle.test.ts, aws-audit-posture.oracle.test.ts): one
// Terraform ALB shape with or without PrivateLink, and the live AWS API payloads matching it.

import { type AwsAuditShape, canonicalAlbFor, canonicalFirewallFor } from "../../../deploy/hosts/aws/audit.ts";
import { ALB_IDLE_TIMEOUT_SECONDS } from "../../../deploy/hosts/aws/machine.ts";
import { buildPagesFunctions } from "../../../gate/build.ts";

export type AuditFront = "alb" | "alb-priv";

export const DOMAINS = { app: "erga.example.com", appZone: "Z1", pages: "pages.example.net", pagesZone: "Z2" };
export const OIDC = {
  issuer: "https://idp.example.com",
  authorize: "https://idp.example.com/auth",
  token: "https://idp.example.com/token",
  userinfo: "https://idp.example.com/userinfo",
  clientId: "cid-1",
};

const shapeCache = new Map<string, Promise<AwsAuditShape>>();
export function getShape(front: AuditFront): Promise<AwsAuditShape> {
  let pending = shapeCache.get(front);
  if (!pending) {
    pending = (async (): Promise<AwsAuditShape> => {
      const stack = `erga-${front}`;
      const { pages: pagesFunction, sw: pagesSwFunction } = await buildPagesFunctions({ shell: DOMAINS.app, https: true });
      return {
        stack,
        app: DOMAINS.app,
        oidc: OIDC,
        sessionHours: 168,
        pagesFunction,
        pagesSwFunction,
        ...(front == "alb-priv" ? { privateAgentHost: "mcp.erga.example.com" } : {}),
      };
    })();
    shapeCache.set(front, pending);
  }
  return pending;
}

/** Synthesizes realistic live AWS API payloads (physical IDs, shuffled orders, default redirect fields, ForwardConfig) for an audit shape. */
export function makeLiveInfraFromShape(shape: AwsAuditShape) {
  const physByLogical = new Map<string, string>([
    ["Firewall", "sg-fw-1111"],
    ["AlbFirewall", "sg-alb-2222"],
    ["PrivateNlbFirewall", "sg-nlb-3333"],
    ["Alb", "arn:aws:elasticloadbalancing:us-west-2:1:loadbalancer/app/erga/abc"],
    ["TargetGroup", "arn:aws:elasticloadbalancing:us-west-2:1:targetgroup/erga/def"],
    ["HttpListener", "arn:aws:elasticloadbalancing:us-west-2:1:listener/app/erga/abc/http80"],
    ["HttpsListener", "arn:aws:elasticloadbalancing:us-west-2:1:listener/app/erga/abc/https443"],
  ]);

  const fwEntries = JSON.parse(canonicalFirewallFor(!!shape.privateAgentHost)) as {
    protocol: string;
    from: number | null;
    to: number | null;
    source: string;
  }[];
  const ipPermissions = fwEntries.map((r) => {
    const sgLogical = r.source.startsWith("sg:") ? r.source.slice(3) : null;
    return {
      IpProtocol: r.protocol,
      ...(r.from != null ? { FromPort: r.from } : {}),
      ...(r.to != null ? { ToPort: r.to } : {}),
      UserIdGroupPairs: sgLogical ? [{ GroupId: physByLogical.get(sgLogical) ?? sgLogical }] : [],
      PrefixListIds: [],
      IpRanges: [],
      Ipv6Ranges: [],
    };
  });

  const albCanonical = JSON.parse(canonicalAlbFor({ app: shape.app, oidc: shape.oidc, sessionHours: shape.sessionHours })) as {
    listeners: { port: number; protocol: string; sslPolicy?: string; rules: { priority: string; conditions: any[]; actions: any[] }[] }[];
  };

  const mapCondition = (c: any) => {
    if (c.field == "host-header") return { Field: "host-header", HostHeaderConfig: { Values: [...c.values].reverse() } };
    if (c.field == "path-pattern") return { Field: "path-pattern", PathPatternConfig: { Values: [...c.values].reverse() } };
    if (c.field == "http-request-method")
      return { Field: "http-request-method", HttpRequestMethodConfig: { Values: [...c.values].reverse() } };
    return { Field: "http-header", HttpHeaderConfig: { HttpHeaderName: c.name, Values: [...c.values].reverse() } };
  };

  const mapAction = (a: any, idx: number) => {
    const order = idx + 1;
    if (a.type == "authenticate-oidc") {
      return {
        Type: "authenticate-oidc",
        Order: order,
        AuthenticateOidcConfig: {
          Issuer: a.issuer,
          AuthorizationEndpoint: a.authorize,
          TokenEndpoint: a.token,
          UserInfoEndpoint: a.userinfo,
          ClientId: a.clientId,
          Scope: a.scope,
          SessionCookieName: a.cookie,
          SessionTimeout: a.timeout,
          OnUnauthenticatedRequest: a.onUnauthenticated,
        },
      };
    }
    if (a.type == "forward") {
      const arn = physByLogical.get(a.target) ?? a.target;
      return { Type: "forward", Order: order, TargetGroupArn: arn, ForwardConfig: { TargetGroups: [{ TargetGroupArn: arn, Weight: 1 }] } };
    }
    if (a.type == "redirect") {
      return {
        Type: "redirect",
        Order: order,
        RedirectConfig: {
          Protocol: a.protocol,
          Port: a.port,
          StatusCode: a.statusCode,
          Host: "#{host}",
          Path: "/#{path}",
          Query: "#{query}",
        },
      };
    }
    return {
      Type: "fixed-response",
      Order: order,
      FixedResponseConfig: {
        StatusCode: a.statusCode,
        ContentType: a.contentType,
        MessageBody: a.messageBody,
      },
    };
  };

  const listeners: Record<string, any>[] = [];
  const rulesByArn = new Map<string, Record<string, any>[]>();
  for (const l of albCanonical.listeners) {
    const arn = physByLogical.get(l.port == 80 ? "HttpListener" : "HttpsListener")!;
    listeners.push({ ListenerArn: arn, Port: l.port, Protocol: l.protocol, ...(l.sslPolicy ? { SslPolicy: l.sslPolicy } : {}) });
    const listRules = l.rules.map((r) => ({
      Priority: r.priority,
      IsDefault: r.priority == "default",
      // Reverse Conditions and Actions to prove normalization is order-independent while honoring Action.Order.
      Conditions: [...r.conditions].reverse().map(mapCondition),
      Actions: r.actions.map(mapAction).reverse(),
    }));
    rulesByArn.set(arn, listRules);
  }
  const albAttributes = [{ Key: "idle_timeout.timeout_seconds", Value: String(ALB_IDLE_TIMEOUT_SECONDS) }];
  return { ipPermissions, listeners, rulesByArn, albAttributes, physByLogical };
}
