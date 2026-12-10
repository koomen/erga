// `bun erga setup` on AWS for a test (tests/unit/deploy/own.test.ts), with a pretend AWS in place of the AWS CLI: one process runs
// the command several times, one run after the other, and starts no other process for AWS. The pretend AWS answers
// at once, and no wait of the command takes time (deploy/hosts/aws/cli.ts, pretendAws).
//
//   bun tests/helpers/aws-setup.ts '<JSON: each run's arguments>'
//
// The command's .erga folder is beside the clone that GIT_DIR names (deploy/cli/config.ts, ergaDir). After each run's
// lines comes one line, MARK and JSON: the AWS calls of the run (each call's first line), and the templates in
// .erga/aws after it.
//
// The account has one instance that runs, with an admin. Its deployer is not installed at the start, and its database
// has no auto-deploy mode. A run that ends with `set-auto <mode>` is no run of the command: it sets that mode, as a
// person or a machine's auto-deploy does.

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { type Ended, pretendAws } from "../../deploy/hosts/aws/cli";
import { AL2023_ARM64_PARAM } from "../../deploy/hosts/aws/template";
import { setupMain } from "../../deploy/own/cli";
import { DIR } from "../../deploy/own/store";

export const MARK = "AWS-SETUP-RAN ";

const DEPLOYER = "erga-example-com-deployer";
const stackOutputs = (o: Record<string, string>) => ({
  StackStatus: "UPDATE_COMPLETE",
  Outputs: Object.entries(o).map(([OutputKey, OutputValue]) => ({ OutputKey, OutputValue })),
});
const certsStack = stackOutputs({
  AppCertificate: "arn:app",
  PagesCertificate: "arn:pages",
});
const mainStack = {
  ...stackOutputs({
    Machine: "i-0abc",
    Bucket: "erga-bucket",
    Key: "arn:aws:kms:us-west-2:444455556666:key/1",
  }),
  Parameters: [{ ParameterKey: "MachineImage", ParameterValue: "ami-0123456789abcdef0" }],
};
const zone = (Id: string, Name: string) => ({ Id: `/hostedzone/${Id}`, Name, Config: { PrivateZone: false } });
const ran = (out: string) => ({ Status: "Success", StandardOutputContent: out, StandardErrorContent: "" });
const change = (Action: string, LogicalResourceId: string, ResourceType: string) => ({
  ResourceChange: { Action, LogicalResourceId, ResourceType },
});
/** The CLI's failure, in its words. */
class Refused {
  constructor(readonly words: string) {}
}

/** The deployer's stack (its status; null: none) and whether its function has its code. */
const deployer = { stack: null as string | null, code: false };
/** The calls of the run: each one's first line. */
let calls: string[] = [];
/** The instance's auto-deploy mode; null: its database has no row for it. */
let auto: string | null = null;

/**
 * The answers: a call gets the first one whose pattern its arguments match ("*" is any text). An answer is the CLI's
 * output: JSON, or a text as it is.
 */
const answers: [string, unknown | ((call: string) => unknown)][] = [
  [
    "lambda get-function-configuration*",
    () => (deployer.code ? { CodeSize: 400000 } : new Refused("An error occurred (ResourceNotFoundException): Function not found")),
  ],
  [
    `cloudformation describe-stacks --stack-name ${DEPLOYER} *`,
    () =>
      deployer.stack
        ? { Stacks: [{ StackStatus: deployer.stack, Tags: [{ Key: "erga", Value: DEPLOYER }] }] }
        : new Refused(`An error occurred (ValidationError): Stack with id ${DEPLOYER} does not exist`),
  ],
  // A change set for a new stack leaves the stack in review until it runs.
  [`cloudformation create-change-set --stack-name ${DEPLOYER} *`, () => ((deployer.stack ??= "REVIEW_IN_PROGRESS"), {})],
  [
    `cloudformation describe-change-set --stack-name ${DEPLOYER} *`,
    { Status: "CREATE_COMPLETE", Changes: [change("Add", "Role", "AWS::IAM::Role"), change("Add", "Deployer", "AWS::Lambda::Function")] },
  ],
  [`cloudformation execute-change-set --stack-name ${DEPLOYER} *`, () => ((deployer.stack = "CREATE_COMPLETE"), {})],
  [`cloudformation delete-stack --stack-name ${DEPLOYER} *`, () => ((deployer.stack = null), (deployer.code = false), {})],
  ["cloudformation wait*", {}],
  ["lambda update-function-code*", () => ((deployer.code = true), {})],
  ["lambda wait*", {}],
  // Auto-deploy: one statement on the machine. (The statement is not in the call's first line: it gets a line of its own.)
  [
    "ssm send-command*INSERT INTO deploy_control*",
    (call: string) => {
      // (A value goes into the statement as hex: deploy/hosts/aws/deployer/aws-cloud.ts, statementOf.)
      auto = ["releases", "commits"].find((m) => call.toLowerCase().includes(Buffer.from(m).toString("hex"))) ?? "off";
      calls.push(`auto-deploy ${auto}`);
      return { Command: { CommandId: "auto" } };
    },
  ],
  ["ssm get-command-invocation --command-id auto*", ran("")],
  // The instance's row of it, as the database gives a row (deploy/deployer/instance.ts, row): none, until a mode is set.
  ["ssm send-command*FROM deploy_control*", { Command: { CommandId: "control" } }],
  [
    "ssm get-command-invocation --command-id control*",
    () =>
      ran(
        auto
          ? `erga:${Buffer.from(
              JSON.stringify({
                auto: auto == "off" ? 0 : 1,
                auto_mode: auto == "off" ? "commits" : auto,
                ask: null,
                by: null,
                at: null,
                looked: null,
                head: null,
                commits: [],
                latest_release: null,
              })
            )
              .toString("hex")
              .toUpperCase()}`
          : ""
      ),
  ],
  ["configure list-profiles*", "default"],
  ["configure get region*", "us-west-2"],
  ["sts get-caller-identity*", { Account: "444455556666", Arn: "arn:aws:iam::444455556666:user/ada" }],
  ["route53 list-hosted-zones*", { HostedZones: [zone("Z1", "example.com."), zone("Z2", "example-pages.com.")] }],
  ["ec2 describe-managed-prefix-lists*", { PrefixLists: [{ PrefixListId: "pl-1" }] }],
  ["cloudformation describe-stacks --stack-name erga-example-com-certs *", { Stacks: [certsStack] }],
  ["cloudformation describe-stacks*", { Stacks: [mainStack] }],
  ["ssm get-parameters-by-path*", { Parameters: [] }],
  [`ssm get-parameter --name ${AL2023_ARM64_PARAM}*`, { Parameter: { Value: "ami-0123456789abcdef0" } }],
  ["ssm get-parameter *", { Parameter: { Value: "abc123" } }],
  ["ssm put-parameter*", {}],
  // What the machine runs: the admin's row, the server's health, the release's settings.
  ["ssm send-command*'admin:'*", { Command: { CommandId: "admin" } }],
  ["ssm send-command*/api/health*", { Command: { CommandId: "health" } }],
  ["ssm send-command*", { Command: { CommandId: "facts" } }],
  ["ssm get-command-invocation --command-id admin*", ran("admin:ada")],
  ["ssm get-command-invocation --command-id health*", ran(JSON.stringify({ ok: true, version: "abc123" }))],
  ["ssm get-command-invocation*", ran("null")],
  // The template differs from the main stack in one resource, and from the certificates' stack in none.
  [
    "cloudformation describe-change-set --stack-name erga-example-com-certs *",
    { Status: "FAILED", StatusReason: "No updates", Changes: [] },
  ],
  ["cloudformation describe-change-set*", { Status: "CREATE_COMPLETE", Changes: [change("Modify", "Nat", "AWS::EC2::Instance")] }],
  ["cloudformation *-change-set*", {}],
];
const matchers = answers.map(([pattern, answer]) => {
  const parts = pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"));
  return { is: new RegExp(`^${parts.join("[\\s\\S]*")}$`), answer };
});

function answer(args: string[]): Ended {
  const call = args.join(" ");
  calls.push(call.split("\n")[0]);
  const found = matchers.find((m) => m.is.test(call));
  if (!found) return { exitCode: 1, stdout: "", stderr: `no answer for: ${call}` };
  const said = typeof found.answer == "function" ? found.answer(call) : found.answer;
  if (said instanceof Refused) return { exitCode: 254, stdout: "", stderr: said.words };
  return { exitCode: 0, stdout: typeof said == "string" ? said : JSON.stringify(said), stderr: "" };
}

if (import.meta.main) {
  pretendAws(answer);
  for (const run of JSON.parse(process.argv[2]) as string[][]) {
    // No run of the command: a person, or a machine's auto-deploy, set the instance's mode (bun erga track).
    if (run.at(-2) == "set-auto") {
      auto = run.at(-1)!;
      continue;
    }
    calls = [];
    await setupMain(run);
    const plans = join(DIR, "aws");
    console.log(`${MARK}${JSON.stringify({ calls, files: existsSync(plans) ? readdirSync(plans).sort() : [] })}`);
  }
}
