// AWS Application Load Balancer front door (AWS SSO, deploy/hosts/aws/template.ts):
//   - regional ACM certificate for the app host (DNS-validated in Route 53);
//   - AlbFirewall (TCP 80/443 from the internet) and internet-facing ALB across `net.publicSubnets` (2 AZs);
//   - TargetGroup forwarding HTTP to EC2 CELLD_PORT with /api/health checks (only AlbFirewall may reach CELLD_PORT);
//   - HTTP :80 listener redirecting 301 to HTTPS :443;
//   - HTTPS :443 listener with default fixed 404 and 6 declarative rules — ZERO rules forward unauthenticated traffic:
//       1   X-Forwarded-Host: ?*                          -> fixed 400 (blocks host spoofing)
//       10  <app> GET|HEAD /auth/signed-out               -> fixed 200 text/html (SIGNED_OUT_HTML, 370 B <= 1,024)
//       20  <app> /api/*, /mcp*, /llms.txt, /d/*/files/*  -> authenticate-oidc (deny -> 401) -> forward
//       21  <app> Upgrade: websocket                      -> authenticate-oidc (deny -> 401) -> forward
//       22  <app> POST|PUT|PATCH|DELETE                   -> authenticate-oidc (deny -> 401) -> forward
//       30  <app> (remaining GET/HEAD pages)              -> authenticate-oidc (authenticate -> 302) -> forward
//   - Route 53 A alias record pointing `<app>` at the ALB.
//
// The documents' domain (`*.<pages>`) keeps the shared origin-less CloudFront PagesDistribution + GatePages/GatePagesSw
// functions built in template-pages.ts; the private agent listener (template-private.ts) stays unchanged alongside the ALB.
//
// Trap: CloudFormation AWS::ElasticLoadBalancingV2::ListenerRule rejects `{{resolve:ssm-secure:...}}` and requires
// AWS Secrets Manager (`{{resolve:secretsmanager:<secretId>:SecretString}}`). Each rule fits ALB's non-adjustable
// 5-condition-value and 5-wildcard quotas. `SessionTimeout` on ListenerRule is an Integer (seconds, max 604800).

import { ALB_COOKIE_PREFIX, ALB_SIGN_IN_DAYS_MAX, HEALTH, SIGNED_OUT_AT, SIGNED_OUT_HTML } from "../../../gate/alb.ts";
import { pagesEdgeResources } from "./template-pages";

type Json = Record<string, unknown>;
const ref = (name: string) => ({ Ref: name });
const att = (name: string, a: string) => ({ "Fn::GetAtt": [name, a] });
const tags = (stack: string, name: string) => [
  { Key: "erga", Value: stack },
  { Key: "Name", Value: `${stack}-${name}` },
];

/** Maximum characters AWS ALB allows in FixedResponseActionConfig.MessageBody. */
export const ALB_FIXED_BODY_MAX = 1024;
/** Non-adjustable AWS ALB quota: max condition values evaluated per listener rule. */
export const ALB_RULE_VALUES_MAX = 5;
/** Hard-coded HTTP header_read_timeout in celld v0.6.3 (closes idle keep-alive sockets at 30 s). */
export const CELLD_KEEP_ALIVE_SECONDS = 30;
/**
 * AWS ALB idle timeout in seconds: kept below CELLD_KEEP_ALIVE_SECONDS with a 5 s margin so ALB closes idle target
 * connections before celld does (preventing keep-alive reuse 502s).
 * Trap: every browser/bridge WebSocket pings every 15 s (client/live/socket.ts, client/shell/shell-room.ts,
 * page-runtime/room/collab.ts, bridge/core/*) so idle sockets stay open below this cutoff.
 */
export const ALB_IDLE_TIMEOUT_SECONDS = 25;

/**
 * AWS Secrets Manager secret name holding the OIDC client secret for an ALB front door (in the instance's region).
 * Trap: kept outside `/erga/<stack>/` and never granted to the EC2 machine role — CloudFormation resolves it into the
 * ALB listener rules via `{{resolve:secretsmanager:...}}`, and Erga's server never holds it.
 */
export const albIdpSecretName = (stack: string) => `erga-gate/${stack}/idp-secret`;

/** OIDC configuration passed to AWS ALB's native `authenticate-oidc` listener action. */
export interface AlbOidc {
  issuer: string;
  authorize: string;
  token: string;
  userinfo: string;
  clientId: string;
  /** Secrets Manager secret name or ARN resolved via CloudFormation dynamic reference. */
  secretId: string;
}

export interface AlbSpec {
  stack: string;
  app: string;
  appZone: string;
  celldPort: number;
  oidc: AlbOidc;
  /** The session's length, in hours (--recheck-hours): a person signs in again at its end. */
  sessionHours: number;
}

/** Network seam for the ALB: VPC ID and at least two public subnets across two availability zones. */
export interface AlbNetwork {
  vpc: unknown;
  publicSubnets: readonly unknown[];
}

const hostCondition = (app: string): Json => ({ Field: "host-header", HostHeaderConfig: { Values: [app] } });

/** Builds the two-step [authenticate-oidc (Order 1), forward (Order 2)] actions shared by every forwarding rule. */
function authenticatedForward(oidc: AlbOidc, sessionSeconds: number, onUnauthenticated: "deny" | "authenticate"): Json[] {
  return [
    {
      Type: "authenticate-oidc",
      Order: 1,
      AuthenticateOidcConfig: {
        Issuer: oidc.issuer,
        AuthorizationEndpoint: oidc.authorize,
        TokenEndpoint: oidc.token,
        UserInfoEndpoint: oidc.userinfo,
        ClientId: oidc.clientId,
        ClientSecret: `{{resolve:secretsmanager:${oidc.secretId}:SecretString}}`,
        Scope: "openid email profile",
        SessionCookieName: ALB_COOKIE_PREFIX,
        SessionTimeout: sessionSeconds,
        OnUnauthenticatedRequest: onUnauthenticated,
      },
    },
    {
      Type: "forward",
      Order: 2,
      TargetGroupArn: ref("TargetGroup"),
    },
  ];
}

/** Adds a second AZ public subnet attached to PublicRoutes so internet-facing ALB satisfies AWS's 2-AZ requirement. */
export function albSecondSubnet(stack: string): { resources: Json; subnet: unknown } {
  return {
    subnet: ref("PublicSubnet2"),
    resources: {
      PublicSubnet2: {
        Type: "AWS::EC2::Subnet",
        Properties: {
          VpcId: ref("Vpc"),
          CidrBlock: "10.80.2.0/24",
          AvailabilityZone: { "Fn::Select": [1, { "Fn::GetAZs": "" }] },
          Tags: tags(stack, "public-2"),
        },
      },
      PublicRoutesOf2: {
        Type: "AWS::EC2::SubnetRouteTableAssociation",
        Properties: { SubnetId: ref("PublicSubnet2"), RouteTableId: ref("PublicRoutes") },
      },
    },
  };
}

export function albFrontResources(spec: AlbSpec, net: AlbNetwork): { ingress: Json; resources: Json; outputs: Json } {
  if (net.publicSubnets.length < 2) throw new Error("AWS ALB requires at least 2 public subnets across 2 availability zones.");
  const most = ALB_SIGN_IN_DAYS_MAX * 24;
  if (!Number.isInteger(spec.sessionHours) || spec.sessionHours < 1 || spec.sessionHours > most)
    throw new Error(`ALB --recheck-hours must be an integer from 1 to ${most} (got ${spec.sessionHours}).`);
  if (SIGNED_OUT_HTML.length > ALB_FIXED_BODY_MAX)
    throw new Error(`SIGNED_OUT_HTML (${SIGNED_OUT_HTML.length} chars) exceeds ALB fixed-response limit (${ALB_FIXED_BODY_MAX}).`);

  const sessionSeconds = spec.sessionHours * 3600;
  const deny = authenticatedForward(spec.oidc, sessionSeconds, "deny");
  const auth = authenticatedForward(spec.oidc, sessionSeconds, "authenticate");

  const resources: Json = {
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
        Tags: tags(spec.stack, "alb"),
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
          { Key: "idle_timeout.timeout_seconds", Value: String(ALB_IDLE_TIMEOUT_SECONDS) },
          { Key: "routing.http.drop_invalid_header_fields.enabled", Value: "true" },
        ],
        Tags: tags(spec.stack, "alb"),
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
        Tags: tags(spec.stack, "tg"),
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
          {
            Type: "fixed-response",
            FixedResponseConfig: { StatusCode: "404", ContentType: "text/plain", MessageBody: "Not found" },
          },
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
          {
            Type: "fixed-response",
            FixedResponseConfig: { StatusCode: "400", ContentType: "text/plain", MessageBody: "Bad request" },
          },
        ],
      },
    },
    AlbRuleSignedOut: {
      Type: "AWS::ElasticLoadBalancingV2::ListenerRule",
      Properties: {
        ListenerArn: ref("HttpsListener"),
        Priority: 10,
        Conditions: [
          hostCondition(spec.app),
          { Field: "path-pattern", PathPatternConfig: { Values: [SIGNED_OUT_AT] } },
          { Field: "http-request-method", HttpRequestMethodConfig: { Values: ["GET", "HEAD"] } },
        ],
        Actions: [
          {
            Type: "fixed-response",
            FixedResponseConfig: { StatusCode: "200", ContentType: "text/html", MessageBody: SIGNED_OUT_HTML },
          },
        ],
      },
    },
    AlbRuleApiDeny: {
      Type: "AWS::ElasticLoadBalancingV2::ListenerRule",
      Properties: {
        ListenerArn: ref("HttpsListener"),
        Priority: 20,
        Conditions: [
          hostCondition(spec.app),
          { Field: "path-pattern", PathPatternConfig: { Values: ["/api/*", "/mcp*", "/llms.txt", "/d/*/files/*"] } },
        ],
        Actions: deny,
      },
    },
    AlbRuleWebsocketDeny: {
      Type: "AWS::ElasticLoadBalancingV2::ListenerRule",
      Properties: {
        ListenerArn: ref("HttpsListener"),
        Priority: 21,
        Conditions: [
          hostCondition(spec.app),
          { Field: "http-header", HttpHeaderConfig: { HttpHeaderName: "Upgrade", Values: ["websocket"] } },
        ],
        Actions: deny,
      },
    },
    AlbRuleMutationsDeny: {
      Type: "AWS::ElasticLoadBalancingV2::ListenerRule",
      Properties: {
        ListenerArn: ref("HttpsListener"),
        Priority: 22,
        Conditions: [
          hostCondition(spec.app),
          { Field: "http-request-method", HttpRequestMethodConfig: { Values: ["POST", "PUT", "PATCH", "DELETE"] } },
        ],
        Actions: deny,
      },
    },
    AlbRulePagesAuth: {
      Type: "AWS::ElasticLoadBalancingV2::ListenerRule",
      Properties: {
        ListenerArn: ref("HttpsListener"),
        Priority: 30,
        Conditions: [hostCondition(spec.app)],
        Actions: auth,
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
    ingress: { SourceSecurityGroupId: ref("AlbFirewall"), Description: "Application Load Balancer" },
    resources,
    outputs: {
      AlbArn: { Value: ref("Alb") },
      AlbDns: { Value: att("Alb", "DNSName") },
      AlbZoneId: { Value: att("Alb", "CanonicalHostedZoneID") },
    },
  };
}

/** Composes ALB app front door with shared origin-less CloudFront pages resources into a template Edge. */
export function albEdge(
  spec: AlbSpec,
  pages: { domain: string; zone: string; code: string; swCode: string },
  net: AlbNetwork
): { ingress: Json; role: Json[]; resources: Json; parameters: Json; outputs: Json } {
  const alb = albFrontResources(spec, net);
  return {
    ingress: alb.ingress,
    role: [],
    resources: {
      ...alb.resources,
      ...pagesEdgeResources({
        stack: spec.stack,
        pages: pages.domain,
        pagesZone: pages.zone,
        pagesCode: pages.code,
        pagesSwCode: pages.swCode,
      }),
    },
    parameters: {
      PagesCertificate: { Type: "String", Description: `The ACM certificate of *.${pages.domain}, in us-east-1` },
    },
    outputs: {
      AppHost: { Value: spec.app },
      PagesHost: { Value: pages.domain },
      ...alb.outputs,
    },
  };
}
