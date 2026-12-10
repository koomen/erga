// Oracle for AWS setup secrets, stack application, PrivateLink DNS, entry sync, and machine prep:
//   - deploy/hosts/aws/setup.ts
// Imported by dev/oracles/deploy/aws-audit-bundle.oracle.test.ts.

import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Arbitrary, Schema } from "effect";
import { type AwsEntry, readConfig, writeConfig } from "../../../deploy/cli/config.ts";
import { awsCli, pretendAws } from "../../../deploy/hosts/aws/cli.ts";
import { gateParam } from "../../../deploy/hosts/aws/deployer/aws.ts";
import {
  applyStacks,
  awsEntry,
  firstDeployAws,
  planAndApplyStacks,
  prepareMachine,
  putGateHash,
  putOidcSecret,
  reprovisionMachine,
  syncAwsEntry,
  syncPrivateAgentNginx,
  updateAwsEntry,
  verifyPrivateDns,
  writePlan,
} from "../../../deploy/hosts/aws/setup.ts";
import { templatePath } from "../../../deploy/hosts/aws/stack.ts";
import { AL2023_ARM64_PARAM, albIdpSecretName, paramPath } from "../../../deploy/hosts/aws/template.ts";
import { stackOf } from "../../../deploy/own/plan.ts";
import { defineOracle, differs, pass } from "../index.ts";
import {
  failErr,
  hasSeq,
  makeAlbAnswers,
  makeAnswers,
  makeOidcFetch,
  okJson,
  okText,
  VALID_OIDC_DOC,
  withSetupLock,
} from "./aws-setup-plan.ts";

const ApplyCaseSchema = Schema.Literals(["secrets-gate-dns-apply", "entry-sync-update-machine-first"]);
const ApplyHistorySchema = Schema.Struct({
  kind: ApplyCaseSchema,
  alb: Schema.Boolean,
  withPrivate: Schema.Boolean,
});
type ApplyHistory = typeof ApplyHistorySchema.Type;

defineOracle({
  id: "deploy.aws.setup-apply-entry",
  owns: ["deploy/hosts/aws/setup.ts"],
  law: {
    id: "aws-setup-secrets-apply-entry-machine",
    statement:
      "setup.ts writes OIDC client secrets strictly via mode-0600 temp files cleaned up in finally (restoring deleted secrets on conflict), applies certs vs main stacks in migration-safe order requiring ALB IdP secret, passing pinned MachineImage, refusing destructive replacements/deletes (and cleaning up unexecuted change sets) unless allowReplace is set, and writing gate hash, verifies PrivateLink DNS TXT records, syncs/updates AWS entries (including stack Machine/Bucket/AppHost outputs, reprovisioning on machine changes) without clobbering unrelated vars, provisions machines with SecureString KMS params, and refuses Cloudflare collisions in firstDeployAws.",
    authority: "deploy/hosts/aws/setup.ts",
  },
  arbitrary: Arbitrary.schema(ApplyHistorySchema),
  histories: {
    fixedSeeds: [4103, 4104],
    runs: 8,
    fixed: [
      {
        name: "setup-secrets-gate-dns-apply-alb",
        enters: ["setup:secret-0600", "setup:apply-stacks", "setup:private-dns"],
        history: { kind: "secrets-gate-dns-apply", alb: true, withPrivate: true },
      },
      {
        name: "setup-secrets-gate-dns-apply-cf",
        enters: ["setup:secret-0600", "setup:apply-stacks"],
        history: { kind: "secrets-gate-dns-apply", alb: false, withPrivate: false },
      },
      {
        name: "setup-entry-sync-update-machine-alb",
        enters: ["setup:entry-sync", "setup:machine-first"],
        history: { kind: "entry-sync-update-machine-first", alb: true, withPrivate: true },
      },
      {
        name: "setup-entry-sync-update-machine-cf",
        enters: ["setup:entry-sync", "setup:machine-first"],
        history: { kind: "entry-sync-update-machine-first", alb: false, withPrivate: false },
      },
    ],
  },
  states: ["setup:secret-0600", "setup:apply-stacks", "setup:private-dns", "setup:entry-sync", "setup:machine-first"],
  model: (h: ApplyHistory) => ({ outcome: h.kind }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        const outcome = await withSetupLock(async () => {
          const dir = mkdtempSync(join(tmpdir(), "erga-aws-setup-apply-"));
          try {
            if (h.kind == "secrets-gate-dns-apply") {
              const aAlb = makeAlbAnswers({
                ...(h.withPrivate ? { privateMcp: "mcp.priv.example.com", privatePrincipals: ["111122223333"] } : {}),
              });
              const aUse = h.alb ? aAlb : makeAnswers();
              const stack = stackOf(aUse);
              const secretName = albIdpSecretName(stack);
              const secretVal = "super-secret-oidc-val-99";
              let secMode: "create" | "exists" | "deleted" | "err" = "create";
              let fileModeOk = true;
              let secretInArgs = false;
              let restored = 0;
              let putValCalls = 0;
              let seenTmpFile = "";
              pretendAws((args) => {
                if (args.some((x) => x.includes(secretVal))) secretInArgs = true;
                const sfIdx = args.indexOf("--secret-string");
                if (sfIdx >= 0) {
                  const sf = args[sfIdx + 1] ?? "";
                  if (!sf.startsWith("file://")) fileModeOk = false;
                  else {
                    seenTmpFile = sf.slice("file://".length);
                    if (!existsSync(seenTmpFile) || readFileSync(seenTmpFile, "utf8") != secretVal) fileModeOk = false;
                    if ((statSync(seenTmpFile).mode & 0o777) != 0o600) fileModeOk = false;
                  }
                }
                if (args[0] == "secretsmanager" && args[1] == "create-secret") {
                  if (
                    !hasSeq(args, ["--name", secretName]) ||
                    !hasSeq(args, ["--description", `Erga ${stack}: OIDC client secret for AWS ALB`]) ||
                    !hasSeq(args, ["--tags", `Key=erga,Value=${stack}`])
                  )
                    return failErr("bad create");
                  if (secMode == "create") return okJson({});
                  if (secMode == "exists") return failErr("ResourceExistsException");
                  if (secMode == "deleted") return failErr("marked scheduled for deletion");
                  return failErr("AccessDenied");
                }
                if (args[0] == "secretsmanager" && args[1] == "describe-secret") {
                  if (!hasSeq(args, ["--secret-id", secretName])) return failErr("bad describe");
                  return okJson(secMode == "deleted" ? { DeletedDate: 1700000000 } : {});
                }
                if (args[0] == "secretsmanager" && args[1] == "restore-secret") {
                  if (!hasSeq(args, ["--secret-id", secretName])) return failErr("bad restore");
                  restored++;
                  return okJson({});
                }
                if (args[0] == "secretsmanager" && args[1] == "put-secret-value") {
                  if (!hasSeq(args, ["--secret-id", secretName, "--secret-string"])) return failErr("bad put-val");
                  putValCalls++;
                  return okJson({});
                }
                return okText();
              });
              await putOidcSecret(aUse, secretVal, dir);
              const cleanedAfterCreate = seenTmpFile != "" && !existsSync(seenTmpFile);
              secMode = "exists";
              await putOidcSecret(aUse, secretVal, dir);
              secMode = "deleted";
              await putOidcSecret(aUse, secretVal, dir);
              secMode = "err";
              let secErrThrew = false;
              try {
                await putOidcSecret(aUse, secretVal, dir);
              } catch (e) {
                secErrThrew = (e as Error).message.includes("AccessDenied");
              }
              const cleanedAfterErr = !existsSync(seenTmpFile);

              let gatePutOk = false;
              pretendAws((args) => {
                gatePutOk = hasSeq(args, [
                  "ssm",
                  "put-parameter",
                  "--name",
                  gateParam(stack),
                  "--value",
                  "hash-abc",
                  "--type",
                  "String",
                  "--overwrite",
                ]);
                return okText();
              });
              await putGateHash(awsCli({ profile: "ops", region: "us-west-2" }), stack, "hash-abc");
              const secretOk =
                fileModeOk &&
                !secretInArgs &&
                cleanedAfterCreate &&
                cleanedAfterErr &&
                restored == 1 &&
                putValCalls == 2 &&
                secErrThrew &&
                gatePutOk;
              if (secretOk) observe("reach", "setup:secret-0600");

              // verifyPrivateDns
              let dnsMode: "verified" | "rel" | "dotted" | "nozone" = "verified";
              const r53Batches: string[] = [];
              let verifyStarted = 0;
              pretendAws((args) => {
                if (args[0] == "ec2" && args[1] == "describe-vpc-endpoint-service-configurations") {
                  if (!hasSeq(args, ["--service-ids", "vpce-svc-1"])) return failErr("bad svc ids");
                  if (dnsMode == "verified")
                    return okJson({
                      ServiceConfigurations: [{ PrivateDnsNameConfiguration: { State: "verified", Name: "_v", Value: "v" } }],
                    });
                  if (dnsMode == "dotted")
                    return okJson({
                      ServiceConfigurations: [
                        {
                          PrivateDnsNameConfiguration: {
                            State: "pendingVerification",
                            Name: "_tok.mcp.priv.example.com",
                            Value: "v2",
                            Type: "TXT",
                          },
                        },
                      ],
                    });
                  return okJson({
                    ServiceConfigurations: [{ PrivateDnsNameConfiguration: { State: "pendingVerification", Name: "_tok", Value: "v1" } }],
                  });
                }
                if (args[0] == "route53" && args[1] == "list-hosted-zones")
                  return okJson({
                    HostedZones:
                      dnsMode == "nozone" ? [] : [{ Id: "/hostedzone/ZPRIV", Name: "priv.example.com.", Config: { PrivateZone: false } }],
                  });
                if (args[0] == "route53" && args[1] == "change-resource-record-sets") {
                  if (!hasSeq(args, ["--hosted-zone-id", "ZPRIV", "--change-batch"])) return failErr("bad r53 args");
                  r53Batches.push(args[args.indexOf("--change-batch") + 1] ?? "");
                  return okJson({});
                }
                if (args[0] == "ec2" && args[1] == "start-vpc-endpoint-service-private-dns-verification") {
                  if (!hasSeq(args, ["--service-id", "vpce-svc-1"])) return failErr("bad verify svc id");
                  verifyStarted++;
                  return okJson({});
                }
                return okText();
              });
              const aws = awsCli({ profile: "ops", region: "us-west-2" });
              await verifyPrivateDns(aws, "mcp.priv.example.com", "vpce-svc-1", () => {});
              const skipVerified = r53Batches.length == 0;
              dnsMode = "rel";
              const dnsLogs: string[] = [];
              await verifyPrivateDns(aws, "mcp.priv.example.com", "vpce-svc-1", (l) => dnsLogs.push(l));
              dnsMode = "dotted";
              await verifyPrivateDns(aws, "mcp.priv.example.com", "vpce-svc-1", () => {});
              dnsMode = "nozone";
              let noZoneThrew = false;
              try {
                await verifyPrivateDns(aws, "mcp.priv.example.com", "vpce-svc-1", () => {});
              } catch (e) {
                noZoneThrew = (e as Error).message.includes("no Route 53 hosted zone");
              }
              const dnsOk =
                skipVerified &&
                r53Batches.length == 2 &&
                r53Batches[0]!.includes('"Action":"UPSERT"') &&
                r53Batches[0]!.includes('"_tok.mcp.priv.example.com"') &&
                r53Batches[0]!.includes('"TXT"') &&
                r53Batches[0]!.includes('"Value":"\\"v1\\""') &&
                r53Batches[1]!.includes('"_tok.mcp.priv.example.com"') &&
                !r53Batches[1]!.includes(".mcp.priv.example.com.mcp.priv.example.com") &&
                verifyStarted == 2 &&
                dnsLogs.some((l) => l.includes("Published PrivateLink DNS verification")) &&
                noZoneThrew;
              if (dnsOk) observe("reach", "setup:private-dns");

              // applyStacks
              const origFetch = globalThis.fetch;
              try {
                pretendAws((args) => {
                  if (args[0] == "route53" && args[1] == "list-hosted-zones")
                    return okJson({
                      HostedZones: [
                        { Id: "/hostedzone/ZAPP", Name: "example.com.", Config: { PrivateZone: false } },
                        { Id: "/hostedzone/ZPAGES", Name: "pages.example.com.", Config: { PrivateZone: false } },
                        { Id: "/hostedzone/ZPRIV", Name: "priv.example.com.", Config: { PrivateZone: false } },
                      ],
                    });
                  if (args[0] == "ec2" && args[1] == "describe-managed-prefix-lists")
                    return okJson({ PrefixLists: [{ PrefixListId: "pl-cf-1" }] });
                  if (args[0] == "cloudformation" && args[1] == "describe-stacks") return failErr("Stack does not exist");
                  if (args[0] == "ssm" && args[1] == "get-parameter" && hasSeq(args, ["--name", AL2023_ARM64_PARAM]))
                    return okJson({ Parameter: { Value: "ami-0123456789abcdef0" } });
                  return okText();
                });
                globalThis.fetch = makeOidcFetch(VALID_OIDC_DOC) as unknown as typeof fetch;
                await writePlan(dir, aUse);
              } finally {
                globalThis.fetch = origFetch;
              }

              let albNoSecretOk = true;
              if (h.alb) {
                pretendAws((args) => {
                  if (args[0] == "secretsmanager" && args[1] == "describe-secret") return failErr("ResourceNotFoundException");
                  return okText();
                });
                albNoSecretOk = false;
                try {
                  await applyStacks(dir, aUse, () => {});
                } catch (e) {
                  albNoSecretOk = (e as Error).message.includes("Secrets Manager");
                }
              }

              const execOrder: string[] = [];
              let mainCreateArgs: string[] = [];
              let gateWritten = false;
              let privDnsChecked = false;
              let totalCalls = 0;
              pretendAws((args) => {
                if (++totalCalls > 80) return failErr("TOO_MANY_POLLS");
                if (args[0] == "secretsmanager" && args[1] == "describe-secret") return okJson({});
                if (args[0] == "cloudformation" && args[1] == "describe-stacks") {
                  const sName = args[args.indexOf("--stack-name") + 1];
                  if (h.alb) {
                    if (sName == `${stack}-certs`)
                      return okJson({
                        Stacks: [
                          {
                            StackStatus: "CREATE_COMPLETE",
                            Outputs: [
                              { OutputKey: "AppCertificate", OutputValue: "arn:acm:app" },
                              { OutputKey: "PagesCertificate", OutputValue: "arn:acm:pages" },
                            ],
                          },
                        ],
                      });
                    return okJson({
                      Stacks: [
                        {
                          StackStatus: "UPDATE_COMPLETE",
                          Outputs: [
                            { OutputKey: "Machine", OutputValue: "i-main" },
                            { OutputKey: "Bucket", OutputValue: "b-main" },
                            ...(h.withPrivate ? [{ OutputKey: "PrivateEndpointServiceId", OutputValue: "vpce-svc-9" }] : []),
                          ],
                        },
                      ],
                    });
                  }
                  if (sName == `${stack}-certs`) {
                    if (!execOrder.includes(`${stack}-certs`)) return failErr("does not exist");
                    return okJson({
                      Stacks: [
                        {
                          StackStatus: "CREATE_COMPLETE",
                          Outputs: [
                            { OutputKey: "AppCertificate", OutputValue: "arn:acm:app" },
                            { OutputKey: "PagesCertificate", OutputValue: "arn:acm:pages" },
                          ],
                        },
                      ],
                    });
                  }
                  if (!execOrder.includes(stack)) return failErr("does not exist");
                  return okJson({
                    Stacks: [{ StackStatus: "CREATE_COMPLETE", Outputs: [{ OutputKey: "Machine", OutputValue: "i-cf" }] }],
                  });
                }
                if (args[0] == "cloudformation" && args[1] == "create-change-set") {
                  if (args[args.indexOf("--stack-name") + 1] == stack) mainCreateArgs = args;
                  return okJson({});
                }
                if (args[0] == "cloudformation" && args[1] == "describe-change-set")
                  return okJson({
                    Status: "CREATE_COMPLETE",
                    Changes: [{ ResourceChange: { Action: "Add", LogicalResourceId: "R1", ResourceType: "AWS::S3::Bucket" } }],
                  });
                if (args[0] == "cloudformation" && args[1] == "execute-change-set") {
                  execOrder.push(args[args.indexOf("--stack-name") + 1] ?? "");
                  return okText();
                }
                if (args[0] == "ssm" && args[1] == "put-parameter" && hasSeq(args, ["--name", gateParam(stack)])) {
                  gateWritten = true;
                  return okText();
                }
                if (args[0] == "ec2" && args[1] == "describe-vpc-endpoint-service-configurations") {
                  privDnsChecked = true;
                  return okJson({
                    ServiceConfigurations: [{ PrivateDnsNameConfiguration: { State: "verified", Name: "_v", Value: "v" } }],
                  });
                }
                return okText();
              });
              const applyLogs: string[] = [];
              const outs = await applyStacks(dir, aUse, (l) => applyLogs.push(l));
              const mainParamsOk =
                mainCreateArgs.includes("ParameterKey=PagesCertificate,ParameterValue=arn:acm:pages") &&
                mainCreateArgs.includes("ParameterKey=MachineImage,ParameterValue=ami-0123456789abcdef0") &&
                (h.alb
                  ? !mainCreateArgs.includes("ParameterKey=AppCertificate,ParameterValue=arn:acm:app")
                  : mainCreateArgs.includes("ParameterKey=AppCertificate,ParameterValue=arn:acm:app"));
              const titlesOk =
                applyLogs.some((l) =>
                  l.includes(h.alb ? "The pages certificate, validated by DNS" : "The certificates, validated by DNS")
                ) && applyLogs.some((l) => l.includes("The stack: network, machine, bucket and addresses"));
              const orderOk =
                titlesOk &&
                mainParamsOk &&
                (h.alb
                  ? execOrder[0] == stack &&
                    execOrder[1] == `${stack}-certs` &&
                    applyLogs.some((l) => l.includes("Migrating") && l.includes("AppCertificate"))
                  : execOrder[0] == `${stack}-certs` && execOrder[1] == stack);

              // REVIEW_IN_PROGRESS main stack is treated as non-existent (certs-first, not main-first)
              let reviewOrderOk = true;
              if (h.alb) {
                const revExec: string[] = [];
                let revCalls = 0;
                pretendAws((args) => {
                  if (++revCalls > 60) return failErr("TOO_MANY_POLLS");
                  if (args[0] == "secretsmanager" && args[1] == "describe-secret") return okJson({});
                  if (args[0] == "cloudformation" && args[1] == "describe-stacks") {
                    const sName = args[args.indexOf("--stack-name") + 1];
                    if (sName == `${stack}-certs`)
                      return okJson({
                        Stacks: [
                          {
                            StackStatus: "CREATE_COMPLETE",
                            Outputs: [
                              { OutputKey: "AppCertificate", OutputValue: "arn:acm:app" },
                              { OutputKey: "PagesCertificate", OutputValue: "arn:acm:pages" },
                            ],
                          },
                        ],
                      });
                    if (!revExec.includes(stack)) return okJson({ Stacks: [{ StackStatus: "REVIEW_IN_PROGRESS", Outputs: [] }] });
                    return okJson({
                      Stacks: [{ StackStatus: "CREATE_COMPLETE", Outputs: [{ OutputKey: "Machine", OutputValue: "i-r" }] }],
                    });
                  }
                  if (args[0] == "cloudformation" && args[1] == "create-change-set") return okJson({});
                  if (args[0] == "cloudformation" && args[1] == "describe-change-set")
                    return okJson({ Status: "CREATE_COMPLETE", Changes: [] });
                  if (args[0] == "cloudformation" && args[1] == "execute-change-set") {
                    revExec.push(args[args.indexOf("--stack-name") + 1] ?? "");
                    return okText();
                  }
                  return okText();
                });
                await applyStacks(dir, aUse, () => {});
                reviewOrderOk = revExec[0] == `${stack}-certs` && revExec[1] == stack;
              }

              // vet() abort before apply cleans up unexecuted change set (and skips extra delete when plan.changeSet == null)
              let vetAborted = false;
              let vetDeleted = 0;
              let vetExec = 0;
              let vetNoChange = false;
              let unpinnedCreateArgs: string[] = [];
              pretendAws((args) => {
                if (args[0] == "secretsmanager" && args[1] == "describe-secret") return okJson({});
                if (args[0] == "cloudformation" && args[1] == "describe-stacks")
                  return okJson({
                    Stacks: [
                      {
                        StackStatus: "UPDATE_COMPLETE",
                        Outputs: [
                          { OutputKey: "AppCertificate", OutputValue: "arn:acm:app" },
                          { OutputKey: "PagesCertificate", OutputValue: "arn:acm:pages" },
                        ],
                      },
                    ],
                  });
                if (args[0] == "cloudformation" && args[1] == "create-change-set") {
                  if (args[args.indexOf("--stack-name") + 1] == stack) unpinnedCreateArgs = args;
                  return okJson({});
                }
                if (args[0] == "cloudformation" && args[1] == "describe-change-set") {
                  if (vetNoChange) return okJson({ Status: "FAILED", StatusReason: "No updates", Changes: [] });
                  return okJson({
                    Status: "CREATE_COMPLETE",
                    Changes: [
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
                if (args[0] == "cloudformation" && args[1] == "delete-change-set") {
                  vetDeleted++;
                  return okText();
                }
                if (args[0] == "cloudformation" && args[1] == "execute-change-set") {
                  vetExec++;
                  return okText();
                }
                return okText();
              });
              try {
                await applyStacks(
                  dir,
                  aUse,
                  () => {},
                  () => {
                    throw new Error("VET_ABORT");
                  }
                );
              } catch (e) {
                vetAborted = (e as Error).message == "VET_ABORT" && vetExec == 0 && vetDeleted == 1;
              }
              vetNoChange = true;
              const delBeforeNullVet = vetDeleted;
              let nullVetNoExtraDel = false;
              try {
                await applyStacks(
                  dir,
                  aUse,
                  () => {},
                  () => {
                    throw new Error("NULL_VET");
                  }
                );
              } catch (e) {
                nullVetNoExtraDel = (e as Error).message == "NULL_VET" && vetDeleted == delBeforeNullVet + 1;
              }
              vetNoChange = false;
              // Default destructive guard refuses Replacement: True and deletes unexecuted change set; allowReplace proceeds
              let defaultRefused = false;
              const delBeforeRefuse = vetDeleted;
              try {
                await applyStacks(dir, aUse, () => {});
              } catch (e) {
                defaultRefused =
                  (e as Error).message.includes("Refusing destructive change set") &&
                  (e as Error).message.includes("--allow-replace") &&
                  vetExec == 0 &&
                  vetDeleted == delBeforeRefuse + 1;
              }
              // Non-AMI MachineImage default in template is not passed as ParameterKey=MachineImage
              const mainFile = templatePath(dir, stack);
              const savedMain = readFileSync(mainFile, "utf8");
              const badDoc = JSON.parse(savedMain) as { Parameters: { MachineImage: { Default?: string } } };
              badDoc.Parameters.MachineImage.Default = "not-an-ami";
              writeFileSync(mainFile, JSON.stringify(badDoc));
              try {
                await applyStacks(dir, aUse, () => {}, { allowReplace: true });
              } finally {
                writeFileSync(mainFile, savedMain);
              }
              const allowProceeded =
                vetExec == 2 && nullVetNoExtraDel && !unpinnedCreateArgs.some((x) => x.startsWith("ParameterKey=MachineImage,"));

              // planAndApplyStacks combines writePlan + applyStacks forwarding refreshImage & allowReplace
              const origFetch2 = globalThis.fetch;
              let comboOk = false;
              try {
                let ssmCalls = 0;
                let comboExec = 0;
                pretendAws((args) => {
                  if (args[0] == "route53" && args[1] == "list-hosted-zones")
                    return okJson({
                      HostedZones: [
                        { Id: "/hostedzone/ZAPP", Name: "example.com.", Config: { PrivateZone: false } },
                        { Id: "/hostedzone/ZPAGES", Name: "pages.example.com.", Config: { PrivateZone: false } },
                        { Id: "/hostedzone/ZPRIV", Name: "priv.example.com.", Config: { PrivateZone: false } },
                      ],
                    });
                  if (args[0] == "ec2" && args[1] == "describe-managed-prefix-lists")
                    return okJson({ PrefixLists: [{ PrefixListId: "pl-cf-1" }] });
                  if (args[0] == "secretsmanager" && args[1] == "describe-secret") return okJson({});
                  if (args[0] == "ssm" && args[1] == "get-parameter" && hasSeq(args, ["--name", AL2023_ARM64_PARAM])) {
                    ssmCalls++;
                    return okJson({ Parameter: { Value: "ami-1234567890abcdef0" } });
                  }
                  if (args[0] == "cloudformation" && args[1] == "describe-stacks")
                    return okJson({
                      Stacks: [
                        {
                          StackStatus: "UPDATE_COMPLETE",
                          Outputs: [
                            { OutputKey: "AppCertificate", OutputValue: "arn:acm:app" },
                            { OutputKey: "PagesCertificate", OutputValue: "arn:acm:pages" },
                            { OutputKey: "Machine", OutputValue: "i-combo" },
                          ],
                          Parameters: [{ ParameterKey: "MachineImage", ParameterValue: "ami-00000000000000000" }],
                        },
                      ],
                    });
                  if (args[0] == "cloudformation" && args[1] == "create-change-set") return okJson({});
                  if (args[0] == "cloudformation" && args[1] == "describe-change-set")
                    return okJson({
                      Status: "CREATE_COMPLETE",
                      Changes: [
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
                  if (args[0] == "cloudformation" && args[1] == "execute-change-set") {
                    comboExec++;
                    return okText();
                  }
                  return okText();
                });
                globalThis.fetch = makeOidcFetch(VALID_OIDC_DOC) as unknown as typeof fetch;
                const comboOuts = await planAndApplyStacks(dir, aUse, () => {}, { refreshImage: true, allowReplace: true });
                comboOk = ssmCalls == 1 && comboExec == 2 && comboOuts.Machine == "i-combo";
              } finally {
                globalThis.fetch = origFetch2;
              }

              // Missing cert output throws clearly
              let missingOutThrew = false;
              let missCalls = 0;
              pretendAws((args) => {
                if (++missCalls > 40) return failErr("TOO_MANY_POLLS");
                if (args[0] == "secretsmanager" && args[1] == "describe-secret") return okJson({});
                if (args[0] == "cloudformation" && args[1] == "describe-stacks")
                  return okJson({ Stacks: [{ StackStatus: "CREATE_COMPLETE", Outputs: [] }] });
                if (args[0] == "cloudformation" && args[1] == "create-change-set") return okJson({});
                if (args[0] == "cloudformation" && args[1] == "describe-change-set")
                  return okJson({ Status: "FAILED", StatusReason: "No updates", Changes: [] });
                return okText();
              });
              try {
                await applyStacks(dir, aUse, () => {});
              } catch (e) {
                missingOutThrew = (e as Error).message.includes(`The stack ${stack}-certs has no output`);
              }
              const applyOk =
                albNoSecretOk &&
                orderOk &&
                reviewOrderOk &&
                vetAborted &&
                defaultRefused &&
                allowProceeded &&
                comboOk &&
                gateWritten &&
                (h.alb && h.withPrivate ? privDnsChecked : !privDnsChecked) &&
                Boolean(outs.Machine) &&
                applyLogs.some((l) => l.includes("Audit bundle:") && l.includes("sha256:")) &&
                missingOutThrew;
              if (applyOk) observe("reach", "setup:apply-stacks");
              return secretOk && dnsOk && applyOk ? h.kind : "bad";
            }

            // 2. entry-sync-update-machine-first
            const baseAns = h.alb
              ? makeAlbAnswers({
                  given: ["agents", "emailClaim"],
                  agents: "oauth",
                  emailClaim: "sub:corp_",
                  oauthRedirects: ["https://cb.example.com/1"],
                  trustedRedirects: ["https://trust.example.com/1"],
                  embeddedAgent: "service",
                  agentServiceUrl: "https://agent.example.com",
                  agentServiceName: "Bot",
                })
              : makeAnswers({ profile: "default", given: ["agents"], agents: "bridge" });
            const outs = {
              Bucket: "bkt-1",
              Machine: "i-m1",
              AppHost: "app.example.com",
              AlbArn: "arn:aws:elasticloadbalancing:us-west-2:1:loadbalancer/app/erga/1",
              ...(h.withPrivate
                ? { PrivateHost: "mcp.priv.example.com", PrivateAgentKey: "arn:sec:1", PrivateEndpointService: "com.amazonaws.vpce.1" }
                : {}),
            };
            const oidcEp = {
              authorize: VALID_OIDC_DOC.authorization_endpoint,
              token: VALID_OIDC_DOC.token_endpoint,
              userinfo: VALID_OIDC_DOC.userinfo_endpoint,
            };
            const built = awsEntry(baseAns, "111122223333", outs, "org/repo", oidcEp);
            const builtOk =
              built.aws.account == "111122223333" &&
              built.aws.bucket == "bkt-1" &&
              built.aws.machine == "i-m1" &&
              built.aws.pages.kind == "domain" &&
              (h.alb ? built.profile == "ops" : !("profile" in built)) &&
              (h.withPrivate ? built.aws.privateAgent?.service == "com.amazonaws.vpce.1" : built.aws.privateAgent === undefined);

            const startEntry: AwsEntry = {
              ...built,
              aws: { ...built.aws, privateAgent: undefined },
              vars: { PUBLIC_ORIGIN: "https://app.example.com", CUSTOM_KEEP: "yes", SERVER_CONFIG: '{"keep":1}' },
            };
            const s1 = syncAwsEntry(startEntry, baseAns, outs, oidcEp);
            const sBadJson = syncAwsEntry(
              { ...startEntry, vars: { SERVER_CONFIG: "{bad-json" } },
              makeAlbAnswers({ embeddedAgent: "builtin" }),
              {},
              null
            );
            const s2 = syncAwsEntry(
              {
                ...s1.entry,
                vars: {
                  ...s1.entry.vars,
                  SSO: JSON.stringify({ alb: { issuer: "https://idp.example.com", email: { claim: "sub", prefix: "u_" }, hours: 24 } }),
                },
              },
              makeAlbAnswers({ recheckHours: "48", agents: "bridge", emailClaim: "sub:ignored_" }),
              { PrivateHost: "only-host.example.com" },
              oidcEp
            );
            const sNoEmail = syncAwsEntry(
              {
                ...s1.entry,
                vars: { ...s1.entry.vars, SSO: JSON.stringify({ alb: { issuer: "https://idp.example.com", hours: 24 } }) },
              },
              makeAlbAnswers({ recheckHours: "12" }),
              { PrivateHost: "p.example.com", PrivateAgentKey: "arn:k" },
              oidcEp
            );
            const sAlbDefaultOff = syncAwsEntry(
              { ...built, vars: { PUBLIC_ORIGIN: "https://app.example.com" } },
              makeAlbAnswers(),
              {},
              null
            );
            const sAlbKeepExisting = syncAwsEntry(
              { ...built, vars: { PUBLIC_ORIGIN: "https://app.example.com", SSO: '{"oidc":{}}', EXTERNAL_AGENTS: "bridge" } },
              makeAlbAnswers(),
              {},
              null
            );
            const sStackSync = syncAwsEntry(
              built,
              makeAnswers({ signIn: h.alb ? "sso" : "", recheckHours: "24" }),
              { Machine: "i-new-from-stack", Bucket: "bkt-new", AppHost: "new.example.com" },
              oidcEp
            );
            const syncOk =
              builtOk &&
              sStackSync.changed.includes("machine") &&
              sStackSync.changed.includes("bucket") &&
              sStackSync.changed.includes("app") &&
              sStackSync.entry.aws.machine == "i-new-from-stack" &&
              sStackSync.entry.aws.bucket == "bkt-new" &&
              sStackSync.entry.aws.app == "new.example.com" &&
              s1.entry.vars.CUSTOM_KEEP == "yes" &&
              s1.entry.vars.EXTERNAL_AGENTS == (h.alb ? "oauth" : "bridge") &&
              (h.alb
                ? s1.changed.includes("OAUTH_REDIRECTS") &&
                  s1.changed.includes("OAUTH_TRUSTED_REDIRECTS") &&
                  s1.changed.includes("SERVER_CONFIG") &&
                  s1.entry.vars.SERVER_CONFIG.includes('"keep":1') &&
                  s1.entry.vars.SSO.includes('"claim":"sub"')
                : s1.entry.vars.SERVER_CONFIG == '{"keep":1}') &&
              sBadJson.entry.vars.SERVER_CONFIG == '{"embedded_agent":"builtin"}' &&
              (h.withPrivate
                ? s1.changed.includes("privateAgent") &&
                  s1.entry.aws.privateAgent?.host == "mcp.priv.example.com" &&
                  s1.entry.aws.privateAgent?.service == "com.amazonaws.vpce.1"
                : true) &&
              s2.entry.vars.EXTERNAL_AGENTS == s1.entry.vars.EXTERNAL_AGENTS &&
              s2.entry.vars.SSO.includes('"hours":48') &&
              s2.entry.vars.SSO.includes('"prefix":"u_"') &&
              !s2.changed.includes("privateAgent") &&
              sNoEmail.entry.vars.SSO == '{"alb":{"issuer":"https://idp.example.com","hours":12}}' &&
              sNoEmail.entry.aws.privateAgent?.host == "p.example.com" &&
              !("service" in (sNoEmail.entry.aws.privateAgent ?? {})) &&
              sAlbDefaultOff.entry.vars.EXTERNAL_AGENTS == "off" &&
              sAlbDefaultOff.changed.includes("SSO") &&
              sAlbKeepExisting.entry.vars.EXTERNAL_AGENTS == "bridge" &&
              !sAlbKeepExisting.changed.includes("SSO");

            writeConfig(dir, { instances: [s1.entry] });
            let syncCalls = 0;
            let reprovCalls = 0;
            let deployCalls = 0;
            let lastWriteSpec = false;
            const uNoop = await updateAwsEntry(dir, s1.entry, makeAnswers({ signIn: h.alb ? "sso" : "", recheckHours: "24" }), outs, {
              oidc: oidcEp,
              print: () => {},
              syncNginx: async () => {
                syncCalls++;
                return "unchanged";
              },
              reprovision: async () => {
                reprovCalls++;
              },
              deploy: async (o) => {
                deployCalls++;
                lastWriteSpec = !!o.writeSpec;
                return "abc123";
              },
            });
            const uNoopOk = uNoop.changed.length == 0 && deployCalls == 0 && syncCalls == (h.withPrivate ? 1 : 0);

            syncCalls = 0;
            reprovCalls = 0;
            deployCalls = 0;
            const uVarChange = await updateAwsEntry(
              dir,
              s1.entry,
              makeAnswers({ signIn: h.alb ? "sso" : "", given: ["agents"], agents: "off", recheckHours: "24" }),
              outs,
              {
                oidc: oidcEp,
                print: () => {},
                syncNginx: async () => {
                  syncCalls++;
                  return "updated";
                },
                reprovision: async () => {
                  reprovCalls++;
                },
                deploy: async (o) => {
                  deployCalls++;
                  lastWriteSpec = !!o.writeSpec;
                  return "abc123";
                },
              }
            );
            const uVarOk =
              uVarChange.changed.includes("EXTERNAL_AGENTS") &&
              deployCalls == 1 &&
              lastWriteSpec &&
              reprovCalls == 0 &&
              syncCalls == (h.withPrivate ? 1 : 0) &&
              readConfig(dir).instances[0]?.vars.EXTERNAL_AGENTS == "off";

            syncCalls = 0;
            reprovCalls = 0;
            deployCalls = 0;
            const uPrivChange = await updateAwsEntry(
              dir,
              { ...s1.entry, aws: { ...s1.entry.aws, privateAgent: undefined } },
              makeAnswers({ signIn: h.alb ? "sso" : "", recheckHours: "24" }),
              { ...outs, PrivateHost: "mcp2.priv.example.com", PrivateAgentKey: "arn:sec:2" },
              {
                oidc: oidcEp,
                print: () => {},
                syncNginx: async () => {
                  syncCalls++;
                  return "unchanged";
                },
                reprovision: async () => {
                  reprovCalls++;
                },
                deploy: async () => {
                  deployCalls++;
                  return "abc123";
                },
              }
            );
            const uPrivOk = uPrivChange.changed.includes("privateAgent") && reprovCalls == 1 && syncCalls == 0 && deployCalls == 1;

            syncCalls = 0;
            reprovCalls = 0;
            deployCalls = 0;
            let reprovMachineId = "";
            const uMachChange = await updateAwsEntry(
              dir,
              s1.entry,
              makeAnswers({ signIn: h.alb ? "sso" : "", recheckHours: "24" }),
              { ...outs, Machine: "i-replaced-99" },
              {
                oidc: oidcEp,
                print: () => {},
                syncNginx: async () => {
                  syncCalls++;
                  return "unchanged";
                },
                reprovision: async (entry) => {
                  reprovCalls++;
                  reprovMachineId = entry.aws.machine;
                },
                deploy: async () => {
                  deployCalls++;
                  return "abc123";
                },
              }
            );
            const uMachOk =
              uMachChange.changed.includes("machine") &&
              reprovCalls == 1 &&
              reprovMachineId == "i-replaced-99" &&
              syncCalls == 0 &&
              deployCalls == 1 &&
              (readConfig(dir).instances[0] as AwsEntry | undefined)?.aws.machine == "i-replaced-99";
            if (syncOk && uNoopOk && uVarOk && uPrivOk && uMachOk) observe("reach", "setup:entry-sync");

            let nginxOut = "updated";
            const putSecretCalls: string[][] = [];
            let headCount = 0;
            let provScriptSeen = "";
            pretendAws((args) => {
              if (args[0] == "ssm" && args[1] == "describe-instance-information")
                return okJson({ InstanceInformationList: [{ PingStatus: "Online" }] });
              if (args[0] == "ssm" && args[1] == "send-command") {
                const p = args[args.indexOf("--parameters") + 1] ?? "";
                if (p.includes("celld.service")) provScriptSeen = p;
                return okJson({ Command: { CommandId: "c-m" } });
              }
              if (args[0] == "ssm" && args[1] == "get-command-invocation")
                return okJson({ Status: "Success", StandardOutputContent: `banner\n${nginxOut}\n`, StandardErrorContent: "" });
              if (args[0] == "ssm" && args[1] == "put-parameter") {
                putSecretCalls.push(args);
                return okText();
              }
              if (args[0] == "s3api" && args[1] == "head-object") {
                headCount++;
                return okJson({ ContentLength: 10 });
              }
              return okText();
            });
            const noPrivRes = await syncPrivateAgentNginx({ ...built, aws: { ...built.aws, privateAgent: undefined } }, () => {});
            const withPrivEntry: AwsEntry = {
              ...built,
              aws: { ...built.aws, privateAgent: { host: "mcp.priv.example.com", key: "arn:sec:1" } },
            };
            const nginxLogs: string[] = [];
            const updRes = await syncPrivateAgentNginx(withPrivEntry, (l) => nginxLogs.push(l));
            nginxOut = "unchanged";
            const unchRes = await syncPrivateAgentNginx(withPrivEntry, (l) => nginxLogs.push(l));

            const prepLogs: string[] = [];
            await prepareMachine(withPrivEntry, { SESSION_SECRET: "s1", KEY2: "s2" }, (l) => prepLogs.push(l));
            await reprovisionMachine({ ...built, aws: { ...built.aws, privateAgent: undefined } }, () => {});

            let noMachThrew = false;
            try {
              await firstDeployAws({ dir, answers: baseAns, account: "111122223333", outputs: {}, secrets: {}, print: () => {} });
            } catch (e) {
              noMachThrew = (e as Error).message.includes("no machine yet");
            }
            writeConfig(dir, {
              instances: [
                {
                  host: "app.example.com",
                  repo: "org/erga",
                  branch: "main",
                  account: "acc-1",
                  worker: "erga",
                  database: "d1-id",
                  app: { kind: "workers.dev" },
                  pages: { kind: "zone", zoneName: "pages.example.com" },
                  vars: {},
                },
              ],
            });
            let cfClashThrew = false;
            try {
              await firstDeployAws({
                dir,
                answers: baseAns,
                account: "111122223333",
                outputs: outs,
                secrets: {},
                print: () => {},
              });
            } catch (e) {
              cfClashThrew = (e as Error).message.includes("registered already, on Cloudflare");
            }
            const machineOk =
              noPrivRes == "unchanged" &&
              updRes == "updated" &&
              unchRes == "unchanged" &&
              nginxLogs.some((l) => l.includes("updated and reloaded")) &&
              nginxLogs.some((l) => l.includes("up to date")) &&
              putSecretCalls.length == 2 &&
              putSecretCalls.every(
                (c) =>
                  hasSeq(c, ["--type", "SecureString", "--key-id", `alias/erga-${withPrivEntry.aws.stack}`, "--overwrite"]) &&
                  c.some((x) => x.startsWith(paramPath(withPrivEntry.aws.stack)))
              ) &&
              headCount == 2 &&
              provScriptSeen.includes("celld.service") &&
              prepLogs.some((l) => l.includes("secrets and programs: done")) &&
              noMachThrew &&
              cfClashThrew;
            if (machineOk) observe("reach", "setup:machine-first");
            return syncOk && uNoopOk && uVarOk && uPrivOk && uMachOk && machineOk ? h.kind : "bad";
          } finally {
            pretendAws(null as never);
            rmSync(dir, { recursive: true, force: true });
          }
        });
        observe("apply", { outcome });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "apply")?.value;
    return differs("aws-setup-secrets-apply-entry-machine", "apply", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "oidc-secret-cli-leak-caught",
      law: "aws-setup-secrets-apply-entry-machine",
      history: "setup-secrets-gate-dns-apply-alb",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "apply" ? { ...o, value: { outcome: "bad" } } : o)),
    },
  ],
});
