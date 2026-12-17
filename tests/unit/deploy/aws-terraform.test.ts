// Unit tests for the public AWS Terraform module (deploy/hosts/aws/terraform/) and Terraform-backed `bun erga` governance
// (`deploy/hosts/aws/terraform.ts`, `deploy/hosts/aws/audit.ts`, `deploy/cli/running.ts`).

import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "bun:test";
import { auditDir, compareAuditBundle, readDeployedEdgeCode, readObserved } from "../../../deploy/hosts/aws/audit.ts";
import type { Aws } from "../../../deploy/hosts/aws/cli.ts";
import {
  awsEntryFromTerraform,
  bootstrapTerraformMachine,
  missingBootstrapSecrets,
  parseTerraformBootstrap,
  secretsForBootstrap,
  type TerraformBootstrap,
  terraformDiff,
  writeTerraformAuditBundle,
} from "../../../deploy/hosts/aws/terraform.ts";
import { DEPLOYER_STUB, documentContent, roleStatements, zipOne } from "../../../deploy/hosts/aws/deployer.ts";
import {
  buildTerraformAuditDocument,
  buildTerraformDeployerDocument,
  buildTerraformPagesInline,
} from "../../../deploy/hosts/aws/terraform-sync.ts";
import { buildPagesFunctions } from "../../../gate/build.ts";

const ROOT = resolve(import.meta.dir, "../../..");
const TF_DIR = join(ROOT, "deploy/hosts/aws/terraform");

const jsSingleQuote = (s: string) => `'${s.replace(/\\/g, "\\\\").replace(/'/g, "\\'").replace(/\n/g, "\\n").replace(/\r/g, "\\r")}'`;

const sampleBootstrap: TerraformBootstrap = {
  account: "111122223333",
  region: "us-west-2",
  stack: "erga-example-com",
  bucket: "erga-example-com-bucket-20261209000000000000000001",
  machine: "i-0123456789abcdef0",
  app: "erga.example.com",
  pages: "pages.example.net",
  alb: {
    arn: "arn:aws:elasticloadbalancing:us-west-2:111122223333:loadbalancer/app/ergaex/0123456789abcdef",
    oidc: {
      issuer: "https://idp.example.com",
      authorization_endpoint: "https://idp.example.com/oauth2/authorize",
      token_endpoint: "https://idp.example.com/oauth2/token",
      user_info_endpoint: "https://idp.example.com/oauth2/userInfo",
      client_id: "client-123",
      scope: "openid email profile",
      session_hours: 168,
      end_session_endpoint: "https://idp.example.com/logout",
      logout_param: "logout_uri",
      email_claim: { claim: "username", prefix: "Idp_" },
    },
  },
  private_agent: {
    host: "mcp.erga.example.com",
    key: "arn:aws:secretsmanager:us-west-2:111122223333:secret:erga-private-key-erga-example-com-AbCdEf",
    service: "com.amazonaws.vpce.us-west-2.vpce-svc-0123456789abcdef0",
  },
};

test("deploy/hosts/aws/terraform/generated/pages-inline.json stays in sync with gate/build.ts and gateHash()", async () => {
  const committed = JSON.parse(readFileSync(join(TF_DIR, "generated/pages-inline.json"), "utf8"));
  const fresh = await buildTerraformPagesInline();
  expect(committed).toEqual(fresh);

  // Verify the HCL templates reproduce buildPagesFunctions() byte for byte.
  const appOrigin = "https://erga.example.com";
  const appOriginJson = JSON.stringify(appOrigin);
  const loaderScript = `${committed.loader_fn}(${appOriginJson});`;
  const loaderHash = createHash("sha256").update(loaderScript).digest("base64");
  const loaderCsp = `default-src 'none'; script-src 'sha256-${loaderHash}'; style-src 'unsafe-inline'; worker-src 'self'; frame-ancestors ${appOrigin}`;
  const loaderHtml =
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Erga</title>` +
    `<style>body{max-width:440px;margin:0 auto;padding:96px 24px;font:15px/1.5 system-ui;color-scheme:light dark}h1{margin:0 0 8px;font:600 18px/1.3 system-ui}</style>` +
    `<script>${loaderScript}</script>`;
  const clearHtml =
    `<!doctype html><script>(async () => { const sw = navigator.serviceWorker; ` +
    `try { sw.controller.postMessage({ type: "erga-pf-clear" }); } catch {} ` +
    `try { for (const name of await caches.keys()) await caches.delete(name); } catch {} ` +
    `try { for (const reg of await sw.getRegistrations()) await reg.unregister(); } catch {} ` +
    `parent.postMessage({ type: "erga-cleared" }, ${appOriginJson}); })();</script>`;

  const renderedPages = readFileSync(join(TF_DIR, "templates/gate-pages.js.tftpl"), "utf8")
    .replaceAll("${loader_html_sq}", jsSingleQuote(loaderHtml))
    .replaceAll("${clear_html_sq}", jsSingleQuote(clearHtml))
    .replaceAll("${pages_vary_sq}", jsSingleQuote(committed.pages_vary))
    .replaceAll("${clear_csp_json}", JSON.stringify(`frame-ancestors ${appOrigin}`))
    .replaceAll("${loader_csp_json}", JSON.stringify(loaderCsp));
  const renderedSw = readFileSync(join(TF_DIR, "templates/gate-pages-sw.js.tftpl"), "utf8")
    .replaceAll("${sw_script_sq}", jsSingleQuote(committed.sw_script))
    .replaceAll("${pages_vary_sq}", jsSingleQuote(committed.pages_vary));

  const built = await buildPagesFunctions({ shell: "erga.example.com", https: true }, false, () => {});
  expect(renderedPages).toBe(built.pages);
  expect(renderedSw).toBe(built.sw);
});

test("parseTerraformBootstrap accepts bare erga_bootstrap or full terraform output -json", () => {
  expect(parseTerraformBootstrap(JSON.stringify(sampleBootstrap))).toEqual(sampleBootstrap);
  expect(parseTerraformBootstrap(JSON.stringify({ erga_bootstrap: { value: sampleBootstrap } }))).toEqual(sampleBootstrap);
});

test("awsEntryFromTerraform builds ALB SSO entry and preserves existing custom vars", () => {
  const first = awsEntryFromTerraform(sampleBootstrap, { profile: "ops" });
  expect(first.host).toBe("erga.example.com");
  expect(first.profile).toBe("ops");
  expect(first.aws.privateAgent).toEqual({
    host: "mcp.erga.example.com",
    key: sampleBootstrap.private_agent!.key,
    service: sampleBootstrap.private_agent!.service!,
  });
  expect(first.vars.EXTERNAL_AGENTS).toBe("off");
  expect(JSON.parse(first.vars.SSO)).toEqual({
    alb: {
      signer: sampleBootstrap.alb.arn,
      issuer: "https://idp.example.com",
      client: "client-123",
      end: "https://idp.example.com/logout",
      logoutParam: "logout_uri",
      email: { claim: "username", prefix: "Idp_" },
      hours: 168,
    },
  });

  const updated = awsEntryFromTerraform(sampleBootstrap, {
    existing: { ...first, vars: { ...first.vars, OAUTH_REDIRECTS: '["https://agent.example.com/cb"]' } },
  });
  expect(updated.vars.OAUTH_REDIRECTS).toBe('["https://agent.example.com/cb"]');
});

test("the module plans with a read-only role: no ephemeral resource, no secret value, no generated password", () => {
  const tf = readdirSync(TF_DIR)
    .filter((f) => f.endsWith(".tf"))
    .map((f) => readFileSync(join(TF_DIR, f), "utf8"))
    .join("\n")
    .replace(/^\s*#.*$/gm, "");
  expect(tf).not.toMatch(/^\s*ephemeral\s+"/m);
  expect(tf).not.toMatch(/^\s*(resource|data)\s+"(aws_secretsmanager_secret_version|aws_secretsmanager_random_password|random_\w+)"/m);
  expect(tf).not.toMatch(/^\s*data\s+"aws_(ssm_parameters_by_path|kms_secrets?|lambda_invocation)"/m);
  expect(tf).toMatch(
    /removed\s*\{\s*from\s*=\s*aws_secretsmanager_secret_version\.private_agent_key\s*lifecycle\s*\{\s*destroy\s*=\s*false/
  );
});

test("the module keeps what an instance can not get back: older versions, the key, sign-in after a new client secret", () => {
  const tf = (f: string) => readFileSync(join(TF_DIR, f), "utf8").replace(/^\s*#.*$/gm, "");
  const storage = tf("storage.tf");
  expect(storage).toMatch(/resource "aws_s3_bucket_versioning" "main" \{[^}]*versioning_configuration \{\s*status = "Enabled"/);
  expect(storage).toMatch(
    /noncurrent_version_expiration \{\s*noncurrent_days = 30\s*\}\s*expiration \{\s*expired_object_delete_marker = true\s*\}\s*abort_incomplete_multipart_upload \{/
  );
  expect(storage).toMatch(
    /for_each = var\.deletion_protection \? \[1\] : \[\][\s\S]*?effect = "Deny"[\s\S]*?actions\s*= \["kms:ScheduleKeyDeletion"\]/
  );
  // The machine: objects and their list. No right over versions, which a restore needs.
  expect([...tf("machine.tf").matchAll(/"(s3:[^"]+)"/g)].map((m) => m[1]).sort()).toEqual([
    "s3:AbortMultipartUpload",
    "s3:DeleteObject",
    "s3:GetBucketLocation",
    "s3:GetObject",
    "s3:ListBucket",
    "s3:PutObject",
  ]);
  // No listener rule keeps an old secret.
  expect(tf("alb.tf")).not.toMatch(/ignore_changes/);
});

test("missingBootstrapSecrets generates only absent required secrets", () => {
  const noneHeld = missingBootstrapSecrets([]);
  expect(Object.keys(noneHeld).sort()).toEqual(["SECRETS_KEY", "SESSION_SECRET"]);
  expect(noneHeld.SECRETS_KEY).toMatch(/^[0-9a-f]{64}$/);
  expect(missingBootstrapSecrets(["SESSION_SECRET"])).toHaveProperty("SECRETS_KEY");
  expect(missingBootstrapSecrets(["SESSION_SECRET"])).not.toHaveProperty("SESSION_SECRET");
  expect(missingBootstrapSecrets(["SESSION_SECRET", "SECRETS_KEY"])).toEqual({});
});

test("audit resolves Firewall, ALB, TargetGroup, and PrivateNlbFirewall without CloudFormation for Terraform-managed instances", async () => {
  const dir = mkdtempSync(join(tmpdir(), "erga-tf-audit-"));
  try {
    const manifest = await writeTerraformAuditBundle(dir, sampleBootstrap);
    const bDir = auditDir(dir, sampleBootstrap.stack);
    const entry = awsEntryFromTerraform(sampleBootstrap);
    const pagesJs = readFileSync(join(bDir, "GatePages.js"), "utf8");
    const pagesSwJs = readFileSync(join(bDir, "GatePagesSw.js"), "utf8");
    const nginxConf = readFileSync(join(bDir, "erga-private-agent.conf"), "utf8");
    const albSpec = JSON.parse(readFileSync(join(bDir, "AlbListeners.json"), "utf8"));

    const tgArn = "arn:aws:elasticloadbalancing:us-west-2:111122223333:targetgroup/ergaex/0123456789abcdef";
    const mainAws: Aws = (async (...args: string[]) => {
      const [svc, cmd] = args;
      if (svc == "ec2" && cmd == "describe-instances")
        return { Reservations: [{ Instances: [{ SecurityGroups: [{ GroupId: "sg-machine" }] }] }] };
      if (svc == "ec2" && cmd == "describe-security-groups") {
        if (args.includes("--filters")) return { SecurityGroups: [{ GroupId: "sg-priv-nlb" }] };
        return {
          SecurityGroups: [
            {
              IpPermissions: [
                { IpProtocol: "tcp", FromPort: 8080, ToPort: 8080, UserIdGroupPairs: [{ GroupId: "sg-alb" }] },
                { IpProtocol: "tcp", FromPort: 8082, ToPort: 8082, UserIdGroupPairs: [{ GroupId: "sg-priv-nlb" }] },
              ],
            },
          ],
        };
      }
      if (svc == "elbv2" && cmd == "describe-load-balancers")
        return { LoadBalancers: [{ LoadBalancerArn: sampleBootstrap.alb.arn, SecurityGroups: ["sg-alb"] }] };
      if (svc == "elbv2" && cmd == "describe-target-groups") return { TargetGroups: [{ TargetGroupArn: tgArn }] };
      if (svc == "elbv2" && cmd == "describe-listeners")
        return {
          Listeners: [
            { ListenerArn: "arn:l80", Port: 80, Protocol: "HTTP" },
            { ListenerArn: "arn:l443", Port: 443, Protocol: "HTTPS", SslPolicy: "ELBSecurityPolicy-TLS13-1-2-Res-2021-06" },
          ],
        };
      if (svc == "elbv2" && cmd == "describe-rules") {
        const is80 = args.includes("arn:l80");
        const l = albSpec.listeners.find((x: { port: number }) => x.port == (is80 ? 80 : 443));
        return {
          Rules: l.rules.map((r: any) => ({
            IsDefault: r.priority == "default",
            Priority: r.priority,
            Conditions: r.conditions.map((c: any) =>
              c.field == "host-header"
                ? { Field: c.field, HostHeaderConfig: { Values: c.values } }
                : c.field == "path-pattern"
                  ? { Field: c.field, PathPatternConfig: { Values: c.values } }
                  : c.field == "http-request-method"
                    ? { Field: c.field, HttpRequestMethodConfig: { Values: c.values } }
                    : { Field: c.field, HttpHeaderConfig: { HttpHeaderName: c.name, Values: c.values } }
            ),
            Actions: r.actions.map((a: any, idx: number) =>
              a.type == "authenticate-oidc"
                ? {
                    Type: a.type,
                    Order: idx + 1,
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
                  }
                : a.type == "forward"
                  ? { Type: a.type, Order: idx + 1, ForwardConfig: { TargetGroups: [{ TargetGroupArn: tgArn, Weight: 1 }] } }
                  : a.type == "redirect"
                    ? { Type: a.type, Order: idx + 1, RedirectConfig: { Protocol: a.protocol, Port: a.port, StatusCode: a.statusCode } }
                    : {
                        Type: a.type,
                        Order: idx + 1,
                        FixedResponseConfig: {
                          StatusCode: a.statusCode,
                          ContentType: a.contentType,
                          MessageBody: a.messageBody,
                        },
                      }
            ),
          })),
        };
      }
      if (svc == "elbv2" && cmd == "describe-load-balancer-attributes")
        return { Attributes: [{ Key: "idle_timeout.timeout_seconds", Value: "25" }] };
      if (svc == "ssm" && cmd == "send-command") return { Command: { CommandId: "cmd-1" } };
      if (svc == "ssm" && cmd == "get-command-invocation")
        return { Status: "Success", StandardOutputContent: `${Buffer.from(nginxConf).toString("base64")}\n`, StandardErrorContent: "" };
      throw new Error(`unexpected aws call: ${args.join(" ")}`);
    }) as Aws;

    const edgeAws: Aws = (async (...args: string[]) => {
      if (args[0] == "cloudfront" && args[1] == "get-function") {
        const name = args[args.indexOf("--name") + 1];
        const outFile = args.at(-1)!;
        writeFileSync(outFile, name.endsWith("-sw") ? pagesSwJs : pagesJs);
        return {};
      }
      throw new Error(`unexpected edgeAws call: ${args.join(" ")}`);
    }) as Aws;

    const live = await readDeployedEdgeCode(mainAws, edgeAws, manifest, entry.aws.machine, sampleBootstrap.alb.arn);
    const cmp = compareAuditBundle(bDir, live);
    expect(cmp.localErrors).toEqual([]);
    expect(cmp.diffs).toEqual([]);
    expect(cmp.ok).toBe(true);

    // readObserved also resolves albArn via elbv2 when CloudFormation stack does not exist.
    const obs = await readObserved(entry, mainAws, [], {
      github: async () => null,
      resolve: async () => [],
      request: async () => ({ status: 200, location: null }),
    });
    expect(obs.albArn).toBe(sampleBootstrap.alb.arn);
    expect(obs.albIdleTimeoutSeconds).toBe(25);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("generated deployer artifacts stay in sync with deployer.ts and deployer.tf matches roleStatements", () => {
  const committedDoc = JSON.parse(readFileSync(join(TF_DIR, "generated/deployer-document.json"), "utf8"));
  expect(committedDoc).toEqual(buildTerraformDeployerDocument());
  // When template tokens are substituted, the Terraform document script and SQL pattern match documentContent() exactly.
  const want = documentContent({
    stack: sampleBootstrap.stack,
    bucket: sampleBootstrap.bucket,
    region: sampleBootstrap.region,
    privateAgentKey: sampleBootstrap.private_agent!.key,
  }) as { parameters: { sql: { allowedPattern: string } }; mainSteps: [{ inputs: { runCommand: string[] } }] };
  expect(committedDoc.sql_pattern).toBe(want.parameters.sql.allowedPattern);
  const substituted = committedDoc.script_with_private_agent
    .replaceAll("__ERGA_STACK__", sampleBootstrap.stack)
    .replaceAll("__ERGA_BUCKET__", sampleBootstrap.bucket)
    .replaceAll("__ERGA_REGION__", sampleBootstrap.region)
    .replaceAll("__ERGA_PRIVATE_AGENT_KEY__", sampleBootstrap.private_agent!.key);
  expect(substituted.split("\n")).toEqual(want.mainSteps[0].inputs.runCommand);
  // Committed stub zip matches zipOne("index.js", DEPLOYER_STUB).
  const committedZip = Buffer.from(readFileSync(join(TF_DIR, "generated/deployer-stub.zip")));
  expect(committedZip.equals(Buffer.from(zipOne("index.js", new TextEncoder().encode(DEPLOYER_STUB))))).toBe(true);

  // deployer.tf IAM policy statements cover the exact same actions as roleStatements().
  const tf = readFileSync(join(TF_DIR, "deployer.tf"), "utf8");
  for (const stmt of roleStatements({
    stack: sampleBootstrap.stack,
    region: sampleBootstrap.region,
    account: sampleBootstrap.account,
    bucket: sampleBootstrap.bucket,
    machine: sampleBootstrap.machine,
    key: "arn:aws:kms:us-west-2:111122223333:key/1",
  })) {
    for (const action of [stmt.Action].flat()) expect(tf).toContain(`"${action}"`);
  }
});

test("secretsForBootstrap persists generated secrets in .erga/secrets.json and never overwrites held SSM secrets", () => {
  const dir = mkdtempSync(join(tmpdir(), "erga-tf-secrets-"));
  try {
    const first = secretsForBootstrap(dir, "erga.example.com", []);
    expect(Object.keys(first).sort()).toEqual(["SECRETS_KEY", "SESSION_SECRET"]);
    const stored = JSON.parse(readFileSync(join(dir, "secrets.json"), "utf8"));
    expect(stored["erga.example.com"]).toEqual(first);
    // Retrying with the same host reuses persisted values when SSM still lacks them.
    expect(secretsForBootstrap(dir, "erga.example.com", [])).toEqual(first);
    // Once SESSION_SECRET is held in SSM, only SECRETS_KEY is returned to write.
    expect(secretsForBootstrap(dir, "erga.example.com", ["SESSION_SECRET"])).toEqual({ SECRETS_KEY: first.SECRETS_KEY });
    expect(secretsForBootstrap(dir, "erga.example.com", ["SESSION_SECRET", "SECRETS_KEY"])).toEqual({});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bootstrapTerraformMachine fails closed if SSM get-parameters-by-path fails (never overwrites secrets)", async () => {
  const entry = awsEntryFromTerraform(sampleBootstrap, { profile: "ops" });
  const calls: string[] = [];
  const brokenAws: Aws = (async (...args: string[]) => {
    calls.push(`${args[0]} ${args[1]}`);
    if (args[0] == "ssm" && args[1] == "get-parameters-by-path")
      throw new Error("aws ssm get-parameters-by-path failed: AccessDeniedException");
    throw new Error(`unexpected call after SSM read failure: ${args.join(" ")}`);
  }) as Aws;
  await expect(bootstrapTerraformMachine(entry, () => {}, { aws: brokenAws })).rejects.toThrow("AccessDeniedException");
  expect(calls).toEqual(["ssm get-parameters-by-path"]);
});

test("EC2 replacement syncs new instance id in entry, reprovisions new machine over SSM, and updates deployer ERGA_MACHINE and IAM ARN", async () => {
  const first = awsEntryFromTerraform({ ...sampleBootstrap, deployer: "erga-example-com-deployer" }, { profile: "ops" });
  const existing = { ...first, live: true as const, vars: { ...first.vars, OAUTH_REDIRECTS: '["https://agent.example.com/cb"]' } };
  const replacedOutput: TerraformBootstrap = {
    ...sampleBootstrap,
    machine: "i-09998888777766665",
    deployer: "erga-example-com-deployer",
  };
  const next = awsEntryFromTerraform(replacedOutput, { profile: "ops", existing });
  expect(next.aws.machine).toBe("i-09998888777766665");
  expect(next.live).toBe(true);
  expect(next.vars.OAUTH_REDIRECTS).toBe('["https://agent.example.com/cb"]');

  const diff = terraformDiff(existing, next);
  expect(diff.machineChanged).toBe(true);
  expect(diff.changed).toEqual(["machine (i-0123456789abcdef0 -> i-09998888777766665)"]);

  const dir = mkdtempSync(join(tmpdir(), "erga-tf-replace-"));
  const ssmTargets: string[] = [];
  let updatedEnv: Record<string, string> | null = null;
  let updatedPolicy: any = null;
  const oldPolicy = {
    Version: "2012-10-17",
    Statement: roleStatements({
      stack: next.aws.stack,
      region: next.aws.region,
      account: next.aws.account,
      bucket: next.aws.bucket,
      machine: sampleBootstrap.machine,
      key: "arn:aws:kms:us-west-2:111122223333:key/1",
      document: "erga-example-com-deployer-abc",
    }),
  };
  const fakeAws: Aws = (async (...args: string[]) => {
    const op = `${args[0]} ${args[1]}`;
    if (op == "ssm get-parameters-by-path")
      return {
        Parameters: [{ Name: `/erga/${next.aws.stack}/SESSION_SECRET` }, { Name: `/erga/${next.aws.stack}/SECRETS_KEY` }],
      };
    if (op == "secretsmanager describe-secret") return { VersionIdsToStages: { v1: ["AWSCURRENT"] } };
    if (op == "s3api head-object") return {};
    if (op == "ssm describe-instance-information") return { InstanceInformationList: [{ PingStatus: "Online" }] };
    if (op == "ssm send-command") {
      ssmTargets.push(args[args.indexOf("--instance-ids") + 1]!);
      return { Command: { CommandId: "cmd-reprov" } };
    }
    if (op == "ssm get-command-invocation") return { Status: "Success", StandardOutputContent: "celld v0.6.3\n", StandardErrorContent: "" };
    if (op == "lambda get-function-configuration")
      return {
        FunctionName: "erga-example-com-deployer",
        CodeSha256: "stale",
        Role: `arn:aws:iam::${next.aws.account}:role/erga-example-com-deployer`,
        Environment: {
          Variables: {
            ERGA_STACK: next.aws.stack,
            ERGA_BUCKET: next.aws.bucket,
            ERGA_MACHINE: sampleBootstrap.machine,
            ERGA_DOCUMENT: "erga-example-com-deployer-abc",
          },
        },
      };
    if (op == "lambda update-function-code" || op == "lambda wait") return {};
    if (op == "lambda update-function-configuration") {
      updatedEnv = JSON.parse(args[args.indexOf("--environment") + 1]!).Variables;
      return {};
    }
    if (op == "iam get-role-policy") return { PolicyDocument: oldPolicy };
    if (op == "iam put-role-policy") {
      updatedPolicy = JSON.parse(args[args.indexOf("--policy-document") + 1]!);
      return {};
    }
    throw new Error(`unexpected aws call: ${args.join(" ")}`);
  }) as Aws;
  try {
    const logs: string[] = [];
    const res = await bootstrapTerraformMachine(next, (l) => logs.push(l), {
      aws: fakeAws,
      dir,
      deployerCodeBytes: new TextEncoder().encode("exports.handler = async () => 'ok';"),
    });
    expect(res).toEqual({
      secretsWritten: [],
      deployer: { present: true, codeUpdated: true, envUpdated: true, roleUpdated: true },
    });
    expect(ssmTargets).toEqual(["i-09998888777766665"]);
    expect(updatedEnv).toMatchObject({ ERGA_MACHINE: "i-09998888777766665" });
    const sendCmd = updatedPolicy.Statement.find((s: any) => s.Action == "ssm:SendCommand");
    expect(sendCmd.Resource).toContain(`arn:aws:ec2:us-west-2:111122223333:instance/i-09998888777766665`);
    expect(sendCmd.Resource).not.toContain(sampleBootstrap.machine);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the audit's Systems Manager document stays in sync with audit.ts, and the auditor policy allows only reads and that document", () => {
  const committed = JSON.parse(readFileSync(join(TF_DIR, "generated/audit-document.json"), "utf8"));
  expect(committed).toEqual(buildTerraformAuditDocument());
  expect(committed.reads).toEqual(["release", "private-agent-conf"]);
  const tf = readFileSync(join(TF_DIR, "audit.tf"), "utf8");
  const actions = [...tf.slice(tf.indexOf('data "aws_iam_policy_document" "auditor"')).matchAll(/"([a-z0-9]+:[A-Za-z]+)"/g)].map(
    (m) => m[1]!
  );
  expect(actions.filter((a) => !/:(Describe|Get)/.test(a))).toEqual(["ssm:SendCommand"]);
  // SendCommand only for the audit's document and this machine: never AWS-RunShellScript, or "*".
  expect(
    /actions\s*=\s*\["ssm:SendCommand"\]\s*resources\s*=\s*\[\s*aws_ssm_document\.audit\.arn,\s*aws_instance\.machine\.arn,\s*\]/.test(tf)
  ).toBe(true);
  expect(tf).not.toContain('AWS-RunShellScript"');
});
