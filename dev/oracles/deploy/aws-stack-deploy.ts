// Oracles for AWS stack planning/migration and deploy CLI operations:
//   - deploy/hosts/aws/stack.ts
//   - deploy/hosts/aws/deploy.ts
// Imported by dev/oracles/deploy/deploy-aws-cli.oracle.test.ts.

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Arbitrary, Schema } from "effect";
import * as Effect from "effect/Effect";
import type { AwsEntry } from "../../../deploy/cli/config.ts";
import type { Release } from "../../../deploy/deployer/release-format.ts";
import { awsCli, type Ended, pretendAws } from "../../../deploy/hosts/aws/cli.ts";
import { awsApi, awsSql, deployToAws, factsOnAws, healthOnAws, liveOnAws } from "../../../deploy/hosts/aws/deploy.ts";
import { liveParam } from "../../../deploy/hosts/aws/deployer/aws.ts";
import {
  applyStack,
  CERT_REGION,
  changeLines,
  changeSetKind,
  cloudFrontPrefixList,
  deleteChangeSet,
  destructiveChanges,
  hostedZones,
  pinnedImageOf,
  planStack,
  refuseDestructive,
  stackMigrationOrder,
  stackState,
  templatePath,
  templatesDir,
  writeTemplates,
  zoneIn,
  zoneOf,
} from "../../../deploy/hosts/aws/stack.ts";
import { type AwsShape, stackTemplate, TEMPLATE_MAX } from "../../../deploy/hosts/aws/template.ts";
import { defineOracle, differs, pass } from "../index.ts";

export const okJson = (v: unknown): Ended => ({ exitCode: 0, stdout: JSON.stringify(v), stderr: "" });
export const okText = (s = ""): Ended => ({ exitCode: 0, stdout: s, stderr: "" });
export const failErr = (stderr: string): Ended => ({ exitCode: 1, stdout: "", stderr });

export function hasSeq(args: readonly string[], seq: readonly string[]): boolean {
  for (let i = 0; i <= args.length - seq.length; i++) {
    if (seq.every((s, j) => args[i + j] == s)) return true;
  }
  return false;
}

export function makeAwsEntry(overrides: Partial<AwsEntry> = {}): AwsEntry {
  return {
    host: "app.example.com",
    repo: "org/erga",
    branch: "main",
    profile: "ops",
    vars: { PUBLIC_ORIGIN: "https://app.example.com" },
    aws: {
      account: "123456789012",
      stack: "erga-prod",
      region: "us-west-2",
      bucket: "erga-prod-bkt",
      machine: "i-0123456789abcdef0",
      app: "https://app.example.com",
      pages: { kind: "domain", domain: "pages.example.com" },
    },
    ...overrides,
  };
}

function makeShape(edgeKind: "cloudfront" | "alb", padLen = 0): AwsShape {
  const pad = padLen > 0 ? "x".repeat(padLen) : "function handler(e){return e.request;}";
  const domains = { app: "app.example.com", appZone: "ZAPP", pages: "pages.example.com", pagesZone: "ZPAGES" };
  if (edgeKind == "alb") {
    return {
      stack: "erga-alb",
      egress: { kind: "nat-instance" },
      domains,
      edge: {
        kind: "alb",
        oidc: {
          issuer: "https://idp.example.com",
          authorize: "https://idp.example.com/auth",
          token: "https://idp.example.com/token",
          userinfo: "https://idp.example.com/me",
          clientId: "cid-1",
          secretId: "erga-alb-idp",
        },
        sessionHours: 24,
        pagesFunction: pad,
        pagesSwFunction: "function handler(e){return e.request;}",
      },
    };
  }
  return {
    stack: "erga-cf",
    egress: { kind: "nat-gateway" },
    domains,
    edge: {
      kind: "cloudfront",
      prefixList: "pl-12345",
      pagesFunction: pad,
      pagesSwFunction: "function handler(e){return e.request;}",
    },
  };
}

// ================================================================ 1. deploy/hosts/aws/stack.ts

const StackCaseSchema = Schema.Literals([
  "create-apply-zones-prefix-write",
  "update-no-changes-and-bad-template",
  "apply-rollback-failure-and-dead-busy",
  "migration-order-and-oversized-template",
]);
const StackHistorySchema = Schema.Struct({
  kind: StackCaseSchema,
  edgeKind: Schema.Literals(["cloudfront", "alb"]),
});
type StackHistory = typeof StackHistorySchema.Type;

defineOracle({
  id: "deploy.aws.stack-orchestration",
  owns: ["deploy/hosts/aws/stack.ts"],
  law: {
    id: "aws-stack-plan-apply-migration",
    statement:
      "stack.ts enforces CloudFormation template byte limits (falling back from pretty to compact JSON), resolves public longest-suffix Route 53 zones and CloudFront prefix lists, parses stack parameters and pinned MachineImage AMI IDs, orders certs vs main stack migrations safely, classifies CREATE/UPDATE/dead/busy statuses, plans/formats/deletes change sets, refuses destructive replacements/deletes unless allowReplace is set, and applies or reports failed stack events.",
    authority: "deploy/hosts/aws/stack.ts",
  },
  arbitrary: Arbitrary.schema(StackHistorySchema),
  histories: {
    fixedSeeds: [4001, 4002],
    runs: 12,
    fixed: [
      {
        name: "stack-create-apply-zones-prefix-write",
        enters: ["stack:write", "stack:plan-apply"],
        history: { kind: "create-apply-zones-prefix-write", edgeKind: "cloudfront" },
      },
      {
        name: "stack-update-no-changes-and-bad-template",
        enters: ["stack:no-change", "stack:bad-template"],
        history: { kind: "update-no-changes-and-bad-template", edgeKind: "alb" },
      },
      {
        name: "stack-apply-rollback-failure-and-dead-busy",
        enters: ["stack:rollback-err", "stack:dead-busy"],
        history: { kind: "apply-rollback-failure-and-dead-busy", edgeKind: "cloudfront" },
      },
      {
        name: "stack-migration-order-and-oversized",
        enters: ["stack:migration-order", "stack:oversized"],
        history: { kind: "migration-order-and-oversized-template", edgeKind: "alb" },
      },
    ],
  },
  states: [
    "stack:write",
    "stack:plan-apply",
    "stack:no-change",
    "stack:bad-template",
    "stack:rollback-err",
    "stack:dead-busy",
    "stack:migration-order",
    "stack:oversized",
  ],
  model: (h: StackHistory) => ({ outcome: h.kind }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        const dir = mkdtempSync(join(tmpdir(), "erga-stack-oracle-"));
        let outcome = "bad";
        try {
          const where = { profile: "ops", region: "us-west-2" };
          if (h.kind == "create-apply-zones-prefix-write") {
            const nested = join(dir, "nested", "root");
            const pathsOk =
              CERT_REGION == "us-east-1" &&
              templatesDir(nested) == join(nested, "aws") &&
              templatePath(nested, "s1") == join(nested, "aws", "s1.json") &&
              templatePath(nested, "s1", true) == join(nested, "aws", "s1-certs.json");
            const written = writeTemplates(nested, makeShape(h.edgeKind));
            const certsRaw = readFileSync(written[0]!, "utf8");
            const mainRaw = readFileSync(written[1]!, "utf8");
            const certsDoc = JSON.parse(certsRaw) as { Resources: Record<string, unknown> };
            const prettyOk = certsRaw.includes("\n  ") && mainRaw.includes("\n  ");
            const writeOk =
              written.length == 2 &&
              existsSync(written[0]!) &&
              existsSync(written[1]!) &&
              prettyOk &&
              (h.edgeKind == "alb" ? !("AppCertificate" in certsDoc.Resources) : "AppCertificate" in certsDoc.Resources);
            if (writeOk) observe("reach", "stack:write");

            let descCsCalls = 0;
            let descStackCalls = 0;
            let totalCalls = 0;
            const calls: string[][] = [];
            pretendAws((args) => {
              if (++totalCalls > 30) return failErr("TOO_MANY_POLLS");
              calls.push(args);
              if (args[0] == "ec2" && args[1] == "describe-managed-prefix-lists") {
                if (!hasSeq(args, ["--filters", "Name=prefix-list-name,Values=com.amazonaws.global.cloudfront.origin-facing"]))
                  return failErr("bad prefix filters");
                return okJson({ PrefixLists: [{ PrefixListId: "pl-99" }] });
              }
              if (args[0] == "route53" && args[1] == "list-hosted-zones")
                return okJson({
                  HostedZones: [
                    { Id: "/hostedzone/ZPRIV", Name: "app.example.com.", Config: { PrivateZone: true } },
                    { Id: "/hostedzone/ZROOT", Name: "example.com.", Config: { PrivateZone: false } },
                    { Id: "/hostedzone/ZSUB", Name: "sub.example.com.", Config: { PrivateZone: false } },
                  ],
                });
              if (args[0] == "cloudformation" && args[1] == "describe-stacks") {
                if (!hasSeq(args, ["cloudformation", "describe-stacks", "--stack-name", "erga-cf"])) return failErr("bad describe-stacks");
                descStackCalls++;
                if (descStackCalls == 1) return failErr("Stack with id erga-cf does not exist");
                if (descStackCalls == 2 || descStackCalls == 3) return okJson({ Stacks: [{ StackStatus: "CREATE_IN_PROGRESS" }] });
                return okJson({
                  Stacks: [
                    {
                      StackStatus: "CREATE_COMPLETE",
                      Outputs: [{ OutputKey: "Key", OutputValue: "arn:kms:1" }],
                      Parameters: [
                        {
                          ParameterKey: "MachineImage",
                          ParameterValue: "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64",
                          ResolvedValue: "ami-0a0c16fb799cead0b",
                        },
                        { ParameterKey: "InstanceType", ParameterValue: "t4g.small" },
                      ],
                    },
                  ],
                });
              }
              if (args[0] == "cloudformation" && args[1] == "create-change-set") {
                if (
                  !hasSeq(args, ["cloudformation", "create-change-set", "--stack-name", "erga-cf", "--change-set-name"]) ||
                  !hasSeq(args, ["--change-set-type", "CREATE"]) ||
                  !hasSeq(args, ["--template-body", `file://${written[1]!}`]) ||
                  !hasSeq(args, ["--capabilities", "CAPABILITY_IAM"]) ||
                  !hasSeq(args, ["--tags", "Key=erga,Value=erga-cf"]) ||
                  !hasSeq(args, ["--parameters", "ParameterKey=PagesCert,ParameterValue=arn:acm:1"])
                )
                  return failErr(`bad create-change-set: ${args.join(" ")}`);
                return okJson({ Id: "cs-1" });
              }
              if (args[0] == "cloudformation" && args[1] == "describe-change-set") {
                if (!hasSeq(args, ["cloudformation", "describe-change-set", "--stack-name", "erga-cf", "--change-set-name"]))
                  return failErr("bad describe-change-set");
                descCsCalls++;
                if (descCsCalls == 1) return okJson({ Status: "CREATE_PENDING", Changes: [] });
                return okJson({
                  Status: "CREATE_COMPLETE",
                  Changes: [
                    {
                      ResourceChange: { Action: "Add", LogicalResourceId: "Bucket", ResourceType: "AWS::S3::Bucket", Replacement: "False" },
                    },
                    {
                      ResourceChange: {
                        Action: "Modify",
                        LogicalResourceId: "Machine",
                        ResourceType: "AWS::EC2::Instance",
                        Replacement: "True",
                      },
                    },
                  ],
                });
              }
              if (args[0] == "cloudformation" && args[1] == "execute-change-set") {
                if (!hasSeq(args, ["cloudformation", "execute-change-set", "--stack-name", "erga-cf", "--change-set-name"]))
                  return failErr("bad execute-change-set");
                return okText();
              }
              return okText();
            });
            const aws = awsCli(where);
            const pl = await cloudFrontPrefixList(aws);
            const zs = await hostedZones(aws);
            const zSub = zoneIn(zs, "a.sub.example.com");
            const zRoot = await zoneOf(aws, "example.com");
            const zBad = zoneIn(zs, "badexample.com");
            const zonesOk = pl == "pl-99" && zs.length == 2 && zSub?.id == "ZSUB" && zRoot?.id == "ZROOT" && zBad === null;

            const plan = await planStack(where, "erga-cf", written[1]!, { PagesCert: "arn:acm:1" });
            const lines = changeLines(plan);
            const logs: string[] = [];
            const after = await applyStack(plan, (l) => logs.push(l));
            const inProgLogs = logs.filter((l) => l.includes("CREATE_IN_PROGRESS"));
            const paramsOk =
              after.parameters?.MachineImage?.value == "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64" &&
              after.parameters?.MachineImage?.resolved == "ami-0a0c16fb799cead0b" &&
              after.parameters?.InstanceType?.value == "t4g.small" &&
              !("resolved" in (after.parameters?.InstanceType ?? {})) &&
              pinnedImageOf(after) == "ami-0a0c16fb799cead0b" &&
              pinnedImageOf({ status: "CREATE_COMPLETE", outputs: {}, parameters: { MachineImage: { value: "ami-0123456789abcdef0" } } }) ==
                "ami-0123456789abcdef0" &&
              pinnedImageOf({ status: "CREATE_COMPLETE", outputs: {}, parameters: { MachineImage: { value: "/aws/service/x" } } }) ===
                null &&
              pinnedImageOf({ status: "CREATE_COMPLETE", outputs: {}, parameters: { MachineImage: { value: "ami-1234" } } }) === null &&
              pinnedImageOf({ status: "CREATE_COMPLETE", outputs: {}, parameters: { MachineImage: { value: "ami-01234567G" } } }) ===
                null &&
              pinnedImageOf({ status: "CREATE_COMPLETE", outputs: {}, parameters: { MachineImage: { value: "xami-01234567" } } }) ===
                null &&
              pinnedImageOf({ status: "CREATE_COMPLETE", outputs: {} }) === null &&
              pinnedImageOf(undefined) === null;
            const planApplyOk =
              paramsOk &&
              plan.kind == "CREATE" &&
              plan.changes.length == 2 &&
              plan.changes[0]!.replacement === undefined &&
              plan.changes[1]!.replacement == "True" &&
              lines[0] == "Add     Bucket (AWS::S3::Bucket)" &&
              lines[1] == "Modify  Machine (AWS::EC2::Instance), replaced: True" &&
              after.status == "CREATE_COMPLETE" &&
              after.outputs.Key == "arn:kms:1" &&
              inProgLogs.length == 1 &&
              logs.some((l) => l.includes("CloudFront takes 5 to 15 minutes")) &&
              logs.some((l) => l.includes("CREATE_COMPLETE"));
            if (planApplyOk) observe("reach", "stack:plan-apply");
            if (pathsOk && writeOk && zonesOk && planApplyOk) outcome = h.kind;
          } else if (h.kind == "update-no-changes-and-bad-template") {
            let deletedCs = 0;
            let descStackCount = 0;
            let totalCalls = 0;
            let mode: "nochange" | "bad" | "permerr" | "empty" | "noReason" = "nochange";
            let lastCreateArgs: string[] = [];
            pretendAws((args) => {
              if (++totalCalls > 30) return failErr("TOO_MANY_POLLS");
              if (args[0] == "ec2" && args[1] == "describe-managed-prefix-lists") return okJson({ PrefixLists: [] });
              if (args[0] == "cloudformation" && args[1] == "describe-stacks") {
                descStackCount++;
                if (mode == "permerr") return failErr("AccessDenied");
                if (mode == "empty") return okJson({ Stacks: [] });
                return okJson({ Stacks: [{ StackStatus: "UPDATE_COMPLETE", Outputs: [{ OutputKey: "K", OutputValue: "V" }] }] });
              }
              if (args[0] == "cloudformation" && args[1] == "create-change-set") {
                lastCreateArgs = args;
                return okJson({});
              }
              if (args[0] == "cloudformation" && args[1] == "describe-change-set")
                return okJson({
                  Status: "FAILED",
                  ...(mode == "noReason"
                    ? {}
                    : { StatusReason: mode == "nochange" ? "The submitted information didn't contain changes." : "Invalid property Foo" }),
                  Changes: [],
                });
              if (args[0] == "cloudformation" && args[1] == "delete-change-set") {
                if (!hasSeq(args, ["cloudformation", "delete-change-set", "--stack-name", "erga-u", "--change-set-name"]))
                  return failErr("bad delete-change-set");
                deletedCs++;
                if (mode == "permerr") return failErr("DeleteFailed");
                return okText();
              }
              return okText();
            });
            const aws = awsCli(where);
            let plThrew = false;
            try {
              await cloudFrontPrefixList(aws);
            } catch (e) {
              plThrew = (e as Error).message.includes("no CloudFront origin-facing prefix list");
            }
            const plan = await planStack(where, "erga-u", "/tmp/t.json");
            const noParamsPassed = !lastCreateArgs.includes("--parameters");
            const noChangeLines = changeLines(plan);
            const callsBeforeExisting = descStackCount;
            const appliedWithExisting = await applyStack(plan, () => {});
            const existingSkippedDescribe = descStackCount == callsBeforeExisting;
            // Without `existing`, applyStack falls back to stackState(aws, p.stack)
            const appliedWithoutExisting = await applyStack({ ...plan, existing: undefined }, () => {});
            const fallbackCalledDescribe = descStackCount == callsBeforeExisting + 1;
            const noChangeOk =
              noParamsPassed &&
              plan.changeSet === null &&
              plan.kind == "UPDATE" &&
              plan.changes.length == 0 &&
              noChangeLines.length == 1 &&
              noChangeLines[0] == "no change" &&
              appliedWithExisting.outputs.K == "V" &&
              existingSkippedDescribe &&
              appliedWithoutExisting.outputs.K == "V" &&
              fallbackCalledDescribe &&
              deletedCs == 1;
            if (noChangeOk) observe("reach", "stack:no-change");

            mode = "bad";
            let badThrew = false;
            try {
              await planStack(where, "erga-u", "/tmp/t.json");
            } catch (e) {
              badThrew = (e as Error).message.includes("Invalid property Foo");
            }
            mode = "noReason";
            let noReasonThrew = false;
            try {
              await planStack(where, "erga-u", "/tmp/t.json");
            } catch (e) {
              noReasonThrew = (e as Error).message.includes("AWS refused the template of erga-u");
            }
            mode = "empty";
            const emptyState = await stackState(aws, "erga-u");
            const emptyOk = emptyState.status === null && Object.keys(emptyState.outputs).length == 0;
            mode = "permerr";
            let permThrew = false;
            try {
              await stackState(aws, "erga-u");
            } catch (e) {
              permThrew = (e as Error).message.includes("AccessDenied");
            }
            // deleteChangeSet sends exact args and swallows AWS delete errors cleanly
            await deleteChangeSet(where, "erga-u", "cs-del-err");
            mode = "nochange";
            await deleteChangeSet(where, "erga-u", "cs-del-ok");

            // destructiveChanges + refuseDestructive
            const makePlan = (changes: typeof plan.changes) => ({ ...plan, stack: "erga-u", changes });
            const safePlan = makePlan([
              { action: "Add", resource: "Rule1", type: "AWS::ElasticLoadBalancingV2::ListenerRule" },
              { action: "Modify", resource: "Fn", type: "AWS::CloudFront::Function" },
              { action: "Modify", resource: "Doc", type: "AWS::SSM::Document", replacement: "Conditional" },
            ]);
            const removePlan = makePlan([{ action: "Remove", resource: "OldRule", type: "AWS::ElasticLoadBalancingV2::ListenerRule" }]);
            const replacePlan = makePlan([
              { action: "Modify", resource: "Dist", type: "AWS::CloudFront::Distribution", replacement: "True" },
            ]);
            const guardedTypes = [
              "AWS::EC2::Instance",
              "AWS::S3::Bucket",
              "AWS::KMS::Key",
              "AWS::EC2::VPC",
              "AWS::EC2::Subnet",
              "AWS::EC2::NatGateway",
              "AWS::ElasticLoadBalancingV2::LoadBalancer",
            ];
            let refusedCount = 0;
            for (const p of [
              removePlan,
              replacePlan,
              ...guardedTypes.map((type) => makePlan([{ action: "Modify", resource: "Res", type, replacement: "Conditional" }])),
            ]) {
              try {
                refuseDestructive(p);
              } catch (e) {
                const msg = (e as Error).message;
                if (msg.includes("Refusing destructive change set on erga-u") && msg.includes("--allow-replace")) refusedCount++;
              }
              refuseDestructive(p, true);
            }
            const multiDestPlan = makePlan([
              { action: "Remove", resource: "OldRule", type: "AWS::ElasticLoadBalancingV2::ListenerRule" },
              { action: "Modify", resource: "Dist", type: "AWS::CloudFront::Distribution", replacement: "True" },
            ]);
            let multiMsg = "";
            try {
              refuseDestructive(multiDestPlan);
            } catch (e) {
              multiMsg = (e as Error).message;
            }
            refuseDestructive(safePlan);
            const destOk =
              deletedCs == 5 &&
              destructiveChanges(safePlan).length == 0 &&
              destructiveChanges(removePlan).length == 1 &&
              destructiveChanges(replacePlan).length == 1 &&
              multiMsg.includes("OldRule (AWS::ElasticLoadBalancingV2::ListenerRule); Modify  Dist") &&
              refusedCount == 2 + guardedTypes.length;
            if (badThrew && noReasonThrew && destOk) observe("reach", "stack:bad-template");
            if (plThrew && noChangeOk && badThrew && noReasonThrew && emptyOk && permThrew && destOk) outcome = h.kind;
          } else if (h.kind == "apply-rollback-failure-and-dead-busy") {
            const kindNew = changeSetKind("s", "us-west-2", null) == "CREATE";
            const kindRev = changeSetKind("s", "us-west-2", "REVIEW_IN_PROGRESS") == "CREATE";
            const kindUpd = changeSetKind("s", "us-west-2", "UPDATE_COMPLETE") == "UPDATE";
            let deadCaught = 0;
            for (const st of ["ROLLBACK_COMPLETE", "ROLLBACK_FAILED", "DELETE_FAILED"]) {
              try {
                changeSetKind("s", "us-west-2", st);
              } catch (e) {
                if ((e as Error).message.includes(st) && (e as Error).message.includes("delete the stack")) deadCaught++;
              }
            }
            let busyCaught = false;
            try {
              changeSetKind("s", "us-west-2", "UPDATE_IN_PROGRESS");
            } catch (e) {
              busyCaught = (e as Error).message.includes("busy (UPDATE_IN_PROGRESS)");
            }
            const deadBusyOk = kindNew && kindRev && kindUpd && deadCaught == 3 && busyCaught;
            if (deadBusyOk) observe("reach", "stack:dead-busy");

            let polls = 0;
            let totalCalls = 0;
            let failEventPresent = true;
            pretendAws((args) => {
              if (++totalCalls > 30) return failErr("TOO_MANY_POLLS");
              if (args[1] == "execute-change-set") return okText();
              if (args[1] == "describe-stacks") {
                polls++;
                if (polls == 1) return okJson({ Stacks: [{ StackStatus: "UPDATE_CLEANUP_COMPLETE" }] });
                if (polls == 2 && !failEventPresent) return okJson({ Stacks: [] });
                return okJson({ Stacks: [{ StackStatus: failEventPresent ? "ROLLBACK_COMPLETE" : "UPDATE_FAILED" }] });
              }
              if (args[1] == "describe-stack-events")
                return okJson({
                  StackEvents: failEventPresent
                    ? [
                        { ResourceStatus: "CREATE_IN_PROGRESS", LogicalResourceId: "A", ResourceStatusReason: "Started" },
                        { ResourceStatus: "CREATE_FAILED", LogicalResourceId: "Role", ResourceStatusReason: "Quota hit" },
                      ]
                    : [{ ResourceStatus: "UPDATE_IN_PROGRESS", LogicalResourceId: "A" }],
                });
              return okText();
            });
            const createLogs: string[] = [];
            let createErr = "";
            try {
              await applyStack({ stack: "s1", where, changeSet: "cs-1", kind: "CREATE", changes: [] }, (l) => createLogs.push(l), "short");
            } catch (e) {
              createErr = (e as Error).message;
            }
            failEventPresent = false;
            polls = 1;
            let updateErr = "";
            try {
              await applyStack({ stack: "s1", where, changeSet: "cs-2", kind: "UPDATE", changes: [] }, () => {});
            } catch (e) {
              updateErr = (e as Error).message;
            }
            const rbOk =
              createErr.includes("s1 was not made (ROLLBACK_COMPLETE): Role: Quota hit") &&
              createLogs.some((l) => l.includes("short")) &&
              updateErr.includes("s1 did not change (UPDATE_FAILED): see the CloudFormation console");
            if (rbOk) observe("reach", "stack:rollback-err");
            if (deadBusyOk && rbOk) outcome = h.kind;
          } else {
            // stackMigrationOrder + compact JSON fallback + oversized template refusal
            const mMainFirst = stackMigrationOrder({
              mainExists: true,
              existingCertOutputs: { PagesCert: "a", AppCert: "b" },
              wantedCertOutputs: ["PagesCert"],
              neededParams: ["PagesCert"],
            });
            const mNoRetired = stackMigrationOrder({
              mainExists: true,
              existingCertOutputs: { PagesCert: "a" },
              wantedCertOutputs: ["PagesCert"],
              neededParams: ["PagesCert"],
            });
            const mCertsAdded = stackMigrationOrder({
              mainExists: true,
              existingCertOutputs: { PagesCert: "a", OldOut: "b" },
              wantedCertOutputs: ["PagesCert", "NewOut"],
              neededParams: ["PagesCert", "NewOut"],
            });
            const mCreate = stackMigrationOrder({
              mainExists: false,
              existingCertOutputs: { OldOut: "b" },
              wantedCertOutputs: [],
              neededParams: [],
            });
            const migOk =
              mMainFirst.order == "main-first" &&
              mMainFirst.retired.join(",") == "AppCert" &&
              mMainFirst.added.length == 0 &&
              mNoRetired.order == "certs-first" &&
              mNoRetired.retired.length == 0 &&
              mCertsAdded.order == "certs-first" &&
              mCertsAdded.added.join(",") == "NewOut" &&
              mCreate.order == "certs-first";
            if (migOk) observe("reach", "stack:migration-order");

            // Compute padLen so pretty > TEMPLATE_MAX while compact <= TEMPLATE_MAX
            const baseShape = makeShape(h.edgeKind, 1);
            const basePrettyLen = Buffer.byteLength(`${JSON.stringify(stackTemplate(baseShape), null, 2)}\n`);
            const baseCompactLen = Buffer.byteLength(`${JSON.stringify(stackTemplate(baseShape))}\n`);
            const compactPad = Math.max(10, TEMPLATE_MAX - basePrettyLen + 500);
            const compactShape = makeShape(h.edgeKind, compactPad);
            const compactPaths = writeTemplates(dir, compactShape);
            const compactText = readFileSync(compactPaths[1]!, "utf8");
            const compactOk =
              basePrettyLen > baseCompactLen &&
              Buffer.byteLength(compactText) <= TEMPLATE_MAX &&
              !compactText.includes("\n  ") &&
              compactText.endsWith("\n");

            // Exact boundary: compact size == TEMPLATE_MAX succeeds, compact size == TEMPLATE_MAX + 1 throws
            const exactPad = Math.max(10, TEMPLATE_MAX - baseCompactLen + 1);
            const exactPaths = writeTemplates(dir, makeShape(h.edgeKind, exactPad));
            const exactLen = Buffer.byteLength(readFileSync(exactPaths[1]!, "utf8"));
            let exactOverThrew = false;
            try {
              writeTemplates(dir, makeShape(h.edgeKind, exactPad + 1));
            } catch (e) {
              exactOverThrew = (e as Error).message.includes(`CloudFormation takes ${TEMPLATE_MAX} at most`);
            }
            let oversizedThrew = false;
            try {
              writeTemplates(dir, makeShape(h.edgeKind, TEMPLATE_MAX + 500));
            } catch (e) {
              oversizedThrew = (e as Error).message.includes(`CloudFormation takes ${TEMPLATE_MAX} at most`);
            }
            if (compactOk && exactLen == TEMPLATE_MAX && exactOverThrew && oversizedThrew) observe("reach", "stack:oversized");
            if (migOk && compactOk && exactLen == TEMPLATE_MAX && exactOverThrew && oversizedThrew) outcome = h.kind;
          }
        } finally {
          pretendAws(null as never);
          rmSync(dir, { recursive: true, force: true });
        }
        observe("stack", { outcome });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "stack")?.value;
    return differs("aws-stack-plan-apply-migration", "stack", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "oversized-template-bypass-caught",
      law: "aws-stack-plan-apply-migration",
      history: "stack-migration-order-and-oversized",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "stack" ? { ...o, value: { outcome: "bad" } } : o)),
    },
  ],
});

// ================================================================ 2. deploy/hosts/aws/deploy.ts

const DeployCaseSchema = Schema.Literals(["live-health-facts-sql", "deploy-to-aws-and-first-sql"]);
const DeployHistorySchema = Schema.Struct({
  kind: DeployCaseSchema,
  healthy: Schema.Boolean,
});
type DeployHistory = typeof DeployHistorySchema.Type;

function makeRelease(ver: string): Release {
  const js = new TextEncoder().encode("export default { fetch() { return new Response('ok'); } };");
  return {
    version: ver,
    built: "2026-12-09T00:00:00Z",
    mainModule: "index.js",
    worker: { name: "erga", compatibilityDate: "2026-01-01", env: {} },
    modules: { "index.js": js },
    assets: { "/index.html": new TextEncoder().encode("<h1>ok</h1>") },
    migrations: { "0001_init.sql": "SELECT 1;" },
    celld: js,
  };
}

defineOracle({
  id: "deploy.aws.deploy-operations",
  owns: ["deploy/hosts/aws/deploy.ts"],
  law: {
    id: "aws-deploy-cli-operations",
    statement:
      "liveOnAws reads liveParam returning null on ParameterNotFound; healthOnAws parses loopback JSON and failed checks; factsOnAws requires a live release and parses the last line; awsSql queries through machineSql; awsApi and deployToAws upload celld tgz, pass first-admin SQL only on matching version, and update liveParam.",
    authority: "deploy/hosts/aws/deploy.ts",
  },
  arbitrary: Arbitrary.schema(DeployHistorySchema),
  histories: {
    fixedSeeds: [4003, 4004],
    runs: 8,
    fixed: [
      {
        name: "deploy-live-health-facts-sql-healthy",
        enters: ["dep:live-health", "dep:facts-sql"],
        history: { kind: "live-health-facts-sql", healthy: true },
      },
      {
        name: "deploy-live-health-facts-sql-unhealthy",
        enters: ["dep:live-health"],
        history: { kind: "live-health-facts-sql", healthy: false },
      },
      {
        name: "deploy-to-aws-with-first-sql",
        enters: ["dep:deploy-ok"],
        history: { kind: "deploy-to-aws-and-first-sql", healthy: true },
      },
      {
        name: "deploy-to-aws-not-on-branch-fails",
        enters: ["dep:deploy-refused"],
        history: { kind: "deploy-to-aws-and-first-sql", healthy: false },
      },
    ],
  },
  states: ["dep:live-health", "dep:facts-sql", "dep:deploy-ok", "dep:deploy-refused"],
  model: (h: DeployHistory) => ({ outcome: h.kind }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        let outcome = "bad";
        try {
          const entry = makeAwsEntry();
          const where = { profile: entry.profile, region: entry.aws.region };
          if (h.kind == "live-health-facts-sql") {
            let liveMode: "found" | "missing" | "err" = "found";
            let ssmOut = "";
            let totalCalls = 0;
            pretendAws((args) => {
              if (++totalCalls > 40) return failErr("TOO_MANY_POLLS");
              if (args[0] == "ssm" && args[1] == "get-parameter") {
                if (!hasSeq(args, ["ssm", "get-parameter", "--name", liveParam(entry.aws.stack)])) return failErr("bad get-parameter");
                if (liveMode == "missing") return failErr("ParameterNotFound");
                if (liveMode == "err") return failErr("AccessDenied");
                return okJson({ Parameter: { Value: "aabbccddeeff" } });
              }
              if (args[0] == "ssm" && args[1] == "send-command") return okJson({ Command: { CommandId: "cmd-1" } });
              if (args[0] == "ssm" && args[1] == "get-command-invocation")
                return okJson({ Status: "Success", StandardOutputContent: ssmOut, StandardErrorContent: "" });
              return okText();
            });
            const aws = awsCli(where);
            const vFound = await liveOnAws(aws, entry.aws.stack);
            liveMode = "missing";
            const vMiss = await liveOnAws(aws, entry.aws.stack);
            let factsMissThrew = false;
            try {
              await factsOnAws(aws, entry.aws.stack, entry.aws);
            } catch (e) {
              factsMissThrew = (e as Error).message.includes("no release on record");
            }
            liveMode = "err";
            let errRethrown = false;
            try {
              await liveOnAws(aws, entry.aws.stack);
            } catch (e) {
              errRethrown = (e as Error).message.includes("AccessDenied");
            }
            liveMode = "found";

            ssmOut = h.healthy
              ? JSON.stringify({ ok: true, version: "aabbccddeeff", checks: { db: { ok: true } } })
              : JSON.stringify({ ok: false, version: 42, checks: { db: { ok: false, error: "locked" }, kv: { ok: false } } });
            const healthRes = await healthOnAws(aws, entry.aws.machine);
            ssmOut = JSON.stringify({ ok: true });
            const healthNoChecks = await healthOnAws(aws, entry.aws.machine);
            ssmOut = "not json";
            const healthBadJson = await healthOnAws(aws, entry.aws.machine);
            ssmOut = "null";
            const healthNull = await healthOnAws(aws, entry.aws.machine);
            ssmOut = "123";
            const healthPrim = await healthOnAws(aws, entry.aws.machine);

            const liveHealthOk =
              vFound == "aabbccddeeff" &&
              vMiss === null &&
              factsMissThrew &&
              errRethrown &&
              healthNoChecks?.ok === true &&
              healthNoChecks.version === null &&
              healthNoChecks.why == "" &&
              healthBadJson === null &&
              healthNull === null &&
              healthPrim === null &&
              (h.healthy
                ? healthRes?.ok === true && healthRes.version == "aabbccddeeff" && healthRes.why == ""
                : healthRes?.ok === false && healthRes.version === null && healthRes.why == "db: locked; kv: failed");
            if (liveHealthOk) observe("reach", "dep:live-health");

            ssmOut = 'banner line\n{"vars":{"PUBLIC_ORIGIN":"https://app.example.com"}}\n';
            const facts = await factsOnAws(aws, entry.aws.stack, entry.aws);
            ssmOut = "erga:7631\n";
            const sqlRows = await Effect.runPromise(awsSql(aws, entry.aws)("SELECT state FROM deploy_control WHERE id = ?", [1]));
            const factsSqlOk =
              facts.version == "aabbccddeeff" &&
              (facts.facts as { vars?: { PUBLIC_ORIGIN?: string } }).vars?.PUBLIC_ORIGIN == "https://app.example.com" &&
              sqlRows.length == 1 &&
              sqlRows[0] == "erga:7631";
            if (factsSqlOk) observe("reach", "dep:facts-sql");
            if (liveHealthOk && factsSqlOk) outcome = h.kind;
          } else {
            const cmds: string[] = [];
            let putLiveOk = false;
            let s3Uploaded = false;
            let totalCalls = 0;
            pretendAws((args) => {
              if (++totalCalls > 40) return failErr("TOO_MANY_POLLS");
              if (args[0] == "s3api" && args[1] == "put-object") {
                s3Uploaded = true;
                return okText();
              }
              if (args[0] == "ssm" && args[1] == "put-parameter") {
                putLiveOk =
                  hasSeq(args, ["ssm", "put-parameter", "--name", liveParam(entry.aws.stack), "--type", "String", "--overwrite"]) &&
                  hasSeq(args, ["--value", "112233445566"]);
                return okText();
              }
              if (args[0] == "ssm" && args[1] == "send-command") {
                const pi = args.indexOf("--parameters");
                cmds.push(pi >= 0 ? (args[pi + 1] ?? "") : "");
                return okJson({ Command: { CommandId: `c-${cmds.length}` } });
              }
              if (args[0] == "ssm" && args[1] == "get-command-invocation") {
                const last = cmds.at(-1) ?? "";
                const out = last.includes("/var/lib/erga/deployed") ? "000000000001\n\n000000000002\n" : "ok\n";
                return okJson({ Status: "Success", StandardOutputContent: out, StandardErrorContent: "" });
              }
              return okText();
            });
            const rel = makeRelease("112233445566");
            if (h.healthy) {
              const logs: string[] = [];
              const firstSql = "INSERT INTO admins VALUES ('ada');";
              const firstB64 = Buffer.from(firstSql).toString("base64");
              const checkedVers: string[] = [];
              await deployToAws(
                entry,
                rel,
                (l) => logs.push(l),
                (v) => {
                  checkedVers.push(v);
                  return true;
                },
                firstSql
              );
              const deployLoadHadFirst = cmds.some((c) => c.includes(firstB64) || c.includes("INSERT INTO admins"));
              const cmdsAfterDeploy = cmds.length;
              const api = awsApi(entry, { version: "112233445566", sql: firstSql });
              const deployedList = await Effect.runPromise(api.deployed);
              await Effect.runPromise(api.load("999999999999"));
              await Effect.runPromise(api.back);
              const laterHadFirst = cmds.slice(cmdsAfterDeploy).some((c) => c.includes(firstB64) || c.includes("INSERT INTO admins"));
              const firstPassedOnce = deployLoadHadFirst && !laterHadFirst;
              const deployedOk = deployedList.length == 2 && deployedList[0] == "000000000001" && deployedList[1] == "000000000002";
              if (s3Uploaded && putLiveOk && firstPassedOnce && deployedOk && checkedVers.includes("112233445566")) {
                outcome = h.kind;
                observe("reach", "dep:deploy-ok");
              }
            } else {
              let refused = false;
              try {
                await deployToAws(
                  entry,
                  rel,
                  () => {},
                  () => false
                );
              } catch (e) {
                refused = (e as Error).message.length > 0;
              }
              if (refused && !s3Uploaded && !putLiveOk) {
                outcome = h.kind;
                observe("reach", "dep:deploy-refused");
              }
            }
          }
        } finally {
          pretendAws(null as never);
        }
        observe("dep", { outcome });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "dep")?.value;
    return differs("aws-deploy-cli-operations", "dep", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "first-sql-leaked-on-rollback-caught",
      law: "aws-deploy-cli-operations",
      history: "deploy-to-aws-with-first-sql",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "dep" ? { ...o, value: { outcome: "bad" } } : o)),
    },
  ],
});
