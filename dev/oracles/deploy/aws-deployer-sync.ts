// Oracle: `syncDeployer` (deploy/hosts/aws/deployer.ts) brings an instance's deployer Lambda to its entry after
// Terraform made or replaced the machine: the code when its zip's hash, its state or its last update says so; the
// three ERGA_ variables when one differs, keeping every other variable; the role's inline policy when it names another
// machine, another place of it, or another bucket, keeping every other statement and any NotResource as it was. Why a
// law: a deployer left with the old machine sends every deploy to a machine that is gone, and one given a wider policy
// than its own breaks the least-privilege role. Imported by dev/oracles/deploy/deploy-aws-cli.oracle.test.ts.
//
// The world: a fake aws that answers the reads from the plan and records each call; the uploaded zip's hash is the
// one a fixed bundle has (two golden values below, made once with zipOne and checked with `unzip -l`).
//
// Strength and survivors: in deploy-aws-cli.oracle.test.ts's header.

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { Arbitrary, Schema } from "effect";
import type { Aws } from "../../../deploy/hosts/aws/cli.ts";
import { documentContent, roleStatements, syncDeployer } from "../../../deploy/hosts/aws/deployer.ts";
import { DEPLOYER } from "../../../deploy/hosts/aws/deployer/aws-cloud.ts";
import { documentScript } from "../../../deploy/hosts/aws/machine.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { makeAwsEntry } from "./aws-stack-deploy.ts";

const Env = Schema.Literals(["same", "other", "absent"]);
const Plan = Schema.Struct({
  fn: Schema.Literals(["present", "not-found", "no-function", "refused"]),
  code: Schema.Literals(["v1", "v2"]),
  sha: Schema.Literals(["same", "other", "none"]),
  state: Schema.Literals(["Active", "Pending", "none"]),
  update: Schema.Literals(["Successful", "InProgress", "none"]),
  noEnv: Schema.Boolean,
  env: Schema.Struct({ ERGA_STACK: Env, ERGA_BUCKET: Env, ERGA_MACHINE: Env }),
  role: Schema.Boolean,
  policy: Schema.Literals(["string", "object", "no-such", "refused", "empty"]),
  machineArn: Schema.Literals(["same", "other-id", "other-place"]),
  bucketArn: Schema.Literals(["same", "other"]),
  /** Which of the shape's optional fields the role and the document are built with. */
  shape: Schema.Struct({ partition: Schema.Boolean, account: Schema.Boolean, document: Schema.Boolean, privateAgent: Schema.Boolean }),
});
type Plan = typeof Plan.Type;

const CODE = { v1: "exports.handler = async () => 'v1';", v2: "exports.handler = async () => 'version two';" };
/** The base64 SHA-256 of the one-file zip (`index.js`, stored, 1980-01-01) of each code. */
const ZIP_SHA = { v1: "JPDpPKWD5rUhDPmSQeTnOUqnjVoSBVHA3V96/Y1RZvs=", v2: "aenFpVQSLgfFvO3bRu0C2L3Xo64kLwMy/Py1HZfoKL4=" };

const NAME = "erga-prod-deployer";
const ROLE = "erga-prod-deployer-role";
const TARGET = { stack: "erga-prod", bucket: "erga-prod-bkt", machine: "i-0123456789abcdef0" };
const OLD = { ERGA_STACK: "erga-old", ERGA_BUCKET: "erga-old-bkt", ERGA_MACHINE: "i-0aaaabbbbccccdddd" };
const WANT = { ERGA_STACK: TARGET.stack, ERGA_BUCKET: TARGET.bucket, ERGA_MACHINE: TARGET.machine };
const INSTANCE = {
  same: `arn:aws:ec2:us-west-2:123456789012:instance/${TARGET.machine}`,
  "other-id": `arn:aws:ec2:us-west-2:123456789012:instance/${OLD.ERGA_MACHINE}`,
  "other-place": `arn:aws-cn:ec2:cn-north-1:999999999999:instance/${OLD.ERGA_MACHINE}`,
};
const NOW_AT = {
  same: INSTANCE.same,
  "other-id": INSTANCE.same,
  "other-place": `arn:aws-cn:ec2:us-west-2:123456789012:instance/${TARGET.machine}`,
};
const RELEASES = { same: `arn:aws:s3:::${TARGET.bucket}/releases/*.tgz`, other: "arn:aws:s3:::erga-old-bkt/releases/*.tgz" };

/** The role's policy naming `inst` and `releases`; the statements that are not the machine's or the releases' stay. */
const policyOf = (inst: string, releases: string, stale: string) => ({
  Version: "2012-10-17",
  Statement: [
    { Effect: "Allow", Action: "s3:PutObject", Resource: releases },
    { Effect: "Allow", Action: "ssm:SendCommand", Resource: ["arn:aws:ssm:us-west-2:123456789012:document/erga-prod-deployer", inst] },
    { Effect: "Allow", Action: "ssm:GetCommandInvocation", Resource: "*" },
    { Effect: "Allow", Action: "s3:GetObject", Resource: "arn:aws:s3:::erga-old-bkt/releases/*.tgz.sig" },
    { Effect: "Allow", Action: "ec2:DescribeInstances", Resource: `${stale}/x` },
    { Effect: "Deny", Action: "ec2:TerminateInstances", NotResource: stale },
  ],
});
const policyBefore = (p: Plan) => policyOf(INSTANCE[p.machineArn], RELEASES[p.bucketArn], INSTANCE[p.machineArn]);
const policyAfter = (p: Plan) => policyOf(NOW_AT[p.machineArn], RELEASES.same, INSTANCE[p.machineArn]);

const envBefore = (p: Plan): Record<string, string> =>
  p.noEnv
    ? {}
    : {
        OTHER: "kept",
        ...Object.fromEntries(
          (Object.keys(WANT) as (keyof typeof WANT)[]).flatMap((k) =>
            p.env[k] == "absent" ? [] : [[k, p.env[k] == "same" ? WANT[k] : OLD[k]]]
          )
        ),
      };
const sorted = (o: Record<string, string>) => JSON.stringify(Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b))));

interface Outcome {
  threw: string | null;
  result: { present: boolean; codeUpdated: boolean; envUpdated: boolean; roleUpdated: boolean } | null;
  calls: string[];
  logs: string[];
  /** The uploaded zip's hash, and whether its file is still there after the sync. */
  zip: string | null;
  zipLeft: boolean;
  role: unknown;
  document: unknown;
}

/** The role, as deploy/hosts/aws/terraform/deployer.tf writes it: one action (the log group's two) on this instance's own resources. */
const wantRole = (sh: Plan["shape"]) => {
  const part = sh.partition ? "aws-us-gov" : "aws";
  const arn = (svc: string, res: string) => `arn:${part}:${svc}:us-west-2:${sh.account ? "123456789012" : "000000000000"}:${res}`;
  return [
    { Effect: "Allow", Action: "s3:PutObject", Resource: `arn:${part}:s3:::${TARGET.bucket}/releases/*.tgz` },
    {
      Effect: "Allow",
      Action: "kms:GenerateDataKey",
      Resource: KMS,
      Condition: { StringEquals: { "kms:ViaService": "s3.us-west-2.amazonaws.com" } },
    },
    {
      Effect: "Allow",
      Action: "ssm:SendCommand",
      Resource: [arn("ssm", `document/${sh.document ? "erga-prod-doc" : NAME}`), arn("ec2", `instance/${TARGET.machine}`)],
    },
    { Effect: "Allow", Action: "ssm:GetCommandInvocation", Resource: "*" },
    { Effect: "Allow", Action: "ssm:PutParameter", Resource: arn("ssm", "parameter/erga-live/erga-prod") },
    { Effect: "Allow", Action: "ssm:GetParameter", Resource: arn("ssm", "parameter/erga-gate/erga-prod/installed") },
    { Effect: "Allow", Action: ["logs:CreateLogStream", "logs:PutLogEvents"], Resource: arn("logs", `log-group:/aws/lambda/${NAME}:*`) },
  ];
};
const KMS = "arn:aws:kms:us-west-2:123456789012:key/k-1";
const PRIV = "arn:aws:secretsmanager:us-west-2:123456789012:secret:priv-1";
/** Statements that DEPLOYER's shape allows or refuses: the document's pattern must say the same of each. */
const SQL = [
  "",
  "SELECT * FROM deploy_jobs",
  "INSERT INTO deploy_jobs (id, at) VALUES ('a', 1)",
  "UPDATE deploy_control SET look = 'x' WHERE id = 1",
  "UPDATE deploy_spec SET x = 1",
  "DELETE FROM deploy_jobs",
  "SELECT 1; DROP TABLE x",
  'SELECT "x"',
];
const text = { type: "String", interpolationType: "ENV_VAR" };
/** The document, as Systems Manager reads it: its fixed script, and three parameters it checks. */
const wantDocument = (sh: Plan["shape"]) => ({
  schemaVersion: "2.2",
  parameters: {
    action: { ...text, allowedValues: ["load", "back", "deployed", "sql"] },
    version: { ...text, default: "", allowedPattern: "^([0-9a-f]{12})?$" },
    sql: { ...text, default: "", plain: true, allows: SQL.map((q) => q == "" || new RegExp(`^${DEPLOYER.shape}$`).test(q)) },
  },
  mainSteps: [
    {
      action: "aws:runShellScript",
      name: "run",
      inputs: {
        timeoutSeconds: "720",
        runCommand: documentScript({
          bucket: TARGET.bucket,
          region: "us-west-2",
          stack: TARGET.stack,
          ...(sh.privateAgent ? { privateAgentKey: PRIV } : {}),
        }),
      },
    },
  ],
});

/** The document as the law reads it: the sql pattern by what it allows, and whether it is plain (no group of
 * JavaScript's own, no escape of a character), so that Systems Manager reads it as the script does. */
const documentRead = (p: Plan) => {
  const d = documentContent({
    stack: TARGET.stack,
    region: "us-west-2",
    bucket: TARGET.bucket,
    ...(p.shape.privateAgent ? { privateAgentKey: PRIV } : {}),
  }) as { description: string; parameters: Record<string, Record<string, unknown>>; mainSteps: { inputs: { runCommand: string[] } }[] };
  const { allowedPattern, ...sql } = d.parameters.sql as { allowedPattern: string };
  const { description: _, ...rest } = d;
  return {
    ...rest,
    parameters: {
      ...d.parameters,
      sql: { ...sql, plain: !/\(\?|\\x/.test(allowedPattern), allows: SQL.map((q) => new RegExp(allowedPattern).test(q)) },
    },
    mainSteps: d.mainSteps.map((m) => ({ ...m, inputs: { ...m.inputs, runCommand: m.inputs.runCommand.join("\n") } })),
  };
};

const DENIED = (what: string) => `An error occurred (AccessDenied) when calling the ${what} operation`;
const by = `--function-name ${NAME}`;

const model = (p: Plan): Outcome => {
  const calls = [`lambda get-function-configuration ${by}`];
  const out = (o: Partial<Outcome>): Outcome => ({
    threw: null,
    result: null,
    calls,
    logs: [],
    zip: null,
    zipLeft: false,
    role: wantRole(p.shape),
    document: wantDocument(p.shape),
    ...o,
  });
  if (p.fn == "refused") return out({ threw: DENIED("GetFunctionConfiguration") });
  if (p.fn != "present") return out({ result: { present: false, codeUpdated: false, envUpdated: false, roleUpdated: false } });
  const logs: string[] = [];
  const codeUpdated = p.sha != "same" || p.state != "Active" || p.update == "InProgress";
  if (codeUpdated) {
    calls.push(
      `lambda wait function-active-v2 ${by}`,
      `lambda update-function-code ${by} --zip-file <zip>`,
      `lambda wait function-updated-v2 ${by}`
    );
    logs.push(`The deployer ${NAME}: uploaded current deployer code.`);
  }
  const before = envBefore(p);
  const envUpdated = (Object.keys(WANT) as (keyof typeof WANT)[]).some((k) => before[k] != WANT[k]);
  if (envUpdated) {
    calls.push(
      `lambda wait function-updated-v2 ${by}`,
      `lambda update-function-configuration ${by} --environment ${sorted({ ...before, ...WANT })}`,
      `lambda wait function-updated-v2 ${by}`
    );
    logs.push(`The deployer ${NAME}: updated ERGA_MACHINE to ${TARGET.machine}.`);
  }
  let roleUpdated = false;
  const zip = codeUpdated ? ZIP_SHA[p.code] : null;
  if (p.role) {
    calls.push(`iam get-role-policy --role-name ${ROLE} --policy-name deployer`);
    if (p.policy == "refused") return out({ threw: DENIED("GetRolePolicy"), logs, zip });
    roleUpdated = (p.policy == "string" || p.policy == "object") && (p.machineArn != "same" || p.bucketArn != "same");
    if (roleUpdated) {
      calls.push(`iam put-role-policy --role-name ${ROLE} --policy-name deployer --policy-document ${JSON.stringify(policyAfter(p))}`);
      logs.push(`The deployer role ${ROLE}: updated instance ARN to ${TARGET.machine}.`);
    }
  }
  if (!codeUpdated && !envUpdated && !roleUpdated) logs.push(`The deployer ${NAME} is up to date.`);
  return out({ result: { present: true, codeUpdated, envUpdated, roleUpdated }, logs, zip });
};

const fixed = (name: string, over: Partial<Plan>) => ({
  name,
  enters: [over.fn == "not-found" || over.fn == "no-function" ? "absent" : "present"],
  history: {
    fn: "present",
    code: "v1",
    sha: "same",
    state: "Active",
    update: "Successful",
    noEnv: false,
    env: { ERGA_STACK: "same", ERGA_BUCKET: "same", ERGA_MACHINE: "same" },
    role: true,
    policy: "string",
    machineArn: "same",
    bucketArn: "same",
    shape: { partition: false, account: true, document: false, privateAgent: false },
    ...over,
  } as Plan,
});

defineOracle({
  id: "deploy.aws.deployer-sync",
  owns: ["deploy/hosts/aws/deployer.ts"],
  law: {
    id: "deploy.aws.deployer-sync",
    statement:
      "syncDeployer leaves a missing deployer alone and stops on any other read error; it uploads the code's one-file zip (through a file it removes) when the hash differs, the function is not Active or its last update is in progress; it sets ERGA_STACK, ERGA_BUCKET and ERGA_MACHINE when one differs and keeps every other variable; it rewrites the role's policy, URL-encoded or not, only where a Resource names a release in another bucket or another machine (also in another partition's region and account), keeps the rest and any NotResource, and writes it only when that changed; a missing policy is no write, a refused read stops; each change says so, and no change says the deployer is up to date.",
    authority: "deploy/hosts/aws/deployer.ts; deploy/hosts/aws/terraform/deployer.tf",
  },
  arbitrary: Arbitrary.schema(Plan),
  histories: {
    fixedSeeds: [0, 1],
    runs: 40,
    fixed: [
      fixed("up-to-date", {}),
      fixed("not-found", { fn: "not-found" }),
      fixed("no-function", { fn: "no-function" }),
      fixed("refused", { fn: "refused" }),
      fixed("stub-code", { sha: "other", code: "v2" }),
      fixed("no-sha", { sha: "none" }),
      fixed("pending", { state: "Pending" }),
      fixed("no-state", { state: "none" }),
      fixed("in-progress", { update: "InProgress" }),
      fixed("no-env", { noEnv: true }),
      ...(["ERGA_STACK", "ERGA_BUCKET", "ERGA_MACHINE"] as const).flatMap((k) =>
        (["other", "absent"] as const).map((v) =>
          fixed(`env-${k}-${v}`, { env: { ERGA_STACK: "same", ERGA_BUCKET: "same", ERGA_MACHINE: "same", [k]: v } })
        )
      ),
      fixed("no-role", { role: false, machineArn: "other-id" }),
      ...(["string", "object", "no-such", "refused", "empty"] as const).flatMap((policy) => [
        fixed(`machine-moved-${policy}`, { policy, machineArn: "other-id" }),
        fixed(`machine-elsewhere-${policy}`, { policy, machineArn: "other-place" }),
        fixed(`bucket-moved-${policy}`, { policy, bucketArn: "other" }),
      ]),
      fixed("shape-bare", { shape: { partition: false, account: false, document: false, privateAgent: false } }),
      fixed("shape-full", { shape: { partition: true, account: true, document: true, privateAgent: true } }),
      fixed("all-at-once", { sha: "other", code: "v2", noEnv: true, machineArn: "other-place", bucketArn: "other", policy: "object" }),
    ],
  },
  states: ["present", "absent"],
  model,
  reached: (_p, _t, e) => [e.result?.present === false ? "absent" : "present"],
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (p, observe) => {
        const calls: string[] = [];
        let zipPath: string | null = null;
        let zip: string | null = null;
        const aws = (async (...args: string[]) => {
          const at = (flag: string) => args[args.indexOf(flag) + 1]!;
          const call = args.join(" ");
          if (args[1] == "update-function-code") {
            zipPath = at("--zip-file").replace(/^fileb:\/\//, "");
            zip = createHash("sha256").update(readFileSync(zipPath)).digest("base64");
            calls.push(call.replace(`fileb://${zipPath}`, "<zip>"));
            return {};
          }
          if (args[1] == "update-function-configuration") {
            calls.push(
              call.replace(
                at("--environment"),
                sorted((JSON.parse(at("--environment")) as { Variables: Record<string, string> }).Variables)
              )
            );
            return {};
          }
          calls.push(call);
          if (args[1] == "get-function-configuration") {
            if (p.fn == "refused") throw new Error(DENIED("GetFunctionConfiguration"));
            if (p.fn == "not-found")
              throw new Error("An error occurred (ResourceNotFoundException) when calling the GetFunctionConfiguration operation");
            if (p.fn == "no-function") throw new Error(`function not found: ${NAME}`);
            return {
              ...(p.sha == "none" ? {} : { CodeSha256: p.sha == "same" ? ZIP_SHA[p.code] : ZIP_SHA[p.code == "v1" ? "v2" : "v1"] }),
              ...(p.state == "none" ? {} : { State: p.state }),
              ...(p.update == "none" ? {} : { LastUpdateStatus: p.update }),
              ...(p.role ? { Role: `arn:aws:iam::123456789012:role/service/${ROLE}` } : {}),
              ...(p.noEnv ? {} : { Environment: { Variables: envBefore(p) } }),
            };
          }
          if (args[1] == "get-role-policy") {
            if (p.policy == "refused") throw new Error(DENIED("GetRolePolicy"));
            if (p.policy == "no-such") throw new Error("An error occurred (NoSuchEntity) when calling the GetRolePolicy operation");
            if (p.policy == "empty") return { PolicyDocument: "" };
            const doc = policyBefore(p);
            return { PolicyDocument: p.policy == "string" ? encodeURIComponent(JSON.stringify(doc)) : doc };
          }
          if (args[1] == "wait" || args[1] == "put-role-policy") return {};
          throw new Error(`unexpected: ${call}`);
        }) as Aws;
        const logs: string[] = [];
        const entry = makeAwsEntry({ aws: { ...makeAwsEntry().aws, ...TARGET } });
        const got = await syncDeployer(entry, (l) => logs.push(l), aws, new TextEncoder().encode(CODE[p.code])).then(
          (r) => r,
          (e: Error) => e.message
        );
        const out: Outcome = {
          threw: typeof got == "string" ? got : null,
          result: typeof got == "string" ? null : got,
          calls,
          logs,
          zip,
          zipLeft: zipPath != null && existsSync(zipPath),
          role: roleStatements({
            stack: TARGET.stack,
            region: "us-west-2",
            bucket: TARGET.bucket,
            machine: TARGET.machine,
            key: KMS,
            ...(p.shape.partition ? { partition: "aws-us-gov" } : {}),
            ...(p.shape.account ? { account: "123456789012" } : {}),
            ...(p.shape.document ? { document: "erga-prod-doc" } : {}),
          }),
          document: documentRead(p),
        };
        observe("outcome", out);
      },
    },
  ],
  check: (_p, trace, expected) =>
    differs("deploy.aws.deployer-sync", "outcome", trace.find((o) => o.checkpoint == "outcome")?.value, expected) ?? pass,
});
