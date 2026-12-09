// The AWS infrastructure of one Erga instance, as CloudFormation templates: what `bun erga setup` writes into
// .erga/aws/ for the user to read and change, before it makes the stacks (deploy/hosts/aws/stack.ts). Pure: no network.
//
// The main stack, in the instance's region:
//   - the network: a new VPC with a private subnet for the machine and a public one for its way out (a NAT machine or a
//     NAT gateway), or a private subnet of a VPC the user names, which has its own way out;
//   - the machine (celld and Chrome, deploy/hosts/aws/machine.ts): no public address, and only CloudFront may reach its port;
//   - the bucket (celld's state, the releases, the programs), the KMS key (the bucket and the secrets), the role;
//   - the edge (what answers the internet): CloudFront, two distributions, the app's and the pages', each with the
//     machine as its VPC origin. With domains, a second stack in us-east-1 holds the ACM certificates, where CloudFront
//     needs them (certificatesTemplate). One of two:
//       cloudfront   nothing in front of Erga: the gate runs inside it (OAuth mode);
//       gate         the gate in front, with the organization's OIDC sign-in (SSO: gate/mounts/aws/cloudfront.ts):
//                    separate CloudFront Functions per behavior (sign-in, request check, response signer, and OAuth
//                    when enabled) with their KeyValueStore in the us-east-1 stack, and a regional Lambda Function URL
//                    with Origin Access Control in the main stack (replacing Lambda@Edge and the dummy S3 origin), plus
//                    the key that only the distributions and the machine know (GATE_KEY: the origin's header). It needs
//                    domains: the functions hold the app's host;
//   - with domains: the Route 53 records of the app's name and the pages' wildcard name.
//
// The structure follows the answers (the way out, the domains); the sizes and the machine image are the template's
// parameters, with defaults, which the user may change in the file.

import { EXCHANGE, FRONT, PATTERNS } from "../../../gate/core.ts";
import { albEdge, albIdpSecretName, albSecondSubnet, type AlbOidc } from "./template-alb";
import { PRIVATE_AGENT_PORT, privateAgentResources, type PrivateAgentSpec } from "./template-private";

export { albIdpSecretName, PRIVATE_AGENT_PORT, type AlbOidc };

/** The answers that shape an instance's stacks. */
export interface AwsShape {
  /** The instance's own name: the stack's, and every name in it. */
  stack: string;
  /** How the machine reaches the internet (the model APIs, sign-in): a NAT machine, a NAT gateway, or the user's VPC. */
  egress: { kind: "nat-instance" } | { kind: "nat-gateway" } | { kind: "vpc"; vpcId: string; subnetId: string };
  /** The domains, each with its Route 53 hosted zone; none: CloudFront's own names (the pages on one shared name). */
  domains: { app: string; appZone: string; pages: string; pagesZone: string } | null;
  /**
   * What answers the internet: CloudFront, with the region's origin-facing prefix list
   * (com.amazonaws.global.cloudfront.origin-facing). `gate`: the gate in front, built for this instance; it needs
   * domains.
   */
  edge:
    | { kind: "cloudfront"; prefixList: string; pagesFunction?: string }
    | { kind: "gate"; prefixList: string; code: GateCode }
    | { kind: "alb"; oidc: AlbOidc; signInDays: number; pagesFunction: string };
  /**
   * Optional private agent path (AWS PrivateLink): internal NLB with regional ACM cert, VPC Endpoint Service allowing
   * configured consumer AWS accounts, and EC2 private agent listener on PRIVATE_AGENT_PORT. Only with edge.kind == "gate".
   */
  privateAgent?: PrivateAgentSpec;
}

/** The organization's OIDC sign-in, as its issuer publishes it (/.well-known/openid-configuration), and Erga's client there. */
export interface Oidc {
  issuer: string;
  authorize: string;
  token: string;
  /** UserInfo endpoint, required by AWS ALB's native `authenticate-oidc` action. */
  userinfo?: string;
  /** Its own sign-out (end_session_endpoint), where it publishes one: a sign-out goes on to it (gate/core.ts, Idp.end). */
  end?: string;
  /** Query parameter for the return address on `end` (default `post_logout_redirect_uri`, e.g. `logout_uri`). */
  logoutParam?: string;
  clientId: string;
}

/** The gate's CloudFront Functions, by the part of the gate each is (gate/build.ts). `agents` is only deployed when OAuth is on. */
export const GATE_PARTS = ["edge", "agents", "request", "response"] as const;
export type GatePart = (typeof GATE_PARTS)[number];
/** Each one's name in the us-east-1 stack, and of the main stack's parameter that takes its ARN. */
export const GATE_FUNCTIONS = { edge: "GateEdge", agents: "GateAgents", request: "GateRequest", response: "GateResponse" } as const;
/**
 * CloudFormation's limit on a template that a command sends (--template-body). The gate's code is most of the
 * us-east-1 stack's template: up to four functions of 10 KB at most each. So templates with gate code are written
 * with no indentation.
 */
export const TEMPLATE_MAX = 51_200;
/**
 * The gate's code for one instance (deploy/hosts/aws/gate.ts builds it: the settings are in the code, since CloudFront
 * Functions have no environment variables): each CloudFront Function, the regional callback Lambda Function URL code,
 * and (when OAuth is enabled) the regional OAuth Lambda Function URL code.
 */
export interface GateCode {
  functions: { edge: string; request: string; response: string; agents?: string };
  /** Inline CloudFront Function serving the documents' parent-fetch loader and /erga-sw.js with no S3 and no origin. */
  pages: string;
  lambda: string;
  oauthLambda?: string;
}
/** RFC 2606 unroutable placeholder origin for the origin-less PagesDistribution (GatePages answers 100% of requests at the edge). */
export const NO_ORIGIN = "no-origin.invalid";
/** Which CloudFront Function parts are present in `code`. */
export const gatePartsOf = (code: GateCode): GatePart[] => GATE_PARTS.filter((part) => code.functions[part] != null);

/** The port celld answers on, on the machine. Only CloudFront reaches it. */
export const CELLD_PORT = 8080;
/** Where the instance's secrets are in Parameter Store: /erga/<stack>/<NAME>. */
export const paramPath = (stack: string) => `/erga/${stack}/`;
/**
 * The parameters' folder, as the machine asks for it and as its role allows it. Trap: IAM compares the path as it is
 * given: with a "/" at its end it is another resource, and AWS refuses the machine.
 */
export const paramFolder = (stack: string) => paramPath(stack).slice(0, -1);
/**
 * The parameter (Parameter Store, a SecureString, in the instance's region) that holds the secret of Erga's client at
 * the organization's sign-in: the user who has the secret stores it there (setup's page), and only the gate's regional
 * callback Lambda reads it. It is never in a file, a template or a chat. Trap: it is not in the stack's folder
 * (paramFolder): the machine loads every parameter of that folder into the Worker's settings, and Erga never holds
 * this secret.
 */
export const idpSecretParam = (stack: string) => `/erga-gate/${stack}/idp-secret`;
/**
 * What the NAT machine runs at each start (cloud-init runs a plain script at the first start only: then a change to
 * this script would do nothing, and a script that failed would never run again). Each step is safe to do again.
 * Trap: on a t4g.nano (512 MB), the kernel stopped dnf even with the swap file. Amazon Linux gives a machine under
 * 800 MB a swap in RAM (zram), which the kernel fills first, and the agents of Systems Manager use RAM too. A t4g.micro
 * (1 GB) has no zram, and dnf fits: so NatType is a t4g.micro, never smaller.
 */
export const NAT_USER_DATA = [
  'Content-Type: multipart/mixed; boundary="//"',
  "MIME-Version: 1.0",
  "",
  "--//",
  "Content-Type: text/cloud-config",
  "",
  "#cloud-config",
  "cloud_final_modules:",
  "  - [scripts-user, always]",
  "",
  "--//",
  "Content-Type: text/x-shellscript",
  "",
  "#!/bin/bash",
  "set -euo pipefail",
  "if ! rpm -q iptables-services > /dev/null; then",
  "  swapoff /swap 2> /dev/null || true",
  "  dd if=/dev/zero of=/swap bs=1M count=1024 status=none && chmod 600 /swap && mkswap -q /swap && swapon /swap",
  "  dnf install -y -q iptables-services",
  "  swapoff /swap && rm /swap",
  "fi",
  "echo 'net.ipv4.ip_forward = 1' > /etc/sysctl.d/90-nat.conf && sysctl -q -p /etc/sysctl.d/90-nat.conf",
  "dev=$(ip route show default | awk '{print $5; exit}')",
  'rule="POSTROUTING -o $dev -s 10.80.0.0/16 -j MASQUERADE"',
  "iptables -t nat -C $rule 2> /dev/null || iptables -t nat -A $rule",
  "iptables -F FORWARD && service iptables save && systemctl enable --now iptables",
  "--//--",
  "",
].join("\n");

/** CloudFront's managed origin request policy AllViewer: the viewer's Host, headers, cookies and query to the origin. */
const ALL_VIEWER = "216adef6-5c7f-47e4-b989-5492eafa07d3";
/** CloudFront's managed cache policy CachingDisabled: the gate's own answers are never a cache's. */
const NO_CACHE = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad";
/** Route 53's hosted zone of every CloudFront distribution, for an alias record. */
const CLOUDFRONT_ZONE = "Z2FDTNDATAQYW2";

/**
 * The viewer-request function: X-Forwarded-Host is the Host the viewer asked for.
 * Trap: not X-Forwarded-Proto. CloudFront refuses a function that writes it, with a 502 for each request ("The
 * CloudFront function tried to add a disallowed header": seen on a real distribution, 2026-11-18), and it removes
 * that header from the viewer's request and from the origin's custom headers too. The server needs no header for the
 * scheme: a deployed server's address is https (shared/http.ts, overHttps).
 */
const FORWARDED = `function handler(event) {
  var r = event.request;
  r.headers["x-forwarded-host"] = { value: r.headers.host.value };
  return r;
}
`;

type Json = Record<string, unknown>;
const ref = (name: string) => ({ Ref: name });
const att = (name: string, a: string) => ({ "Fn::GetAtt": [name, a] });
const sub = (s: string) => ({ "Fn::Sub": s });
const tags = (stack: string, name: string) => [
  { Key: "erga", Value: stack },
  { Key: "Name", Value: `${stack}-${name}` },
];

/** The network: the subnet the machine is in, the public subnets (2 AZs for ALB), and the resources that make it. */
function network(s: AwsShape): { subnet: unknown; vpc: unknown; publicSubnets: unknown[]; resources: Json } {
  if (s.egress.kind == "vpc") {
    if (s.edge.kind == "alb") throw new Error("ALB uses Erga's own two-zone network in v1 (bring-your-own VPC is not supported yet).");
    return { subnet: s.egress.subnetId, vpc: s.egress.vpcId, publicSubnets: [], resources: {} };
  }
  const az = { "Fn::Select": [0, { "Fn::GetAZs": "" }] };
  const r: Json = {
    Vpc: {
      Type: "AWS::EC2::VPC",
      Properties: { CidrBlock: "10.80.0.0/16", EnableDnsSupport: true, EnableDnsHostnames: true, Tags: tags(s.stack, "vpc") },
    },
    // CloudFront's VPC origins need an internet gateway in the VPC; the NAT's way out uses it too.
    Gateway: { Type: "AWS::EC2::InternetGateway", Properties: { Tags: tags(s.stack, "gateway") } },
    GatewayAttachment: { Type: "AWS::EC2::VPCGatewayAttachment", Properties: { VpcId: ref("Vpc"), InternetGatewayId: ref("Gateway") } },
    PublicSubnet: {
      Type: "AWS::EC2::Subnet",
      Properties: { VpcId: ref("Vpc"), CidrBlock: "10.80.0.0/24", AvailabilityZone: az, Tags: tags(s.stack, "public") },
    },
    PrivateSubnet: {
      Type: "AWS::EC2::Subnet",
      Properties: { VpcId: ref("Vpc"), CidrBlock: "10.80.1.0/24", AvailabilityZone: az, Tags: tags(s.stack, "private") },
    },
    PublicRoutes: { Type: "AWS::EC2::RouteTable", Properties: { VpcId: ref("Vpc"), Tags: tags(s.stack, "public") } },
    PublicDefault: {
      Type: "AWS::EC2::Route",
      DependsOn: "GatewayAttachment",
      Properties: { RouteTableId: ref("PublicRoutes"), DestinationCidrBlock: "0.0.0.0/0", GatewayId: ref("Gateway") },
    },
    PublicRoutesOf: {
      Type: "AWS::EC2::SubnetRouteTableAssociation",
      Properties: { SubnetId: ref("PublicSubnet"), RouteTableId: ref("PublicRoutes") },
    },
    PrivateRoutes: { Type: "AWS::EC2::RouteTable", Properties: { VpcId: ref("Vpc"), Tags: tags(s.stack, "private") } },
    PrivateRoutesOf: {
      Type: "AWS::EC2::SubnetRouteTableAssociation",
      Properties: { SubnetId: ref("PrivateSubnet"), RouteTableId: ref("PrivateRoutes") },
    },
    // The bucket without the NAT: S3's gateway endpoint costs nothing.
    S3Endpoint: {
      Type: "AWS::EC2::VPCEndpoint",
      Properties: {
        VpcId: ref("Vpc"),
        ServiceName: sub("com.amazonaws.${AWS::Region}.s3"),
        VpcEndpointType: "Gateway",
        RouteTableIds: [ref("PrivateRoutes")],
      },
    },
  };
  if (s.egress.kind == "nat-gateway") {
    r.NatAddress = { Type: "AWS::EC2::EIP", DependsOn: "GatewayAttachment", Properties: { Domain: "vpc", Tags: tags(s.stack, "nat") } };
    r.Nat = {
      Type: "AWS::EC2::NatGateway",
      Properties: { AllocationId: att("NatAddress", "AllocationId"), SubnetId: ref("PublicSubnet"), Tags: tags(s.stack, "nat") },
    };
    r.PrivateDefault = {
      Type: "AWS::EC2::Route",
      Properties: { RouteTableId: ref("PrivateRoutes"), DestinationCidrBlock: "0.0.0.0/0", NatGatewayId: ref("Nat") },
    };
  } else {
    // A small machine that forwards the private subnet's traffic out (Amazon Linux, iptables), in the public subnet.
    r.NatFirewall = {
      Type: "AWS::EC2::SecurityGroup",
      Properties: {
        GroupDescription: "Erga NAT: traffic from the VPC only",
        VpcId: ref("Vpc"),
        SecurityGroupIngress: [{ IpProtocol: "-1", CidrIp: "10.80.0.0/16" }],
        Tags: tags(s.stack, "nat"),
      },
    };
    r.Nat = {
      Type: "AWS::EC2::Instance",
      DependsOn: "PublicDefault",
      Properties: {
        ImageId: ref("MachineImage"),
        InstanceType: ref("NatType"),
        SourceDestCheck: false,
        MetadataOptions: { HttpTokens: "required", HttpEndpoint: "enabled" },
        NetworkInterfaces: [
          { DeviceIndex: "0", SubnetId: ref("PublicSubnet"), AssociatePublicIpAddress: true, GroupSet: [ref("NatFirewall")] },
        ],
        UserData: { "Fn::Base64": NAT_USER_DATA },
        Tags: tags(s.stack, "nat"),
      },
    };
    r.PrivateDefault = {
      Type: "AWS::EC2::Route",
      Properties: { RouteTableId: ref("PrivateRoutes"), DestinationCidrBlock: "0.0.0.0/0", InstanceId: ref("Nat") },
    };
  }
  const publicSubnets: unknown[] = [ref("PublicSubnet")];
  if (s.edge.kind == "alb") {
    const second = albSecondSubnet(s.stack);
    Object.assign(r, second.resources);
    publicSubnets.push(second.subnet);
  }
  return { subnet: ref("PrivateSubnet"), vpc: ref("Vpc"), publicSubnets, resources: r };
}

const ALL_METHODS = ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"];
const functionArn = (name: string) => att(name, "FunctionMetadata.FunctionARN");

/**
 * A behavior of a distribution with the gate in front: `part` is the gate's CloudFront Function on its viewer request
 * (the main stack's parameter with its ARN), and the gate's response function is on every viewer response (it signs,
 * and removes Erga's own headers to the gate). `own`: one of the gate's own paths, whose answers no cache keeps.
 * `target`: "machine" (VPC origin), "gate" (regional callback Lambda Function URL with OAC), or "gate-oauth"
 * (regional OAuth Lambda Function URL, only when OAuth is enabled).
 */
const gated = (part: "edge" | "agents" | "request", o: { own?: boolean; target?: "machine" | "gate" | "gate-oauth" } = {}): Json => {
  const target = o.target ?? "machine";
  return {
    TargetOriginId: target,
    ViewerProtocolPolicy: "redirect-to-https",
    AllowedMethods: ALL_METHODS,
    CachedMethods: ["GET", "HEAD"],
    Compress: !o.own,
    CachePolicyId: o.own ? NO_CACHE : ref("CachePolicy"),
    // Regional Lambda Function URL origins receive only x-erga-exchange (never the viewer's Host, cookies or query).
    OriginRequestPolicyId: target == "machine" ? ALL_VIEWER : ref("GateOriginPolicy"),
    FunctionAssociations: [
      { EventType: "viewer-request", FunctionARN: ref(GATE_FUNCTIONS[part]) },
      { EventType: "viewer-response", FunctionARN: ref(GATE_FUNCTIONS.response) },
    ],
  };
};

/** Extracts the hostname from a Lambda Function URL (`https://<id>.lambda-url.<region>.on.aws/`). */
const urlDomain = (urlResource: string) => ({ "Fn::Select": [2, { "Fn::Split": ["/", att(urlResource, "FunctionUrl")] }] });

/**
 * A distribution for the machine: the app's (its name, or CloudFront's own), or the pages' (a wildcard, or one shared
 * name). `gate`: with the gate in front. Each of its parts has its own paths (gate/mounts/aws/cloudfront.ts); the
 * callback and (when OAuth is enabled) the OAuth endpoints are the app's only, routed to regional Lambda Function URLs.
 * Each request that goes on to the machine carries the key that only the distributions and the machine know (the
 * origin's header, which replaces any header of that name from a viewer): CloudFormation reads it from the stack's
 * secret, and it is in no file.
 */
function distribution(s: AwsShape, which: "App" | "Pages", gate: boolean): Json {
  const alias = s.domains ? (which == "App" ? s.domains.app : `*.${s.domains.pages}`) : null;
  const app = which == "App";
  const hasOauth = s.edge.kind == "gate" && !!s.edge.code.functions.agents && !!s.edge.code.oauthLambda;
  const frontHeader = [{ HeaderName: FRONT, HeaderValue: sub("{{resolve:secretsmanager:${GateKey}:SecretString}}") }];
  return {
    Type: "AWS::CloudFront::Distribution",
    Properties: {
      DistributionConfig: {
        Comment: `${s.stack} ${which.toLowerCase()}`,
        Enabled: true,
        PriceClass: "PriceClass_100",
        HttpVersion: "http2and3",
        IPV6Enabled: true,
        ...(alias
          ? {
              Aliases: [alias],
              ViewerCertificate: {
                AcmCertificateArn: ref(`${which}Certificate`),
                SslSupportMethod: "sni-only",
                MinimumProtocolVersion: "TLSv1.2_2021",
              },
            }
          : { ViewerCertificate: { CloudFrontDefaultCertificate: true } }),
        Origins: [
          {
            Id: "machine",
            DomainName: att("Machine", "PrivateDnsName"),
            VpcOriginConfig: { VpcOriginId: att("Origin", "Id"), OriginReadTimeout: 60, OriginKeepaliveTimeout: 5 },
            ...(gate ? { OriginCustomHeaders: frontHeader } : {}),
          },
          ...(gate && app
            ? [
                {
                  Id: "gate",
                  DomainName: urlDomain("GateLambdaUrl"),
                  OriginAccessControlId: att("GateLambdaOac", "Id"),
                  CustomOriginConfig: { OriginProtocolPolicy: "https-only", HTTPSPort: 443 },
                },
                ...(hasOauth
                  ? [
                      {
                        Id: "gate-oauth",
                        DomainName: urlDomain("GateOauthUrl"),
                        CustomOriginConfig: { OriginProtocolPolicy: "https-only", HTTPSPort: 443 },
                        OriginCustomHeaders: frontHeader,
                      },
                    ]
                  : []),
              ]
            : []),
        ],
        ...(gate
          ? {
              DefaultCacheBehavior: gated("request"),
              // Each part's paths are the gate's own to say (gate/core.ts, PATTERNS): no path is named here.
              CacheBehaviors: [
                ...PATTERNS.edge.map((PathPattern) => ({ PathPattern, ...gated("edge", { own: true, target: app ? "gate" : "machine" }) })),
                ...(app && hasOauth
                  ? [
                      ...PATTERNS.forms.map((PathPattern) => ({
                        PathPattern,
                        ...gated("agents", { own: true, target: "gate-oauth" }),
                      })),
                      ...PATTERNS.fixed.map((PathPattern) => ({ PathPattern, ...gated("agents", { own: true }) })),
                    ]
                  : []),
              ],
            }
          : {
              DefaultCacheBehavior: {
                TargetOriginId: "machine",
                ViewerProtocolPolicy: "redirect-to-https",
                AllowedMethods: ALL_METHODS,
                CachedMethods: ["GET", "HEAD"],
                Compress: true,
                CachePolicyId: ref("CachePolicy"),
                OriginRequestPolicyId: ALL_VIEWER,
                FunctionAssociations: [{ EventType: "viewer-request", FunctionARN: functionArn("Forwarded") }],
              },
            }),
      },
      Tags: [{ Key: "erga", Value: s.stack }],
    },
  };
}

/**
 * Origin-less documents' distribution (`PagesDistribution`): one inline CloudFront Function (`GatePages`) serves the
 * public parent-fetch loader HTML and `/erga-sw.js` with zero cookies and returns 403 for direct files, with no S3
 * bucket, no VPC origin, and no origin secret. CloudFront requires one origin entry structurally; `NO_ORIGIN` is never
 * contacted because `GatePages` returns a generated response for every viewer request.
 */
function pagesDistribution(s: AwsShape): Json {
  const alias = s.domains ? `*.${s.domains.pages}` : null;
  return {
    Type: "AWS::CloudFront::Distribution",
    Properties: {
      DistributionConfig: {
        Comment: `${s.stack} pages`,
        Enabled: true,
        PriceClass: "PriceClass_100",
        HttpVersion: "http2and3",
        IPV6Enabled: true,
        ...(alias
          ? {
              Aliases: [alias],
              ViewerCertificate: {
                AcmCertificateArn: ref("PagesCertificate"),
                SslSupportMethod: "sni-only",
                MinimumProtocolVersion: "TLSv1.2_2021",
              },
            }
          : { ViewerCertificate: { CloudFrontDefaultCertificate: true } }),
        Origins: [
          {
            Id: "none",
            DomainName: NO_ORIGIN,
            CustomOriginConfig: { OriginProtocolPolicy: "https-only", HTTPSPort: 443 },
          },
        ],
        DefaultCacheBehavior: {
          TargetOriginId: "none",
          ViewerProtocolPolicy: "redirect-to-https",
          AllowedMethods: ["GET", "HEAD", "OPTIONS"],
          CachedMethods: ["GET", "HEAD"],
          Compress: true,
          CachePolicyId: NO_CACHE,
          FunctionAssociations: [{ EventType: "viewer-request", FunctionARN: functionArn("GatePages") }],
        },
      },
      Tags: [{ Key: "erga", Value: s.stack }],
    },
  };
}

/** The main stack's template. */
export function stackTemplate(s: AwsShape): Json {
  if (s.privateAgent && s.edge.kind == "cloudfront")
    throw new Error("The private agent listener requires the gate in front (--sign-in sso).");
  const net = network(s);
  const edge =
    s.edge.kind == "alb"
      ? (() => {
          if (!s.domains) throw new Error("The ALB front door needs domains for the app and documents' pages.");
          return albEdge(
            {
              stack: s.stack,
              app: s.domains.app,
              appZone: s.domains.appZone,
              celldPort: CELLD_PORT,
              oidc: s.edge.oidc,
              signInDays: s.edge.signInDays,
            },
            s.domains.pages,
            net,
            pagesEdgeResources(s, s.edge.pagesFunction)
          );
        })()
      : cloudFront(s, s.edge.prefixList, s.edge.kind == "gate");
  const priv = s.privateAgent ? privateAgentResources(s.stack, s.privateAgent, net) : null;
  const role = att("Role", "Arn");
  const resources: Json = {
    ...net.resources,
    Key: {
      Type: "AWS::KMS::Key",
      Properties: {
        Description: `Erga ${s.stack}: the bucket and the secrets`,
        EnableKeyRotation: true,
        KeyPolicy: {
          Version: "2012-10-17",
          Statement: [
            {
              Sid: "The account's admins manage it",
              Effect: "Allow",
              Principal: { AWS: sub("arn:${AWS::Partition}:iam::${AWS::AccountId}:root") },
              Action: [
                "kms:Create*",
                "kms:Describe*",
                "kms:Enable*",
                "kms:List*",
                "kms:Put*",
                "kms:Update*",
                "kms:Revoke*",
                "kms:Disable*",
                "kms:Get*",
                "kms:Delete*",
                "kms:TagResource",
                "kms:UntagResource",
                "kms:ScheduleKeyDeletion",
                "kms:CancelKeyDeletion",
              ],
              Resource: "*",
            },
            {
              Sid: "The machine uses it",
              Effect: "Allow",
              Principal: { AWS: role },
              Action: ["kms:Encrypt", "kms:Decrypt", "kms:GenerateDataKey*", "kms:DescribeKey"],
              Resource: "*",
            },
            {
              Sid: "The admins use it only in Parameter Store (the secrets) and S3 (the uploads)",
              Effect: "Allow",
              Principal: { AWS: sub("arn:${AWS::Partition}:iam::${AWS::AccountId}:root") },
              Action: ["kms:Encrypt", "kms:GenerateDataKey*"],
              Resource: "*",
              Condition: {
                StringEquals: { "kms:ViaService": [sub("ssm.${AWS::Region}.amazonaws.com"), sub("s3.${AWS::Region}.amazonaws.com")] },
              },
            },
          ],
        },
        Tags: [{ Key: "erga", Value: s.stack }],
      },
    },
    KeyAlias: { Type: "AWS::KMS::Alias", Properties: { AliasName: `alias/erga-${s.stack}`, TargetKeyId: ref("Key") } },
    Bucket: {
      Type: "AWS::S3::Bucket",
      DeletionPolicy: "Retain",
      UpdateReplacePolicy: "Retain",
      Properties: {
        BucketEncryption: {
          ServerSideEncryptionConfiguration: [
            { ServerSideEncryptionByDefault: { SSEAlgorithm: "aws:kms", KMSMasterKeyID: att("Key", "Arn") }, BucketKeyEnabled: true },
          ],
        },
        PublicAccessBlockConfiguration: {
          BlockPublicAcls: true,
          IgnorePublicAcls: true,
          BlockPublicPolicy: true,
          RestrictPublicBuckets: true,
        },
        OwnershipControls: { Rules: [{ ObjectOwnership: "BucketOwnerEnforced" }] },
        Tags: [{ Key: "erga", Value: s.stack }],
      },
    },
    ...(s.edge.kind == "gate" ? gateLambdaResources(s.stack, s.edge.code) : {}),
    // Only the machine reads what is in it: the documents, the database, the secrets in a release's settings.
    BucketPolicy: {
      Type: "AWS::S3::BucketPolicy",
      Properties: {
        Bucket: ref("Bucket"),
        PolicyDocument: {
          Version: "2012-10-17",
          Statement: [
            {
              Sid: "Only the machine reads",
              Effect: "Deny",
              Principal: "*",
              Action: ["s3:GetObject", "s3:GetObjectVersion"],
              Resource: sub("${Bucket.Arn}/*"),
              Condition: { ArnNotEquals: { "aws:PrincipalArn": role } },
            },
            {
              Sid: "TLS only",
              Effect: "Deny",
              Principal: "*",
              Action: "s3:*",
              Resource: [att("Bucket", "Arn"), sub("${Bucket.Arn}/*")],
              Condition: { Bool: { "aws:SecureTransport": "false" } },
            },
          ],
        },
      },
    },
    // The machine's role: its bucket, its secrets, and Systems Manager (each deploy's commands; a shell with no SSH).
    Role: {
      Type: "AWS::IAM::Role",
      Properties: {
        AssumeRolePolicyDocument: {
          Version: "2012-10-17",
          Statement: [{ Effect: "Allow", Principal: { Service: "ec2.amazonaws.com" }, Action: "sts:AssumeRole" }],
        },
        ManagedPolicyArns: [sub("arn:${AWS::Partition}:iam::aws:policy/AmazonSSMManagedInstanceCore")],
        Policies: [
          {
            PolicyName: "erga",
            PolicyDocument: {
              Version: "2012-10-17",
              Statement: [
                // The bucket by its name's start, as CloudFormation names it (<stack>-bucket-<random>): a reference to
                // the bucket itself would make a loop (the bucket's key names this role).
                {
                  Effect: "Allow",
                  Action: "s3:*",
                  Resource: [
                    sub("arn:${AWS::Partition}:s3:::${AWS::StackName}-bucket-*"),
                    sub("arn:${AWS::Partition}:s3:::${AWS::StackName}-bucket-*/*"),
                  ],
                },
                {
                  Effect: "Allow",
                  Action: "ssm:GetParametersByPath",
                  Resource: sub(`arn:\${AWS::Partition}:ssm:\${AWS::Region}:\${AWS::AccountId}:parameter${paramFolder(s.stack)}`),
                },
                ...edge.role,
                ...(priv ? [{ Effect: "Allow", Action: "secretsmanager:GetSecretValue", Resource: ref("PrivateAgentKey") }] : []),
              ],
            },
          },
        ],
        Tags: [{ Key: "erga", Value: s.stack }],
      },
    },
    Profile: { Type: "AWS::IAM::InstanceProfile", Properties: { Roles: [ref("Role")] } },
    // Only CloudFront reaches celld's port (and, when enabled, the internal NLB reaches PRIVATE_AGENT_PORT); nothing else comes in.
    Firewall: {
      Type: "AWS::EC2::SecurityGroup",
      Properties: {
        GroupDescription: `Erga ${s.stack}: celld, from ${s.edge.kind == "alb" ? "ALB" : "CloudFront"}${priv ? " and private agent NLB" : ""} only`,
        VpcId: net.vpc,
        SecurityGroupIngress: [
          { IpProtocol: "tcp", FromPort: CELLD_PORT, ToPort: CELLD_PORT, ...edge.ingress },
          ...(priv
            ? [
                {
                  IpProtocol: "tcp",
                  FromPort: PRIVATE_AGENT_PORT,
                  ToPort: PRIVATE_AGENT_PORT,
                  SourceSecurityGroupId: ref("PrivateNlbFirewall"),
                  Description: "Private agent NLB",
                },
              ]
            : []),
        ],
        Tags: tags(s.stack, "machine"),
      },
    },
    Machine: {
      Type: "AWS::EC2::Instance",
      ...(s.egress.kind == "vpc" ? {} : { DependsOn: "PrivateDefault" }),
      Properties: {
        ImageId: ref("MachineImage"),
        InstanceType: ref("MachineType"),
        IamInstanceProfile: ref("Profile"),
        SubnetId: net.subnet,
        SecurityGroupIds: [ref("Firewall")],
        MetadataOptions: { HttpTokens: "required", HttpEndpoint: "enabled" },
        BlockDeviceMappings: [{ DeviceName: "/dev/xvda", Ebs: { VolumeSize: ref("DiskGb"), VolumeType: "gp3", Encrypted: true } }],
        Tags: tags(s.stack, "machine"),
      },
    },
    ...edge.resources,
    ...priv?.resources,
  };
  return {
    AWSTemplateFormatVersion: "2010-09-09",
    Description: `Erga ${s.stack}: one celld machine, its bucket, and ${
      s.edge.kind == "alb"
        ? "an Application Load Balancer in front, with the organization's sign-in"
        : `CloudFront in front${s.edge.kind == "gate" ? ", with the gate and the organization's sign-in" : ""}`
    } (written by bun erga setup)`,
    Parameters: {
      MachineType: {
        Type: "String",
        Default: "t4g.small",
        Description: "The machine that runs Erga (ARM: a t4g or another Graviton type)",
      },
      DiskGb: { Type: "Number", Default: 16, Description: "The machine's disk: celld's local copies (the bucket holds the state)" },
      MachineImage: {
        Type: "AWS::SSM::Parameter::Value<AWS::EC2::Image::Id>",
        Default: "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64",
        Description: "Amazon Linux 2023 for ARM, AWS's newest",
      },
      ...(s.egress.kind == "nat-instance"
        ? { NatType: { Type: "String", Default: "t4g.micro", Description: "The NAT machine: the Erga machine's way out" } }
        : {}),
      ...edge.parameters,
    },
    Resources: resources,
    Outputs: {
      Bucket: { Value: ref("Bucket") },
      Machine: { Value: ref("Machine") },
      Key: { Value: att("Key", "Arn") },
      ...edge.outputs,
      ...priv?.outputs,
    },
  };
}

/**
 * The edge's part of the stack: who may reach the machine's port, what more the machine's role may do, and its own
 * resources, parameters and outputs.
 */
interface Edge {
  ingress: Json;
  role: Json[];
  resources: Json;
  parameters: Json;
  outputs: Json;
}

/** Shared origin-less pages CloudFront distribution, inline GatePages function, and *.pages Route 53 records. */
function pagesEdgeResources(s: AwsShape, pagesCode: string): Json {
  const r: Json = {
    GatePages: {
      Type: "AWS::CloudFront::Function",
      Properties: {
        Name: `${s.stack}-pages`,
        AutoPublish: true,
        FunctionConfig: { Comment: "Erga: inline parent-fetch pages loader and service worker", Runtime: "cloudfront-js-2.0" },
        FunctionCode: pagesCode,
      },
    },
    PagesDistribution: pagesDistribution(s),
  };
  if (s.domains) {
    for (const type of ["A", "AAAA"])
      r[`PagesRecord${type}`] = {
        Type: "AWS::Route53::RecordSet",
        Properties: {
          HostedZoneId: s.domains.pagesZone,
          Name: `*.${s.domains.pages}`,
          Type: type,
          AliasTarget: { DNSName: att("PagesDistribution", "DomainName"), HostedZoneId: CLOUDFRONT_ZONE },
        },
      };
  }
  return r;
}

/**
 * CloudFront in front: two distributions with the machine as their VPC origin, and with domains their names in
 * Route 53. `gate`: with the gate in front (its functions are the us-east-1 stack's, and their ARNs this stack's
 * parameters), else with the function that says the viewer's host.
 */
function cloudFront(s: AwsShape, prefixList: string, gate: boolean): Edge {
  if (gate && !s.domains) throw new Error("The gate in front needs domains: its functions hold the app's host.");
  const machineArn = sub("arn:${AWS::Partition}:ec2:${AWS::Region}:${AWS::AccountId}:instance/${Machine}");
  const pagesCode = s.edge.kind == "gate" ? s.edge.code.pages : s.edge.kind == "cloudfront" ? s.edge.pagesFunction : undefined;
  const resources: Json = {
    Origin: {
      Type: "AWS::CloudFront::VpcOrigin",
      Properties: {
        VpcOriginEndpointConfig: { Name: `${s.stack}-machine`, Arn: machineArn, HTTPPort: CELLD_PORT, OriginProtocolPolicy: "http-only" },
        Tags: [{ Key: "erga", Value: s.stack }],
      },
    },
    // The origin's Cache-Control decides (nothing without it). The key: the host (each document's pages origin has its
    // own files at the same paths), the path and the query.
    CachePolicy: {
      Type: "AWS::CloudFront::CachePolicy",
      Properties: {
        CachePolicyConfig: {
          Name: `${s.stack}-origin-decides`,
          MinTTL: 0,
          DefaultTTL: 0,
          MaxTTL: 31536000,
          ParametersInCacheKeyAndForwardedToOrigin: {
            EnableAcceptEncodingGzip: true,
            EnableAcceptEncodingBrotli: true,
            HeadersConfig: { HeaderBehavior: "whitelist", Headers: ["Host"] },
            CookiesConfig: { CookieBehavior: "none" },
            QueryStringsConfig: { QueryStringBehavior: "all" },
          },
        },
      },
    },
    // The host the viewer asked for, as celld reads it (CELLD_TRUST_FORWARDED_HEADERS): set on each request that goes
    // on, over any value the viewer sent, since celld takes the last one. With the gate in front, its request
    // function writes it (gate/mounts/aws/cloudfront-request.ts: a behavior has one viewer-request function).
    ...(gate
      ? {
          // The key that the distributions send the machine with each request, and that the machine's deploy gives
          // Erga (GATE_KEY): AWS makes it, and it is in no file and no command. CloudFormation names the secret (a
          // new name for each stack: a deleted secret's name stays taken for a time).
          GateKey: {
            Type: "AWS::SecretsManager::Secret",
            Properties: {
              Description: `Erga ${s.stack}: the key that the gate in front proves itself to Erga with (GATE_KEY)`,
              GenerateSecretString: { PasswordLength: 64, ExcludePunctuation: true },
              Tags: [{ Key: "erga", Value: s.stack }],
            },
          },
        }
      : {
          Forwarded: {
            Type: "AWS::CloudFront::Function",
            Properties: {
              Name: `${s.stack}-forwarded`,
              AutoPublish: true,
              FunctionConfig: { Comment: "Erga: the viewer's host, for celld", Runtime: "cloudfront-js-2.0" },
              FunctionCode: FORWARDED,
            },
          },
        }),
    AppDistribution: distribution(s, "App", gate),
    ...(pagesCode ? pagesEdgeResources(s, pagesCode) : { PagesDistribution: distribution(s, "Pages", gate) }),
  };
  if (s.domains) {
    for (const [name, zone, distro, record] of [
      ["App", s.domains.appZone, "AppDistribution", s.domains.app],
      ...(pagesCode ? [] : ([["Pages", s.domains.pagesZone, "PagesDistribution", `*.${s.domains.pages}`]] as const)),
    ] as const)
      for (const type of ["A", "AAAA"])
        resources[`${name}Record${type}`] = {
          Type: "AWS::Route53::RecordSet",
          Properties: {
            HostedZoneId: zone,
            Name: record,
            Type: type,
            AliasTarget: { DNSName: att(distro, "DomainName"), HostedZoneId: CLOUDFRONT_ZONE },
          },
        };
  }
  const parts = s.edge.kind == "gate" ? gatePartsOf(s.edge.code) : [];
  return {
    ingress: { SourcePrefixListId: prefixList, Description: "CloudFront" },
    // The machine reads the gate's key at each deploy (deploy/hosts/aws/machine.ts, deployScript), for Erga's GATE_KEY.
    role: gate ? [{ Effect: "Allow", Action: "secretsmanager:GetSecretValue", Resource: ref("GateKey") }] : [],
    resources,
    parameters: {
      ...(s.domains
        ? {
            AppCertificate: { Type: "String", Description: `The ACM certificate of ${s.domains.app}, in us-east-1` },
            PagesCertificate: { Type: "String", Description: `The ACM certificate of *.${s.domains.pages}, in us-east-1` },
          }
        : {}),
      ...Object.fromEntries(
        parts.map((part) => [
          GATE_FUNCTIONS[part],
          { Type: "String", Description: `The gate's ${part} function (CloudFront Functions), of the us-east-1 stack: its ARN` },
        ])
      ),
    },
    outputs: {
      AppHost: { Value: s.domains ? s.domains.app : att("AppDistribution", "DomainName") },
      PagesHost: { Value: s.domains ? s.domains.pages : att("PagesDistribution", "DomainName") },
      // The secret of the gate's key: the machine reads it at each deploy.
      ...(gate ? { GateKey: { Value: ref("GateKey") } } : {}),
    },
  };
}

/**
 * The gate's regional Lambda Function URLs in the main stack (replacing Lambda@Edge and the dummy S3 origin):
 *   - GateLambda: /_edge/callback (GET), AuthType AWS_IAM with CloudFront OAC (only AppDistribution may invoke it),
 *     reads only the instance's OIDC client secret in this region's Parameter Store (idpSecretParam);
 *   - GateOauthLambda (only when OAuth is enabled): /oauth/register and /oauth/token (POST), AuthType NONE because
 *     CloudFront OAC requires viewer-computed x-amz-content-sha256 on POST bodies; has no SSM access and verifies
 *     CloudFront's x-erga-front origin custom header against GateKey in constant time.
 */
function gateLambdaResources(stack: string, code: GateCode): Json {
  const distributionArn = sub("arn:${AWS::Partition}:cloudfront::${AWS::AccountId}:distribution/${AppDistribution}");
  const lambdaAssume = {
    Version: "2012-10-17",
    Statement: [{ Effect: "Allow", Principal: { Service: "lambda.amazonaws.com" }, Action: "sts:AssumeRole" }],
  };
  const basic = [sub("arn:${AWS::Partition}:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole")];
  const hasOauth = !!code.functions.agents && !!code.oauthLambda;
  return {
    // What the Lambda behaviors pass: only x-erga-exchange written by the viewer-request function (no viewer Host/cookies/query).
    GateOriginPolicy: {
      Type: "AWS::CloudFront::OriginRequestPolicy",
      Properties: {
        OriginRequestPolicyConfig: {
          Name: `${stack}-gate`,
          HeadersConfig: { HeaderBehavior: "whitelist", Headers: [EXCHANGE] },
          CookiesConfig: { CookieBehavior: "none" },
          QueryStringsConfig: { QueryStringBehavior: "none" },
        },
      },
    },
    GateLambdaOac: {
      Type: "AWS::CloudFront::OriginAccessControl",
      Properties: {
        OriginAccessControlConfig: {
          Name: `${stack}-lambda`,
          OriginAccessControlOriginType: "lambda",
          SigningBehavior: "always",
          SigningProtocol: "sigv4",
        },
      },
    },
    GateLambdaRole: {
      Type: "AWS::IAM::Role",
      Properties: {
        AssumeRolePolicyDocument: lambdaAssume,
        ManagedPolicyArns: basic,
        Policies: [
          {
            PolicyName: "secret",
            PolicyDocument: {
              Version: "2012-10-17",
              Statement: [
                {
                  Effect: "Allow",
                  Action: "ssm:GetParameter",
                  Resource: sub(`arn:\${AWS::Partition}:ssm:\${AWS::Region}:\${AWS::AccountId}:parameter${idpSecretParam(stack)}`),
                },
              ],
            },
          },
        ],
        Tags: [{ Key: "erga", Value: stack }],
      },
    },
    GateLambda: {
      Type: "AWS::Lambda::Function",
      Properties: {
        Description: `Erga ${stack}: the gate's regional sign-in callback Lambda`,
        Runtime: "nodejs22.x",
        Architectures: ["arm64"],
        Handler: "index.handler",
        Timeout: 10,
        MemorySize: 128,
        Role: att("GateLambdaRole", "Arn"),
        Code: { ZipFile: code.lambda },
        Tags: [{ Key: "erga", Value: stack }],
      },
    },
    GateLambdaUrl: {
      Type: "AWS::Lambda::Url",
      Properties: { TargetFunctionArn: att("GateLambda", "Arn"), AuthType: "AWS_IAM" },
    },
    GateLambdaUrlPermission: {
      Type: "AWS::Lambda::Permission",
      Properties: {
        FunctionName: ref("GateLambda"),
        Action: "lambda:InvokeFunctionUrl",
        Principal: "cloudfront.amazonaws.com",
        SourceArn: distributionArn,
      },
    },
    GateLambdaInvokePermission: {
      Type: "AWS::Lambda::Permission",
      Properties: {
        FunctionName: ref("GateLambda"),
        Action: "lambda:InvokeFunction",
        Principal: "cloudfront.amazonaws.com",
        SourceArn: distributionArn,
        InvokedViaFunctionUrl: true,
      },
    },
    ...(hasOauth
      ? {
          GateOauthRole: {
            Type: "AWS::IAM::Role",
            Properties: {
              AssumeRolePolicyDocument: lambdaAssume,
              ManagedPolicyArns: basic,
              Policies: [
                {
                  PolicyName: "front",
                  PolicyDocument: {
                    Version: "2012-10-17",
                    Statement: [{ Effect: "Allow", Action: "secretsmanager:GetSecretValue", Resource: ref("GateKey") }],
                  },
                },
              ],
              Tags: [{ Key: "erga", Value: stack }],
            },
          },
          GateOauthLambda: {
            Type: "AWS::Lambda::Function",
            Properties: {
              Description: `Erga ${stack}: the gate's regional OAuth Lambda`,
              Runtime: "nodejs22.x",
              Architectures: ["arm64"],
              Handler: "index.handler",
              Timeout: 10,
              MemorySize: 128,
              Role: att("GateOauthRole", "Arn"),
              Environment: { Variables: { ERGA_FRONT_SECRET: ref("GateKey") } },
              Code: { ZipFile: code.oauthLambda },
              Tags: [{ Key: "erga", Value: stack }],
            },
          },
          GateOauthUrl: {
            Type: "AWS::Lambda::Url",
            Properties: { TargetFunctionArn: att("GateOauthLambda", "Arn"), AuthType: "NONE" },
          },
          GateOauthUrlPermission: {
            Type: "AWS::Lambda::Permission",
            Properties: {
              FunctionName: ref("GateOauthLambda"),
              Action: "lambda:InvokeFunctionUrl",
              Principal: "*",
              FunctionUrlAuthType: "NONE",
            },
          },
          GateOauthInvokePermission: {
            Type: "AWS::Lambda::Permission",
            Properties: {
              FunctionName: ref("GateOauthLambda"),
              Action: "lambda:InvokeFunction",
              Principal: "*",
              InvokedViaFunctionUrl: true,
            },
          },
        }
      : {}),
  };
}

/**
 * The gate's CloudFront Functions and KeyValueStore, in the us-east-1 stack:
 * each active function (edge, request, response; plus agents when OAuth is on) associated with the one KeyValueStore.
 * The edge key is written to the store after this stack, before a distribution exists (deploy/hosts/aws/gate.ts).
 */
function gateCodeResources(stack: string, code: GateCode): { resources: Json; parts: GatePart[] } {
  const parts = gatePartsOf(code);
  return {
    parts,
    resources: {
      Store: {
        Type: "AWS::CloudFront::KeyValueStore",
        Properties: { Name: stack, Comment: "Erga: the gate's edge key" },
      },
      ...Object.fromEntries(
        parts.map((part) => [
          GATE_FUNCTIONS[part],
          {
            Type: "AWS::CloudFront::Function",
            Properties: {
              Name: `${stack}-${part}`,
              AutoPublish: true,
              FunctionCode: code.functions[part],
              FunctionConfig: {
                Comment: `Erga: the gate's ${part} function`,
                Runtime: "cloudfront-js-2.0",
                KeyValueStoreAssociations: [{ KeyValueStoreARN: att("Store", "Arn") }],
              },
            },
          },
        ])
      ),
    },
  };
}

/**
 * The us-east-1 stack (CloudFront's region): the certificates of the app's name and the pages' wildcard, checked in
 * Route 53; and, with the gate in front, its CloudFront Functions and KeyValueStore (`gate`). The main stack takes
 * its outputs as parameters; `Store` is where the deploy writes the edge key.
 */
export function certificatesTemplate(
  stack: string,
  d: NonNullable<AwsShape["domains"]>,
  gate?: GateCode,
  opts?: { appCert?: boolean }
): Json {
  const edge = gate ? gateCodeResources(stack, gate) : null;
  const appCert = opts?.appCert !== false;
  const cert = (name: string, zone: string) => ({
    Type: "AWS::CertificateManager::Certificate",
    Properties: {
      DomainName: name,
      ValidationMethod: "DNS",
      DomainValidationOptions: [{ DomainName: name, HostedZoneId: zone }],
      Tags: [{ Key: "erga", Value: stack }],
    },
  });
  return {
    AWSTemplateFormatVersion: "2010-09-09",
    Description: `Erga ${stack}: the ${appCert ? "certificates" : "pages certificate"} CloudFront serves${edge ? ", and the gate's CloudFront Functions" : ""} (written by bun erga setup)`,
    Resources: {
      ...(appCert ? { AppCertificate: cert(d.app, d.appZone) } : {}),
      PagesCertificate: cert(`*.${d.pages}`, d.pagesZone),
      ...edge?.resources,
    },
    Outputs: {
      ...(appCert ? { AppCertificate: { Value: ref("AppCertificate") } } : {}),
      PagesCertificate: { Value: ref("PagesCertificate") },
      ...(edge
        ? {
            Store: { Value: att("Store", "Arn") },
            ...Object.fromEntries(edge.parts.map((part) => [GATE_FUNCTIONS[part], { Value: functionArn(GATE_FUNCTIONS[part]) }])),
          }
        : {}),
    },
  };
}
