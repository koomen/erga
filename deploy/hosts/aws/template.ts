// The AWS infrastructure of one Erga instance, as CloudFormation templates: what `bun erga setup` writes into
// .erga/aws/ for the user to read and change, before it makes the stacks (deploy/hosts/aws/stack.ts). Pure: no network.
//
// The main stack, in the instance's region:
//   - the network: a new VPC with a private subnet for the machine and a public one for its way out (a NAT machine or a
//     NAT gateway), or a private subnet of a VPC the user names, which has its own way out;
//   - the machine (celld and Chrome, deploy/hosts/aws/machine.ts): no public address, and only the front door (ALB or
//     CloudFront) may reach its port (plus the internal NLB on PRIVATE_AGENT_PORT when PrivateLink is enabled);
//   - the bucket (celld's state, the releases, the programs), the KMS key (the bucket and the secrets), the role;
//   - the edge (what answers the internet): the documents' host (`*.<pages>`) is always an origin-less CloudFront
//     distribution with an inline CloudFront Function (`template-pages.ts`); the app host (`<app>`) is one of:
//       alb          AWS Application Load Balancer (`template-alb.ts`) with native `authenticate-oidc` (SSO);
//       cloudfront   plain CloudFront in front of Erga: the gate runs inside Erga (open Google/GitHub sign-in);
//   - optional PrivateLink private agent listener (`template-private.ts`), and Route 53 alias records for `<app>` and
//     `*.<pages>`. A second stack in us-east-1 holds CloudFront's ACM certificates (certificatesTemplate).
//
// The structure follows the answers (the way out, the domains); the sizes and the machine image are the template's
// parameters, with defaults, which the user may change in the file.

import { albEdge, albIdpSecretName, albSecondSubnet, type AlbOidc } from "./template-alb";
import { CLOUDFRONT_ZONE, pagesEdgeResources } from "./template-pages";
import { PRIVATE_AGENT_PORT, privateAgentResources, type PrivateAgentSpec } from "./template-private";

export { albIdpSecretName, PRIVATE_AGENT_PORT, type AlbOidc };

/** The answers that shape an instance's stacks. */
export interface AwsShape {
  /** The instance's own name: the stack's, and every name in it. */
  stack: string;
  /** How the machine reaches the internet (the model APIs, sign-in): a NAT machine, a NAT gateway, or the user's VPC. */
  egress: { kind: "nat-instance" } | { kind: "nat-gateway" } | { kind: "vpc"; vpcId: string; subnetId: string };
  /** The app and documents' pages domains, each with its Route 53 hosted zone. */
  domains: { app: string; appZone: string; pages: string; pagesZone: string };
  /**
   * What answers the internet: plain CloudFront (open sign-in), with the region's origin-facing prefix list
   * (com.amazonaws.global.cloudfront.origin-facing), or an AWS Application Load Balancer (`alb`, company SSO).
   */
  edge:
    | { kind: "cloudfront"; prefixList: string; pagesFunction: string; pagesSwFunction: string }
    | { kind: "alb"; oidc: AlbOidc; sessionHours: number; pagesFunction: string; pagesSwFunction: string };
  /**
   * Optional private agent path (AWS PrivateLink): internal NLB with regional ACM cert, VPC Endpoint Service allowing
   * configured consumer AWS accounts, and EC2 private agent listener on PRIVATE_AGENT_PORT. With ALB SSO only.
   */
  privateAgent?: PrivateAgentSpec;
  /** Pinned Amazon Linux 2023 ARM64 AMI ID (`ami-...`): keeps routine setup runs from silently replacing EC2 instances. */
  machineImage?: string;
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

/** CloudFormation's limit on a template that a command sends (--template-body). */
export const TEMPLATE_MAX = 51_200;
/** AWS Systems Manager public parameter holding the newest Amazon Linux 2023 ARM64 AMI ID (read once on create or --refresh-image). */
export const AL2023_ARM64_PARAM = "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64";

/** The port celld answers on, on the machine. Only the front door (ALB or CloudFront) reaches it. */
export const CELLD_PORT = 8080;
/** Where the instance's secrets are in Parameter Store: /erga/<stack>/<NAME>. */
export const paramPath = (stack: string) => `/erga/${stack}/`;
/**
 * The parameters' folder, as the machine asks for it and as its role allows it. Trap: IAM compares the path as it is
 * given: with a "/" at its end it is another resource, and AWS refuses the machine.
 */
export const paramFolder = (stack: string) => paramPath(stack).slice(0, -1);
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

/** The app's CloudFront distribution with the machine as its VPC origin (open sign-in: the gate runs inside Erga). */
function appDistribution(s: AwsShape): Json {
  return {
    Type: "AWS::CloudFront::Distribution",
    Properties: {
      DistributionConfig: {
        Comment: `${s.stack} app`,
        Enabled: true,
        PriceClass: "PriceClass_100",
        HttpVersion: "http2and3",
        IPV6Enabled: true,
        Aliases: [s.domains.app],
        ViewerCertificate: {
          AcmCertificateArn: ref("AppCertificate"),
          SslSupportMethod: "sni-only",
          MinimumProtocolVersion: "TLSv1.2_2021",
        },
        Origins: [
          {
            Id: "machine",
            DomainName: att("Machine", "PrivateDnsName"),
            VpcOriginConfig: { VpcOriginId: att("Origin", "Id"), OriginReadTimeout: 60, OriginKeepaliveTimeout: 5 },
          },
        ],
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
      },
      Tags: [{ Key: "erga", Value: s.stack }],
    },
  };
}

/** The main stack's template. */
export function stackTemplate(s: AwsShape): Json {
  if (s.privateAgent && s.edge.kind == "cloudfront")
    throw new Error("The private agent listener requires single sign-on on AWS (--sign-in sso).");
  const net = network(s);
  const edge =
    s.edge.kind == "alb"
      ? albEdge(
          {
            stack: s.stack,
            app: s.domains.app,
            appZone: s.domains.appZone,
            celldPort: CELLD_PORT,
            oidc: s.edge.oidc,
            sessionHours: s.edge.sessionHours,
          },
          { domain: s.domains.pages, zone: s.domains.pagesZone, code: s.edge.pagesFunction, swCode: s.edge.pagesSwFunction },
          net
        )
      : cloudFront(s, s.edge.prefixList, s.edge.pagesFunction, s.edge.pagesSwFunction);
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
    // Only the front door (ALB or CloudFront) reaches celld's port (and, when enabled, the internal NLB reaches PRIVATE_AGENT_PORT).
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
      s.edge.kind == "alb" ? "an Application Load Balancer in front, with the organization's sign-in" : "CloudFront in front"
    } (written by bun erga setup)`,
    Parameters: {
      MachineType: {
        Type: "String",
        Default: "t4g.small",
        Description: "The machine that runs Erga (ARM: a t4g or another Graviton type)",
      },
      DiskGb: { Type: "Number", Default: 16, Description: "The machine's disk: celld's local copies (the bucket holds the state)" },
      MachineImage: {
        Type: "AWS::EC2::Image::Id",
        ...(s.machineImage ? { Default: s.machineImage } : {}),
        Description: "Pinned Amazon Linux 2023 ARM64 AMI ID (change explicitly with --refresh-image --allow-replace)",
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

/**
 * Plain CloudFront in front (open sign-in): the app distribution with the machine as its VPC origin and the function
 * that sets X-Forwarded-Host, the shared origin-less pages distribution (`template-pages.ts`), and their Route 53
 * alias records.
 */
function cloudFront(s: AwsShape, prefixList: string, pagesCode: string, pagesSwCode: string): Edge {
  const machineArn = sub("arn:${AWS::Partition}:ec2:${AWS::Region}:${AWS::AccountId}:instance/${Machine}");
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
    // on, over any value the viewer sent, since celld takes the last one.
    Forwarded: {
      Type: "AWS::CloudFront::Function",
      Properties: {
        Name: `${s.stack}-forwarded`,
        AutoPublish: true,
        FunctionConfig: { Comment: "Erga: the viewer's host, for celld", Runtime: "cloudfront-js-2.0" },
        FunctionCode: FORWARDED,
      },
    },
    AppDistribution: appDistribution(s),
    ...pagesEdgeResources({ stack: s.stack, pages: s.domains.pages, pagesZone: s.domains.pagesZone, pagesCode, pagesSwCode }),
  };
  for (const type of ["A", "AAAA"])
    resources[`AppRecord${type}`] = {
      Type: "AWS::Route53::RecordSet",
      Properties: {
        HostedZoneId: s.domains.appZone,
        Name: s.domains.app,
        Type: type,
        AliasTarget: { DNSName: att("AppDistribution", "DomainName"), HostedZoneId: CLOUDFRONT_ZONE },
      },
    };
  return {
    ingress: { SourcePrefixListId: prefixList, Description: "CloudFront" },
    role: [],
    resources,
    parameters: {
      AppCertificate: { Type: "String", Description: `The ACM certificate of ${s.domains.app}, in us-east-1` },
      PagesCertificate: { Type: "String", Description: `The ACM certificate of *.${s.domains.pages}, in us-east-1` },
    },
    outputs: {
      AppHost: { Value: s.domains.app },
      PagesHost: { Value: s.domains.pages },
    },
  };
}

/**
 * The us-east-1 stack (CloudFront's region): the ACM certificates CloudFront serves, validated in Route 53. The main
 * stack takes its outputs as parameters.
 */
export function certificatesTemplate(stack: string, d: AwsShape["domains"], opts?: { appCert?: boolean }): Json {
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
    Description: `Erga ${stack}: the ${appCert ? "certificates" : "pages certificate"} CloudFront serves (written by bun erga setup)`,
    Resources: {
      ...(appCert ? { AppCertificate: cert(d.app, d.appZone) } : {}),
      PagesCertificate: cert(`*.${d.pages}`, d.pagesZone),
    },
    Outputs: {
      ...(appCert ? { AppCertificate: { Value: ref("AppCertificate") } } : {}),
      PagesCertificate: { Value: ref("PagesCertificate") },
    },
  };
}
