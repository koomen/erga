// Oracles for AWS deployer & Terraform governance:
//   - deploy/hosts/aws/deployer.ts & deploy/hosts/aws/deployer-entry.ts (zipOne, roleStatements, documentContent,
//     reconcileDeployerPolicy, hasDeployer, setAuto, syncDeployer, deployerCode)
//   - deploy/hosts/aws/terraform.ts (parseTerraformBootstrap, awsEntryFromTerraform, terraformDiff,
//     auditShapeFromTerraform, missingBootstrapSecrets, secretsForBootstrap, bootstrapTerraformMachine fail-closed SSM,
//     PRIVATE_AGENT_KEY written once into its empty secret, & EC2 replacement sync)
// Imported by dev/oracles/deploy/deploy-aws-cli.oracle.test.ts.
//
// Below the standard: 61% of the faults planted in deploy/hosts/aws/deployer.ts are caught (153 of 249), and 36% of
// those in deploy/hosts/aws/terraform.ts (72 of 195).

import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Arbitrary, Schema } from "effect";
import { awsCli, type Ended, pretendAws } from "../../../deploy/hosts/aws/cli.ts";
import {
  DEPLOYER_POLICY_NAME,
  DEPLOYER_STUB,
  type DeployerShape,
  deployerCode,
  deployerName,
  documentContent,
  hasDeployer,
  reconcileDeployerPolicy,
  roleStatements,
  setAuto,
  syncDeployer,
  zipOne,
} from "../../../deploy/hosts/aws/deployer.ts";
import {
  auditShapeFromTerraform,
  awsEntryFromTerraform,
  bootstrapTerraformMachine,
  missingBootstrapSecrets,
  parseTerraformBootstrap,
  secretsForBootstrap,
  type TerraformBootstrap,
  terraformDiff,
  writeTerraformAuditBundle,
} from "../../../deploy/hosts/aws/terraform.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { failErr, hasSeq, makeAwsEntry, okJson } from "./aws-stack-deploy.ts";

const DeployerCaseSchema = Schema.Literals([
  "zip-policy-document-and-has-deployer",
  "sync-deployer-update-and-noop",
  "sync-deployer-absent-and-set-auto",
  "terraform-entry-diff-secrets-and-audit-bundle",
  "terraform-bootstrap-fail-closed-and-ec2-replacement",
  "terraform-private-agent-key-write-once",
]);
const DeployerHistorySchema = Schema.Struct({
  kind: DeployerCaseSchema,
  withPrivateAgent: Schema.Boolean,
});

let cachedCode: Uint8Array | null = null;
async function getDeployerCode(): Promise<Uint8Array> {
  return (cachedCode ??= await deployerCode());
}

function sampleBootstrap(withPrivateAgent: boolean, machine = "i-0123456789abcdef0"): TerraformBootstrap {
  return {
    account: "123456789012",
    region: "us-west-2",
    stack: "erga-prod",
    bucket: "erga-prod-bkt",
    machine,
    app: "app.example.com",
    pages: "pages.example.com",
    alb: {
      arn: "arn:aws:elasticloadbalancing:us-west-2:123456789012:loadbalancer/app/ergaprod/0123456789abcdef",
      oidc: {
        issuer: "https://idp.example.com",
        authorization_endpoint: "https://idp.example.com/authorize",
        token_endpoint: "https://idp.example.com/token",
        user_info_endpoint: "https://idp.example.com/userinfo",
        client_id: "cid-1",
        scope: "openid email profile",
        session_hours: 168,
        end_session_endpoint: "https://idp.example.com/logout",
        logout_param: "logout_uri",
        email_claim: { claim: "username", prefix: "Idp_" },
      },
    },
    private_agent: withPrivateAgent
      ? {
          host: "mcp.app.example.com",
          key: "arn:aws:secretsmanager:us-west-2:123456789012:secret:priv-1",
          service: "com.amazonaws.vpce.us-west-2.vpce-svc-1234",
        }
      : null,
    deployer: "erga-prod-deployer",
  };
}

defineOracle({
  id: "deploy.aws.deployer-and-terraform",
  owns: ["deploy/hosts/aws/deployer.ts", "deploy/hosts/aws/deployer-entry.ts", "deploy/hosts/aws/terraform.ts"],
  law: {
    id: "aws-deployer-sync-and-terraform-bootstrap",
    statement:
      "deployer.ts builds deterministic zip archives, least-privilege IAM role statements, fixed SSM document content, and syncDeployer uploads code and reconciles ERGA_MACHINE/ERGA_BUCKET and IAM EC2 instance ARNs; terraform.ts decodes Terraform bootstrap outputs, preserves live/vars/upstream across re-registers, persists generated bootstrap secrets without overwriting held SSM values, fails closed when SSM read fails, writes a random PRIVATE_AGENT_KEY (through a file, never an argument) only into its empty secret, never over a value and never after a failed read, and reprovisions + syncs the deployer on EC2 replacement.",
    authority: "deploy/hosts/aws/deployer.ts; deploy/hosts/aws/deployer-entry.ts; deploy/hosts/aws/terraform.ts",
  },
  arbitrary: Arbitrary.schema(DeployerHistorySchema),
  histories: {
    fixedSeeds: [4005, 4006],
    runs: 10,
    fixed: [
      {
        name: "deployer-zip-policy-document-and-has",
        enters: ["dep:zip-policy", "dep:has-deployer"],
        history: { kind: "zip-policy-document-and-has-deployer", withPrivateAgent: true },
      },
      {
        name: "deployer-sync-update-and-noop",
        enters: ["dep:sync-update", "dep:sync-noop"],
        history: { kind: "sync-deployer-update-and-noop", withPrivateAgent: false },
      },
      {
        name: "deployer-sync-absent-and-set-auto",
        enters: ["dep:sync-absent", "dep:set-auto"],
        history: { kind: "sync-deployer-absent-and-set-auto", withPrivateAgent: false },
      },
      {
        name: "terraform-entry-diff-secrets-and-bundle",
        enters: ["tf:entry-diff", "tf:secrets-bundle"],
        history: { kind: "terraform-entry-diff-secrets-and-audit-bundle", withPrivateAgent: true },
      },
      {
        name: "terraform-bootstrap-fail-closed-and-replacement",
        enters: ["tf:fail-closed", "tf:ec2-replace"],
        history: { kind: "terraform-bootstrap-fail-closed-and-ec2-replacement", withPrivateAgent: true },
      },
      {
        name: "terraform-private-agent-key-write-once",
        enters: ["tf:key-written", "tf:key-kept", "tf:key-fail-closed"],
        history: { kind: "terraform-private-agent-key-write-once", withPrivateAgent: true },
      },
    ],
  },
  states: [
    "dep:zip-policy",
    "dep:has-deployer",
    "dep:sync-update",
    "dep:sync-noop",
    "dep:sync-absent",
    "dep:set-auto",
    "tf:entry-diff",
    "tf:secrets-bundle",
    "tf:fail-closed",
    "tf:ec2-replace",
    "tf:key-written",
    "tf:key-kept",
    "tf:key-fail-closed",
  ],
  model: (h) => ({ outcome: h.kind }),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(h, observe) {
        const dir = mkdtempSync(join(tmpdir(), "erga-deployer-oracle-"));
        let outcome = "bad";
        try {
          const shape: DeployerShape = {
            stack: "erga-prod",
            region: "us-west-2",
            account: "123456789012",
            bucket: "erga-prod-bkt",
            machine: "i-0123456789abcdef0",
            key: "arn:aws:kms:us-west-2:123456789012:key/k-1",
            document: "erga-prod-deployer-doc1",
            ...(h.withPrivateAgent ? { privateAgentKey: "arn:aws:secretsmanager:us-west-2:123456789012:secret:priv-1" } : {}),
          };

          if (h.kind == "zip-policy-document-and-has-deployer") {
            const nameOk = deployerName("erga-prod") == "erga-prod-deployer" && DEPLOYER_STUB.includes("bun erga register");
            const payload = new TextEncoder().encode("exports.handler = async () => 'ok';");
            const z1 = zipOne("index.js", payload);
            const z2 = zipOne("index.js", payload);
            const dv = new DataView(z1.buffer, z1.byteOffset, z1.byteLength);
            const zipOk =
              z1.length == z2.length &&
              z1.every((b, i) => b == z2[i]) &&
              dv.getUint32(0, true) == 0x04034b50 &&
              dv.getUint32(z1.length - 22, true) == 0x06054b50;

            const stmts = roleStatements(shape);
            const doc = documentContent(shape) as {
              schemaVersion: string;
              parameters: Record<string, { allowedValues?: string[]; allowedPattern?: string }>;
              mainSteps: [{ inputs: { runCommand: string[] } }];
            };
            const docOk =
              doc.schemaVersion == "2.2" &&
              doc.parameters.action?.allowedValues?.join(",") == "load,back,deployed,sql" &&
              doc.mainSteps[0].inputs.runCommand.join("\n").includes("erga-prod-bkt") &&
              (h.withPrivateAgent
                ? doc.mainSteps[0].inputs.runCommand.join("\n").includes("priv-1")
                : !doc.mainSteps[0].inputs.runCommand.join("\n").includes("priv-1"));
            const policy = { Version: "2012-10-17", Statement: stmts };
            const same = reconcileDeployerPolicy(policy, {
              account: shape.account!,
              region: shape.region,
              bucket: shape.bucket,
              machine: shape.machine,
            });
            const moved = reconcileDeployerPolicy(policy, {
              account: shape.account!,
              region: shape.region,
              bucket: "erga-prod-bkt-2",
              machine: "i-09998888777766665",
            });
            const sendRes = moved.policy.Statement.find((s) => s.Action == "ssm:SendCommand")?.Resource;
            const policyOk =
              stmts.length == 7 &&
              !same.changed &&
              moved.changed &&
              Array.isArray(sendRes) &&
              sendRes.includes("arn:aws:ec2:us-west-2:123456789012:instance/i-09998888777766665") &&
              !sendRes.includes(`arn:aws:ec2:us-west-2:123456789012:instance/${shape.machine}`);

            const code = await getDeployerCode();
            const codeOk = code.length > 10_000;
            if (nameOk && zipOk && docOk && policyOk && codeOk) observe("reach", "dep:zip-policy");

            let fnMode: "real" | "stub" | "missing" | "denied" = "real";
            pretendAws((args) => {
              if (args[0] == "lambda" && args[1] == "get-function-configuration") {
                if (fnMode == "real") return okJson({ FunctionName: "erga-prod-deployer", CodeSize: 90_000 });
                if (fnMode == "stub") return okJson({ FunctionName: "erga-prod-deployer", CodeSize: 300 });
                if (fnMode == "missing") return failErr("ResourceNotFoundException: Function not found");
                return failErr("AccessDeniedException");
              }
              return failErr(`unexpected: ${args.join(" ")}`);
            });
            const aws = awsCli({ profile: "ops", region: "us-west-2" });
            const hasReal = await hasDeployer(aws, "erga-prod");
            fnMode = "stub";
            const hasStub = await hasDeployer(aws, "erga-prod");
            fnMode = "missing";
            const hasMissing = await hasDeployer(aws, "erga-prod");
            fnMode = "denied";
            let deniedThrew = false;
            try {
              await hasDeployer(aws, "erga-prod");
            } catch {
              deniedThrew = true;
            }
            const hasOk = hasReal === true && hasStub === false && hasMissing === false && deniedThrew;
            if (hasOk) observe("reach", "dep:has-deployer");
            if (nameOk && zipOk && docOk && policyOk && codeOk && hasOk) outcome = h.kind;
          } else if (h.kind == "sync-deployer-update-and-noop") {
            const bytes = new TextEncoder().encode("exports.handler = async () => 'v2';");
            const wantSha = createHash("sha256").update(zipOne("index.js", bytes)).digest("base64");
            const oldPolicy = { Version: "2012-10-17", Statement: roleStatements(shape) };
            let curSha = "old-sha";
            let curEnv = {
              ERGA_STACK: "erga-prod",
              ERGA_BUCKET: "erga-prod-bkt",
              ERGA_MACHINE: "i-0123456789abcdef0",
              ERGA_DOCUMENT: "erga-prod-deployer-doc1",
            };
            let curPolicy = oldPolicy;
            const calls: string[][] = [];
            pretendAws((args) => {
              calls.push(args);
              if (args[0] == "lambda" && args[1] == "get-function-configuration")
                return okJson({
                  FunctionName: "erga-prod-deployer",
                  CodeSha256: curSha,
                  State: "Active",
                  LastUpdateStatus: "Successful",
                  Role: "arn:aws:iam::123456789012:role/erga-prod-deployer",
                  Environment: { Variables: curEnv },
                });
              if (args[0] == "lambda" && args[1] == "update-function-code") {
                curSha = wantSha;
                return okJson({});
              }
              if (args[0] == "lambda" && args[1] == "update-function-configuration") {
                curEnv = JSON.parse(args[args.indexOf("--environment") + 1]!).Variables;
                return okJson({});
              }
              if (args[0] == "lambda" && args[1] == "wait") return okJson({});
              if (args[0] == "iam" && args[1] == "get-role-policy") {
                if (!hasSeq(args, ["--policy-name", DEPLOYER_POLICY_NAME])) return failErr("wrong policy name");
                return okJson({ PolicyDocument: curPolicy });
              }
              if (args[0] == "iam" && args[1] == "put-role-policy") {
                curPolicy = JSON.parse(args[args.indexOf("--policy-document") + 1]!);
                return okJson({});
              }
              return failErr(`unexpected: ${args.join(" ")}`);
            });
            const aws = awsCli({ profile: "ops", region: "us-west-2" });
            const nextEntry = makeAwsEntry({
              aws: { ...makeAwsEntry().aws, machine: "i-09998888777766665" },
            });
            const r1 = await syncDeployer(nextEntry, () => {}, aws, bytes);
            const updateOk =
              r1.present &&
              r1.codeUpdated &&
              r1.envUpdated &&
              r1.roleUpdated &&
              curEnv.ERGA_MACHINE == "i-09998888777766665" &&
              JSON.stringify(curPolicy).includes("i-09998888777766665");
            if (updateOk) observe("reach", "dep:sync-update");

            calls.length = 0;
            const r2 = await syncDeployer(nextEntry, () => {}, aws, bytes);
            const noopOk =
              r2.present &&
              !r2.codeUpdated &&
              !r2.envUpdated &&
              !r2.roleUpdated &&
              !calls.some((c) => c[1] == "update-function-code" || c[1] == "update-function-configuration" || c[1] == "put-role-policy");
            if (noopOk) observe("reach", "dep:sync-noop");
            if (updateOk && noopOk) outcome = h.kind;
          } else if (h.kind == "sync-deployer-absent-and-set-auto") {
            let cmdMode: "absent" | "set-auto" = "absent";
            pretendAws((args) => {
              if (cmdMode == "absent" && args[0] == "lambda" && args[1] == "get-function-configuration")
                return failErr("ResourceNotFoundException: Function not found");
              if (cmdMode == "set-auto" && args[0] == "ssm" && args[1] == "send-command")
                return okJson({ Command: { CommandId: "c-auto" } });
              if (cmdMode == "set-auto" && args[0] == "ssm" && args[1] == "get-command-invocation")
                return okJson({ Status: "Success", StandardOutputContent: '{"auto":"commits"}\n', StandardErrorContent: "" });
              return failErr(`unexpected: ${args.join(" ")}`);
            });
            const aws = awsCli({ profile: "ops", region: "us-west-2" });
            const absentRes = await syncDeployer(makeAwsEntry(), () => {}, aws, new TextEncoder().encode("x"));
            const absentOk = !absentRes.present && !absentRes.codeUpdated && !absentRes.envUpdated && !absentRes.roleUpdated;
            if (absentOk) observe("reach", "dep:sync-absent");

            cmdMode = "set-auto";
            const mode = await setAuto(makeAwsEntry(), "commits");
            const autoOk = mode == "commits";
            if (autoOk) observe("reach", "dep:set-auto");
            if (absentOk && autoOk) outcome = h.kind;
          } else if (h.kind == "terraform-entry-diff-secrets-and-audit-bundle") {
            const b1 = sampleBootstrap(h.withPrivateAgent, "i-0123456789abcdef0");
            const b2 = sampleBootstrap(h.withPrivateAgent, "i-09998888777766665");
            const parsedBare = parseTerraformBootstrap(JSON.stringify(b1));
            const parsedWrapped = parseTerraformBootstrap(JSON.stringify({ erga_bootstrap: { value: b1 } }));
            const e1 = {
              ...awsEntryFromTerraform(parsedBare, { profile: "ops" }),
              live: true as const,
              upstream: { repo: "github.com/example/erga", branch: "main" },
            };
            const e2 = awsEntryFromTerraform(b2, {
              profile: "default",
              existing: { ...e1, vars: { ...e1.vars, OAUTH_REDIRECTS: '["https://agent.example.com/cb"]' } },
            });
            const diff = terraformDiff(e1, e2);
            const entryOk =
              JSON.stringify(parsedBare) == JSON.stringify(parsedWrapped) &&
              e2.aws.machine == "i-09998888777766665" &&
              e2.live === true &&
              e2.upstream?.branch == "main" &&
              e2.profile == "ops" &&
              e2.vars.OAUTH_REDIRECTS == '["https://agent.example.com/cb"]' &&
              diff.machineChanged &&
              diff.oldMachine == "i-0123456789abcdef0";
            if (entryOk) observe("reach", "tf:entry-diff");

            const missingAll = missingBootstrapSecrets([]);
            const sec1 = secretsForBootstrap(dir, e1.host, []);
            const sec2 = secretsForBootstrap(dir, e1.host, ["SESSION_SECRET"]);
            const sec3 = secretsForBootstrap(dir, e1.host, ["SESSION_SECRET", "SECRETS_KEY"]);
            const auditShape = auditShapeFromTerraform(b1, { pages: "p", sw: "s" });
            const manifest = await writeTerraformAuditBundle(dir, b1);
            const secretsBundleOk =
              Object.keys(missingAll).sort().join(",") == "SECRETS_KEY,SESSION_SECRET" &&
              sec2.SECRETS_KEY == sec1.SECRETS_KEY &&
              !("SESSION_SECRET" in sec2) &&
              Object.keys(sec3).length == 0 &&
              auditShape.stack == b1.stack &&
              Boolean(auditShape.privateAgentHost) == h.withPrivateAgent &&
              existsSync(join(dir, "aws", `${b1.stack}-audit`, "manifest.json")) &&
              manifest.front == "alb";
            if (secretsBundleOk) observe("reach", "tf:secrets-bundle");
            if (entryOk && secretsBundleOk) outcome = h.kind;
          } else if (h.kind == "terraform-private-agent-key-write-once") {
            // The PrivateLink key's secret is Terraform's, empty; the bootstrap fills it once, never over a value.
            const b = sampleBootstrap(h.withPrivateAgent);
            const e = awsEntryFromTerraform(b, { profile: "ops" });
            let secret: "empty" | "held" | "unreadable" = "empty";
            const writes: { argv: string; value: string }[] = [];
            let describes = 0;
            pretendAws((args): Ended => {
              const op = `${args[0]} ${args[1]}`;
              if (op == "ssm get-parameters-by-path")
                return okJson({ Parameters: [{ Name: `/erga/${b.stack}/SESSION_SECRET` }, { Name: `/erga/${b.stack}/SECRETS_KEY` }] });
              if (op == "secretsmanager describe-secret") {
                describes++;
                if (secret == "unreadable") return failErr("AccessDeniedException: secretsmanager:DescribeSecret");
                return okJson(
                  secret == "held"
                    ? { ARN: b.private_agent?.key, VersionIdsToStages: { v1: ["AWSCURRENT"] } }
                    : { ARN: b.private_agent?.key }
                );
              }
              if (op == "secretsmanager put-secret-value") {
                const uri = args[args.indexOf("--secret-string") + 1]!;
                writes.push({ argv: args.join(" "), value: uri.startsWith("file://") ? readFileSync(uri.slice(7), "utf8") : "" });
                return okJson({});
              }
              if (op == "s3api head-object") return okJson({});
              if (op == "ssm describe-instance-information") return okJson({ InstanceInformationList: [{ PingStatus: "Online" }] });
              if (op == "ssm send-command") return okJson({ Command: { CommandId: "c-key" } });
              if (op == "ssm get-command-invocation")
                return okJson({ Status: "Success", StandardOutputContent: "ok\n", StandardErrorContent: "" });
              if (op == "lambda get-function-configuration") return failErr("ResourceNotFoundException: Function not found");
              return failErr(`unexpected: ${args.join(" ")}`);
            });
            const aws = awsCli({ profile: "ops", region: "us-west-2" });
            const boot = () => bootstrapTerraformMachine(e, () => {}, { aws, dir, deployerCodeBytes: new TextEncoder().encode("x") });

            const first = await boot();
            const writtenOk = h.withPrivateAgent
              ? writes.length == 1 &&
                /^[0-9a-f]{64}$/.test(writes[0]!.value) &&
                !writes[0]!.argv.includes(writes[0]!.value) &&
                first.secretsWritten.includes("PRIVATE_AGENT_KEY")
              : writes.length == 0 && describes == 0 && !first.secretsWritten.includes("PRIVATE_AGENT_KEY");
            if (writtenOk) observe("reach", "tf:key-written");

            secret = "held";
            const again = await boot();
            const keptOk = writes.length == (h.withPrivateAgent ? 1 : 0) && !again.secretsWritten.includes("PRIVATE_AGENT_KEY");
            if (keptOk) observe("reach", "tf:key-kept");

            secret = "unreadable";
            let closedOk = !h.withPrivateAgent;
            try {
              await boot();
            } catch (err) {
              closedOk = (err as Error).message.includes("AccessDeniedException");
            }
            closedOk &&= writes.length == (h.withPrivateAgent ? 1 : 0);
            if (closedOk) observe("reach", "tf:key-fail-closed");
            if (writtenOk && keptOk && closedOk) outcome = h.kind;
          } else {
            // bootstrapTerraformMachine: SSM read error fails closed; EC2 replacement reprovisions new machine & syncs deployer
            const bOld = sampleBootstrap(h.withPrivateAgent, "i-0123456789abcdef0");
            const bNew = sampleBootstrap(h.withPrivateAgent, "i-09998888777766665");
            const eNew = awsEntryFromTerraform(bNew, { profile: "ops", existing: awsEntryFromTerraform(bOld, { profile: "ops" }) });

            let failSsm = true;
            const ssmTargets: string[] = [];
            let putSecretsCalled = false;
            let syncedMachineEnv = "";
            let syncedPolicyJson = "";
            const oldPolicy = {
              Version: "2012-10-17",
              Statement: roleStatements({ ...shape, machine: bOld.machine }),
            };
            pretendAws((args): Ended => {
              if (args[0] == "ssm" && args[1] == "get-parameters-by-path") {
                if (failSsm) return failErr("AccessDeniedException: cannot read parameters");
                return okJson({
                  Parameters: [{ Name: `/erga/${bNew.stack}/SESSION_SECRET` }, { Name: `/erga/${bNew.stack}/SECRETS_KEY` }],
                });
              }
              if (args[0] == "secretsmanager" && args[1] == "describe-secret")
                return okJson({ VersionIdsToStages: { v1: ["AWSCURRENT"] } });
              if (args[0] == "ssm" && args[1] == "put-parameter") {
                putSecretsCalled = true;
                return okJson({});
              }
              if (args[0] == "s3api" && args[1] == "head-object") return okJson({});
              if (args[0] == "ssm" && args[1] == "describe-instance-information")
                return okJson({ InstanceInformationList: [{ PingStatus: "Online" }] });
              if (args[0] == "ssm" && args[1] == "send-command") {
                ssmTargets.push(args[args.indexOf("--instance-ids") + 1]!);
                return okJson({ Command: { CommandId: "c-boot" } });
              }
              if (args[0] == "ssm" && args[1] == "get-command-invocation")
                return okJson({ Status: "Success", StandardOutputContent: "celld v0.6.3\n", StandardErrorContent: "" });
              if (args[0] == "lambda" && args[1] == "get-function-configuration")
                return okJson({
                  FunctionName: "erga-prod-deployer",
                  CodeSha256: "stale",
                  State: "Active",
                  LastUpdateStatus: "Successful",
                  Role: "arn:aws:iam::123456789012:role/erga-prod-deployer",
                  Environment: {
                    Variables: {
                      ERGA_STACK: bNew.stack,
                      ERGA_BUCKET: bNew.bucket,
                      ERGA_MACHINE: bOld.machine,
                      ERGA_DOCUMENT: "erga-prod-deployer-doc1",
                    },
                  },
                });
              if (args[0] == "lambda" && args[1] == "update-function-code") return okJson({});
              if (args[0] == "lambda" && args[1] == "update-function-configuration") {
                syncedMachineEnv = JSON.parse(args[args.indexOf("--environment") + 1]!).Variables.ERGA_MACHINE;
                return okJson({});
              }
              if (args[0] == "lambda" && args[1] == "wait") return okJson({});
              if (args[0] == "iam" && args[1] == "get-role-policy") return okJson({ PolicyDocument: oldPolicy });
              if (args[0] == "iam" && args[1] == "put-role-policy") {
                syncedPolicyJson = args[args.indexOf("--policy-document") + 1]!;
                return okJson({});
              }
              return failErr(`unexpected: ${args.join(" ")}`);
            });
            const aws = awsCli({ profile: "ops", region: "us-west-2" });
            let failedClosed = false;
            try {
              await bootstrapTerraformMachine(eNew, () => {}, { aws, dir, deployerCodeBytes: new TextEncoder().encode("x") });
            } catch (e) {
              failedClosed = (e as Error).message.includes("AccessDeniedException") && !putSecretsCalled;
            }
            if (failedClosed) observe("reach", "tf:fail-closed");

            failSsm = false;
            const res = await bootstrapTerraformMachine(eNew, () => {}, {
              aws,
              dir,
              deployerCodeBytes: new TextEncoder().encode("exports.handler = async () => 'ok';"),
            });
            const replaceOk =
              res.secretsWritten.length == 0 &&
              !putSecretsCalled &&
              ssmTargets.length == 1 &&
              ssmTargets[0] == bNew.machine &&
              res.deployer.present &&
              res.deployer.codeUpdated &&
              res.deployer.envUpdated &&
              res.deployer.roleUpdated &&
              syncedMachineEnv == bNew.machine &&
              syncedPolicyJson.includes(bNew.machine) &&
              !syncedPolicyJson.includes(bOld.machine);
            if (replaceOk) observe("reach", "tf:ec2-replace");
            if (failedClosed && replaceOk) outcome = h.kind;
          }
        } finally {
          pretendAws(null as never);
          rmSync(dir, { recursive: true, force: true });
        }
        observe("deployer", { outcome });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "deployer")?.value;
    return differs("aws-deployer-sync-and-terraform-bootstrap", "deployer", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "catches-ssm-read-error-silently-overwriting-secrets",
      law: "aws-deployer-sync-and-terraform-bootstrap",
      history: "terraform-bootstrap-fail-closed-and-replacement",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "deployer" ? { ...o, value: { outcome: "bad" } } : o)),
    },
    {
      name: "catches-private-agent-key-overwritten",
      law: "aws-deployer-sync-and-terraform-bootstrap",
      history: "terraform-private-agent-key-write-once",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "deployer" ? { ...o, value: { outcome: "bad" } } : o)),
    },
  ],
});
