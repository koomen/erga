// AWS Application Load Balancer front door (AWS SSO):
// CloudFormation template security invariants, AWS quota checks, CLI validation, Secrets Manager secret storage,
// and PrivateLink + PagesDistribution composition.
import { expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeSpec } from "../../../deploy/deployer/spec.ts";
import { pretendAws } from "../../../deploy/hosts/aws/cli.ts";
import { awsVars } from "../../../deploy/hosts/aws/deployer/aws.ts";
import { deployerTemplate } from "../../../deploy/hosts/aws/deployer.ts";
import { applyStacks, awsEntry, discoverOidc, observeAws, putOidcSecret, shapeOf, syncAwsEntry } from "../../../deploy/hosts/aws/setup.ts";
import { writeTemplates } from "../../../deploy/hosts/aws/stack.ts";
import {
  AL2023_ARM64_PARAM,
  albIdpSecretName,
  type AwsShape,
  CELLD_PORT,
  certificatesTemplate,
  PRIVATE_AGENT_PORT,
  stackTemplate,
  TEMPLATE_MAX,
} from "../../../deploy/hosts/aws/template.ts";
import {
  ALB_FIXED_BODY_MAX,
  ALB_IDLE_TIMEOUT_SECONDS,
  ALB_RULE_VALUES_MAX,
  CELLD_KEEP_ALIVE_SECONDS,
} from "../../../deploy/hosts/aws/template-alb.ts";
import { NO_ORIGIN } from "../../../deploy/hosts/aws/template-pages.ts";
import { readOptions } from "../../../deploy/own/cli.ts";
import { signInOf } from "../../../deploy/own/facts.ts";
import { changedVars, missing, nothingSeen, planText } from "../../../deploy/own/flow.ts";
import { agentsOf, callbackOf, ssoAnswers } from "../../../deploy/own/plan.ts";
import { ALB_COOKIE_PREFIX, ALB_SIGN_IN_DAYS_MAX, HEALTH, SIGNED_OUT_AT, SIGNED_OUT_HTML } from "../../../gate/alb.ts";
import { buildPagesFunctions } from "../../../gate/build.ts";
import { frontSessionHours } from "../../../server/identity/mode.ts";

const DOMAINS = { app: "erga.example.com", appZone: "Z1APP", pages: "example-pages.com", pagesZone: "Z2PAGES" };
const ALB_OIDC = {
  issuer: "https://idp.example.com",
  authorize: "https://idp.example.com/authorize",
  token: "https://idp.example.com/token",
  userinfo: "https://idp.example.com/userinfo",
  clientId: "alb-client-1",
  secretId: albIdpSecretName("erga-example-com"),
};

const albShape = (overrides: Partial<AwsShape> = {}): AwsShape => ({
  stack: "erga-example-com",
  egress: { kind: "nat-instance" },
  domains: DOMAINS,
  edge: {
    kind: "alb",
    oidc: ALB_OIDC,
    sessionHours: ALB_SIGN_IN_DAYS_MAX * 24,
    pagesFunction: "function handler(){}",
    pagesSwFunction: "function handler(){}",
  },
  ...overrides,
});

function countRuleValues(conditions: Array<Record<string, any>>): { values: number; wildcards: number } {
  let values = 0;
  let wildcards = 0;
  for (const c of conditions) {
    const cfg = c.HostHeaderConfig ?? c.PathPatternConfig ?? c.HttpHeaderConfig ?? c.HttpRequestMethodConfig ?? {};
    const list: string[] = cfg.Values ?? [];
    values += list.length;
    for (const v of list) wildcards += (v.match(/[*?]/g) ?? []).length;
  }
  return { values, wildcards };
}

test("ALB template security invariants: every forward rule authenticates first, zero unauth forward paths, quotas respected", () => {
  const tmpl = stackTemplate(albShape()) as {
    Parameters: Record<string, any>;
    Resources: Record<string, { Type: string; Properties: Record<string, any> }>;
    Outputs: Record<string, any>;
  };
  const r = tmpl.Resources;

  // 1. Every Listener and ListenerRule checked exhaustively: ZERO unauthenticated forward actions exist.
  const listeners = Object.entries(r).filter(([, v]) => v.Type == "AWS::ElasticLoadBalancingV2::Listener");
  expect(listeners.map(([k]) => k).sort()).toEqual(["HttpListener", "HttpsListener"]);
  for (const [, l] of listeners) {
    const actions: Array<Record<string, any>> = l.Properties.DefaultActions;
    expect(actions.some((a) => a.Type == "forward")).toBe(false);
  }
  expect(r.HttpListener.Properties.DefaultActions).toEqual([
    { Type: "redirect", RedirectConfig: { Protocol: "HTTPS", Port: "443", StatusCode: "HTTP_301" } },
  ]);
  expect(r.HttpsListener.Properties.DefaultActions).toEqual([
    {
      Type: "fixed-response",
      FixedResponseConfig: { StatusCode: "404", ContentType: "text/plain", MessageBody: "Not found" },
    },
  ]);

  const rules = Object.entries(r)
    .filter(([, v]) => v.Type == "AWS::ElasticLoadBalancingV2::ListenerRule")
    .sort(([, a], [, b]) => a.Properties.Priority - b.Properties.Priority);
  expect(rules).toHaveLength(6);
  expect(rules.map(([, v]) => v.Properties.Priority)).toEqual([1, 10, 20, 21, 22, 30]);

  const forwardRules: string[] = [];
  for (const [name, rule] of rules) {
    const { values, wildcards } = countRuleValues(rule.Properties.Conditions);
    expect(values).toBeLessThanOrEqual(ALB_RULE_VALUES_MAX);
    expect(wildcards).toBeLessThanOrEqual(5);

    const actions: Array<Record<string, any>> = rule.Properties.Actions;
    const hasForward = actions.some((a) => a.Type == "forward");
    if (hasForward) {
      forwardRules.push(name);
      expect(actions).toHaveLength(2);
      expect(actions[0].Type).toBe("authenticate-oidc");
      expect(actions[0].Order).toBe(1);
      expect(actions[1]).toEqual({ Type: "forward", Order: 2, TargetGroupArn: { Ref: "TargetGroup" } });
      const cfg = actions[0].AuthenticateOidcConfig;
      expect(cfg.Issuer).toBe(ALB_OIDC.issuer);
      expect(cfg.AuthorizationEndpoint).toBe(ALB_OIDC.authorize);
      expect(cfg.TokenEndpoint).toBe(ALB_OIDC.token);
      expect(cfg.UserInfoEndpoint).toBe(ALB_OIDC.userinfo);
      expect(cfg.ClientId).toBe(ALB_OIDC.clientId);
      // CloudFormation ListenerRule requires Secrets Manager (never ssm-secure or plaintext).
      expect(cfg.ClientSecret).toBe(`{{resolve:secretsmanager:${ALB_OIDC.secretId}:SecretString}}`);
      expect(cfg.ClientSecret).not.toContain("ssm-secure");
      expect(cfg.Scope).toBe("openid email profile");
      expect(cfg.SessionCookieName).toBe(ALB_COOKIE_PREFIX);
      expect(cfg.SessionTimeout).toBe(ALB_SIGN_IN_DAYS_MAX * 86_400);
      expect(typeof cfg.SessionTimeout).toBe("number");
      expect(cfg.SessionTimeout).toBeLessThanOrEqual(604_800);
      expect(["deny", "authenticate"]).toContain(cfg.OnUnauthenticatedRequest);
    } else {
      expect(actions).toHaveLength(1);
      expect(actions[0].Type).toBe("fixed-response");
      expect(actions[0].FixedResponseConfig.MessageBody.length).toBeLessThanOrEqual(ALB_FIXED_BODY_MAX);
    }
  }
  expect(forwardRules).toEqual(["AlbRuleApiDeny", "AlbRuleWebsocketDeny", "AlbRuleMutationsDeny", "AlbRulePagesAuth"]);

  // Specific rules: Rule 1 blocks X-Forwarded-Host, Rule 10 serves static signed-out, Rules 20/21/22 deny, Rule 30 authenticates.
  expect(r.AlbRuleBlockForwardedHost.Properties.Conditions).toEqual([
    { Field: "http-header", HttpHeaderConfig: { HttpHeaderName: "X-Forwarded-Host", Values: ["?*"] } },
  ]);
  expect(r.AlbRuleBlockForwardedHost.Properties.Actions[0].FixedResponseConfig.StatusCode).toBe("400");

  expect(r.AlbRuleSignedOut.Properties.Conditions).toEqual([
    { Field: "host-header", HostHeaderConfig: { Values: [DOMAINS.app] } },
    { Field: "path-pattern", PathPatternConfig: { Values: [SIGNED_OUT_AT] } },
    { Field: "http-request-method", HttpRequestMethodConfig: { Values: ["GET", "HEAD"] } },
  ]);
  expect(r.AlbRuleSignedOut.Properties.Actions[0].FixedResponseConfig).toEqual({
    StatusCode: "200",
    ContentType: "text/html",
    MessageBody: SIGNED_OUT_HTML,
  });

  for (const name of ["AlbRuleApiDeny", "AlbRuleWebsocketDeny", "AlbRuleMutationsDeny"])
    expect(r[name].Properties.Actions[0].AuthenticateOidcConfig.OnUnauthenticatedRequest).toBe("deny");
  expect(r.AlbRulePagesAuth.Properties.Actions[0].AuthenticateOidcConfig.OnUnauthenticatedRequest).toBe("authenticate");

  // 2. Two-zone ALB network, EC2 firewall pinned strictly to AlbFirewall, zero CloudFront app/gate resources.
  expect(r.Alb.Properties.Subnets).toEqual([{ Ref: "PublicSubnet" }, { Ref: "PublicSubnet2" }]);
  expect(r.PublicSubnet.Properties.AvailabilityZone).toEqual({ "Fn::Select": [0, { "Fn::GetAZs": "" }] });
  expect(r.PublicSubnet2.Properties.AvailabilityZone).toEqual({ "Fn::Select": [1, { "Fn::GetAZs": "" }] });
  expect(ALB_IDLE_TIMEOUT_SECONDS).toBeLessThan(CELLD_KEEP_ALIVE_SECONDS);
  expect(r.Alb.Properties.LoadBalancerAttributes).toContainEqual({
    Key: "idle_timeout.timeout_seconds",
    Value: String(ALB_IDLE_TIMEOUT_SECONDS),
  });
  expect(r.Alb.Properties.LoadBalancerAttributes).toContainEqual({
    Key: "routing.http.drop_invalid_header_fields.enabled",
    Value: "true",
  });
  expect(r.TargetGroup.Properties).toMatchObject({
    Protocol: "HTTP",
    Port: CELLD_PORT,
    HealthCheckPath: HEALTH,
    Matcher: { HttpCode: "200" },
  });
  expect(r.Firewall.Properties.SecurityGroupIngress).toEqual([
    {
      IpProtocol: "tcp",
      FromPort: CELLD_PORT,
      ToPort: CELLD_PORT,
      SourceSecurityGroupId: { Ref: "AlbFirewall" },
      Description: "Application Load Balancer",
    },
  ]);

  // EC2 IAM role never gets Secrets Manager permission for the ALB OIDC client secret or GateKey.
  const roleJson = JSON.stringify(r.Role.Properties);
  expect(roleJson).not.toContain("secretsmanager");
  expect(roleJson).not.toContain(ALB_OIDC.secretId);

  // Zero CloudFront app distribution / gate Lambda / GateKey / VpcOrigin resources.
  for (const absent of ["AppDistribution", "Origin", "CachePolicy", "GateKey", "GateLambda", "GateOauthLambda", "Forwarded"])
    expect(r[absent]).toBeUndefined();

  // Decision 2: origin-less CloudFront PagesDistribution + inline GatePages/GatePagesSw stay intact; AppCertificate is regional.
  expect(r.AppCertificate.Properties.DomainName).toBe(DOMAINS.app);
  expect(r.GatePages.Type).toBe("AWS::CloudFront::Function");
  expect(r.GatePagesSw.Type).toBe("AWS::CloudFront::Function");
  expect(r.PagesDistribution.Properties.DistributionConfig.Origins[0].DomainName).toBe(NO_ORIGIN);
  expect(r.PagesDistribution.Properties.DistributionConfig.CacheBehaviors).toMatchObject([
    {
      PathPattern: "/erga-sw.js",
      TargetOriginId: "none",
      FunctionAssociations: [
        { EventType: "viewer-request", FunctionARN: { "Fn::GetAtt": ["GatePagesSw", "FunctionMetadata.FunctionARN"] } },
      ],
    },
  ]);
  // ALB edge templates stay decoupled from the multi-mode gate/core.ts.
  expect(readFileSync(join(import.meta.dir, "../../../deploy/hosts/aws/template-alb.ts"), "utf8")).not.toContain("gate/core");
  expect(readFileSync(join(import.meta.dir, "../../../deploy/hosts/aws/template-pages.ts"), "utf8")).not.toContain("gate/core");
  expect(r.PagesRecordA.Properties.Name).toBe(`*.${DOMAINS.pages}`);
  expect(r.AppRecordA.Properties).toMatchObject({
    HostedZoneId: DOMAINS.appZone,
    Name: DOMAINS.app,
    Type: "A",
    AliasTarget: {
      DNSName: { "Fn::GetAtt": ["Alb", "DNSName"] },
      HostedZoneId: { "Fn::GetAtt": ["Alb", "CanonicalHostedZoneID"] },
    },
  });
  expect(Object.keys(tmpl.Parameters)).not.toContain("AppCertificate");
  expect(tmpl.Parameters.PagesCertificate).toBeDefined();
  expect(tmpl.Parameters.MachineImage.Type).toBe("AWS::EC2::Image::Id");
  expect(tmpl.Parameters.MachineImage.Default).toBeUndefined();
  const pinnedTmpl = stackTemplate(albShape({ machineImage: "ami-0123456789abcdef0" })) as { Parameters: Record<string, any> };
  expect(pinnedTmpl.Parameters.MachineImage).toMatchObject({
    Type: "AWS::EC2::Image::Id",
    Default: "ami-0123456789abcdef0",
  });
  expect(tmpl.Outputs).toMatchObject({
    AppHost: { Value: DOMAINS.app },
    PagesHost: { Value: DOMAINS.pages },
    AlbArn: { Value: { Ref: "Alb" } },
  });
  expect(tmpl.Outputs.GateKey).toBeUndefined();

  // us-east-1 certs stack with appCert: false holds ONLY PagesCertificate (zero AppCertificate).
  const certs = certificatesTemplate("erga-example-com", DOMAINS, { appCert: false }) as {
    Resources: Record<string, any>;
    Outputs: Record<string, any>;
  };
  expect(Object.keys(certs.Resources)).toEqual(["PagesCertificate"]);
  expect(Object.keys(certs.Outputs)).toEqual(["PagesCertificate"]);
});

test("ALB composes with PrivateLink, writes templates under 51.2 KB with real GatePages/GatePagesSw, and refuses invalid configs", async () => {
  const realPages = await buildPagesFunctions({ shell: DOMAINS.app, https: true });
  const plainAlb = albShape({
    edge: { kind: "alb", oidc: ALB_OIDC, sessionHours: 5, pagesFunction: realPages.pages, pagesSwFunction: realPages.sw },
  });
  const withPriv = albShape({
    edge: { kind: "alb", oidc: ALB_OIDC, sessionHours: 5, pagesFunction: realPages.pages, pagesSwFunction: realPages.sw },
    privateAgent: { host: "mcp.erga.example.com", zone: "Z1APP", principals: ["111122223333"] },
  });
  const dir = mkdtempSync(join(tmpdir(), "erga-alb-tmpl-"));
  try {
    // Plain ALB with real GatePages + GatePagesSw stays pretty-printed under 51.2 KB.
    const [, plainMainPath] = writeTemplates(dir, plainAlb);
    const plainMainText = readFileSync(plainMainPath, "utf8");
    expect(Buffer.byteLength(plainMainText)).toBeLessThan(TEMPLATE_MAX);
    expect(plainMainText).toContain('\n  "Resources": {');

    // ALB + PrivateLink with real GatePages + GatePagesSw compacts cleanly under 51.2 KB.
    const [certsPath, mainPath] = writeTemplates(dir, withPriv);
    const certsText = readFileSync(certsPath, "utf8");
    const mainText = readFileSync(mainPath, "utf8");
    expect(Buffer.byteLength(certsText)).toBeLessThan(TEMPLATE_MAX);
    expect(Buffer.byteLength(mainText)).toBeLessThan(TEMPLATE_MAX);
    const parsed = JSON.parse(mainText);
    expect(parsed.Resources.GatePages.Type).toBe("AWS::CloudFront::Function");
    expect(parsed.Resources.GatePagesSw.Type).toBe("AWS::CloudFront::Function");
    expect(parsed.Resources.PrivateNlb.Type).toBe("AWS::ElasticLoadBalancingV2::LoadBalancer");
    expect(parsed.Resources.Firewall.Properties.SecurityGroupIngress).toHaveLength(2);
    expect(parsed.Resources.Firewall.Properties.SecurityGroupIngress[1]).toMatchObject({
      FromPort: PRIVATE_AGENT_PORT,
      ToPort: PRIVATE_AGENT_PORT,
      SourceSecurityGroupId: { Ref: "PrivateNlbFirewall" },
    });
    expect(parsed.Resources.AlbRulePagesAuth.Properties.Actions[0].AuthenticateOidcConfig.SessionTimeout).toBe(5 * 3600);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  expect(() => stackTemplate(albShape({ egress: { kind: "vpc", vpcId: "vpc-1", subnetId: "subnet-1" } }))).toThrow("two-zone");
  // The session is whole hours, from one to the load balancer's most (a week), and the listener gets them in seconds.
  const withHours = (sessionHours: number) =>
    stackTemplate(
      albShape({
        edge: {
          kind: "alb",
          oidc: ALB_OIDC,
          sessionHours,
          pagesFunction: "function handler(){}",
          pagesSwFunction: "function handler(){}",
        },
      })
    );
  for (const bad of [0, 169, 1.5, Number.NaN]) expect(() => withHours(bad)).toThrow("1 to 168");
  for (const hours of [1, 5, 168]) {
    const timeouts = [...JSON.stringify(withHours(hours)).matchAll(/"SessionTimeout":(\d+)/g)].map((m) => Number(m[1]));
    expect(timeouts.length).toBeGreaterThan(0);
    expect(new Set(timeouts)).toEqual(new Set([hours * 3600]));
  }
});

test("CLI AWS SSO (ALB) validation, defaults, awsEntry/spec/deployer wiring, discovery, and Secrets Manager storage", async () => {
  const ok = readOptions("erga.example.com", [
    "--host",
    "aws",
    "--profile",
    "work",
    "--deploys",
    "local",
    "--sign-in",
    "sso",
    "--issuer",
    "https://idp.example.com",
    "--client",
    "alb-client-1",
    "--pages",
    "example-pages.com",
  ]);
  expect(ok.problems).toEqual([]);
  expect(missing(ok.answers)).toEqual([]);
  expect(agentsOf(ok.answers)).toBe("off");
  expect(callbackOf("erga.example.com", true)).toBe("https://erga.example.com/oauth2/idpresponse");
  expect(planText(ok.answers, { ...nothingSeen, account: "123456789012" }).join("\n")).toContain("Application Load Balancer");

  // Rejections: non-off agents, BYO-VPC, a session longer than the load balancer's most.
  expect(missing({ ...ok.answers, agents: "bridge" }).join(" ")).toContain("--agents off");
  expect(missing({ ...ok.answers, agents: "oauth" }).join(" ")).toContain("--agents off");
  expect(missing({ ...ok.answers, egress: "vpc-123/subnet-456" }).join(" ")).toContain("two-zone");
  expect(missing({ ...ok.answers, recheckHours: "169" })).toEqual([
    "--recheck-hours on AWS SSO is 1 to 168: the load balancer's session lasts no longer.",
  ]);
  for (const hours of ["1", "168"]) expect(missing({ ...ok.answers, recheckHours: hours, given: ["recheckHours"] })).toEqual([]);
  expect(planText({ ...ok.answers, recheckHours: "5" }, { ...nothingSeen, account: "123456789012" }).join("\n")).toContain(
    "the load balancer's session lasts 5 hours, and a sign-in is checked again then"
  );
  expect(planText(ok.answers, { ...nothingSeen, account: "123456789012" }).join("\n")).toContain("session lasts 168 hours");

  // awsEntry + ssoAnswers + signInOf + decodeSpec + deployerTemplate (unconditional D7 gateParam).
  const albArn = "arn:aws:elasticloadbalancing:us-west-2:123456789012:loadbalancer/app/erga-alb/0123456789abcdef";
  const endUrl = "https://idp.example.com/logout";
  const oidc = {
    authorize: ALB_OIDC.authorize,
    token: ALB_OIDC.token,
    userinfo: ALB_OIDC.userinfo,
    end: endUrl,
  };
  const entry = awsEntry(
    { ...ok.answers, region: "us-west-2", logoutParam: "logout_uri" },
    "123456789012",
    { AppHost: DOMAINS.app, Bucket: "erga-bucket", Machine: "i-0123456789abcdef0", AlbArn: albArn },
    undefined,
    oidc
  );
  expect(entry.vars.EXTERNAL_AGENTS).toBe("off");
  expect(JSON.parse(entry.vars.SSO)).toEqual({
    alb: {
      signer: albArn,
      issuer: "https://idp.example.com",
      client: "alb-client-1",
      end: endUrl,
      logoutParam: "logout_uri",
      // The load balancer's session, which is the re-check of a sign-in there: its 7 days, in hours.
      hours: 168,
    },
  });
  expect(ssoAnswers(entry.vars.SSO)).toEqual({
    signIn: "sso",
    issuer: "https://idp.example.com",
    client: "alb-client-1",
    logoutParam: "logout_uri",
  });
  expect(signInOf({ ...ok.answers, logoutParam: "logout_uri" }, undefined, entry.vars, oidc, albArn)).toBe("ok");
  expect(signInOf({ ...ok.answers, logoutParam: "logout_uri" }, undefined, entry.vars, oidc, `${albArn}0`)).not.toBe("ok");

  // --email-claim <claim>:<prefix>: AWS SSO-only setup flag, SSO JSON wiring, ssoAnswers round-trip, planText, and syncAwsEntry.
  const withEmailClaim = readOptions("erga.example.com", [
    "--host",
    "aws",
    "--profile",
    "work",
    "--deploys",
    "local",
    "--sign-in",
    "sso",
    "--issuer",
    "https://idp.example.com",
    "--client",
    "alb-client-1",
    "--email-claim",
    "username:idp_",
    "--pages",
    "example-pages.com",
  ]);
  expect(withEmailClaim.problems).toEqual([]);
  expect(missing(withEmailClaim.answers)).toEqual([]);
  expect(planText(withEmailClaim.answers, { ...nothingSeen, account: "123456789012" }).join("\n")).toContain(
    'email from username after "idp_"'
  );
  const entryWithEmail = awsEntry(
    { ...withEmailClaim.answers, region: "us-west-2" },
    "123456789012",
    { AppHost: DOMAINS.app, Bucket: "erga-bucket", Machine: "i-0123456789abcdef0", AlbArn: albArn },
    undefined,
    oidc
  );
  expect(JSON.parse(entryWithEmail.vars.SSO)).toEqual({
    alb: {
      signer: albArn,
      issuer: "https://idp.example.com",
      client: "alb-client-1",
      end: endUrl,
      email: { claim: "username", prefix: "idp_" },
      hours: 168,
    },
  });
  expect(ssoAnswers(entryWithEmail.vars.SSO)).toEqual({
    signIn: "sso",
    issuer: "https://idp.example.com",
    client: "alb-client-1",
    emailClaim: "username:idp_",
  });
  expect(signInOf(withEmailClaim.answers, undefined, entryWithEmail.vars, oidc, albArn)).toBe("ok");
  expect(signInOf(ok.answers, undefined, entryWithEmail.vars, oidc, albArn)).not.toBe("ok");
  // syncAwsEntry updates SSO on an existing ALB entry when --email-claim is given and stays idempotent.
  const syncedEmail = syncAwsEntry(entry, withEmailClaim.answers);
  expect(syncedEmail.changed).toEqual(["SSO"]);
  expect(JSON.parse(syncedEmail.entry.vars.SSO).alb.email).toEqual({ claim: "username", prefix: "idp_" });
  expect(syncAwsEntry(syncedEmail.entry, withEmailClaim.answers).changed).toEqual([]);
  // Migrating a legacy CloudFront SSO entry (which had no vars.SSO) populates SSO and EXTERNAL_AGENTS=off from outputs + oidc.
  const legacyEntry = { ...entry, vars: { GITHUB_CLIENT_ID: "", SERVER_DEFAULTS: entry.vars.SERVER_DEFAULTS } };
  const migrated = syncAwsEntry(legacyEntry, ok.answers, { AlbArn: albArn }, oidc);
  expect(migrated.changed).toEqual(["SSO", "EXTERNAL_AGENTS"]);
  expect(JSON.parse(migrated.entry.vars.SSO).alb.signer).toBe(albArn);
  expect(migrated.entry.vars.EXTERNAL_AGENTS).toBe("off");
  // Invalid --email-claim formats and non-AWS-SSO combinations are rejected.
  for (const bad of ["username", "username:", ":idp_", "username idp_", "a:b:c", "username:bad@prefix", "1bad:idp_"]) {
    expect(readOptions("erga.example.com", ["--email-claim", bad]).problems[0]).toContain("<claim>:<prefix>");
  }
  expect(missing({ ...withEmailClaim.answers, signIn: "" }).join(" ")).toContain("--email-claim");
  expect(missing({ ...withEmailClaim.answers, where: "cloudflare" }).join(" ")).toContain("--email-claim");

  const spec = Effect.runSync(
    decodeSpec({
      repo: entry.repo,
      branch: entry.branch,
      target: { kind: "aws", ...entry.aws },
      settings: entry.vars,
      secrets: ["SESSION_SECRET"],
    })
  );
  const vars = awsVars(spec.target as any, entry.vars, "abcdef012345");
  expect(vars.SSO).toBe(entry.vars.SSO);
  const dep = deployerTemplate({
    stack: entry.aws.stack,
    region: entry.aws.region,
    bucket: entry.aws.bucket,
    machine: entry.aws.machine,
    key: "arn:aws:kms:us-west-2:123456789012:key/1234",
  }) as { Resources: Record<string, any> };
  expect(dep.Resources.Deployer.Properties.Environment.Variables.ERGA_GATE).toBeUndefined();

  // discoverOidc reads userinfo_endpoint; shapeOf skips cloudFrontPrefixList and refuses missing userinfo_endpoint.
  const disc = await discoverOidc("https://idp.example.com", async () =>
    Response.json({
      issuer: "https://idp.example.com",
      authorization_endpoint: ALB_OIDC.authorize,
      token_endpoint: ALB_OIDC.token,
      userinfo_endpoint: ALB_OIDC.userinfo,
      end_session_endpoint: endUrl,
    })
  );
  expect(disc.userinfo).toBe(ALB_OIDC.userinfo);

  const awsCalls: string[][] = [];
  let savedSecret = "";
  pretendAws((args) => {
    awsCalls.push(args);
    if (args[0] == "route53" && args[1] == "list-hosted-zones")
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          HostedZones: [
            { Id: "/hostedzone/Z1APP", Name: "example.com.", Config: { PrivateZone: false } },
            { Id: "/hostedzone/Z2PAGES", Name: "example-pages.com.", Config: { PrivateZone: false } },
          ],
        }),
        stderr: "",
      };
    if (args[0] == "cloudformation" && args[1] == "describe-stacks") return { exitCode: 1, stdout: "", stderr: "Stack does not exist" };
    if (args[0] == "ssm" && args[1] == "get-parameter" && args[args.indexOf("--name") + 1] == AL2023_ARM64_PARAM)
      return { exitCode: 0, stdout: JSON.stringify({ Parameter: { Value: "ami-0123456789abcdef0" } }), stderr: "" };
    if (args[0] == "secretsmanager" && args[1] == "create-secret") {
      const f = args[args.indexOf("--secret-string") + 1].replace("file://", "");
      savedSecret = readFileSync(f, "utf8");
      return { exitCode: 0, stdout: "{}", stderr: "" };
    }
    throw new Error(`unexpected aws call: ${args.join(" ")}`);
  });
  try {
    const published = async () =>
      Response.json({
        issuer: "https://idp.example.com",
        authorization_endpoint: ALB_OIDC.authorize,
        token_endpoint: ALB_OIDC.token,
        userinfo_endpoint: ALB_OIDC.userinfo,
      });
    const built = await shapeOf({ ...ok.answers, region: "us-west-2" }, published);
    expect(built.edge.kind).toBe("alb");
    expect(built.machineImage).toBe("ami-0123456789abcdef0");
    // The stack's session is the run's hours (--recheck-hours), and the load balancer's most without them.
    const five = await shapeOf({ ...ok.answers, region: "us-west-2", recheckHours: "5" }, published);
    expect([built.edge, five.edge].map((e) => e.kind == "alb" && e.sessionHours)).toEqual([168, 5]);
    // Must NOT call ec2 describe-managed-prefix-lists for ALB.
    expect(awsCalls.some((c) => c[1] == "describe-managed-prefix-lists")).toBe(false);

    await expect(
      shapeOf({ ...ok.answers, region: "us-west-2" }, async () =>
        Response.json({
          issuer: "https://idp.example.com",
          authorization_endpoint: ALB_OIDC.authorize,
          token_endpoint: ALB_OIDC.token,
        })
      )
    ).rejects.toThrow("userinfo_endpoint");

    const dir = mkdtempSync(join(tmpdir(), "erga-alb-sec-"));
    try {
      await putOidcSecret({ ...ok.answers, region: "us-west-2" }, "super-secret-value", dir);
      expect(savedSecret).toBe("super-secret-value");
      expect(JSON.stringify(awsCalls)).not.toContain("super-secret-value");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // putOidcSecret restores a scheduled-for-deletion Secrets Manager secret and updates its value idempotently.
    const restoreCalls: string[][] = [];
    let updatedSecret = "";
    pretendAws((args) => {
      restoreCalls.push(args);
      if (args[1] == "create-secret")
        return { exitCode: 1, stdout: "", stderr: "An error occurred (ResourceExistsException): already exists" };
      if (args[1] == "describe-secret") return { exitCode: 0, stdout: JSON.stringify({ DeletedDate: "2026-12-01" }), stderr: "" };
      if (args[1] == "restore-secret") return { exitCode: 0, stdout: "{}", stderr: "" };
      if (args[1] == "put-secret-value") {
        updatedSecret = readFileSync(args[args.indexOf("--secret-string") + 1].replace("file://", ""), "utf8");
        return { exitCode: 0, stdout: "{}", stderr: "" };
      }
      throw new Error(`unexpected aws call: ${args.join(" ")}`);
    });
    const dir2 = mkdtempSync(join(tmpdir(), "erga-alb-restore-"));
    try {
      await putOidcSecret({ ...ok.answers, region: "us-west-2" }, "rotated-secret-value", dir2);
      expect(restoreCalls.map((c) => c[1])).toEqual(["create-secret", "describe-secret", "restore-secret", "put-secret-value"]);
      expect(updatedSecret).toBe("rotated-secret-value");
      expect(JSON.stringify(restoreCalls)).not.toContain("rotated-secret-value");
    } finally {
      rmSync(dir2, { recursive: true, force: true });
    }

    // applyStacks for ALB requires Secrets Manager secret, deploys PagesCertificate + main stack, and skips KVS/gateHash.
    const applyDir = mkdtempSync(join(tmpdir(), "erga-alb-apply-"));
    try {
      writeTemplates(applyDir, albShape());
      const albAnswers = { ...ok.answers, region: "us-west-2" };

      // Missing Secrets Manager secret -> clear refusal before touching CloudFormation.
      pretendAws((args) => {
        if (args[0] == "secretsmanager" && args[1] == "describe-secret")
          return { exitCode: 1, stdout: "", stderr: "ResourceNotFoundException" };
        throw new Error(`unexpected aws call: ${args.join(" ")}`);
      });
      await expect(applyStacks(applyDir, albAnswers, () => {})).rejects.toThrow("Secrets Manager");

      // Present secret -> applies <stack>-certs (PagesCertificate only) then <stack>, skipping KVS putEdgeKey & putGateHash.
      const calls: string[][] = [];
      let mainApplied = false;
      pretendAws((args) => {
        calls.push(args);
        if (args[0] == "secretsmanager" && args[1] == "describe-secret") return { exitCode: 0, stdout: "{}", stderr: "" };
        if (args[0] == "cloudformation" && args[1] == "describe-stacks") {
          const stack = args[args.indexOf("--stack-name") + 1];
          if (stack.endsWith("-certs"))
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                Stacks: [{ StackStatus: "CREATE_COMPLETE", Outputs: [{ OutputKey: "PagesCertificate", OutputValue: "arn:cert:pages" }] }],
              }),
              stderr: "",
            };
          return mainApplied
            ? {
                exitCode: 0,
                stdout: JSON.stringify({
                  Stacks: [
                    {
                      StackStatus: "CREATE_COMPLETE",
                      Outputs: [
                        { OutputKey: "AlbArn", OutputValue: albArn },
                        { OutputKey: "Machine", OutputValue: "i-0123456789abcdef0" },
                        { OutputKey: "Bucket", OutputValue: "erga-bucket" },
                        { OutputKey: "AppHost", OutputValue: DOMAINS.app },
                      ],
                    },
                  ],
                }),
                stderr: "",
              }
            : { exitCode: 1, stdout: "", stderr: "Stack does not exist" };
        }
        if (args[0] == "cloudformation" && args[1] == "create-change-set") return { exitCode: 0, stdout: "{}", stderr: "" };
        if (args[0] == "cloudformation" && args[1] == "describe-change-set") {
          const stack = args[args.indexOf("--stack-name") + 1];
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              Status: "CREATE_COMPLETE",
              Changes: [
                {
                  ResourceChange: {
                    Action: "Add",
                    LogicalResourceId: stack.endsWith("-certs") ? "PagesCertificate" : "Alb",
                    ResourceType: stack.endsWith("-certs")
                      ? "AWS::CertificateManager::Certificate"
                      : "AWS::ElasticLoadBalancingV2::LoadBalancer",
                  },
                },
              ],
            }),
            stderr: "",
          };
        }
        if (args[0] == "cloudformation" && args[1] == "execute-change-set") {
          if (!args[args.indexOf("--stack-name") + 1].endsWith("-certs")) mainApplied = true;
          return { exitCode: 0, stdout: "{}", stderr: "" };
        }
        if (args[0] == "ssm" && args[1] == "put-parameter") return { exitCode: 0, stdout: "{}", stderr: "" };
        throw new Error(`unexpected aws call: ${args.join(" ")}`);
      });
      const outs = await applyStacks(applyDir, albAnswers, () => {});
      expect(outs.AlbArn).toBe(albArn);
      expect(calls.some((c) => c[0] == "cloudfront-keyvaluestore")).toBe(false);
      expect(calls.some((c) => c[0] == "ssm" && c[1] == "put-parameter")).toBe(true);
      const mainCreate = calls.find((c) => c[1] == "create-change-set" && c[c.indexOf("--stack-name") + 1] == "erga-example-com")!;
      expect(mainCreate).toContain("ParameterKey=PagesCertificate,ParameterValue=arn:cert:pages");

      // observeAws checks Secrets Manager for ALB secret (never SSM idpSecretParam).
      const obsCalls: string[][] = [];
      pretendAws((args) => {
        obsCalls.push(args);
        if (args[0] == "configure" && args[1] == "list-profiles") return { exitCode: 0, stdout: "work\n", stderr: "" };
        if (args[0] == "configure" && args[1] == "get") return { exitCode: 0, stdout: "us-west-2\n", stderr: "" };
        if (args[0] == "sts")
          return { exitCode: 0, stdout: JSON.stringify({ Account: "123456789012", Arn: "arn:aws:iam::123456789012:root" }), stderr: "" };
        if (args[0] == "route53")
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              HostedZones: [
                { Name: "example.com.", Config: { PrivateZone: false } },
                { Name: "example-pages.com.", Config: { PrivateZone: false } },
              ],
            }),
            stderr: "",
          };
        if (args[0] == "cloudformation") return { exitCode: 1, stdout: "", stderr: "does not exist" };
        if (args[0] == "ssm" && args[1] == "get-parameters-by-path")
          return { exitCode: 0, stdout: JSON.stringify({ Parameters: [] }), stderr: "" };
        if (args[0] == "secretsmanager" && args[1] == "describe-secret") return { exitCode: 0, stdout: "{}", stderr: "" };
        throw new Error(`unexpected aws call: ${args.join(" ")}`);
      });
      const seen = await observeAws(applyDir, { ...albAnswers, issuer: "" }, { ...nothingSeen });
      expect(seen.app).toBe(true);
      expect(obsCalls.some((c) => c[0] == "secretsmanager" && c[1] == "describe-secret")).toBe(true);
      expect(obsCalls.some((c) => c[0] == "ssm" && c[1] == "describe-parameters")).toBe(false);

      // changedVars passes seen.stack.outputs.AlbArn to varsOf so re-running setup on a live ALB instance sees no false SSO diff.
      const entry = awsEntry(
        albAnswers,
        "123456789012",
        {
          Bucket: "b",
          Key: "k",
          Machine: "i-1",
          AppHost: "erga.example.com",
          AlbArn: albArn,
        },
        undefined,
        ALB_OIDC
      );
      expect(
        changedVars(albAnswers, {
          ...nothingSeen,
          vars: entry.vars,
          oidc: ALB_OIDC,
          stack: { status: "CREATE_COMPLETE", outputs: { AlbArn: albArn }, resources: [] },
        })
      ).toEqual([]);

      // writeTemplates automatically compacts ALB + PrivateLink templates when pretty JSON would exceed TEMPLATE_MAX.
      const privPaths = writeTemplates(
        applyDir,
        albShape({
          privateAgent: {
            host: "mcp.private.example.com",
            zone: "Z3PRIV",
            principals: ["arn:aws:iam::111122223333:root", "arn:aws:iam::444455556666:root"],
          },
        })
      );
      for (const p of privPaths) expect(Buffer.byteLength(readFileSync(p, "utf8"))).toBeLessThanOrEqual(TEMPLATE_MAX);
    } finally {
      rmSync(applyDir, { recursive: true, force: true });
    }
  } finally {
    pretendAws((args) => {
      throw new Error(`unexpected aws call: ${args.join(" ")}`);
    });
  }
});

test("each run of setup writes the load balancer's session, in hours, into the sign-in setting of an entry that exists", () => {
  const flags = ["--host", "aws", "--profile", "work", "--deploys", "local", "--sign-in", "sso", "--agents", "off"];
  const rest = ["--issuer", "https://idp.example.com", "--client", "alb-client-1", "--pages", "example-pages.com"];
  const run = (...more: string[]) => {
    const read = readOptions("erga.example.com", [...flags, ...rest, ...more]);
    expect(read.problems).toEqual([]);
    return { ...read.answers, region: "us-west-2" };
  };
  const signer = "arn:aws:elasticloadbalancing:us-west-2:123456789012:loadbalancer/app/erga-alb/0123456789abcdef";
  const oidc = { authorize: ALB_OIDC.authorize, token: ALB_OIDC.token, userinfo: ALB_OIDC.userinfo, end: "https://idp.example.com/logout" };
  const outputs = { AppHost: DOMAINS.app, Bucket: "erga-bucket", Machine: "i-0123456789abcdef0", AlbArn: signer };
  const made = (a: ReturnType<typeof run>) => ({ ...awsEntry(a, "123456789012", outputs, undefined, oidc), live: true as const });
  const sign = (alb: Record<string, unknown>) => JSON.stringify({ alb });
  const base = { signer, issuer: "https://idp.example.com", client: "alb-client-1", end: oidc.end };

  // An entry from before the hours (its keys: signer, issuer, client, end), and setup's command as it was recorded:
  // the entry gets what a first deploy writes, and the server shows those hours, locked.
  const before = { ...made(run()), vars: { ...made(run()).vars, SSO: sign(base) } };
  expect(frontSessionHours(made(run()).vars.SSO)).toBe(168);
  const synced = syncAwsEntry(before, run());
  expect(synced.changed).toEqual(["SSO"]);
  expect(synced.entry.vars.SSO).toBe(sign({ ...base, hours: 168 }));
  expect(synced.entry.vars.SSO).toBe(made(run()).vars.SSO);
  expect(synced.entry).toEqual({ ...before, vars: { ...before.vars, SSO: synced.entry.vars.SSO } });
  // The same run again changes nothing: no deploy.
  expect(syncAwsEntry(synced.entry, run()).changed).toEqual([]);

  // --recheck-hours gives the stack that session, and the entry the same hours; without it again, the most again.
  const two = syncAwsEntry(synced.entry, run("--recheck-hours", "5"));
  expect(two.changed).toEqual(["SSO"]);
  expect(two.entry.vars.SSO).toBe(made(run("--recheck-hours", "5")).vars.SSO);
  expect(frontSessionHours(two.entry.vars.SSO)).toBe(5);
  expect(frontSessionHours(syncAwsEntry(two.entry, run()).entry.vars.SSO)).toBe(168);

  // An email claim that the entry has stays with a run that does not name it, and the keys keep a first deploy's order
  // (an entry that an older setup wrote has "hours" before "email").
  const claim = { claim: "username", prefix: "idp_" };
  const withClaim = made(run("--email-claim", "username:idp_")).vars.SSO;
  for (const had of [sign({ ...base, email: claim }), sign({ ...base, hours: 168, email: claim })]) {
    const kept = syncAwsEntry({ ...before, vars: { ...before.vars, SSO: had } }, run());
    expect(kept.changed).toEqual(["SSO"]);
    expect(kept.entry.vars.SSO).toBe(withClaim);
  }
  expect(withClaim).toBe(sign({ ...base, email: claim, hours: 168 }));
});
