// Optional AWS PrivateLink agent path resources for the main CloudFormation stack (deploy/hosts/aws/template.ts):
//   - regional ACM certificate (DNS-validated in Route 53) for `priv.host`;
//   - internal NLB (TLS :443 -> EC2 PRIVATE_AGENT_PORT), with its own security group so EC2 allows :8082 only from the NLB;
//   - VPC Endpoint Service (AcceptanceRequired: true, PrivateDnsName: priv.host) + allowed consumer AWS account principals;
//   - PrivateAgentKey secret (Secrets Manager) proving the local EC2 private listener to Erga (x-erga-private).

type Json = Record<string, unknown>;
const ref = (name: string) => ({ Ref: name });
const sub = (s: string) => ({ "Fn::Sub": s });
const tags = (stack: string, role: string) => [
  { Key: "Name", Value: `${stack}-${role}` },
  { Key: "erga", Value: stack },
];

/** The port the private agent listener answers on, on the machine (8081 is celld's loopback internal API). Only the internal NLB reaches it. */
export const PRIVATE_AGENT_PORT = 8082;

export interface PrivateAgentSpec {
  host: string;
  zone: string;
  principals: readonly string[];
}

export function privateAgentResources(
  stack: string,
  priv: PrivateAgentSpec,
  net: { subnet: unknown; vpc: unknown }
): { resources: Json; outputs: Json } {
  const resources: Json = {
    PrivateAgentKey: {
      Type: "AWS::SecretsManager::Secret",
      Properties: {
        Description: `Erga ${stack}: the key that the EC2 private agent listener proves itself to Erga with (PRIVATE_AGENT_KEY)`,
        GenerateSecretString: { PasswordLength: 64, ExcludePunctuation: true },
        Tags: [{ Key: "erga", Value: stack }],
      },
    },
    PrivateCertificate: {
      Type: "AWS::CertificateManager::Certificate",
      Properties: {
        DomainName: priv.host,
        ValidationMethod: "DNS",
        DomainValidationOptions: [{ DomainName: priv.host, HostedZoneId: priv.zone }],
        Tags: [{ Key: "erga", Value: stack }],
      },
    },
    PrivateNlbFirewall: {
      Type: "AWS::EC2::SecurityGroup",
      Properties: {
        GroupDescription: `Erga ${stack}: internal NLB for private agent listener`,
        VpcId: net.vpc,
        SecurityGroupIngress: [
          { IpProtocol: "tcp", FromPort: 443, ToPort: 443, CidrIp: "10.0.0.0/8", Description: "VPC private RFC1918" },
          { IpProtocol: "tcp", FromPort: 443, ToPort: 443, CidrIp: "172.16.0.0/12", Description: "VPC private RFC1918" },
          { IpProtocol: "tcp", FromPort: 443, ToPort: 443, CidrIp: "192.168.0.0/16", Description: "VPC private RFC1918" },
        ],
        Tags: tags(stack, "private-nlb"),
      },
    },
    PrivateNlb: {
      Type: "AWS::ElasticLoadBalancingV2::LoadBalancer",
      Properties: {
        Type: "network",
        Scheme: "internal",
        Subnets: [net.subnet],
        SecurityGroups: [ref("PrivateNlbFirewall")],
        // PrivateLink consumer VPCs may use any private CIDR; access is gated by PrivateEndpointService + AllowedPrincipals.
        EnforceSecurityGroupInboundRulesOnPrivateLinkTraffic: "off",
        Tags: tags(stack, "private-nlb"),
      },
    },
    PrivateTargetGroup: {
      Type: "AWS::ElasticLoadBalancingV2::TargetGroup",
      Properties: {
        Protocol: "TCP",
        Port: PRIVATE_AGENT_PORT,
        TargetType: "instance",
        VpcId: net.vpc,
        HealthCheckProtocol: "TCP",
        HealthCheckPort: "traffic-port",
        // Trap: AWS NLB instance target groups default preserve_client_ip.enabled to true, which bypasses
        // SourceSecurityGroupId: PrivateNlbFirewall on EC2 Firewall (and drops PrivateLink hairpin traffic)
        // even while NLB health checks report healthy. Keep it false so all traffic arrives from PrivateNlbFirewall.
        TargetGroupAttributes: [{ Key: "preserve_client_ip.enabled", Value: "false" }],
        Targets: [{ Id: ref("Machine"), Port: PRIVATE_AGENT_PORT }],
        Tags: tags(stack, "private-tg"),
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
        Tags: tags(stack, "private-listener"),
      },
    },
    PrivateEndpointService: {
      Type: "AWS::EC2::VPCEndpointService",
      Properties: {
        NetworkLoadBalancerArns: [ref("PrivateNlb")],
        AcceptanceRequired: true,
        PrivateDnsName: priv.host,
        Tags: tags(stack, "private-vpce"),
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
  };
  return {
    resources,
    outputs: {
      PrivateHost: { Value: priv.host },
      PrivateAgentKey: { Value: ref("PrivateAgentKey") },
      PrivateEndpointService: { Value: sub("com.amazonaws.vpce.${AWS::Region}.${PrivateEndpointService}") },
      PrivateEndpointServiceId: { Value: ref("PrivateEndpointService") },
    },
  };
}
