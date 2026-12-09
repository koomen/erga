// Oracles for AWS cloud deployer installation and Lambda entrypoint:
//   - deploy/hosts/aws/deployer.ts
//   - deploy/hosts/aws/deployer-entry.ts
// Imported by dev/oracles/deploy/deploy-aws-cli.oracle.test.ts.

import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Arbitrary, Schema } from "effect";
import { awsCli, pretendAws } from "../../../deploy/hosts/aws/cli.ts";
import { handler as deployerEntryHandler } from "../../../deploy/hosts/aws/deployer-entry.ts";
import {
  deployerCode,
  deployerName,
  deployerResources,
  deployerTemplate,
  documentContent,
  hasDeployer,
  installDeployer,
  installWithAuto,
  removeDeployer,
  roleStatements,
  setAuto,
  zipOne,
} from "../../../deploy/hosts/aws/deployer.ts";
import { gateParam, liveParam } from "../../../deploy/hosts/aws/deployer/aws.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { failErr, hasSeq, makeAwsEntry, okJson, okText } from "./aws-stack-deploy.ts";

const DeployerCaseSchema = Schema.Literals([
  "template-policy-zip-code",
  "install-upload-and-skip-uptodate",
  "install-guards-and-has-remove",
  "set-auto-and-install-with-auto",
]);
const DeployerHistorySchema = Schema.Struct({
  kind: DeployerCaseSchema,
  withPrivateKey: Schema.Boolean,
});
type DeployerHistory = typeof DeployerHistorySchema.Type;

function verifyZip(z: Uint8Array, name: string, payload: Uint8Array): boolean {
  const path = new TextEncoder().encode(name);
  const crc = Bun.hash.crc32(payload);
  const dv = new DataView(z.buffer, z.byteOffset, z.byteLength);
  const localEnd = 30 + path.length + payload.length;
  const centralLen = 46 + path.length;
  const eocdOff = localEnd + centralLen;
  if (z.length != eocdOff + 22) return false;
  const localOk =
    dv.getUint32(0, true) == 0x04034b50 &&
    dv.getUint16(4, true) == 20 &&
    dv.getUint16(6, true) == 0 &&
    dv.getUint16(8, true) == 0 &&
    dv.getUint16(10, true) == 0 &&
    dv.getUint16(12, true) == 33 &&
    dv.getUint32(14, true) == crc &&
    dv.getUint32(18, true) == payload.length &&
    dv.getUint32(22, true) == payload.length &&
    dv.getUint16(26, true) == path.length &&
    dv.getUint16(28, true) == 0 &&
    new TextDecoder().decode(z.subarray(30, 30 + path.length)) == name &&
    Buffer.compare(z.subarray(30 + path.length, localEnd), payload) == 0;
  const centralOk =
    dv.getUint32(localEnd, true) == 0x02014b50 &&
    dv.getUint16(localEnd + 4, true) == ((3 << 8) | 20) &&
    dv.getUint16(localEnd + 6, true) == 20 &&
    dv.getUint16(localEnd + 8, true) == 0 &&
    dv.getUint16(localEnd + 10, true) == 0 &&
    dv.getUint16(localEnd + 12, true) == 0 &&
    dv.getUint16(localEnd + 14, true) == 33 &&
    dv.getUint32(localEnd + 16, true) == crc &&
    dv.getUint32(localEnd + 20, true) == payload.length &&
    dv.getUint32(localEnd + 24, true) == payload.length &&
    dv.getUint16(localEnd + 28, true) == path.length &&
    dv.getUint16(localEnd + 30, true) == 0 &&
    dv.getUint16(localEnd + 32, true) == 0 &&
    dv.getUint16(localEnd + 34, true) == 0 &&
    dv.getUint16(localEnd + 36, true) == 0 &&
    dv.getUint32(localEnd + 38, true) == (0o100644 << 16) >>> 0 &&
    dv.getUint32(localEnd + 42, true) == 0 &&
    new TextDecoder().decode(z.subarray(localEnd + 46, eocdOff)) == name;
  const eocdOk =
    dv.getUint32(eocdOff, true) == 0x06054b50 &&
    dv.getUint16(eocdOff + 4, true) == 0 &&
    dv.getUint16(eocdOff + 6, true) == 0 &&
    dv.getUint16(eocdOff + 8, true) == 1 &&
    dv.getUint16(eocdOff + 10, true) == 1 &&
    dv.getUint32(eocdOff + 12, true) == centralLen &&
    dv.getUint32(eocdOff + 16, true) == localEnd &&
    dv.getUint16(eocdOff + 20, true) == 0;
  return localOk && centralOk && eocdOk;
}

let entryLock: Promise<void> = Promise.resolve();

async function checkDeployerEntry(): Promise<boolean> {
  let release!: () => void;
  const prev = entryLock;
  entryLock = new Promise<void>((r) => {
    release = r;
  });
  await prev;
  const savedEnv: Record<string, string | undefined> = {};
  const envKeys = [
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
    "AWS_REGION",
    "ERGA_STACK",
    "ERGA_BUCKET",
    "ERGA_MACHINE",
    "ERGA_DOCUMENT",
  ];
  for (const k of envKeys) savedEnv[k] = process.env[k];
  const origFetch = globalThis.fetch;
  const origLog = console.log;
  let entryFetchHit = false;
  let entryEnvChecked = false;
  let line = "";
  try {
    delete process.env.AWS_ACCESS_KEY_ID;
    try {
      await deployerEntryHandler();
    } catch (e) {
      entryEnvChecked = (e as Error).message.includes("AWS_ACCESS_KEY_ID");
    }
    process.env.AWS_ACCESS_KEY_ID = "AKIAEXAMPLE";
    process.env.AWS_SECRET_ACCESS_KEY = "secret";
    process.env.AWS_REGION = "us-west-2";
    process.env.ERGA_STACK = "erga-prod";
    process.env.ERGA_BUCKET = "erga-prod-bkt";
    process.env.ERGA_MACHINE = "i-123";
    process.env.ERGA_DOCUMENT = "doc-1";
    console.log = () => {};
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      entryFetchHit = true;
      const target = String((init?.headers as Record<string, string> | undefined)?.["x-amz-target"] ?? "");
      if (target == "AmazonSSM.SendCommand") return new Response(JSON.stringify({ Command: { CommandId: "c-entry" } }), { status: 200 });
      return new Response(JSON.stringify({ Status: "Success", StandardOutputContent: "" }), { status: 200 });
    }) as unknown as typeof fetch;
    line = await deployerEntryHandler();
  } finally {
    console.log = origLog;
    globalThis.fetch = origFetch;
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    release();
  }
  return (
    typeof deployerEntryHandler == "function" && entryEnvChecked && entryFetchHit && line == "The instance has no spec: nothing to look at."
  );
}

defineOracle({
  id: "deploy.aws.deployer-install",
  owns: ["deploy/hosts/aws/deployer.ts", "deploy/hosts/aws/deployer-entry.ts"],
  law: {
    id: "aws-deployer-least-privilege-and-install",
    statement:
      "deployerTemplate produces a least-privilege IAM role scoped to this instance's releases prefix, KMS key via S3, SSM document & machine, live/gate params, and 30-day log group; zipOne builds deterministic Unix-0644 PKZIP archives; deployer-entry wires fetch and process.env into lambda(); installDeployer requires stack Key, honours vet, skips upload only when CodeSha256 is Active and not InProgress, and removeDeployer refuses stacks without erga=<name> tag.",
    authority: "deploy/hosts/aws/deployer.ts, deploy/hosts/aws/deployer-entry.ts",
  },
  arbitrary: Arbitrary.schema(DeployerHistorySchema),
  histories: {
    fixedSeeds: [4005, 4006],
    runs: 8,
    fixed: [
      {
        name: "deployer-template-policy-zip-code",
        enters: ["dp:template", "dp:zip"],
        history: { kind: "template-policy-zip-code", withPrivateKey: true },
      },
      {
        name: "deployer-install-upload-and-skip",
        enters: ["dp:upload", "dp:skip-uptodate"],
        history: { kind: "install-upload-and-skip-uptodate", withPrivateKey: false },
      },
      {
        name: "deployer-guards-has-remove",
        enters: ["dp:has", "dp:remove-guarded"],
        history: { kind: "install-guards-and-has-remove", withPrivateKey: false },
      },
      {
        name: "deployer-set-auto-and-install-with-auto",
        enters: ["dp:auto"],
        history: { kind: "set-auto-and-install-with-auto", withPrivateKey: false },
      },
    ],
  },
  states: ["dp:template", "dp:zip", "dp:upload", "dp:skip-uptodate", "dp:has", "dp:remove-guarded", "dp:auto"],
  model: (h: DeployerHistory) => ({ outcome: h.kind }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        const dir = mkdtempSync(join(tmpdir(), "erga-deployer-oracle-"));
        let outcome = "bad";
        try {
          const entry = makeAwsEntry(
            h.withPrivateKey ? { aws: { ...makeAwsEntry().aws, privateAgent: { host: "priv.example.com", key: "sec-priv-key" } } } : {}
          );
          const shape = {
            stack: entry.aws.stack,
            region: entry.aws.region,
            bucket: entry.aws.bucket,
            machine: entry.aws.machine,
            key: "arn:aws:kms:us-west-2:123456789012:key/k1",
            privateAgentKey: entry.aws.privateAgent?.key,
          };
          const dName = deployerName(entry.aws.stack);

          if (h.kind == "template-policy-zip-code") {
            const nameOk = dName == "erga-prod-deployer";
            const entryHandlerOk = await checkDeployerEntry();

            const doc = documentContent(shape) as {
              schemaVersion: string;
              description: string;
              parameters: Record<
                string,
                { type: string; interpolationType: string; default?: string; allowedValues?: string[]; allowedPattern?: string }
              >;
              mainSteps: Array<{ action: string; name: string; inputs: { timeoutSeconds: string; runCommand: string[] } }>;
            };
            const cmdText = doc.mainSteps[0]?.inputs.runCommand.join("\n") ?? "";
            const docOk =
              doc.schemaVersion == "2.2" &&
              doc.description.includes(shape.stack) &&
              doc.parameters.action?.type == "String" &&
              doc.parameters.action?.interpolationType == "ENV_VAR" &&
              doc.parameters.action?.allowedValues?.join(",") == "load,back,deployed,sql" &&
              doc.parameters.version?.type == "String" &&
              doc.parameters.version?.default === "" &&
              doc.parameters.version?.allowedPattern == "^([0-9a-f]{12})?$" &&
              doc.parameters.sql?.default === "" &&
              (doc.parameters.sql?.allowedPattern ?? "").startsWith("^(") &&
              (doc.parameters.sql?.allowedPattern ?? "").endsWith(")?$") &&
              !(doc.parameters.sql?.allowedPattern ?? "").includes("(?:") &&
              !(doc.parameters.sql?.allowedPattern ?? "").includes("\\x27") &&
              doc.mainSteps[0]?.action == "aws:runShellScript" &&
              doc.mainSteps[0]?.name == "run" &&
              doc.mainSteps[0]?.inputs.timeoutSeconds == "720" &&
              cmdText.includes(shape.bucket) &&
              (h.withPrivateKey ? cmdText.includes("sec-priv-key") : !cmdText.includes("sec-priv-key"));

            const stmts = roleStatements(shape) as Array<{ Effect: string; Action: unknown; Resource: unknown; Condition?: unknown }>;
            const s3Stmt = stmts.find((s) => s.Action == "s3:PutObject");
            const kmsStmt = stmts.find((s) => s.Action == "kms:GenerateDataKey");
            const sendStmt = stmts.find((s) => s.Action == "ssm:SendCommand");
            const getInvStmt = stmts.find((s) => s.Action == "ssm:GetCommandInvocation");
            const putParamStmt = stmts.find((s) => s.Action == "ssm:PutParameter");
            const getParamStmt = stmts.find((s) => s.Action == "ssm:GetParameter");
            const logsStmt = stmts.find((s) => Array.isArray(s.Action) && s.Action.join(",") == "logs:CreateLogStream,logs:PutLogEvents");
            const policyOk =
              stmts.length == 7 &&
              stmts.every((s) => s.Effect == "Allow") &&
              JSON.stringify(s3Stmt?.Resource) ==
                JSON.stringify({ "Fn::Sub": `arn:\${AWS::Partition}:s3:::${shape.bucket}/releases/*.tgz` }) &&
              kmsStmt?.Resource == shape.key &&
              JSON.stringify(kmsStmt?.Condition) ==
                JSON.stringify({ StringEquals: { "kms:ViaService": { "Fn::Sub": "s3.${AWS::Region}.amazonaws.com" } } }) &&
              JSON.stringify(sendStmt?.Resource) ==
                JSON.stringify([
                  { "Fn::Sub": "arn:${AWS::Partition}:ssm:${AWS::Region}:${AWS::AccountId}:document/${Document}" },
                  { "Fn::Sub": `arn:\${AWS::Partition}:ec2:\${AWS::Region}:\${AWS::AccountId}:instance/${shape.machine}` },
                ]) &&
              getInvStmt?.Resource == "*" &&
              JSON.stringify(putParamStmt?.Resource) ==
                JSON.stringify({
                  "Fn::Sub": `arn:\${AWS::Partition}:ssm:\${AWS::Region}:\${AWS::AccountId}:parameter${liveParam(shape.stack)}`,
                }) &&
              JSON.stringify(getParamStmt?.Resource) ==
                JSON.stringify({
                  "Fn::Sub": `arn:\${AWS::Partition}:ssm:\${AWS::Region}:\${AWS::AccountId}:parameter${gateParam(shape.stack)}`,
                }) &&
              JSON.stringify(logsStmt?.Resource) == JSON.stringify({ "Fn::GetAtt": ["Log", "Arn"] });

            const tpl = deployerTemplate(shape) as {
              AWSTemplateFormatVersion: string;
              Description: string;
              Resources: Record<string, { Type: string; Properties: Record<string, unknown> }>;
              Outputs: Record<string, unknown>;
            };
            const resList = deployerResources();
            const depProps = tpl.Resources.Deployer?.Properties as Record<string, unknown>;
            const envVars = (depProps?.Environment as { Variables: Record<string, unknown> })?.Variables;
            const roleProps = tpl.Resources.Role?.Properties as Record<string, unknown>;
            const schedProps = tpl.Resources.Schedule?.Properties as Record<string, unknown>;
            const startProps = tpl.Resources.Start?.Properties as Record<string, unknown>;
            const docProps = tpl.Resources.Document?.Properties as Record<string, unknown>;
            const tplOk =
              tpl.AWSTemplateFormatVersion == "2010-09-09" &&
              tpl.Description.includes(shape.stack) &&
              tpl.Resources.Document?.Type == "AWS::SSM::Document" &&
              docProps.DocumentType == "Command" &&
              docProps.DocumentFormat == "JSON" &&
              docProps.TargetType == "/AWS::EC2::Instance" &&
              tpl.Resources.Log?.Type == "AWS::Logs::LogGroup" &&
              tpl.Resources.Log?.Properties.LogGroupName == `/aws/lambda/${dName}` &&
              tpl.Resources.Log?.Properties.RetentionInDays == 30 &&
              JSON.stringify(tpl.Resources.Log?.Properties.Tags) == JSON.stringify([{ Key: "erga", Value: shape.stack }]) &&
              tpl.Resources.Role?.Type == "AWS::IAM::Role" &&
              JSON.stringify(roleProps.AssumeRolePolicyDocument) ==
                JSON.stringify({
                  Version: "2012-10-17",
                  Statement: [{ Effect: "Allow", Principal: { Service: "lambda.amazonaws.com" }, Action: "sts:AssumeRole" }],
                }) &&
              JSON.stringify(roleProps.Policies).includes('"PolicyName":"deployer"') &&
              JSON.stringify(roleProps.Policies).includes('"Version":"2012-10-17"') &&
              tpl.Resources.Deployer?.Type == "AWS::Lambda::Function" &&
              depProps.FunctionName == dName &&
              depProps.Runtime == "nodejs22.x" &&
              JSON.stringify(depProps.Architectures) == '["arm64"]' &&
              depProps.Handler == "index.handler" &&
              depProps.MemorySize == 1769 &&
              depProps.Timeout == 900 &&
              JSON.stringify(depProps.Role) == JSON.stringify({ "Fn::GetAtt": ["Role", "Arn"] }) &&
              String((depProps.Code as { ZipFile: string }).ZipFile).includes("not installed yet") &&
              JSON.stringify(depProps.LoggingConfig) == JSON.stringify({ LogGroup: { Ref: "Log" } }) &&
              envVars?.ERGA_STACK == shape.stack &&
              envVars?.ERGA_BUCKET == shape.bucket &&
              envVars?.ERGA_MACHINE == shape.machine &&
              JSON.stringify(envVars?.ERGA_DOCUMENT) == JSON.stringify({ Ref: "Document" }) &&
              tpl.Resources.Once?.Type == "AWS::Lambda::EventInvokeConfig" &&
              JSON.stringify(tpl.Resources.Once?.Properties.FunctionName) == JSON.stringify({ Ref: "Deployer" }) &&
              tpl.Resources.Once?.Properties.Qualifier == "$LATEST" &&
              tpl.Resources.Once?.Properties.MaximumRetryAttempts == 0 &&
              tpl.Resources.Schedule?.Type == "AWS::Events::Rule" &&
              schedProps.ScheduleExpression == "rate(1 minute)" &&
              schedProps.State == "ENABLED" &&
              JSON.stringify(schedProps.Targets) == JSON.stringify([{ Id: "look", Arn: { "Fn::GetAtt": ["Deployer", "Arn"] } }]) &&
              tpl.Resources.Start?.Type == "AWS::Lambda::Permission" &&
              JSON.stringify(startProps.FunctionName) == JSON.stringify({ Ref: "Deployer" }) &&
              startProps.Action == "lambda:InvokeFunction" &&
              startProps.Principal == "events.amazonaws.com" &&
              JSON.stringify(startProps.SourceArn) == JSON.stringify({ "Fn::GetAtt": ["Schedule", "Arn"] }) &&
              JSON.stringify(tpl.Outputs) ==
                JSON.stringify({ Deployer: { Value: { Ref: "Deployer" } }, Document: { Value: { Ref: "Document" } } }) &&
              resList.length == 7 &&
              resList.includes("Deployer (AWS::Lambda::Function)") &&
              resList.includes("Document (AWS::SSM::Document)");
            if (docOk && policyOk && tplOk) observe("reach", "dp:template");

            const payload = new TextEncoder().encode("exports.handler=async()=>1;");
            const z1 = zipOne("index.js", payload);
            const z2 = zipOne("index.js", payload);
            const code1 = await deployerCode();
            const code2 = await deployerCode();
            const zipOk = Buffer.compare(z1, z2) == 0 && verifyZip(z1, "index.js", payload) && code1 === code2 && code1.byteLength > 4096;
            if (zipOk) observe("reach", "dp:zip");
            if (nameOk && entryHandlerOk && docOk && policyOk && tplOk && zipOk) outcome = h.kind;
          } else if (h.kind == "install-upload-and-skip-uptodate") {
            const code = await deployerCode();
            const wantSha = createHash("sha256").update(zipOne("index.js", code)).digest("base64");
            let phase: "upload" | "skip" | "inprog" | "cfg-err" = "upload";
            const calls: string[][] = [];
            let zipPathSeen = "";
            let totalCalls = 0;
            pretendAws((args) => {
              if (++totalCalls > 80) return failErr("TOO_MANY_POLLS");
              calls.push(args);
              if (args[1] == "describe-stacks") {
                const name = args[args.indexOf("--stack-name") + 1];
                if (name == entry.aws.stack)
                  return okJson({ Stacks: [{ StackStatus: "CREATE_COMPLETE", Outputs: [{ OutputKey: "Key", OutputValue: shape.key }] }] });
                return okJson({ Stacks: [{ StackStatus: "UPDATE_COMPLETE", Outputs: [] }] });
              }
              if (args[1] == "create-change-set") return okJson({});
              if (args[1] == "describe-change-set") {
                if (phase != "upload") return okJson({ Status: "FAILED", StatusReason: "No updates are to be performed.", Changes: [] });
                return okJson({
                  Status: "CREATE_COMPLETE",
                  Changes: [{ ResourceChange: { Action: "Modify", LogicalResourceId: "Deployer", ResourceType: "AWS::Lambda::Function" } }],
                });
              }
              if (args[1] == "update-function-code") {
                const zf = args[args.indexOf("--zip-file") + 1] ?? "";
                zipPathSeen = zf.replace(/^fileb:\/\//, "");
                if (!hasSeq(args, ["lambda", "update-function-code", "--function-name", dName, "--zip-file"]) || !zf.startsWith("fileb://"))
                  return failErr("bad update-function-code");
                if (!existsSync(zipPathSeen)) return failErr("missing zip");
                return okText();
              }
              if (args[1] == "wait") {
                if (
                  !hasSeq(args, ["lambda", "wait", "function-active-v2", "--function-name", dName]) &&
                  !hasSeq(args, ["lambda", "wait", "function-updated-v2", "--function-name", dName])
                )
                  return failErr("bad lambda wait");
                return okText();
              }
              if (args[1] == "get-function-configuration") {
                if (!hasSeq(args, ["lambda", "get-function-configuration", "--function-name", dName]))
                  return failErr("bad get-function-configuration");
                if (phase == "cfg-err") return failErr("Throttling");
                if (phase == "inprog") return okJson({ CodeSha256: wantSha, State: "Active", LastUpdateStatus: "InProgress" });
                return okJson({ CodeSha256: wantSha, State: "Active", LastUpdateStatus: "Successful" });
              }
              return okText();
            });

            const uploadLogs: string[] = [];
            await installDeployer(dir, entry, (l) => uploadLogs.push(l));
            const tplOnDisk = join(dir, "aws", `${dName}.json`);
            const uploadedOk =
              existsSync(tplOnDisk) &&
              readFileSync(tplOnDisk, "utf8").includes(entry.aws.bucket) &&
              !calls.some((c) => c[1] == "get-function-configuration") &&
              calls.some((c) => c[1] == "update-function-code") &&
              calls.some((c) => c[2] == "function-active-v2") &&
              calls.some((c) => c[2] == "function-updated-v2") &&
              zipPathSeen != "" &&
              !existsSync(zipPathSeen) &&
              uploadLogs.some((l) => l.includes("about a minute")) &&
              uploadLogs.some((l) => l.includes("Auto-deploy is the instance's own switch"));
            if (uploadedOk) observe("reach", "dp:upload");

            calls.length = 0;
            phase = "skip";
            const skipLogs: string[] = [];
            await installDeployer(dir, entry, (l) => skipLogs.push(l));
            const skippedWhenClean =
              calls.some((c) => c[1] == "get-function-configuration") &&
              !calls.some((c) => c[1] == "update-function-code") &&
              !calls.some((c) => c[1] == "wait") &&
              skipLogs.some((l) => l.includes("is up to date"));

            // InProgress must NOT skip upload; get-function-configuration error must NOT abort
            calls.length = 0;
            phase = "inprog";
            await installDeployer(dir, entry, () => {});
            const uploadedWhenInProg = calls.some((c) => c[1] == "update-function-code");

            calls.length = 0;
            phase = "cfg-err";
            await installDeployer(dir, entry, () => {});
            const uploadedWhenCfgErr = calls.some((c) => c[1] == "update-function-code");

            const skippedOk = skippedWhenClean && uploadedWhenInProg && uploadedWhenCfgErr;
            if (skippedOk) observe("reach", "dp:skip-uptodate");
            if (uploadedOk && skippedOk) outcome = h.kind;
          } else if (h.kind == "install-guards-and-has-remove") {
            const aws = awsCli({ profile: entry.profile, region: entry.aws.region });
            // 1. Missing Key throws
            pretendAws((args) => {
              if (args[1] == "describe-stacks") return okJson({ Stacks: [{ StackStatus: "CREATE_COMPLETE", Outputs: [] }] });
              return okText();
            });
            let noKeyThrew = false;
            try {
              await installDeployer(dir, entry, () => {});
            } catch (e) {
              noKeyThrew = (e as Error).message.includes("no output Key");
            }

            // 2. vet() throwing aborts before execute-change-set
            let executed = false;
            let vetCalls = 0;
            pretendAws((args) => {
              if (++vetCalls > 25) return failErr("TOO_MANY_POLLS");
              if (args[1] == "describe-stacks")
                return okJson({ Stacks: [{ StackStatus: "CREATE_COMPLETE", Outputs: [{ OutputKey: "Key", OutputValue: shape.key }] }] });
              if (args[1] == "create-change-set") return okJson({});
              if (args[1] == "describe-change-set")
                return okJson({
                  Status: "CREATE_COMPLETE",
                  Changes: [{ ResourceChange: { Action: "Add", LogicalResourceId: "Deployer", ResourceType: "AWS::Lambda::Function" } }],
                });
              if (args[1] == "execute-change-set") {
                executed = true;
                return okText();
              }
              return okText();
            });
            let vetStopped = false;
            try {
              await installDeployer(
                dir,
                entry,
                () => {},
                () => {
                  throw new Error("VET_STOP");
                }
              );
            } catch (e) {
              vetStopped = (e as Error).message == "VET_STOP" && !executed;
            }

            // 3. hasDeployer: >4096 true, ==4096 false, ResourceNotFound / Function not found -> false, other error rethrown
            let fnMode: "real" | "exact4096" | "missing1" | "missing2" | "err" = "real";
            pretendAws((args) => {
              if (!hasSeq(args, ["lambda", "get-function-configuration", "--function-name", dName])) return failErr("bad hasDeployer args");
              if (fnMode == "real") return okJson({ CodeSize: 4097 });
              if (fnMode == "exact4096") return okJson({ CodeSize: 4096 });
              if (fnMode == "missing1") return failErr("ResourceNotFoundException");
              if (fnMode == "missing2") return failErr("Function not found: arn:...");
              return failErr("Throttling");
            });
            const hasReal = await hasDeployer(aws, entry.aws.stack);
            fnMode = "exact4096";
            const hasBoundary = await hasDeployer(aws, entry.aws.stack);
            fnMode = "missing1";
            const hasMiss1 = await hasDeployer(aws, entry.aws.stack);
            fnMode = "missing2";
            const hasMiss2 = await hasDeployer(aws, entry.aws.stack);
            fnMode = "err";
            let hasErrThrew = false;
            try {
              await hasDeployer(aws, entry.aws.stack);
            } catch (e) {
              hasErrThrew = (e as Error).message.includes("Throttling");
            }
            const hasOk = hasReal === true && hasBoundary === false && hasMiss1 === false && hasMiss2 === false && hasErrThrew;
            if (hasOk) observe("reach", "dp:has");

            // 4. removeDeployer: missing -> false, err -> throws, untagged -> throws & no delete, tagged -> deletes & waits
            let rmMode: "missing" | "err" | "untagged" | "wrongkey" | "tagged" = "missing";
            let deleteCalled = 0;
            let waitCalled = 0;
            pretendAws((args) => {
              if (args[1] == "describe-stacks") {
                if (!hasSeq(args, ["cloudformation", "describe-stacks", "--stack-name", dName])) return failErr("bad rm describe");
                if (rmMode == "missing") return failErr("does not exist");
                if (rmMode == "err") return failErr("AccessDenied");
                if (rmMode == "untagged") return okJson({ Stacks: [{ Tags: [{ Key: "erga", Value: "other" }] }] });
                if (rmMode == "wrongkey") return okJson({ Stacks: [{ Tags: [{ Key: "other", Value: dName }] }] });
                return okJson({ Stacks: [{ Tags: [{ Key: "erga", Value: dName }] }] });
              }
              if (args[1] == "delete-stack") {
                if (!hasSeq(args, ["cloudformation", "delete-stack", "--stack-name", dName])) return failErr("bad delete-stack");
                deleteCalled++;
                return okText();
              }
              if (args[1] == "wait") {
                if (!hasSeq(args, ["cloudformation", "wait", "stack-delete-complete", "--stack-name", dName]))
                  return failErr("bad rm wait");
                waitCalled++;
                return okText();
              }
              return okText();
            });
            const rmMiss = await removeDeployer(aws, entry.aws.stack, () => {});
            rmMode = "err";
            let rmErrThrew = false;
            try {
              await removeDeployer(aws, entry.aws.stack, () => {});
            } catch (e) {
              rmErrThrew = (e as Error).message.includes("AccessDenied");
            }
            rmMode = "untagged";
            let rmUntaggedThrew = false;
            try {
              await removeDeployer(aws, entry.aws.stack, () => {});
            } catch (e) {
              rmUntaggedThrew = (e as Error).message.includes("Erga did not make") && deleteCalled == 0;
            }
            rmMode = "wrongkey";
            let rmWrongKeyThrew = false;
            try {
              await removeDeployer(aws, entry.aws.stack, () => {});
            } catch (e) {
              rmWrongKeyThrew = (e as Error).message.includes("Erga did not make") && deleteCalled == 0;
            }
            rmMode = "tagged";
            const rmLogs: string[] = [];
            const rmTagged = await removeDeployer(aws, entry.aws.stack, (l) => rmLogs.push(l));
            const rmOk =
              rmMiss === false &&
              rmErrThrew &&
              rmUntaggedThrew &&
              rmWrongKeyThrew &&
              rmTagged === true &&
              deleteCalled == 1 &&
              waitCalled == 1 &&
              rmLogs.some((l) => l.includes("AWS deletes it"));
            if (rmOk) observe("reach", "dp:remove-guarded");
            if (noKeyThrew && vetStopped && hasOk && rmOk) outcome = h.kind;
          } else {
            // setAuto + installWithAuto + NoTable friendly error + generic SQL error
            const code = await deployerCode();
            const wantSha = createHash("sha256").update(zipOne("index.js", code)).digest("base64");
            let sqlMode: "ok" | "notable" | "other" = "ok";
            let totalCalls = 0;
            pretendAws((args) => {
              if (++totalCalls > 40) return failErr("TOO_MANY_POLLS");
              if (args[0] == "ssm" && args[1] == "send-command") return okJson({ Command: { CommandId: "c-auto" } });
              if (args[0] == "ssm" && args[1] == "get-command-invocation") {
                if (sqlMode == "notable")
                  return okJson({ Status: "Failed", StandardOutputContent: "", StandardErrorContent: "no such table: deploy_control" });
                if (sqlMode == "other") return okJson({ Status: "Failed", StandardOutputContent: "", StandardErrorContent: "disk full" });
                return okJson({ Status: "Success", StandardOutputContent: "erga:636F6D6D697473\n", StandardErrorContent: "" });
              }
              if (args[1] == "describe-stacks") {
                const name = args[args.indexOf("--stack-name") + 1];
                if (name == entry.aws.stack)
                  return okJson({ Stacks: [{ StackStatus: "CREATE_COMPLETE", Outputs: [{ OutputKey: "Key", OutputValue: shape.key }] }] });
                return okJson({ Stacks: [{ StackStatus: "UPDATE_COMPLETE", Outputs: [] }] });
              }
              if (args[1] == "create-change-set" || args[1] == "delete-change-set") return okText();
              if (args[1] == "describe-change-set") return okJson({ Status: "FAILED", StatusReason: "No updates", Changes: [] });
              if (args[1] == "get-function-configuration")
                return okJson({ CodeSha256: wantSha, State: "Active", LastUpdateStatus: "Successful" });
              return okText();
            });
            const mode = await installWithAuto(dir, entry, () => {}, "commits");
            sqlMode = "notable";
            let noTableMsg = "";
            try {
              await setAuto(entry, "releases");
            } catch (e) {
              noTableMsg = (e as Error).message;
            }
            sqlMode = "other";
            let otherMsg = "";
            try {
              await setAuto(entry, "releases");
            } catch (e) {
              otherMsg = (e as Error).message;
            }
            if (
              mode == "commits" &&
              noTableMsg.includes("no table for it yet") &&
              otherMsg.includes("Auto-deploy is not set:") &&
              otherMsg.includes("disk full")
            ) {
              outcome = h.kind;
              observe("reach", "dp:auto");
            }
          }
        } finally {
          pretendAws(null as never);
          rmSync(dir, { recursive: true, force: true });
        }
        observe("dp", { outcome });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "dp")?.value;
    return differs("aws-deployer-least-privilege-and-install", "dp", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "untagged-stack-delete-caught",
      law: "aws-deployer-least-privilege-and-install",
      history: "deployer-guards-has-remove",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "dp" ? { ...o, value: { outcome: "bad" } } : o)),
    },
  ],
});
