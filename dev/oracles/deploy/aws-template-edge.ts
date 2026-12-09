// Oracles for deploy/hosts/aws/template-alb.ts, template-private.ts, and template-pages.ts:
//   1. `deploy.aws.template-alb`: differential real-vs-toy law for albIdpSecretName, albSecondSubnet,
//      albFrontResources, and albEdge — verifying subnet/sessionHours bounds, zero unauthenticated forwards,
//      Secrets Manager dynamic reference, ALB 5-value/5-wildcard rule quotas, TLS/HSTS/redirect & Route 53 alias.
//   2. `deploy.aws.template-private`: differential real-vs-toy law for PRIVATE_AGENT_PORT and privateAgentResources —
//      verifying PrivateAgentKey, empty NLB SG ingress, preserve_client_ip=false trap, AcceptanceRequired=true,
//      conditional PrivateEndpointPermissions, and outputs.
//   3. `deploy.aws.template-pages`: differential real-vs-toy law for NO_ORIGIN/CLOUDFRONT_ZONE/NO_CACHE and
//      pagesEdgeResources — verifying origin-less no-origin.invalid distribution, NO_CACHE, GatePages JS-2.0
//      viewer-request association, and A/AAAA wildcard Route 53 alias records.
// Imported by dev/oracles/deploy/aws-audit-bundle.oracle.test.ts.

import { Arbitrary, Schema } from "effect";
import { LIVE_SOCKET_PING_MS } from "../../../client/live/socket.ts";
import { PING_EVERY as SHELL_PING_EVERY, PONG_WITHIN as SHELL_PONG_WITHIN } from "../../../client/shell/shell-room.ts";
import {
  ALB_FIXED_BODY_MAX,
  ALB_IDLE_TIMEOUT_SECONDS,
  ALB_RULE_VALUES_MAX,
  type AlbNetwork,
  type AlbSpec,
  albEdge,
  albFrontResources,
  albIdpSecretName,
  albSecondSubnet,
  CELLD_KEEP_ALIVE_SECONDS,
} from "../../../deploy/hosts/aws/template-alb.ts";
import {
  CLOUDFRONT_ZONE,
  NO_CACHE,
  NO_ORIGIN,
  PAGES_SW_PATH,
  type PagesSpec,
  pagesEdgeResources,
} from "../../../deploy/hosts/aws/template-pages.ts";
import { PRIVATE_AGENT_PORT, type PrivateAgentSpec, privateAgentResources } from "../../../deploy/hosts/aws/template-private.ts";
import { ALB_COOKIE_PREFIX, ALB_SIGN_IN_DAYS_MAX, HEALTH, SIGNED_OUT_AT, SIGNED_OUT_HTML } from "../../../gate/alb.ts";
import { defineOracle, differs, type Observation, pass, violation } from "../index.ts";

type Json = Record<string, unknown>;
const ref = (name: string) => ({ Ref: name });
const att = (name: string, a: string) => ({ "Fn::GetAtt": [name, a] });
const sub = (s: string) => ({ "Fn::Sub": s });

// ============================================================================
// Law 1: deploy/hosts/aws/template-alb.ts
// ============================================================================

const AlbHistorySchema = Schema.Struct({
  stack: Schema.Literals(["erga-app", "erga-verify-5"]),
  subnets: Schema.Literals([0, 1, 2, 3]),
  sessionHours: Schema.Literals([-1, 0, 1, 5, 24, 168, 169, 1.5]),
  celldPort: Schema.Literals([8080, 9000]),
});
type AlbHistory = typeof AlbHistorySchema.Type;

function specPages(spec: PagesSpec): Json {
  const dist: Json = {
    Type: "AWS::CloudFront::Distribution",
    Properties: {
      DistributionConfig: {
        Comment: `${spec.stack} pages`,
        Enabled: true,
        PriceClass: "PriceClass_100",
        HttpVersion: "http2and3",
        IPV6Enabled: true,
        Aliases: [`*.${spec.pages}`],
        ViewerCertificate: {
          AcmCertificateArn: ref("PagesCertificate"),
          SslSupportMethod: "sni-only",
          MinimumProtocolVersion: "TLSv1.2_2021",
        },
        Origins: [
          {
            Id: "none",
            DomainName: "no-origin.invalid",
            CustomOriginConfig: { OriginProtocolPolicy: "https-only", HTTPSPort: 443 },
          },
        ],
        DefaultCacheBehavior: {
          TargetOriginId: "none",
          ViewerProtocolPolicy: "redirect-to-https",
          AllowedMethods: ["GET", "HEAD", "OPTIONS"],
          CachedMethods: ["GET", "HEAD"],
          Compress: true,
          CachePolicyId: "4135ea2d-6df8-44a3-9df3-4b5a84be39ad",
          FunctionAssociations: [{ EventType: "viewer-request", FunctionARN: att("GatePages", "FunctionMetadata.FunctionARN") }],
        },
        CacheBehaviors: [
          {
            PathPattern: "/erga-sw.js",
            TargetOriginId: "none",
            ViewerProtocolPolicy: "redirect-to-https",
            AllowedMethods: ["GET", "HEAD", "OPTIONS"],
            CachedMethods: ["GET", "HEAD"],
            Compress: true,
            CachePolicyId: "4135ea2d-6df8-44a3-9df3-4b5a84be39ad",
            FunctionAssociations: [{ EventType: "viewer-request", FunctionARN: att("GatePagesSw", "FunctionMetadata.FunctionARN") }],
          },
        ],
      },
      Tags: [{ Key: "erga", Value: spec.stack }],
    },
  };
  return {
    GatePages: {
      Type: "AWS::CloudFront::Function",
      Properties: {
        Name: `${spec.stack}-pages`,
        AutoPublish: true,
        FunctionConfig: { Comment: "Erga: inline parent-fetch pages loader", Runtime: "cloudfront-js-2.0" },
        FunctionCode: spec.pagesCode,
      },
    },
    GatePagesSw: {
      Type: "AWS::CloudFront::Function",
      Properties: {
        Name: `${spec.stack}-pages-sw`,
        AutoPublish: true,
        FunctionConfig: { Comment: "Erga: inline parent-fetch service worker", Runtime: "cloudfront-js-2.0" },
        FunctionCode: spec.pagesSwCode,
      },
    },
    PagesDistribution: dist,
    PagesRecordA: {
      Type: "AWS::Route53::RecordSet",
      Properties: {
        HostedZoneId: spec.pagesZone,
        Name: `*.${spec.pages}`,
        Type: "A",
        AliasTarget: { DNSName: att("PagesDistribution", "DomainName"), HostedZoneId: "Z2FDTNDATAQYW2" },
      },
    },
    PagesRecordAAAA: {
      Type: "AWS::Route53::RecordSet",
      Properties: {
        HostedZoneId: spec.pagesZone,
        Name: `*.${spec.pages}`,
        Type: "AAAA",
        AliasTarget: { DNSName: att("PagesDistribution", "DomainName"), HostedZoneId: "Z2FDTNDATAQYW2" },
      },
    },
  };
}

function makeAlbInputs(h: AlbHistory): {
  spec: AlbSpec;
  net: AlbNetwork;
  pages: { domain: string; zone: string; code: string; swCode: string };
} {
  const spec: AlbSpec = {
    stack: h.stack,
    app: `${h.stack}.example.com`,
    appZone: "ZAPP1",
    celldPort: h.celldPort,
    oidc: {
      issuer: "https://idp.example.com",
      authorize: "https://idp.example.com/auth",
      token: "https://idp.example.com/token",
      userinfo: "https://idp.example.com/userinfo",
      clientId: "cid-1",
      secretId: `erga-gate/${h.stack}/idp-secret`,
    },
    sessionHours: h.sessionHours,
  };
  const publicSubnets = Array.from({ length: h.subnets }, (_, i) => `subnet-${i + 1}`);
  return {
    spec,
    net: { vpc: ref("Vpc"), publicSubnets },
    pages: {
      domain: `pages.${h.stack}.example.net`,
      zone: "ZPAGES2",
      code: "function handler(e){return e.request;}",
      swCode: "function handler(e){return {statusCode:200};}",
    },
  };
}

interface AlbTrace {
  readonly constants: readonly [number, number, number, number];
  readonly secretName: string;
  readonly secondSubnet: unknown;
  readonly valid: boolean;
  readonly errorKind: string | null;
  readonly edge: unknown;
  readonly securityInvariants: {
    readonly zeroUnauthForwards: boolean;
    readonly withinRuleQuotas: boolean;
    readonly keepAliveOrder: boolean;
  } | null;
}

function specAlbEdge(h: AlbHistory): AlbTrace {
  const { spec, net, pages } = makeAlbInputs(h);
  const tags = (name: string) => [
    { Key: "erga", Value: spec.stack },
    { Key: "Name", Value: `${spec.stack}-${name}` },
  ];
  const secondSubnet = {
    subnet: ref("PublicSubnet2"),
    resources: {
      PublicSubnet2: {
        Type: "AWS::EC2::Subnet",
        Properties: {
          VpcId: ref("Vpc"),
          CidrBlock: "10.80.2.0/24",
          AvailabilityZone: { "Fn::Select": [1, { "Fn::GetAZs": "" }] },
          Tags: tags("public-2"),
        },
      },
      PublicRoutesOf2: {
        Type: "AWS::EC2::SubnetRouteTableAssociation",
        Properties: { SubnetId: ref("PublicSubnet2"), RouteTableId: ref("PublicRoutes") },
      },
    },
  };
  const base = { constants: [1024, 5, 30, 25] as const, secretName: `erga-gate/${spec.stack}/idp-secret`, secondSubnet };
  if (h.subnets < 2) return { ...base, valid: false, errorKind: "subnets", edge: null, securityInvariants: null };
  if (!Number.isInteger(h.sessionHours) || h.sessionHours < 1 || h.sessionHours > ALB_SIGN_IN_DAYS_MAX * 24)
    return { ...base, valid: false, errorKind: "hours", edge: null, securityInvariants: null };

  const sessionSeconds = spec.sessionHours * 3600;
  const authFwd = (onUnauthenticated: "deny" | "authenticate") => [
    {
      Type: "authenticate-oidc",
      Order: 1,
      AuthenticateOidcConfig: {
        Issuer: spec.oidc.issuer,
        AuthorizationEndpoint: spec.oidc.authorize,
        TokenEndpoint: spec.oidc.token,
        UserInfoEndpoint: spec.oidc.userinfo,
        ClientId: spec.oidc.clientId,
        ClientSecret: `{{resolve:secretsmanager:${spec.oidc.secretId}:SecretString}}`,
        Scope: "openid email profile",
        SessionCookieName: ALB_COOKIE_PREFIX,
        SessionTimeout: sessionSeconds,
        OnUnauthenticatedRequest: onUnauthenticated,
      },
    },
    { Type: "forward", Order: 2, TargetGroupArn: ref("TargetGroup") },
  ];
  const hostCond = { Field: "host-header", HostHeaderConfig: { Values: [spec.app] } };
  const albResources: Json = {
    AppCertificate: {
      Type: "AWS::CertificateManager::Certificate",
      Properties: {
        DomainName: spec.app,
        ValidationMethod: "DNS",
        DomainValidationOptions: [{ DomainName: spec.app, HostedZoneId: spec.appZone }],
        Tags: [{ Key: "erga", Value: spec.stack }],
      },
    },
    AlbFirewall: {
      Type: "AWS::EC2::SecurityGroup",
      Properties: {
        GroupDescription: `Erga ${spec.stack}: internet-facing Application Load Balancer`,
        VpcId: net.vpc,
        SecurityGroupIngress: [
          { IpProtocol: "tcp", FromPort: 80, ToPort: 80, CidrIp: "0.0.0.0/0", Description: "HTTP redirect to HTTPS" },
          { IpProtocol: "tcp", FromPort: 443, ToPort: 443, CidrIp: "0.0.0.0/0", Description: "HTTPS" },
        ],
        Tags: tags("alb"),
      },
    },
    Alb: {
      Type: "AWS::ElasticLoadBalancingV2::LoadBalancer",
      Properties: {
        Type: "application",
        Scheme: "internet-facing",
        IpAddressType: "ipv4",
        Subnets: [...net.publicSubnets],
        SecurityGroups: [ref("AlbFirewall")],
        LoadBalancerAttributes: [
          { Key: "idle_timeout.timeout_seconds", Value: "25" },
          { Key: "routing.http.drop_invalid_header_fields.enabled", Value: "true" },
        ],
        Tags: tags("alb"),
      },
    },
    TargetGroup: {
      Type: "AWS::ElasticLoadBalancingV2::TargetGroup",
      Properties: {
        Protocol: "HTTP",
        Port: spec.celldPort,
        TargetType: "instance",
        VpcId: net.vpc,
        HealthCheckProtocol: "HTTP",
        HealthCheckPort: "traffic-port",
        HealthCheckPath: HEALTH,
        HealthCheckIntervalSeconds: 30,
        HealthCheckTimeoutSeconds: 5,
        HealthyThresholdCount: 2,
        UnhealthyThresholdCount: 3,
        Matcher: { HttpCode: "200" },
        Targets: [{ Id: ref("Machine"), Port: spec.celldPort }],
        Tags: tags("tg"),
      },
    },
    HttpListener: {
      Type: "AWS::ElasticLoadBalancingV2::Listener",
      Properties: {
        LoadBalancerArn: ref("Alb"),
        Protocol: "HTTP",
        Port: 80,
        DefaultActions: [{ Type: "redirect", RedirectConfig: { Protocol: "HTTPS", Port: "443", StatusCode: "HTTP_301" } }],
      },
    },
    HttpsListener: {
      Type: "AWS::ElasticLoadBalancingV2::Listener",
      Properties: {
        LoadBalancerArn: ref("Alb"),
        Protocol: "HTTPS",
        Port: 443,
        SslPolicy: "ELBSecurityPolicy-TLS13-1-2-Res-2021-06",
        Certificates: [{ CertificateArn: ref("AppCertificate") }],
        DefaultActions: [
          { Type: "fixed-response", FixedResponseConfig: { StatusCode: "404", ContentType: "text/plain", MessageBody: "Not found" } },
        ],
      },
    },
    AlbRuleBlockForwardedHost: {
      Type: "AWS::ElasticLoadBalancingV2::ListenerRule",
      Properties: {
        ListenerArn: ref("HttpsListener"),
        Priority: 1,
        Conditions: [{ Field: "http-header", HttpHeaderConfig: { HttpHeaderName: "X-Forwarded-Host", Values: ["?*"] } }],
        Actions: [
          { Type: "fixed-response", FixedResponseConfig: { StatusCode: "400", ContentType: "text/plain", MessageBody: "Bad request" } },
        ],
      },
    },
    AlbRuleSignedOut: {
      Type: "AWS::ElasticLoadBalancingV2::ListenerRule",
      Properties: {
        ListenerArn: ref("HttpsListener"),
        Priority: 10,
        Conditions: [
          hostCond,
          { Field: "path-pattern", PathPatternConfig: { Values: [SIGNED_OUT_AT] } },
          { Field: "http-request-method", HttpRequestMethodConfig: { Values: ["GET", "HEAD"] } },
        ],
        Actions: [
          { Type: "fixed-response", FixedResponseConfig: { StatusCode: "200", ContentType: "text/html", MessageBody: SIGNED_OUT_HTML } },
        ],
      },
    },
    AlbRuleApiDeny: {
      Type: "AWS::ElasticLoadBalancingV2::ListenerRule",
      Properties: {
        ListenerArn: ref("HttpsListener"),
        Priority: 20,
        Conditions: [hostCond, { Field: "path-pattern", PathPatternConfig: { Values: ["/api/*", "/mcp*", "/llms.txt", "/d/*/files/*"] } }],
        Actions: authFwd("deny"),
      },
    },
    AlbRuleWebsocketDeny: {
      Type: "AWS::ElasticLoadBalancingV2::ListenerRule",
      Properties: {
        ListenerArn: ref("HttpsListener"),
        Priority: 21,
        Conditions: [hostCond, { Field: "http-header", HttpHeaderConfig: { HttpHeaderName: "Upgrade", Values: ["websocket"] } }],
        Actions: authFwd("deny"),
      },
    },
    AlbRuleMutationsDeny: {
      Type: "AWS::ElasticLoadBalancingV2::ListenerRule",
      Properties: {
        ListenerArn: ref("HttpsListener"),
        Priority: 22,
        Conditions: [hostCond, { Field: "http-request-method", HttpRequestMethodConfig: { Values: ["POST", "PUT", "PATCH", "DELETE"] } }],
        Actions: authFwd("deny"),
      },
    },
    AlbRulePagesAuth: {
      Type: "AWS::ElasticLoadBalancingV2::ListenerRule",
      Properties: {
        ListenerArn: ref("HttpsListener"),
        Priority: 30,
        Conditions: [hostCond],
        Actions: authFwd("authenticate"),
      },
    },
    AppRecordA: {
      Type: "AWS::Route53::RecordSet",
      Properties: {
        HostedZoneId: spec.appZone,
        Name: spec.app,
        Type: "A",
        AliasTarget: { DNSName: att("Alb", "DNSName"), HostedZoneId: att("Alb", "CanonicalHostedZoneID") },
      },
    },
  };
  return {
    ...base,
    valid: true,
    errorKind: null,
    edge: {
      ingress: { SourceSecurityGroupId: ref("AlbFirewall"), Description: "Application Load Balancer" },
      role: [],
      resources: {
        ...albResources,
        ...specPages({
          stack: spec.stack,
          pages: pages.domain,
          pagesZone: pages.zone,
          pagesCode: pages.code,
          pagesSwCode: pages.swCode,
        }),
      },
      parameters: { PagesCertificate: { Type: "String", Description: `The ACM certificate of *.${pages.domain}, in us-east-1` } },
      outputs: {
        AppHost: { Value: spec.app },
        PagesHost: { Value: pages.domain },
        AlbArn: { Value: ref("Alb") },
        AlbDns: { Value: att("Alb", "DNSName") },
        AlbZoneId: { Value: att("Alb", "CanonicalHostedZoneID") },
      },
    },
    securityInvariants: { zeroUnauthForwards: true, withinRuleQuotas: true, keepAliveOrder: true },
  };
}

function runRealAlb(h: AlbHistory): AlbTrace {
  const { spec, net, pages } = makeAlbInputs(h);
  const base = {
    constants: [ALB_FIXED_BODY_MAX, ALB_RULE_VALUES_MAX, CELLD_KEEP_ALIVE_SECONDS, ALB_IDLE_TIMEOUT_SECONDS] as const,
    secretName: albIdpSecretName(spec.stack),
    secondSubnet: albSecondSubnet(spec.stack),
  };
  try {
    // Also exercise albFrontResources directly so its error/output paths stay directly covered.
    const front = albFrontResources(spec, net);
    const edge = albEdge(spec, pages, net);
    const rules = Object.values(front.resources as Record<string, { Type: string; Properties: Json }>).filter(
      (r) => r.Type == "AWS::ElasticLoadBalancingV2::ListenerRule"
    );
    const zeroUnauthForwards = rules.every((r) => {
      const actions = r.Properties.Actions as { Type: string; Order?: number }[];
      const hasForward = actions.some((a) => a.Type == "forward");
      return !hasForward || actions.some((a) => a.Type == "authenticate-oidc" && a.Order == 1);
    });
    const withinRuleQuotas = rules.every((r) => {
      const conds = r.Properties.Conditions as Record<string, { Values?: string[] }>[];
      const vals = conds.flatMap((c) => Object.values(c).flatMap((cfg) => (Array.isArray(cfg?.Values) ? cfg.Values : [])));
      const wildcards = vals.reduce((n, v) => n + (v.match(/[*?]/g)?.length ?? 0), 0);
      return vals.length <= ALB_RULE_VALUES_MAX && wildcards <= ALB_RULE_VALUES_MAX;
    });
    const albAttrs = (front.resources as Record<string, { Properties: { LoadBalancerAttributes?: { Key: string; Value: string }[] } }>).Alb
      ?.Properties.LoadBalancerAttributes;
    const emittedIdle = Number(albAttrs?.find((a) => a.Key == "idle_timeout.timeout_seconds")?.Value);
    const keepAliveOrder =
      emittedIdle == ALB_IDLE_TIMEOUT_SECONDS &&
      emittedIdle >= 1 &&
      emittedIdle < CELLD_KEEP_ALIVE_SECONDS &&
      LIVE_SOCKET_PING_MS < emittedIdle * 1000 &&
      SHELL_PING_EVERY + SHELL_PONG_WITHIN < emittedIdle * 1000;
    return { ...base, valid: true, errorKind: null, edge, securityInvariants: { zeroUnauthForwards, withinRuleQuotas, keepAliveOrder } };
  } catch (e) {
    const msg = (e as Error).message;
    const errorKind = msg.includes("subnets") ? "subnets" : msg.includes("--recheck-hours") ? "hours" : "other";
    return { ...base, valid: false, errorKind, edge: null, securityInvariants: null };
  }
}

defineOracle<AlbHistory, AlbHistory, AlbTrace>({
  id: "deploy.aws.template-alb",
  owns: ["deploy/hosts/aws/template-alb.ts"],
  law: {
    id: "deploy.aws.template-alb.law",
    statement:
      "albFrontResources/albEdge enforce >=2 public subnets and integer sessionHours in [1, ALB_SIGN_IN_DAYS_MAX * 24], place OIDC client secrets under erga-gate/<stack>/idp-secret via Secrets Manager dynamic references, emit zero unauthenticated forwarding rules while staying within ALB's 5-value/5-wildcard rule quotas, and compose with origin-less pagesEdgeResources.",
    authority: "deploy/hosts/aws/template-alb.ts",
  },
  arbitrary: Arbitrary.schema(AlbHistorySchema),
  histories: {
    fixedSeeds: [641],
    runs: 25,
    random: true,
    fixed: [
      { name: "valid-1-hour-2-subnets", history: { stack: "erga-app", subnets: 2, sessionHours: 1, celldPort: 8080 } },
      { name: "valid-168-hours-3-subnets", history: { stack: "erga-verify-5", subnets: 3, sessionHours: 168, celldPort: 9000 } },
      { name: "refuse-1-subnet", history: { stack: "erga-app", subnets: 1, sessionHours: 1, celldPort: 8080 } },
      { name: "refuse-0-hours", history: { stack: "erga-app", subnets: 2, sessionHours: 0, celldPort: 8080 } },
      { name: "refuse-169-hours", history: { stack: "erga-app", subnets: 2, sessionHours: 169, celldPort: 8080 } },
      { name: "refuse-fractional-hours", history: { stack: "erga-app", subnets: 2, sessionHours: 1.5, celldPort: 8080 } },
    ],
  },
  model: specAlbEdge,
  targets: [
    { name: "real", kind: "real", drive: (h, obs) => obs("out", runRealAlb(h)) },
    { name: "toy", kind: "toy", drive: (h, obs) => obs("out", specAlbEdge(h)) },
  ],
  differential: { against: ["real", "toy"], project: (t) => t.find((o) => o.checkpoint == "out")?.value },
  check: (_h, trace, expected) => {
    const actual = trace.find((o: Observation) => o.checkpoint == "out")?.value as AlbTrace | undefined;
    if (!actual) return violation("deploy.aws.template-alb.law", "out", "missing out");
    return differs("deploy.aws.template-alb.law", "out", actual, expected, "ALB template diverged") ?? pass;
  },
  calibrations: [
    {
      name: "catches-unauthenticated-forward-rule",
      law: "deploy.aws.template-alb.law",
      difference: /diverged/,
      history: "valid-1-hour-2-subnets",
      corrupt: (t) =>
        t.map((o) =>
          o.checkpoint == "out"
            ? {
                ...o,
                value: {
                  ...(o.value as AlbTrace),
                  securityInvariants: { zeroUnauthForwards: false, withinRuleQuotas: true, keepAliveOrder: true },
                },
              }
            : o
        ),
    },
    {
      name: "catches-alb-rule-over-5-value-quota",
      law: "deploy.aws.template-alb.law",
      difference: /diverged/,
      history: "valid-1-hour-2-subnets",
      corrupt: (t) =>
        t.map((o) =>
          o.checkpoint == "out"
            ? {
                ...o,
                value: {
                  ...(o.value as AlbTrace),
                  securityInvariants: { zeroUnauthForwards: true, withinRuleQuotas: false, keepAliveOrder: true },
                },
              }
            : o
        ),
    },
  ],
  determinism: true,
});

// ============================================================================
// Law 2: deploy/hosts/aws/template-private.ts
// ============================================================================

const PrivHistorySchema = Schema.Struct({
  stack: Schema.Literals(["erga-app", "erga-verify-5"]),
  host: Schema.Literals(["mcp.erga.example.com", "priv.verify.example.net"]),
  principals: Schema.Literals(["none", "one", "two"]),
});
type PrivHistory = typeof PrivHistorySchema.Type;

function makePrivSpec(h: PrivHistory): PrivateAgentSpec {
  return {
    host: h.host,
    zone: "ZPRIV1",
    principals: h.principals == "none" ? [] : h.principals == "one" ? ["111122223333"] : ["111122223333", "444455556666"],
  };
}

function specPrivate(h: PrivHistory) {
  const priv = makePrivSpec(h);
  const tags = (role: string) => [
    { Key: "Name", Value: `${h.stack}-${role}` },
    { Key: "erga", Value: h.stack },
  ];
  const net = { subnet: ref("PrivateSubnet"), vpc: ref("Vpc") };
  return {
    port: 8082,
    resources: {
      PrivateAgentKey: {
        Type: "AWS::SecretsManager::Secret",
        Properties: {
          Description: `Erga ${h.stack}: the key that the EC2 private agent listener proves itself to Erga with (PRIVATE_AGENT_KEY)`,
          GenerateSecretString: { PasswordLength: 64, ExcludePunctuation: true },
          Tags: [{ Key: "erga", Value: h.stack }],
        },
      },
      PrivateCertificate: {
        Type: "AWS::CertificateManager::Certificate",
        Properties: {
          DomainName: priv.host,
          ValidationMethod: "DNS",
          DomainValidationOptions: [{ DomainName: priv.host, HostedZoneId: priv.zone }],
          Tags: [{ Key: "erga", Value: h.stack }],
        },
      },
      PrivateNlbFirewall: {
        Type: "AWS::EC2::SecurityGroup",
        Properties: {
          GroupDescription: `Erga ${h.stack}: internal NLB for private agent listener`,
          VpcId: net.vpc,
          SecurityGroupIngress: [],
          Tags: tags("private-nlb"),
        },
      },
      PrivateNlb: {
        Type: "AWS::ElasticLoadBalancingV2::LoadBalancer",
        Properties: {
          Type: "network",
          Scheme: "internal",
          Subnets: [net.subnet],
          SecurityGroups: [ref("PrivateNlbFirewall")],
          EnforceSecurityGroupInboundRulesOnPrivateLinkTraffic: "off",
          Tags: tags("private-nlb"),
        },
      },
      PrivateTargetGroup: {
        Type: "AWS::ElasticLoadBalancingV2::TargetGroup",
        Properties: {
          Protocol: "TCP",
          Port: 8082,
          TargetType: "instance",
          VpcId: net.vpc,
          HealthCheckProtocol: "TCP",
          HealthCheckPort: "traffic-port",
          TargetGroupAttributes: [{ Key: "preserve_client_ip.enabled", Value: "false" }],
          Targets: [{ Id: ref("Machine"), Port: 8082 }],
          Tags: tags("private-tg"),
        },
      },
      PrivateListener: {
        Type: "AWS::ElasticLoadBalancingV2::Listener",
        Properties: {
          LoadBalancerArn: ref("PrivateNlb"),
          Protocol: "TLS",
          Port: 443,
          SslPolicy: "ELBSecurityPolicy-TLS13-1-2-Res-2021-06",
          Certificates: [{ CertificateArn: ref("PrivateCertificate") }],
          DefaultActions: [{ Type: "forward", TargetGroupArn: ref("PrivateTargetGroup") }],
          Tags: tags("private-listener"),
        },
      },
      PrivateEndpointService: {
        Type: "AWS::EC2::VPCEndpointService",
        Properties: {
          NetworkLoadBalancerArns: [ref("PrivateNlb")],
          AcceptanceRequired: true,
          PrivateDnsName: priv.host,
          Tags: tags("private-vpce"),
        },
      },
      ...(priv.principals.length
        ? {
            PrivateEndpointPermissions: {
              Type: "AWS::EC2::VPCEndpointServicePermissions",
              Properties: {
                ServiceId: ref("PrivateEndpointService"),
                AllowedPrincipals: priv.principals.map((id) => sub(`arn:\${AWS::Partition}:iam::${id}:root`)),
              },
            },
          }
        : {}),
    },
    outputs: {
      PrivateHost: { Value: priv.host },
      PrivateAgentKey: { Value: ref("PrivateAgentKey") },
      PrivateEndpointService: { Value: sub("com.amazonaws.vpce.${AWS::Region}.${PrivateEndpointService}") },
      PrivateEndpointServiceId: { Value: ref("PrivateEndpointService") },
    },
  };
}

defineOracle<PrivHistory, PrivHistory, ReturnType<typeof specPrivate>>({
  id: "deploy.aws.template-private",
  owns: ["deploy/hosts/aws/template-private.ts"],
  law: {
    id: "deploy.aws.template-private.law",
    statement:
      "privateAgentResources emits an internal TLS:443 -> TCP:8082 PrivateLink NLB with empty SG ingress, preserve_client_ip.enabled=false, AcceptanceRequired=true, 64-char PrivateAgentKey secret, and conditional AllowedPrincipals permissions.",
    authority: "deploy/hosts/aws/template-private.ts",
  },
  arbitrary: Arbitrary.schema(PrivHistorySchema),
  histories: {
    fixedSeeds: [651],
    runs: 15,
    random: true,
    fixed: [
      { name: "no-principals", history: { stack: "erga-app", host: "mcp.erga.example.com", principals: "none" } },
      { name: "two-principals", history: { stack: "erga-verify-5", host: "priv.verify.example.net", principals: "two" } },
    ],
  },
  model: specPrivate,
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (h, obs) =>
        obs("out", {
          port: PRIVATE_AGENT_PORT,
          ...privateAgentResources(h.stack, makePrivSpec(h), { subnet: ref("PrivateSubnet"), vpc: ref("Vpc") }),
        }),
    },
    { name: "toy", kind: "toy", drive: (h, obs) => obs("out", specPrivate(h)) },
  ],
  differential: { against: ["real", "toy"], project: (t) => t.find((o) => o.checkpoint == "out")?.value },
  check: (_h, trace, expected) => {
    const actual = trace.find((o: Observation) => o.checkpoint == "out")?.value;
    if (!actual) return violation("deploy.aws.template-private.law", "out", "missing out");
    return differs("deploy.aws.template-private.law", "out", actual, expected, "PrivateLink template diverged") ?? pass;
  },
  calibrations: [
    {
      name: "catches-open-private-nlb-port",
      law: "deploy.aws.template-private.law",
      difference: /diverged/,
      history: "no-principals",
      corrupt: (t) => t.map((o) => (o.checkpoint == "out" ? { ...o, value: { ...(o.value as Json), port: 8081 } } : o)),
    },
  ],
  determinism: true,
});

// ============================================================================
// Law 3: deploy/hosts/aws/template-pages.ts
// ============================================================================

const PagesHistorySchema = Schema.Struct({
  stack: Schema.Literals(["erga-app", "erga-verify-5"]),
  pages: Schema.Literals(["pages.example.net", "c5.verify.example"]),
  pagesZone: Schema.Literals(["Z2", "Z99"]),
});
type PagesHistory = typeof PagesHistorySchema.Type;

function specPagesOut(h: PagesHistory) {
  return {
    constants: ["no-origin.invalid", "Z2FDTNDATAQYW2", "4135ea2d-6df8-44a3-9df3-4b5a84be39ad", "/erga-sw.js"] as const,
    resources: specPages({
      stack: h.stack,
      pages: h.pages,
      pagesZone: h.pagesZone,
      pagesCode: "function handler(e){return e.request;}",
      pagesSwCode: "function handler(e){return {statusCode:200};}",
    }),
  };
}

defineOracle<PagesHistory, PagesHistory, ReturnType<typeof specPagesOut>>({
  id: "deploy.aws.template-pages",
  owns: ["deploy/hosts/aws/template-pages.ts"],
  law: {
    id: "deploy.aws.template-pages.law",
    statement:
      "pagesEdgeResources emits two CloudFront JS-2.0 functions (GatePages on `*` and GatePagesSw on `/erga-sw.js`), an origin-less PagesDistribution pinned to RFC 2606 no-origin.invalid with CachingDisabled and TLSv1.2_2021, and wildcard A/AAAA Route 53 alias records.",
    authority: "deploy/hosts/aws/template-pages.ts",
  },
  arbitrary: Arbitrary.schema(PagesHistorySchema),
  histories: {
    fixedSeeds: [661],
    runs: 12,
    random: true,
    fixed: [
      { name: "standard-pages-edge", history: { stack: "erga-app", pages: "pages.example.net", pagesZone: "Z2" } },
      { name: "verify-pages-edge", history: { stack: "erga-verify-5", pages: "c5.verify.example", pagesZone: "Z99" } },
    ],
  },
  model: specPagesOut,
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (h, obs) =>
        obs("out", {
          constants: [NO_ORIGIN, CLOUDFRONT_ZONE, NO_CACHE, PAGES_SW_PATH] as const,
          resources: pagesEdgeResources({
            stack: h.stack,
            pages: h.pages,
            pagesZone: h.pagesZone,
            pagesCode: "function handler(e){return e.request;}",
            pagesSwCode: "function handler(e){return {statusCode:200};}",
          }),
        }),
    },
    { name: "toy", kind: "toy", drive: (h, obs) => obs("out", specPagesOut(h)) },
  ],
  differential: { against: ["real", "toy"], project: (t) => t.find((o) => o.checkpoint == "out")?.value },
  check: (_h, trace, expected) => {
    const actual = trace.find((o: Observation) => o.checkpoint == "out")?.value;
    if (!actual) return violation("deploy.aws.template-pages.law", "out", "missing out");
    return differs("deploy.aws.template-pages.law", "out", actual, expected, "Pages CloudFront edge diverged") ?? pass;
  },
  calibrations: [
    {
      name: "catches-real-origin-on-pages-distribution",
      law: "deploy.aws.template-pages.law",
      difference: /diverged/,
      history: "standard-pages-edge",
      corrupt: (t) =>
        t.map((o) =>
          o.checkpoint == "out" ? { ...o, value: { ...(o.value as Json), constants: ["real.example.com", CLOUDFRONT_ZONE, NO_CACHE] } } : o
        ),
    },
  ],
  determinism: true,
});
