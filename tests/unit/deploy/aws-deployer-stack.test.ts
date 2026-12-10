// The deployer in the cloud on AWS (`deploy/hosts/aws/deployer.ts`): zip packaging, the bundled Lambda running under
// Node, `hasDeployer`, and `syncDeployer` / `reconcileDeployerPolicy` syncing code, `ERGA_MACHINE`, and the IAM role's
// EC2 instance ARN when Terraform provisions or replaces the machine.

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AwsEntry } from "../../../deploy/cli/config";
import type { Aws } from "../../../deploy/hosts/aws/cli";
import {
  DEPLOYER_POLICY_NAME,
  deployerCode,
  hasDeployer,
  reconcileDeployerPolicy,
  roleStatements,
  syncDeployer,
  zipOne,
} from "../../../deploy/hosts/aws/deployer";

const ACCOUNT = "123456789012";
const REGION = "us-west-2";
const STACK = "erga-example";
const BUCKET = "erga-example-bucket-1abc";
const MACHINE_OLD = "i-0123456789abcdef0";
const MACHINE_NEW = "i-0fedcba9876543210";
const KEY = `arn:aws:kms:${REGION}:${ACCOUNT}:key/1111-2222`;
const DOCUMENT = "erga-example-deployer-1abcdef0";

const entry = (machine = MACHINE_OLD, bucket = BUCKET): AwsEntry => ({
  host: "erga.example.com",
  repo: "github.com/example/erga",
  branch: "main",
  profile: "work",
  aws: {
    account: ACCOUNT,
    region: REGION,
    stack: STACK,
    bucket,
    machine,
    app: "erga.example.com",
    pages: { kind: "domain", domain: "pages.example.com" },
  },
  vars: {},
});

/** For a test that starts a program: a slow machine (GitHub's) needs more than the 5 seconds a test has. */
const SLOW = 30_000;

/** A fake AWS CLI: each call, and its answer (an Error is the CLI's failure). */
const cli = (answer: (call: string, args: string[]) => unknown) => {
  const calls: string[] = [];
  const aws = (async (...args: string[]) => {
    calls.push(args.join(" "));
    const r = answer(args.join(" "), args);
    if (r instanceof Error) throw r;
    return r;
  }) as Aws;
  return { aws, calls };
};

describe("deployer zip and Node runtime", () => {
  test("the function's code is one zip that unzip reads", () => {
    const code = new TextEncoder().encode('exports.handler = async () => "é";\n'.repeat(200));
    const dir = mkdtempSync(join(tmpdir(), "erga-zip-"));
    try {
      writeFileSync(join(dir, "code.zip"), zipOne("index.js", code));
      const listed = Bun.spawnSync(["unzip", "-Z1", join(dir, "code.zip")]);
      expect([listed.exitCode, listed.stdout.toString()]).toEqual([0, "index.js\n"]);
      expect(Bun.spawnSync(["unzip", "-tq", join(dir, "code.zip")]).exitCode).toBe(0);
      expect(new Uint8Array(Bun.spawnSync(["unzip", "-p", join(dir, "code.zip"), "index.js"]).stdout)).toEqual(code);
      // Every user may read the file: Lambda's own user is not the one who made it.
      expect(Bun.spawnSync(["unzip", "-Z", join(dir, "code.zip"), "index.js"]).stdout.toString()).toContain("-rw-r--r--");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test(
    "the code is one file that Node runs: one look, whose line says what AWS refused",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "erga-lambda-"));
      try {
        const code = await deployerCode();
        writeFileSync(join(dir, "index.js"), code);
        writeFileSync(
          join(dir, "run.js"),
          `globalThis.fetch = async (url) => (console.error(String(url)), new Response(JSON.stringify({ __type: "AccessDeniedException", message: "no" }), { status: 400 }));
require("./index.js").handler().then((line) => console.log("line: " + line), (e) => console.log("threw: " + e.message));`
        );
        const env = {
          PATH: process.env.PATH,
          AWS_ACCESS_KEY_ID: "AKIDEXAMPLE",
          AWS_SECRET_ACCESS_KEY: "a-secret-key",
          AWS_SESSION_TOKEN: "session-token",
          AWS_REGION: REGION,
          ERGA_STACK: STACK,
          ERGA_BUCKET: BUCKET,
          ERGA_MACHINE: MACHINE_OLD,
          ERGA_DOCUMENT: DOCUMENT,
        };
        const node = (vars: Record<string, string | undefined>) => {
          const r = Bun.spawnSync(["node", join(dir, "run.js")], { env: vars, cwd: dir });
          return { out: r.stdout.toString().trim().split("\n"), asked: r.stderr.toString().trim().split("\n").filter(Boolean) };
        };
        const ran = node(env);
        expect(ran.asked).toEqual([`https://ssm.${REGION}.amazonaws.com/`, `https://ssm.${REGION}.amazonaws.com/`]);
        expect(ran.out.length).toBe(2);
        expect(ran.out[1]).toContain(`AWS refused to run "sql" on the machine ${MACHINE_OLD} (400: AccessDeniedException: no).`);
        expect(ran.out.join("\n")).not.toContain("a-secret-key");
        expect(node({ ...env, ERGA_MACHINE: undefined })).toEqual({
          out: ["threw: The deployer has no ERGA_MACHINE: apply Terraform and run bun erga register --terraform --bootstrap."],
          asked: [],
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    SLOW
  );
});

describe("hasDeployer and syncDeployer", () => {
  test("hasDeployer is true only when the function has the real bundled code, not the Terraform stub", async () => {
    const code = (CodeSize: number) => cli(() => ({ FunctionName: "erga-example-deployer", CodeSize })).aws;
    expect(await hasDeployer(code(412_000), STACK)).toBe(true);
    expect(await hasDeployer(code(240), STACK)).toBe(false);
    const none = cli(
      () => new Error("aws lambda get-function-configuration failed: An error occurred (ResourceNotFoundException): Function not found")
    );
    expect(await hasDeployer(none.aws, STACK)).toBe(false);
    expect(none.calls).toEqual(["lambda get-function-configuration --function-name erga-example-deployer"]);
    await expect(hasDeployer(cli(() => new Error("aws lambda failed: ExpiredToken")).aws, STACK)).rejects.toThrow("ExpiredToken");
  });

  test("reconcileDeployerPolicy updates EC2 instance ARN and bucket ARN in place without widening any statement", () => {
    const policy = {
      Version: "2012-10-17",
      Statement: roleStatements({
        stack: STACK,
        region: REGION,
        account: ACCOUNT,
        bucket: BUCKET,
        machine: MACHINE_OLD,
        key: KEY,
        document: DOCUMENT,
      }),
    };
    const same = reconcileDeployerPolicy(policy, { account: ACCOUNT, region: REGION, bucket: BUCKET, machine: MACHINE_OLD });
    expect(same.changed).toBe(false);

    const moved = reconcileDeployerPolicy(policy, {
      account: ACCOUNT,
      region: REGION,
      bucket: "erga-example-bucket-2def",
      machine: MACHINE_NEW,
    });
    expect(moved.changed).toBe(true);
    const sendCmd = moved.policy.Statement.find((s) => s.Action == "ssm:SendCommand")!;
    expect(sendCmd.Resource).toEqual([
      `arn:aws:ssm:${REGION}:${ACCOUNT}:document/${DOCUMENT}`,
      `arn:aws:ec2:${REGION}:${ACCOUNT}:instance/${MACHINE_NEW}`,
    ]);
    const putObj = moved.policy.Statement.find((s) => s.Action == "s3:PutObject")!;
    expect(putObj.Resource).toBe("arn:aws:s3:::erga-example-bucket-2def/releases/*.tgz");
  });

  test("syncDeployer skips cleanly when no deployer Lambda exists", async () => {
    const none = cli(
      () => new Error("aws lambda get-function-configuration failed: An error occurred (ResourceNotFoundException): Function not found")
    );
    const log: string[] = [];
    const res = await syncDeployer(entry(), (l) => log.push(l), none.aws, new TextEncoder().encode("code"));
    expect(res).toEqual({ present: false, codeUpdated: false, envUpdated: false, roleUpdated: false });
    expect(none.calls).toEqual(["lambda get-function-configuration --function-name erga-example-deployer"]);
  });

  test("syncDeployer uploads code, updates ERGA_MACHINE env, and updates the IAM role policy EC2 instance ARN on replacement", async () => {
    const code = new TextEncoder().encode("exports.handler = async () => 'ok';");
    const wantSha = createHash("sha256").update(zipOne("index.js", code)).digest("base64");
    const oldPolicy = {
      Version: "2012-10-17",
      Statement: roleStatements({
        stack: STACK,
        region: REGION,
        account: ACCOUNT,
        bucket: BUCKET,
        machine: MACHINE_OLD,
        key: KEY,
        document: DOCUMENT,
      }),
    };
    let uploadedZip = false;
    let updatedEnv: Record<string, string> | undefined;
    let updatedPolicy: any = null;
    const fake = cli((call, args) => {
      if (call.startsWith("lambda get-function-configuration"))
        return {
          FunctionName: "erga-example-deployer",
          CodeSha256: "stale-sha",
          Role: `arn:aws:iam::${ACCOUNT}:role/erga-example-deployer`,
          Environment: {
            Variables: {
              ERGA_STACK: STACK,
              ERGA_BUCKET: BUCKET,
              ERGA_MACHINE: MACHINE_OLD,
              ERGA_DOCUMENT: DOCUMENT,
            },
          },
        };
      if (call.startsWith("lambda update-function-code")) {
        uploadedZip = true;
        return {};
      }
      if (call.startsWith("lambda update-function-configuration")) {
        const raw = args[args.indexOf("--environment") + 1];
        updatedEnv = JSON.parse(raw).Variables;
        return {};
      }
      if (call.startsWith("iam get-role-policy")) {
        expect(args).toContain(DEPLOYER_POLICY_NAME);
        return { PolicyDocument: oldPolicy };
      }
      if (call.startsWith("iam put-role-policy")) {
        updatedPolicy = JSON.parse(args[args.indexOf("--policy-document") + 1]);
        return {};
      }
      if (call.startsWith("lambda wait")) return {};
      throw new Error(`unexpected call: ${call}`);
    });
    const log: string[] = [];
    const res = await syncDeployer(entry(MACHINE_NEW), (l) => log.push(l), fake.aws, code);
    expect(res).toEqual({ present: true, codeUpdated: true, envUpdated: true, roleUpdated: true });
    expect(uploadedZip).toBe(true);
    expect(updatedEnv).toEqual({
      ERGA_STACK: STACK,
      ERGA_BUCKET: BUCKET,
      ERGA_MACHINE: MACHINE_NEW,
      ERGA_DOCUMENT: DOCUMENT,
    });
    const sendCmd = updatedPolicy.Statement.find((s: any) => s.Action == "ssm:SendCommand");
    expect(sendCmd.Resource).toContain(`arn:aws:ec2:${REGION}:${ACCOUNT}:instance/${MACHINE_NEW}`);
    expect(sendCmd.Resource).not.toContain(MACHINE_OLD);

    // Second run with matching SHA, env, and policy performs zero writes.
    const noop = cli((call) => {
      if (call.startsWith("lambda get-function-configuration"))
        return {
          FunctionName: "erga-example-deployer",
          CodeSha256: wantSha,
          State: "Active",
          LastUpdateStatus: "Successful",
          Role: `arn:aws:iam::${ACCOUNT}:role/erga-example-deployer`,
          Environment: { Variables: updatedEnv },
        };
      if (call.startsWith("iam get-role-policy")) return { PolicyDocument: updatedPolicy };
      throw new Error(`unexpected write call: ${call}`);
    });
    const noopLogs: string[] = [];
    expect(await syncDeployer(entry(MACHINE_NEW), (l) => noopLogs.push(l), noop.aws, code)).toEqual({
      present: true,
      codeUpdated: false,
      envUpdated: false,
      roleUpdated: false,
    });
    expect(noopLogs.at(-1)).toContain("is up to date");
  });
});
