// Optional AWS PrivateLink agent path (deploy/hosts/aws/template.ts, machine.ts, gate.ts, setup.ts):
// internal NLB + regional ACM cert + VPC Endpoint Service + EC2 private listener + SSM edge key sync.
import { expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeSpec } from "../../../deploy/deployer/spec";
import type { Aws } from "../../../deploy/hosts/aws/cli";
import { awsVars } from "../../../deploy/hosts/aws/deployer/aws";
import { EDGE_KEY_VAR, putEdgeKey } from "../../../deploy/hosts/aws/gate";
import { deployScript, PRIVATE_AGENT_LOCATIONS, privateAgentNginxConf, provisionScript } from "../../../deploy/hosts/aws/machine";
import { awsEntry, syncAwsEntry, verifyPrivateDns } from "../../../deploy/hosts/aws/setup";
import { stackMigrationOrder } from "../../../deploy/hosts/aws/stack";
import {
  type AwsShape,
  type GateCode,
  paramPath,
  PRIVATE_AGENT_PORT,
  stackTemplate,
  TEMPLATE_MAX,
} from "../../../deploy/hosts/aws/template";
import { noAnswers } from "../../../deploy/own/plan";
import { appOf } from "../../../server/platform";

const domains = { app: "erga.example.com", appZone: "Z1", pages: "example-pages.com", pagesZone: "Z2" };
const code: GateCode = {
  functions: { edge: "E()", request: "R()", response: "S()" },
  pages: "P()",
  lambda: "exports.handler=h;",
};
const gated: AwsShape = {
  stack: "erga-example-com",
  egress: { kind: "nat-instance" },
  domains,
  edge: { kind: "gate", prefixList: "pl-82a045eb", code },
};
const viaGate = {
  ...noAnswers("erga.example.com"),
  where: "aws" as const,
  profile: "work",
  region: "us-west-2",
  signIn: "sso" as const,
  issuer: "https://idp.example.com/pool",
  client: "client-1",
};

test("optional private agent path: internal NLB, regional ACM cert, VPC Endpoint Service, consumer principals, and EC2 firewall", () => {
  // Default (off): zero private agent resources.
  const withoutPriv = (stackTemplate(gated) as { Resources: Record<string, any> }).Resources;
  for (const name of [
    "PrivateAgentKey",
    "PrivateCertificate",
    "PrivateNlbFirewall",
    "PrivateNlb",
    "PrivateTargetGroup",
    "PrivateListener",
    "PrivateEndpointService",
    "PrivateEndpointPermissions",
  ])
    expect(withoutPriv[name]).toBeUndefined();
  expect(() =>
    stackTemplate({
      stack: "erga",
      egress: { kind: "nat-instance" },
      domains: null,
      edge: { kind: "cloudfront", prefixList: "pl-1" },
      privateAgent: { host: "mcp.erga.example.com", zone: "Z1", principals: [] },
    })
  ).toThrow("requires the gate in front");

  // Enabled: internal NLB + regional ACM cert + VPC Endpoint Service + consumer account allowlist + EC2 SG ingress on PRIVATE_AGENT_PORT.
  const withPriv: AwsShape = {
    ...gated,
    privateAgent: { host: "mcp.erga.example.com", zone: "Z1", principals: ["111122223333", "444455556666"] },
  };
  const tmpl = stackTemplate(withPriv) as { Resources: Record<string, any>; Outputs: Record<string, any> };
  const r = tmpl.Resources;
  expect(PRIVATE_AGENT_PORT).toBe(8082);
  expect(r.PrivateCertificate.Properties).toMatchObject({
    DomainName: "mcp.erga.example.com",
    ValidationMethod: "DNS",
    DomainValidationOptions: [{ DomainName: "mcp.erga.example.com", HostedZoneId: "Z1" }],
  });
  expect(r.PrivateNlbFirewall.Properties.SecurityGroupIngress).toEqual([]);
  expect(r.PrivateNlb.Properties).toMatchObject({
    Type: "network",
    Scheme: "internal",
    Subnets: [{ Ref: "PrivateSubnet" }],
    SecurityGroups: [{ Ref: "PrivateNlbFirewall" }],
    EnforceSecurityGroupInboundRulesOnPrivateLinkTraffic: "off",
  });
  expect(r.PrivateTargetGroup.Properties).toMatchObject({
    Protocol: "TCP",
    Port: PRIVATE_AGENT_PORT,
    TargetType: "instance",
    TargetGroupAttributes: [{ Key: "preserve_client_ip.enabled", Value: "false" }],
    Targets: [{ Id: { Ref: "Machine" }, Port: PRIVATE_AGENT_PORT }],
  });
  expect(r.PrivateListener.Properties).toMatchObject({
    Protocol: "TLS",
    Port: 443,
    Certificates: [{ CertificateArn: { Ref: "PrivateCertificate" } }],
  });
  expect(r.PrivateEndpointService.Properties).toMatchObject({
    NetworkLoadBalancerArns: [{ Ref: "PrivateNlb" }],
    AcceptanceRequired: true,
    PrivateDnsName: "mcp.erga.example.com",
  });
  expect(r.PrivateEndpointPermissions.Properties).toEqual({
    ServiceId: { Ref: "PrivateEndpointService" },
    AllowedPrincipals: [
      { "Fn::Sub": "arn:${AWS::Partition}:iam::111122223333:root" },
      { "Fn::Sub": "arn:${AWS::Partition}:iam::444455556666:root" },
    ],
  });
  // EC2 Firewall lets in PRIVATE_AGENT_PORT strictly from the internal NLB's security group.
  expect(r.Firewall.Properties.SecurityGroupIngress).toContainEqual({
    IpProtocol: "tcp",
    FromPort: PRIVATE_AGENT_PORT,
    ToPort: PRIVATE_AGENT_PORT,
    SourceSecurityGroupId: { Ref: "PrivateNlbFirewall" },
    Description: "Private agent NLB",
  });
  expect(r.Role.Properties.Policies[0].PolicyDocument.Statement).toContainEqual({
    Effect: "Allow",
    Action: "secretsmanager:GetSecretValue",
    Resource: { Ref: "PrivateAgentKey" },
  });
  expect(tmpl.Outputs).toMatchObject({
    PrivateHost: { Value: "mcp.erga.example.com" },
    PrivateAgentKey: { Value: { Ref: "PrivateAgentKey" } },
    PrivateEndpointService: { Value: { "Fn::Sub": "com.amazonaws.vpce.${AWS::Region}.${PrivateEndpointService}" } },
    PrivateEndpointServiceId: { Value: { Ref: "PrivateEndpointService" } },
  });
  expect(Buffer.byteLength(JSON.stringify(tmpl))).toBeLessThan(TEMPLATE_MAX);

  // Entry + spec + awsVars wiring.
  const secretArn = "arn:aws:secretsmanager:us-west-2:123456789012:secret:PrivateAgentKey-AbCdEf";
  const entry = awsEntry(
    { ...viaGate, pages: "example-pages.com", privateMcp: "mcp.erga.example.com" },
    "123456789012",
    {
      AppHost: "erga.example.com",
      Bucket: "erga-bucket",
      Machine: "i-0123456789abcdef0",
      GateKey: "arn:aws:secretsmanager:us-west-2:123456789012:secret:GateKey-AbCdEf",
      PrivateHost: "mcp.erga.example.com",
      PrivateAgentKey: secretArn,
      PrivateEndpointService: "com.amazonaws.vpce.us-west-2.vpce-svc-0123456789abcdef0",
    },
    undefined
  );
  expect(entry.aws.privateAgent).toEqual({
    host: "mcp.erga.example.com",
    key: secretArn,
    service: "com.amazonaws.vpce.us-west-2.vpce-svc-0123456789abcdef0",
  });
  const spec = Effect.runSync(
    decodeSpec({
      repo: entry.repo,
      branch: entry.branch,
      target: { kind: "aws", ...entry.aws },
      settings: entry.vars,
      secrets: ["SESSION_SECRET"],
    })
  );
  const vars = awsVars(spec.target as any, { ...entry.vars, SERVER_CONFIG: '{"feedback":false}' }, "abc123def456");
  expect(vars.PRIVATE_AGENT_HOST).toBe("mcp.erga.example.com");
  expect(JSON.parse(vars.SERVER_CONFIG)).toEqual({ feedback: false });
});

test("private agent EC2 listener config allows only agent paths, strips gate headers, injects private secret, and syncs edge key to SSM", async () => {
  const re = new RegExp(PRIVATE_AGENT_LOCATIONS);
  for (const allowed of [
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-authorization-server",
    "/oauth/register",
    "/oauth/token",
    "/oauth/refresh",
    "/mcp",
    "/mcp/stream",
  ])
    expect(re.test(allowed)).toBe(true);
  for (const refused of ["/", "/documents", "/_edge/sign-in", "/oauth/authorize", "/tokens/new", "/api/health", "/admin", "/oauth/token/x"])
    expect(re.test(refused)).toBe(false);

  const conf = privateAgentNginxConf("mcp.erga.example.com");
  expect(conf).toContain(`listen 0.0.0.0:${PRIVATE_AGENT_PORT};`);
  expect(conf).toContain("proxy_pass http://127.0.0.1:8080;");
  expect(conf).toContain("proxy_buffering off;");
  expect(conf).toContain("proxy_set_header X-Forwarded-Host mcp.erga.example.com;");
  expect(conf).toContain('proxy_set_header x-erga-front "";');
  expect(conf).toContain('proxy_set_header x-erga-caller "";');
  expect(conf).toContain("include /run/erga-private-agent/secret.conf;");
  expect(conf).toContain('return 404 "Not found";');

  const prov = provisionScript({
    bucket: "erga-bucket",
    region: "us-west-2",
    privateAgent: { host: "mcp.erga.example.com", key: "arn:aws:secretsmanager:us-west-2:1:secret:Priv-1" },
  });
  expect(Bun.spawnSync(["bash", "-n"], { stdin: Buffer.from(prov) }).exitCode).toBe(0);
  expect(prov).toContain("erga-private-agent.service");
  expect(prov).toContain("erga-private-agent-secret");

  // putEdgeKey syncs existing CloudFront KVS edge key to regional SSM Parameter Store via 0600 temp file.
  const store = "arn:aws:cloudfront::1:key-value-store/abc";
  const kvsValue = "e".repeat(64);
  const ssmCalls: string[][] = [];
  let ssmWritten = "";
  const edgeAws = (async (...args: string[]) => (args[1] == "get-key" ? { Key: "key", Value: kvsValue } : null)) as Aws;
  const mainAws = (async (...args: string[]) => {
    ssmCalls.push(args);
    const fileArg = args[args.indexOf("--value") + 1];
    ssmWritten = readFileSync(fileArg.replace("file://", ""), "utf8");
    return null;
  }) as Aws;
  expect(await putEdgeKey(edgeAws, store, { aws: mainAws, stack: "erga-example-com" })).toBe(false);
  expect(ssmWritten).toBe(kvsValue);
  expect(ssmCalls[0]).toContain(`${paramPath("erga-example-com")}${EDGE_KEY_VAR}`);
  expect(ssmCalls[0]).toContain("alias/erga-erga-example-com");
  expect(JSON.stringify(ssmCalls)).not.toContain(kvsValue);

  // verifyPrivateDns upserts the TXT record in Route 53 and starts verification when pendingVerification.
  const dnsCalls: string[][] = [];
  const dnsLogs: string[] = [];
  const dnsAws = (async (...args: string[]) => {
    dnsCalls.push(args);
    if (args[1] == "describe-vpc-endpoint-service-configurations")
      return {
        ServiceConfigurations: [
          { PrivateDnsNameConfiguration: { State: "pendingVerification", Type: "TXT", Name: "_vpce123", Value: "vpce:tok" } },
        ],
      };
    if (args[1] == "list-hosted-zones")
      return { HostedZones: [{ Id: "/hostedzone/Z1", Name: "example.com.", Config: { PrivateZone: false } }] };
    return {};
  }) as Aws;
  await verifyPrivateDns(dnsAws, "mcp.erga.example.com", "vpce-svc-123", (l) => dnsLogs.push(l));
  const changeCall = dnsCalls.find((c) => c[1] == "change-resource-record-sets")!;
  expect(JSON.parse(changeCall[changeCall.indexOf("--change-batch") + 1]).Changes[0].ResourceRecordSet).toEqual({
    Name: "_vpce123.mcp.erga.example.com",
    Type: "TXT",
    TTL: 60,
    ResourceRecords: [{ Value: '"vpce:tok"' }],
  });
  expect(dnsCalls.some((c) => c[1] == "start-vpc-endpoint-service-private-dns-verification")).toBe(true);

  // Already verified: verifyPrivateDns does not rewrite Route 53 or restart verification.
  const verifiedCalls: string[][] = [];
  const verifiedAws = (async (...args: string[]) => {
    verifiedCalls.push(args);
    return { ServiceConfigurations: [{ PrivateDnsNameConfiguration: { State: "verified", Name: "_vpce123", Value: "vpce:tok" } }] };
  }) as Aws;
  await verifyPrivateDns(verifiedAws, "mcp.erga.example.com", "vpce-svc-123", () => {});
  expect(verifiedCalls.length).toBe(1);
});

test("deployScript loads PRIVATE_AGENT_KEY when configured and fails closed if unreadable", () => {
  const dir = mkdtempSync(join(tmpdir(), "erga-priv-deploy-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const tool = (name: string, body: string) => writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  tool(
    "aws",
    `case "$1 $2" in
  "s3 cp") cat "$FAKE/release.tgz" > "$4" ;;
  "s3 ls") echo node ;;
  "ssm get-parameters-by-path") echo '{"Parameters":[{"Name":"/erga/erga/GATE_EDGE_KEY","Value":"edge-key"}]}' ;;
  "secretsmanager get-secret-value")
    case "$4" in
      "$FAKE_GATE") echo the-gate-key ;;
      "$FAKE_PRIV") echo the-private-key ;;
      *) echo "AccessDenied" >&2; exit 254 ;;
    esac ;;
esac`
  );
  tool("celld", `[ "$1" = deploy ] && cp wrangler.json "$FAKE/loaded.json"; true`);
  tool(
    "curl",
    `case "$*" in *"-H @-"*) cat >/dev/null ;; esac; python3 -c 'import json, os
upload = json.load(open(os.environ["FAKE"] + "/loaded.json"))["vars"]["ERGA_UPLOAD"]
print(json.dumps({"ok": True, "version": "v1", "upload": upload, "checks": {}}))'`
  );
  tool(
    "sed",
    `if [ "$1" = -i ] && [ "$(uname)" = Darwin ]; then shift; exec ${Bun.which("sed")} -i '' "$@"; fi; exec ${Bun.which("sed")} "$@"`
  );
  const GATE = "arn:aws:secretsmanager:us-west-2:1:secret:Gate-1";
  const PRIV = "arn:aws:secretsmanager:us-west-2:1:secret:Priv-1";
  const run = (privateAgentKey: string) => {
    const release = join(dir, "release");
    mkdirSync(release, { recursive: true });
    writeFileSync(join(release, "wrangler.json"), JSON.stringify({ vars: { PRIVATE_AGENT_HOST: "mcp.erga.example.com" } }));
    Bun.spawnSync(["tar", "-czf", join(dir, "release.tgz"), "-C", release, "."]);
    rmSync(join(dir, "loaded.json"), { force: true });
    const script = deployScript({
      bucket: "bucket",
      region: "us-west-2",
      stack: "erga",
      version: "v1",
      gateKey: GATE,
      privateAgentKey,
    }).replaceAll("/var/lib/erga", join(dir, "state"));
    return Bun.spawnSync(["bash", "-c", script], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE: dir, FAKE_GATE: GATE, FAKE_PRIV: PRIV },
    });
  };
  try {
    const ok = run(PRIV);
    expect([ok.exitCode, ok.stderr.toString()]).toEqual([0, ""]);
    const vars = JSON.parse(readFileSync(join(dir, "loaded.json"), "utf8")).vars;
    expect(vars).toMatchObject({
      GATE_KEY: "the-gate-key",
      PRIVATE_AGENT_KEY: "the-private-key",
      GATE_EDGE_KEY: "edge-key",
      PRIVATE_AGENT_HOST: "mcp.erga.example.com",
    });
    const bad = run("arn:bad");
    expect([bad.exitCode == 0, existsSync(join(dir, "loaded.json"))]).toEqual([false, false]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stack migration update order detaches retired us-east-1 outputs from the main stack before deleting them", () => {
  const baseOutputs = {
    AppCertificate: "arn:cert:app",
    PagesCertificate: "arn:cert:pages",
    Store: "arn:kvs",
    GateEdge: "arn:fn:edge",
    GateRequest: "arn:fn:request",
    GateResponse: "arn:fn:response",
  };
  const baseWanted = Object.keys(baseOutputs);
  const baseParams = ["AppCertificate", "PagesCertificate", "GateEdge", "GateRequest", "GateResponse"];
  expect(
    stackMigrationOrder({
      mainExists: false,
      existingCertOutputs: {},
      wantedCertOutputs: [...baseWanted, "GateAgents"],
      neededParams: [...baseParams, "GateAgents"],
    })
  ).toEqual({ order: "certs-first", retired: [], added: [...baseParams, "GateAgents"] });
  expect(
    stackMigrationOrder({
      mainExists: true,
      existingCertOutputs: { ...baseOutputs, GateAgents: "arn:fn:agents", EdgeVersion: "arn:lambda:v1" },
      wantedCertOutputs: [...baseWanted, "GateAgents"],
      neededParams: [...baseParams, "GateAgents"],
    })
  ).toEqual({ order: "main-first", retired: ["EdgeVersion"], added: [] });
  expect(
    stackMigrationOrder({
      mainExists: true,
      existingCertOutputs: { ...baseOutputs, GateAgents: "arn:fn:agents" },
      wantedCertOutputs: baseWanted,
      neededParams: baseParams,
    })
  ).toEqual({ order: "main-first", retired: ["GateAgents"], added: [] });
  expect(
    stackMigrationOrder({
      mainExists: true,
      existingCertOutputs: baseOutputs,
      wantedCertOutputs: [...baseWanted, "GateAgents"],
      neededParams: [...baseParams, "GateAgents"],
    })
  ).toEqual({ order: "certs-first", retired: [], added: ["GateAgents"] });
  expect(
    stackMigrationOrder({
      mainExists: true,
      existingCertOutputs: { ...baseOutputs, GateAgents: "arn:fn:agents" },
      wantedCertOutputs: [...baseWanted, "GateAgents"],
      neededParams: [...baseParams, "GateAgents"],
    })
  ).toEqual({ order: "certs-first", retired: [], added: [] });
});

test("appOf reads AWS deploy.app from awsVars ERGA_DEPLOY so private listener advertises the public shell", () => {
  const vars = awsVars(
    {
      kind: "aws",
      account: "432663247467",
      region: "us-west-2",
      stack: "erga",
      bucket: "bucket",
      machine: "i-123",
      app: "Erga.Example.COM",
      pages: { kind: "domain", domain: "pages.example.net" },
      privateAgent: { host: "mcp.erga.example.com", key: "arn:aws:secretsmanager:us-west-2:1:secret:Priv", service: "svc" },
    },
    {},
    "v1"
  );
  expect(appOf(JSON.parse(vars.ERGA_DEPLOY))).toBe("erga.example.com");
  expect(appOf({ app: { kind: "domain", hostname: "Docs.Example.org" } })).toBe("docs.example.org");
  expect(appOf({ app: { kind: "domain", hostname: "" } })).toBeNull();
  expect(appOf({ app: { kind: "workers.dev" }, worker: "erga", subdomain: "team" })).toBe("erga.team.workers.dev");
  expect(appOf({ aws: { app: "" } })).toBeNull();
  expect(appOf(null)).toBeNull();
});

test("syncAwsEntry updates explicitly given deploy vars on an existing AWS entry without touching repo/branch/live", () => {
  const existing = {
    ...awsEntry(
      { ...viaGate, pages: "example-pages.com" },
      "123456789012",
      {
        AppHost: "erga.example.com",
        Bucket: "erga-bucket",
        Machine: "i-0123456789abcdef0",
        GateKey: "arn:aws:secretsmanager:us-west-2:123456789012:secret:GateKey-AbCdEf",
        PrivateHost: "mcp.erga.example.com",
        PrivateAgentKey: "arn:aws:secretsmanager:us-west-2:123456789012:secret:Priv-1",
      },
      undefined
    ),
    live: true as const,
  };
  // Re-running with no agent/redirect changes reports no changes.
  expect(syncAwsEntry(existing, { ...viaGate, pages: "example-pages.com" }).changed).toEqual([]);

  // Switching to --agents off + redirects updates vars while keeping live/repo/branch/existing defaults intact.
  const synced = syncAwsEntry(existing, {
    ...viaGate,
    pages: "example-pages.com",
    agents: "off",
    given: ["agents"],
    oauthRedirects: ["https://service.example.org/cb"],
    trustedRedirects: ["https://service.example.org/cb"],
  });
  expect(synced.changed).toEqual(["EXTERNAL_AGENTS", "OAUTH_REDIRECTS", "OAUTH_TRUSTED_REDIRECTS"]);
  expect(synced.entry.live).toBe(true);
  expect(synced.entry.aws.privateAgent).toEqual(existing.aws.privateAgent);
  expect(synced.entry.vars).toMatchObject({
    EXTERNAL_AGENTS: "off",
    OAUTH_REDIRECTS: JSON.stringify(["https://service.example.org/cb"]),
    OAUTH_TRUSTED_REDIRECTS: JSON.stringify(["https://service.example.org/cb"]),
    SERVER_DEFAULTS: existing.vars.SERVER_DEFAULTS,
  });
  // Idempotent when re-run with the same options.
  expect(
    syncAwsEntry(synced.entry, {
      ...viaGate,
      pages: "example-pages.com",
      agents: "off",
      given: ["agents"],
      oauthRedirects: ["https://service.example.org/cb"],
      trustedRedirects: ["https://service.example.org/cb"],
    }).changed
  ).toEqual([]);
});
