// The deployer in the cloud of an instance on AWS: Terraform (deploy/hosts/aws/terraform/deployer.tf) provisions the
// Lambda function (<stack>-deployer), least-privilege IAM role, fixed Systems Manager document, EventBridge schedule,
// and CloudWatch log group; `syncDeployer` uploads the bundled Node code and reconciles `ERGA_MACHINE`/`ERGA_BUCKET`
// and the IAM role's EC2 instance ARN whenever Terraform replaces the machine or changes outputs.
//
// Trap: the role is the narrowest that works (tests/unit/deploy/aws-deployer.test.ts runs a whole deploy against it).
// A new call of the deployer gets a new statement with one action and one resource, never a wildcard that covers it.

import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import type { AwsEntry } from "../../cli/config";
import { setUpAuto } from "../../deployer/control";
import type { AutoMode } from "../../deployer/tags";
import { type Aws, awsCli } from "./cli";
import { awsSql } from "./deploy";
import { gateParam, liveParam } from "./deployer/aws";
import { DEPLOYER } from "./deployer/aws-cloud";
import { documentScript } from "./machine";

type Json = Record<string, unknown>;

/** The deployer Lambda function's name. */
export const deployerName = (stack: string) => `${stack}-deployer`;

/** The inline IAM role policy name managed by Terraform (`deploy/hosts/aws/terraform/deployer.tf`). */
export const DEPLOYER_POLICY_NAME = "deployer";

/** Placeholder handler bundled in Terraform's initial zip before `syncDeployer` uploads the real deployer code. */
export const DEPLOYER_STUB =
  'exports.handler = async () => { throw new Error("The deployer code is not uploaded yet: run bun erga register <host> --host aws --terraform <file> --bootstrap."); };';

/** Size threshold distinguishing the placeholder stub from the real bundled deployer. */
const INLINE_MAX = 4096;

/** What the deployer's SSM document and least-privilege IAM policy are built from. */
export interface DeployerShape {
  stack: string;
  region: string;
  account?: string;
  partition?: string;
  bucket: string;
  machine: string;
  /** The ARN of the stack's KMS key. */
  key: string;
  /** The SSM document name (defaults to `<stack>-deployer`). */
  document?: string;
  /** With the optional private agent listener: the secret ARN that proves the local listener to Erga. */
  privateAgentKey?: string;
}

/**
 * The instance's Systems Manager document: the fixed script and three checked parameters. Systems Manager refuses a
 * command whose parameter fails validation, and passes each as an environment variable (`SSM_<name>`).
 */
export function documentContent(o: Pick<DeployerShape, "stack" | "region" | "bucket" | "privateAgentKey">): Json {
  const text = (more: Json) => ({ type: "String", interpolationType: "ENV_VAR", ...more });
  return {
    schemaVersion: "2.2",
    description: `Erga ${o.stack}: what the deployer may run on the machine (load a release, go back to the last healthy load, list the releases, one statement of the deploys' record)`,
    parameters: {
      action: text({ allowedValues: ["load", "back", "deployed", "sql"] }),
      version: text({ default: "", allowedPattern: "^([0-9a-f]{12})?$" }),
      // (The statement's shape, in the plainest form of a pattern. The script checks which tables it reads.)
      sql: text({ default: "", allowedPattern: `^(${DEPLOYER.shape.replaceAll("(?:", "(").replace("\\x27", "'")})?$` }),
    },
    mainSteps: [
      {
        action: "aws:runShellScript",
        name: "run",
        inputs: {
          timeoutSeconds: "720",
          runCommand: documentScript({
            bucket: o.bucket,
            region: o.region,
            stack: o.stack,
            privateAgentKey: o.privateAgentKey,
          }).split("\n"),
        },
      },
    ],
  };
}

/**
 * The deployer role's IAM statements: mirrors `deploy/hosts/aws/terraform/deployer.tf` exactly. Each statement has one
 * action (the log group has its two) and names resources of this one instance; AWS has no narrower form of
 * `ssm:GetCommandInvocation` than `"*"`.
 */
export function roleStatements(
  o: DeployerShape
): { Effect: "Allow"; Action: string | string[]; Resource: string | string[]; Condition?: Json }[] {
  const partition = o.partition ?? "aws";
  const account = o.account ?? "000000000000";
  const doc = o.document ?? deployerName(o.stack);
  const arn = (service: string, resource: string) => `arn:${partition}:${service}:${o.region}:${account}:${resource}`;
  return [
    // A release into the bucket, and nothing else of the bucket: no read, no other key.
    { Effect: "Allow", Action: "s3:PutObject", Resource: `arn:${partition}:s3:::${o.bucket}/releases/*.tgz` },
    // The bucket's key, to encrypt that upload only: through S3, and never to decrypt.
    {
      Effect: "Allow",
      Action: "kms:GenerateDataKey",
      Resource: o.key,
      Condition: { StringEquals: { "kms:ViaService": `s3.${o.region}.amazonaws.com` } },
    },
    // The instance's document, to the instance's machine: no other document (no shell), no other machine.
    {
      Effect: "Allow",
      Action: "ssm:SendCommand",
      Resource: [arn("ssm", `document/${doc}`), arn("ec2", `instance/${o.machine}`)],
    },
    // The end of a command, by the command's id. AWS takes no narrower resource than "*" for this call.
    { Effect: "Allow", Action: "ssm:GetCommandInvocation", Resource: "*" },
    // Which release runs: written, never read.
    { Effect: "Allow", Action: "ssm:PutParameter", Resource: arn("ssm", `parameter${liveParam(o.stack)}`) },
    // Which documents' CloudFront Function (`GatePages`) Terraform installed (D7).
    { Effect: "Allow", Action: "ssm:GetParameter", Resource: arn("ssm", `parameter${gateParam(o.stack)}`) },
    {
      Effect: "Allow",
      Action: ["logs:CreateLogStream", "logs:PutLogEvents"],
      Resource: arn("logs", `log-group:/aws/lambda/${deployerName(o.stack)}:*`),
    },
  ];
}

let cachedDeployerCode: Uint8Array | null = null;

/** The function's code: the deployer for Node, as one CommonJS file (`index.js`). */
export async function deployerCode(): Promise<Uint8Array> {
  if (cachedDeployerCode) return cachedDeployerCode;
  const built = await Bun.build({ entrypoints: [join(import.meta.dir, "deployer-entry.ts")], target: "node", format: "cjs" });
  if (!built.success) throw new AggregateError(built.logs, "building the deployer's code failed");
  cachedDeployerCode = new Uint8Array(await built.outputs[0].arrayBuffer());
  return cachedDeployerCode;
}

/** A zip with one file, stored as it is (no compression), which every user may read: a Lambda function's code. */
export function zipOne(name: string, bytes: Uint8Array): Uint8Array {
  const path = new TextEncoder().encode(name);
  const crc = Bun.hash.crc32(bytes);
  const record = (fields: [size: 2 | 4, value: number][]) => {
    const out = new DataView(new ArrayBuffer(fields.reduce((sum, [size]) => sum + size, 0)));
    let at = 0;
    for (const [size, value] of fields) {
      if (size == 2) out.setUint16(at, value, true);
      else out.setUint32(at, value, true);
      at += size;
    }
    return new Uint8Array(out.buffer);
  };
  // No compression, and the date of 1980-01-01: the same code gives the same zip.
  const same: [2 | 4, number][] = [
    [2, 20],
    [2, 0],
    [2, 0],
    [2, 0],
    [2, 33],
    [4, crc],
    [4, bytes.length],
    [4, bytes.length],
    [2, path.length],
    [2, 0],
  ];
  const local = record([[4, 0x04034b50], ...same]);
  const central = record([[4, 0x02014b50], [2, (3 << 8) | 20], ...same, [2, 0], [2, 0], [2, 0], [4, (0o100644 << 16) >>> 0], [4, 0]]);
  const end = record([
    [4, 0x06054b50],
    [2, 0],
    [2, 0],
    [2, 1],
    [2, 1],
    [4, central.length + path.length],
    [4, local.length + path.length + bytes.length],
    [2, 0],
  ]);
  return new Uint8Array(Buffer.concat([local, path, bytes, central, path, end]));
}

/** Rewrites any stale EC2 instance ARN (`:ec2:<region>:<account>:instance/i-...`) and bucket prefix in a deployer IAM policy document. */
export function reconcileDeployerPolicy(
  policy: { Version?: string; Statement: Record<string, unknown>[] },
  target: { region: string; account: string; machine: string; bucket: string }
): { policy: { Version?: string; Statement: Record<string, unknown>[] }; changed: boolean } {
  let changed = false;
  const instRe = /^(arn:[^:]+:ec2:[^:]+:[^:]+:instance\/)(i-[0-9a-f]+)$/;
  const bucketRe = /^(arn:[^:]+:s3:::)([^/]+)(\/releases\/\*\.tgz)$/;
  const rewrite = (val: unknown): unknown => {
    if (typeof val == "string") {
      const im = instRe.exec(val);
      if (im) {
        const next = `${im[1].replace(/:ec2:[^:]+:[^:]+:instance\/$/, `:ec2:${target.region}:${target.account}:instance/`)}${target.machine}`;
        if (next != val) changed = true;
        return next;
      }
      const bm = bucketRe.exec(val);
      if (bm) {
        const next = `${bm[1]}${target.bucket}${bm[3]}`;
        if (next != val) changed = true;
        return next;
      }
      return val;
    }
    if (Array.isArray(val)) return val.map(rewrite);
    return val;
  };
  const nextStatements = policy.Statement.map((s) => (Object.hasOwn(s, "Resource") ? { ...s, Resource: rewrite(s.Resource) } : s));
  return { policy: { ...policy, Statement: nextStatements }, changed };
}

export interface SyncDeployerResult {
  present: boolean;
  codeUpdated: boolean;
  envUpdated: boolean;
  roleUpdated: boolean;
}

/**
 * Syncs an existing Terraform-provisioned `<stack>-deployer` Lambda with `entry`: uploads the current bundled deployer
 * code when its SHA-256 differs, updates `ERGA_MACHINE`/`ERGA_BUCKET`/`ERGA_STACK` env vars when outputs changed
 * (e.g. EC2 replacement), and updates the deployer IAM role's `ssm:SendCommand` EC2 instance ARN to match.
 */
export async function syncDeployer(
  entry: AwsEntry,
  log: (line: string) => void,
  aws: Aws = awsCli({ profile: entry.profile, region: entry.aws.region }),
  codeBytes?: Uint8Array
): Promise<SyncDeployerResult> {
  const name = deployerName(entry.aws.stack);
  const cur = await aws<{
    CodeSha256?: string;
    State?: string;
    LastUpdateStatus?: string;
    Role?: string;
    Environment?: { Variables?: Record<string, string> };
  }>("lambda", "get-function-configuration", "--function-name", name).catch((e: Error) => {
    if (/ResourceNotFound|Function not found/i.test(e.message)) return null;
    throw e;
  });
  if (!cur) return { present: false, codeUpdated: false, envUpdated: false, roleUpdated: false };

  let codeUpdated = false;
  let envUpdated = false;
  let roleUpdated = false;

  // 1. Upload current bundled deployer code when the Lambda holds the Terraform stub or an older bundle.
  const zipBytes = zipOne("index.js", codeBytes ?? (await deployerCode()));
  const wantSha = createHash("sha256").update(zipBytes).digest("base64");
  if (cur.CodeSha256 != wantSha || cur.State != "Active" || cur.LastUpdateStatus == "InProgress") {
    const tmp = mkdtempSync(join(tmpdir(), "erga-deployer-"));
    try {
      const zip = join(tmp, "deployer.zip");
      writeFileSync(zip, zipBytes);
      await aws("lambda", "wait", "function-active-v2", "--function-name", name);
      await aws("lambda", "update-function-code", "--function-name", name, "--zip-file", `fileb://${zip}`);
      await aws("lambda", "wait", "function-updated-v2", "--function-name", name);
      codeUpdated = true;
      log(`The deployer ${name}: uploaded current deployer code.`);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // 2. Reconcile ERGA_MACHINE / ERGA_BUCKET / ERGA_STACK environment variables on the Lambda.
  const prevEnv = cur.Environment?.Variables ?? {};
  const nextEnv = {
    ...prevEnv,
    ERGA_STACK: entry.aws.stack,
    ERGA_BUCKET: entry.aws.bucket,
    ERGA_MACHINE: entry.aws.machine,
  };
  if (
    prevEnv.ERGA_MACHINE != nextEnv.ERGA_MACHINE ||
    prevEnv.ERGA_BUCKET != nextEnv.ERGA_BUCKET ||
    prevEnv.ERGA_STACK != nextEnv.ERGA_STACK
  ) {
    await aws("lambda", "wait", "function-updated-v2", "--function-name", name);
    await aws("lambda", "update-function-configuration", "--function-name", name, "--environment", JSON.stringify({ Variables: nextEnv }));
    await aws("lambda", "wait", "function-updated-v2", "--function-name", name);
    envUpdated = true;
    log(`The deployer ${name}: updated ERGA_MACHINE to ${entry.aws.machine}.`);
  }

  // 3. Reconcile the IAM role's inline policy so ssm:SendCommand points at the current EC2 instance ARN.
  const roleName = cur.Role?.split("/").at(-1);
  if (roleName) {
    const rawPolicy = await aws<{ PolicyDocument: string | { Version?: string; Statement: Record<string, unknown>[] } }>(
      "iam",
      "get-role-policy",
      "--role-name",
      roleName,
      "--policy-name",
      DEPLOYER_POLICY_NAME
    ).catch((e: Error) => {
      if (/NoSuchEntity/i.test(e.message)) return null;
      throw e;
    });
    if (rawPolicy?.PolicyDocument) {
      const doc =
        typeof rawPolicy.PolicyDocument == "string"
          ? (JSON.parse(decodeURIComponent(rawPolicy.PolicyDocument)) as { Version?: string; Statement: Record<string, unknown>[] })
          : rawPolicy.PolicyDocument;
      const reconciled = reconcileDeployerPolicy(doc, {
        region: entry.aws.region,
        account: entry.aws.account,
        machine: entry.aws.machine,
        bucket: entry.aws.bucket,
      });
      if (reconciled.changed) {
        await aws(
          "iam",
          "put-role-policy",
          "--role-name",
          roleName,
          "--policy-name",
          DEPLOYER_POLICY_NAME,
          "--policy-document",
          JSON.stringify(reconciled.policy)
        );
        roleUpdated = true;
        log(`The deployer role ${roleName}: updated instance ARN to ${entry.aws.machine}.`);
      }
    }
  }

  if (!codeUpdated && !envUpdated && !roleUpdated) log(`The deployer ${name} is up to date.`);
  return { present: true, codeUpdated, envUpdated, roleUpdated };
}

/**
 * Sets auto-deploy mode on an AWS instance (written into `deploy_control` via SSM).
 */
export const setAuto = (entry: AwsEntry, chosen?: AutoMode): Promise<AutoMode> =>
  Effect.runPromise(setUpAuto(awsSql(awsCli({ profile: entry.profile, region: entry.aws.region }), entry.aws), chosen)).catch((e) => {
    throw new Error(
      `Auto-deploy is not set: ${e._tag == "NoTable" ? "the instance's database has no table for it yet (deploy the instance first)" : e.message}`
    );
  });

/** Whether the account has the instance's deployer Lambda with real code uploaded (not the placeholder stub). */
export async function hasDeployer(aws: Aws, stack: string): Promise<boolean> {
  const f = await aws<{ CodeSize: number }>("lambda", "get-function-configuration", "--function-name", deployerName(stack)).catch(
    (e: Error) => {
      if (/ResourceNotFound|Function not found/.test(e.message)) return null;
      throw e;
    }
  );
  return !!f && f.CodeSize > INLINE_MAX;
}
