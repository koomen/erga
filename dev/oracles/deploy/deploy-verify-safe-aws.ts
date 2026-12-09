// Oracles for deploy/verify/safe.ts (AWS guard) and deploy/verify/only-here.ts (WAFv2 WebACL & restrict):
//   1. `deploy.verify.safe-aws`: differential real-vs-toy law for awsStrangers (dedicated vs shared, 4-vs-5
//      truncation) and awsProblem (every allowed AWS CLI command/option, --flag=value opt() safety,
//      duplicate/equals --key-id, and multi-value --instance-ids).
//   2. `deploy.verify.only-here`: differential real-vs-toy law for onlyHereStack, full onlyHereTemplate
//      structure (IPv4/IPv6/dual-stack CloudFront WAFv2 WebACL), and restrict (WebACLId injection,
//      0-distribution guard, exact TEMPLATE_MAX vs TEMPLATE_MAX+1 boundary).
// Imported by dev/oracles/deploy/deploy-verify-safe.oracle.test.ts.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Arbitrary, Schema } from "effect";
import { TEMPLATE_MAX } from "../../../deploy/hosts/aws/template.ts";
import { onlyHereStack, onlyHereTemplate, restrict } from "../../../deploy/verify/only-here.ts";
import { type AwsScope, awsProblem, awsStrangers, type Held } from "../../../deploy/verify/safe.ts";
import { defineOracle, differs, type Observation, pass, violation } from "../index.ts";

const AWS_ACC = "123456789012";
const STACK = "erga-verify-5-aws-verify-shell-example";
const NAME_RE = /^erga-verify(-[a-z0-9-]+)?$/;
const toyOurs = (s: string) => NAME_RE.test(s);

const AWS_SCOPE: AwsScope = {
  profile: "verify",
  zones: ["Z1"],
  ids: [
    "i-0aaa",
    "i-0ccc",
    "arn:aws:cloudfront::123456789012:key-value-store/kvs-1",
    "key-1",
    "arn:aws:secretsmanager:us-east-1:123456789012:secret:gate-1",
  ],
};

// ============================================================================
// Law 2: deploy.verify.safe-aws
// ============================================================================

const AwsStrangersCaseSchema = Schema.Literals([
  "clean-dedicated",
  "account-null",
  "account-wrong",
  "stacks-null",
  "stacks-stranger-four",
  "stacks-stranger-five",
  "shared-ignores-stacks",
  "shared-wrong-account",
]);

const AwsCmdCaseSchema = Schema.Literals([
  "sts-ok",
  "configure-get-ok",
  "r53-list-ok",
  "cfn-list-ok",
  "cli-wrong-profile",
  "cli-eq-profile",
  "cli-dup-profile",
  "cli-endpoint-url",
  "cli-eq-region",
  "r53-get-ok-prefix",
  "r53-get-ok-bare",
  "r53-get-bad",
  "ec2-prefix-ok",
  "ec2-prefix-bad",
  "ec2-desc-ok",
  "ec2-desc-two-own-ok",
  "ec2-desc-bad",
  "ec2-desc-multi-prod-bypass",
  "ec2-desc-eq-bypass",
  "ssm-send-ok",
  "ssm-send-two-own-ok",
  "ssm-send-bad-doc",
  "ssm-send-bad-id",
  "ssm-send-multi-prod-bypass",
  "ssm-send-eq-bypass",
  "ssm-inv-ok",
  "ssm-inv-bad",
  "ssm-info-ok",
  "ssm-info-comma-bad",
  "ssm-put-ok-with-key",
  "ssm-put-ok-no-key",
  "ssm-put-bad-key",
  "ssm-put-dup-key-bypass",
  "ssm-put-eq-key-bypass",
  "ssm-put-bad-path",
  "ssm-get-live-ok",
  "ssm-get-bad-path",
  "ssm-del-gate-ok",
  "ssm-by-path-ok",
  "ssm-by-path-bad",
  "ssm-desc-ok",
  "ssm-desc-bad",
  "s3api-put-ok",
  "s3api-head-ok",
  "s3api-head-bad",
  "s3-rb-ok",
  "s3-rb-no-scheme",
  "s3-rb-bad-bucket",
  "cf-desc-ok",
  "cf-desc-bad",
  "cf-test-denied",
  "lambda-cfg-ok",
  "lambda-code-ok",
  "lambda-invoke-ok-outfile",
  "lambda-invoke-bad",
  "lambda-wait-active-ok",
  "lambda-wait-updated-ok",
  "lambda-wait-bad-kind",
  "lambda-list-denied",
  "sm-create-ok",
  "sm-create-bad-stack",
  "sm-create-bad-suffix",
  "sm-describe-ok",
  "sm-put-ok",
  "sm-restore-ok",
  "sm-delete-ok",
  "sm-delete-bad",
  "sm-get-ok",
  "sm-get-bad",
  "kms-desc-ok",
  "kms-desc-bad",
  "tags-ok",
  "tags-bad",
  "cfn-delete-ok",
  "cfn-delete-bad",
  "cfn-delete-dup-opt",
  "cfn-delete-eq-bypass",
  "unknown-iam",
]);

const AwsHistorySchema = Schema.Struct({
  strangers: Schema.Array(AwsStrangersCaseSchema).check(Schema.isMinLength(1), Schema.isMaxLength(8)),
  cmds: Schema.Array(AwsCmdCaseSchema).check(Schema.isMinLength(1), Schema.isMaxLength(12)),
});
type AwsHistory = typeof AwsHistorySchema.Type;

function buildAwsCmd(kind: (typeof AwsCmdCaseSchema)["Type"]): string[] {
  switch (kind) {
    case "sts-ok":
      return ["sts", "get-caller-identity", "--profile", "verify", "--region", "us-east-1", "--output", "json"];
    case "configure-get-ok":
      return ["configure", "get", "region", "--profile", "verify"];
    case "r53-list-ok":
      return ["route53", "list-hosted-zones"];
    case "cfn-list-ok":
      return ["cloudformation", "list-stacks"];
    case "cli-wrong-profile":
      return ["sts", "get-caller-identity", "--profile", "work"];
    case "cli-eq-profile":
      return ["sts", "get-caller-identity", "--profile=verify"];
    case "cli-dup-profile":
      return ["sts", "get-caller-identity", "--profile", "verify", "--profile", "work"];
    case "cli-endpoint-url":
      return ["sts", "get-caller-identity", "--endpoint-url", "https://example.com"];
    case "cli-eq-region":
      return ["sts", "get-caller-identity", "--region=us-east-1"];
    case "r53-get-ok-prefix":
      return ["route53", "get-hosted-zone", "--id", "/hostedzone/Z1"];
    case "r53-get-ok-bare":
      return ["route53", "get-hosted-zone", "--id", "Z1"];
    case "r53-get-bad":
      return ["route53", "get-hosted-zone", "--id", "Z2"];
    case "ec2-prefix-ok":
      return [
        "ec2",
        "describe-managed-prefix-lists",
        "--filters",
        "Name=prefix-list-name,Values=com.amazonaws.global.cloudfront.origin-facing",
      ];
    case "ec2-prefix-bad":
      return ["ec2", "describe-managed-prefix-lists", "--filters", "Name=prefix-list-name,Values=other"];
    case "ec2-desc-ok":
      return ["ec2", "describe-instances", "--instance-ids", "i-0aaa", "--region", "us-east-1"];
    case "ec2-desc-two-own-ok":
      return ["ec2", "describe-instances", "--instance-ids", "i-0aaa", "i-0ccc"];
    case "ec2-desc-bad":
      return ["ec2", "describe-instances", "--instance-ids", "i-0bbb"];
    case "ec2-desc-multi-prod-bypass":
      return ["ec2", "describe-instances", "--instance-ids", "i-0aaa", "i-prod"];
    case "ec2-desc-eq-bypass":
      return ["ec2", "describe-instances", "i-0aaa", "--instance-ids=i-prod"];
    case "ssm-send-ok":
      return ["ssm", "send-command", "--document-name", "AWS-RunShellScript", "--instance-ids", "i-0aaa", "--parameters", "{}"];
    case "ssm-send-two-own-ok":
      return ["ssm", "send-command", "--document-name", "AWS-RunShellScript", "--instance-ids", "i-0aaa", "i-0ccc", "--parameters", "{}"];
    case "ssm-send-bad-doc":
      return ["ssm", "send-command", "--document-name", "AWS-RunDocument", "--instance-ids", "i-0aaa"];
    case "ssm-send-bad-id":
      return ["ssm", "send-command", "--document-name", "AWS-RunShellScript", "--instance-ids", "i-0bbb"];
    case "ssm-send-multi-prod-bypass":
      return ["ssm", "send-command", "--document-name", "AWS-RunShellScript", "--instance-ids", "i-0aaa", "i-prod"];
    case "ssm-send-eq-bypass":
      return ["ssm", "send-command", "i-0aaa", "--document-name", "AWS-RunShellScript", "--instance-ids=i-prod"];
    case "ssm-inv-ok":
      return ["ssm", "get-command-invocation", "--command-id", "c1", "--instance-id", "i-0aaa"];
    case "ssm-inv-bad":
      return ["ssm", "get-command-invocation", "--command-id", "c1", "--instance-id", "i-0bbb"];
    case "ssm-info-ok":
      return ["ssm", "describe-instance-information", "--filters", "Key=InstanceIds,Values=i-0aaa"];
    case "ssm-info-comma-bad":
      return ["ssm", "describe-instance-information", "--filters", "Key=InstanceIds,Values=i-0aaa,i-0bbb"];
    case "ssm-put-ok-with-key":
      return ["ssm", "put-parameter", "--name", `/erga/${STACK}/S`, "--key-id", `alias/erga-${STACK}`, "--value", "x"];
    case "ssm-put-ok-no-key":
      return ["ssm", "put-parameter", "--name", `/erga-gate/${STACK}/S`, "--value", "x"];
    case "ssm-put-bad-key":
      return ["ssm", "put-parameter", "--name", `/erga/${STACK}/S`, "--key-id", "alias/erga-prod", "--value", "x"];
    case "ssm-put-dup-key-bypass":
      return ["ssm", "put-parameter", "--name", `/erga/${STACK}/S`, "--key-id", `alias/erga-${STACK}`, "--key-id", "alias/erga-prod"];
    case "ssm-put-eq-key-bypass":
      return ["ssm", "put-parameter", "--name", `/erga/${STACK}/S`, "--key-id=alias/erga-prod"];
    case "ssm-put-bad-path":
      return ["ssm", "put-parameter", "--name", "/erga/erga-prod/S", "--value", "x"];
    case "ssm-get-live-ok":
      return ["ssm", "get-parameter", "--name", `/erga-live/${STACK}`];
    case "ssm-get-bad-path":
      return ["ssm", "get-parameter", "--name", `/erga/${STACK}/a/b`];
    case "ssm-del-gate-ok":
      return ["ssm", "delete-parameter", "--name", `/erga-gate/${STACK}/k`];
    case "ssm-by-path-ok":
      return ["ssm", "get-parameters-by-path", "--path", `/erga/${STACK}/`];
    case "ssm-by-path-bad":
      return ["ssm", "get-parameters-by-path", "--path", "/erga/"];
    case "ssm-desc-ok":
      return ["ssm", "describe-parameters", "--parameter-filters", `Key=Name,Values=/erga/${STACK}/k`];
    case "ssm-desc-bad":
      return ["ssm", "describe-parameters", "--parameter-filters", "Key=Name,Values=/other/erga-verify-1/k"];
    case "s3api-put-ok":
      return ["s3api", "put-object", "--bucket", `${STACK}-b`, "--key", "k"];
    case "s3api-head-ok":
      return ["s3api", "head-object", "--bucket", `${STACK}-b`, "--key", "k"];
    case "s3api-head-bad":
      return ["s3api", "head-object", "--bucket", "erga-prod-b", "--key", "k"];
    case "s3-rb-ok":
      return ["s3", "rb", `s3://${STACK}-b`, "--force"];
    case "s3-rb-no-scheme":
      return ["s3", "rb", `${STACK}-b`];
    case "s3-rb-bad-bucket":
      return ["s3", "rb", "s3://erga-prod-b"];
    case "cf-desc-ok":
      return ["cloudfront", "describe-function", "--name", `${STACK}-edge`];
    case "cf-desc-bad":
      return ["cloudfront", "describe-function", "--name", "erga-prod-edge"];
    case "cf-test-denied":
      return ["cloudfront", "test-function", "--name", `${STACK}-edge`];
    case "lambda-cfg-ok":
      return ["lambda", "get-function-configuration", "--function-name", `${STACK}-deployer`];
    case "lambda-code-ok":
      return ["lambda", "update-function-code", "--function-name", `${STACK}-deployer`];
    case "lambda-invoke-ok-outfile":
      return ["lambda", "invoke", "--function-name", `${STACK}-deployer`, "/tmp/out.json"];
    case "lambda-invoke-bad":
      return ["lambda", "invoke", "--function-name", "erga-prod-deployer", "/tmp/out.json"];
    case "lambda-wait-active-ok":
      return ["lambda", "wait", "function-active-v2", "--function-name", `${STACK}-deployer`];
    case "lambda-wait-updated-ok":
      return ["lambda", "wait", "function-updated-v2", "--function-name", `${STACK}-deployer`];
    case "lambda-wait-bad-kind":
      return ["lambda", "wait", "function-exists", "--function-name", `${STACK}-deployer`];
    case "lambda-list-denied":
      return ["lambda", "list-functions"];
    case "sm-create-ok":
      return ["secretsmanager", "create-secret", "--name", `erga-gate/${STACK}/idp-secret`];
    case "sm-create-bad-stack":
      return ["secretsmanager", "create-secret", "--name", "erga-gate/erga-prod/idp-secret"];
    case "sm-create-bad-suffix":
      return ["secretsmanager", "create-secret", "--name", `erga-gate/${STACK}/other`];
    case "sm-describe-ok":
      return ["secretsmanager", "describe-secret", "--secret-id", `erga-gate/${STACK}/idp-secret`];
    case "sm-put-ok":
      return ["secretsmanager", "put-secret-value", "--secret-id", `erga-gate/${STACK}/idp-secret`];
    case "sm-restore-ok":
      return ["secretsmanager", "restore-secret", "--secret-id", `erga-gate/${STACK}/idp-secret`];
    case "sm-delete-ok":
      return ["secretsmanager", "delete-secret", "--secret-id", `erga-gate/${STACK}/idp-secret`];
    case "sm-delete-bad":
      return ["secretsmanager", "delete-secret", "--secret-id", "erga-gate/erga-prod/idp-secret"];
    case "sm-get-ok":
      return ["secretsmanager", "get-secret-value", "--secret-id", AWS_SCOPE.ids[4]!];
    case "sm-get-bad":
      return ["secretsmanager", "get-secret-value", "--secret-id", "arn:other"];
    case "kms-desc-ok":
      return ["kms", "describe-key", "--key-id", "key-1"];
    case "kms-desc-bad":
      return ["kms", "describe-key", "--key-id", "key-prod"];
    case "tags-ok":
      return ["resourcegroupstaggingapi", "get-resources", "--tag-filters", `Key=erga,Values=${STACK}`];
    case "tags-bad":
      return ["resourcegroupstaggingapi", "get-resources", "--tag-filters", "Key=erga,Values=erga-prod"];
    case "cfn-delete-ok":
      return ["cloudformation", "delete-stack", "--stack-name", STACK];
    case "cfn-delete-bad":
      return ["cloudformation", "delete-stack", "--stack-name", "erga-prod"];
    case "cfn-delete-dup-opt":
      return ["cloudformation", "delete-stack", "--stack-name", STACK, "--stack-name", "erga-prod"];
    case "cfn-delete-eq-bypass":
      return ["cloudformation", "delete-stack", STACK, "--stack-name=erga-prod"];
    case "unknown-iam":
      return ["iam", "list-roles"];
  }
}

const EXPECTED_AWS_ALLOW = new Set<(typeof AwsCmdCaseSchema)["Type"]>([
  "sts-ok",
  "configure-get-ok",
  "r53-list-ok",
  "cfn-list-ok",
  "r53-get-ok-prefix",
  "r53-get-ok-bare",
  "ec2-prefix-ok",
  "ec2-desc-ok",
  "ec2-desc-two-own-ok",
  "ssm-send-ok",
  "ssm-send-two-own-ok",
  "ssm-inv-ok",
  "ssm-info-ok",
  "ssm-put-ok-with-key",
  "ssm-put-ok-no-key",
  "ssm-get-live-ok",
  "ssm-del-gate-ok",
  "ssm-by-path-ok",
  "ssm-desc-ok",
  "s3api-put-ok",
  "s3api-head-ok",
  "s3-rb-ok",
  "cf-desc-ok",
  "lambda-cfg-ok",
  "lambda-code-ok",
  "lambda-invoke-ok-outfile",
  "lambda-wait-active-ok",
  "lambda-wait-updated-ok",
  "sm-create-ok",
  "sm-describe-ok",
  "sm-put-ok",
  "sm-restore-ok",
  "sm-delete-ok",
  "sm-get-ok",
  "kms-desc-ok",
  "tags-ok",
  "cfn-delete-ok",
]);

interface AwsTrace {
  readonly strangers: readonly [number, string][];
  readonly cmds: readonly boolean[];
}

function runToyAws(h: AwsHistory): AwsTrace {
  const strangers = h.strangers.map((k): [number, string] => {
    if (k == "clean-dedicated" || k == "shared-ignores-stacks") return [0, "ok"];
    if (k == "stacks-stranger-four") return [1, "exact4"];
    if (k == "stacks-stranger-five") return [1, "more"];
    return [1, "err"];
  });
  const cmds = h.cmds.map((k) => EXPECTED_AWS_ALLOW.has(k));
  return { strangers, cmds };
}

function runRealAws(h: AwsHistory): AwsTrace {
  const strangers = h.strangers.map((k): [number, string] => {
    const shared = k == "shared-ignores-stacks" || k == "shared-wrong-account";
    const held: Held["aws"] =
      k == "account-null"
        ? { account: null, stacks: [] }
        : k == "account-wrong" || k == "shared-wrong-account"
          ? { account: "999999999999", stacks: [] }
          : k == "stacks-null"
            ? { account: AWS_ACC, stacks: null }
            : k == "stacks-stranger-four"
              ? { account: AWS_ACC, stacks: [STACK, "p1", "p2", "p3", "p4"] }
              : k == "stacks-stranger-five"
                ? { account: AWS_ACC, stacks: [STACK, "p1", "p2", "p3", "p4", "p5"] }
                : k == "shared-ignores-stacks"
                  ? { account: AWS_ACC, stacks: ["erga-prod", "CDKToolkit"] }
                  : { account: AWS_ACC, stacks: [STACK] };
    const out = awsStrangers({ aws: { account: AWS_ACC, shared } }, held);
    if (!out.length) return [0, "ok"];
    const joined = out.join(" ");
    if (k == "stacks-stranger-four")
      return [out.length, joined.includes("p1, p2, p3, p4") && !joined.includes(", ...") && !joined.includes(STACK) ? "exact4" : "bad4"];
    if (k == "stacks-stranger-five")
      return [out.length, joined.includes("p1, p2, p3, p4, ...") && !joined.includes(STACK) ? "more" : "bad5"];
    return [out.length, "err"];
  });
  const cmds = h.cmds.map((k) => awsProblem(buildAwsCmd(k), AWS_SCOPE) == null);
  return { strangers, cmds };
}

defineOracle<AwsHistory, AwsHistory, AwsTrace>({
  id: "deploy.verify.safe-aws",
  owns: ["deploy/verify/safe.ts"],
  law: {
    id: "deploy.verify.safe-aws.law",
    statement:
      "The verify suite's AWS safety rules reject non-suite accounts/stacks (dedicated mode) and allow only whitelisted AWS CLI commands targeting erga-verify resources or stack IDs, refusing --flag=value smuggling, duplicate/malformed --key-id, and multi-value --instance-ids targeting foreign instances.",
    authority: "deploy/verify/safe.ts",
  },
  arbitrary: Arbitrary.schema(AwsHistorySchema),
  histories: {
    fixedSeeds: [621, 622],
    runs: 30,
    random: true,
    fixed: [
      {
        name: "aws-bypass-guards-eq-opt-dup-key-and-multi-instance",
        history: {
          strangers: [
            "clean-dedicated",
            "account-null",
            "account-wrong",
            "stacks-null",
            "stacks-stranger-four",
            "stacks-stranger-five",
            "shared-ignores-stacks",
            "shared-wrong-account",
          ],
          cmds: [
            "cfn-delete-eq-bypass",
            "ssm-send-eq-bypass",
            "ec2-desc-eq-bypass",
            "ssm-put-dup-key-bypass",
            "ssm-put-eq-key-bypass",
            "ssm-send-multi-prod-bypass",
            "ec2-desc-multi-prod-bypass",
            "ec2-desc-two-own-ok",
            "ssm-send-two-own-ok",
            "cfn-delete-ok",
            "ssm-put-ok-with-key",
            "lambda-invoke-ok-outfile",
          ],
        },
      },
      {
        name: "aws-cli-options-r53-ec2-ssm",
        history: {
          strangers: ["clean-dedicated"],
          cmds: [
            "sts-ok",
            "configure-get-ok",
            "r53-list-ok",
            "cfn-list-ok",
            "cli-wrong-profile",
            "cli-eq-profile",
            "cli-dup-profile",
            "cli-endpoint-url",
            "cli-eq-region",
            "r53-get-ok-prefix",
            "r53-get-ok-bare",
            "r53-get-bad",
          ],
        },
      },
      {
        name: "aws-ssm-parameters-and-instances",
        history: {
          strangers: ["clean-dedicated"],
          cmds: [
            "ec2-prefix-ok",
            "ec2-prefix-bad",
            "ec2-desc-ok",
            "ec2-desc-bad",
            "ssm-send-ok",
            "ssm-send-bad-doc",
            "ssm-send-bad-id",
            "ssm-inv-ok",
            "ssm-inv-bad",
            "ssm-info-ok",
            "ssm-info-comma-bad",
            "ssm-put-ok-no-key",
          ],
        },
      },
      {
        name: "aws-ssm-s3-cloudfront-lambda",
        history: {
          strangers: ["clean-dedicated"],
          cmds: [
            "ssm-put-bad-key",
            "ssm-put-bad-path",
            "ssm-get-live-ok",
            "ssm-get-bad-path",
            "ssm-del-gate-ok",
            "ssm-by-path-ok",
            "ssm-by-path-bad",
            "ssm-desc-ok",
            "ssm-desc-bad",
            "s3api-put-ok",
            "s3api-head-ok",
            "s3api-head-bad",
          ],
        },
      },
      {
        name: "aws-lambda-kvs-secrets-kms-tags-cfn",
        history: {
          strangers: ["clean-dedicated"],
          cmds: [
            "s3-rb-ok",
            "s3-rb-no-scheme",
            "s3-rb-bad-bucket",
            "cf-desc-ok",
            "cf-desc-bad",
            "cf-test-denied",
            "lambda-cfg-ok",
            "lambda-code-ok",
            "lambda-invoke-bad",
            "lambda-wait-active-ok",
            "lambda-wait-updated-ok",
            "lambda-wait-bad-kind",
          ],
        },
      },
      {
        name: "aws-tail-guards",
        history: {
          strangers: ["clean-dedicated"],
          cmds: [
            "lambda-list-denied",
            "sm-create-ok",
            "sm-create-bad-stack",
            "sm-create-bad-suffix",
            "sm-describe-ok",
            "sm-put-ok",
            "sm-restore-ok",
            "sm-delete-ok",
            "sm-delete-bad",
            "sm-get-ok",
            "sm-get-bad",
            "kms-desc-ok",
          ],
        },
      },
      {
        name: "aws-cfn-dup-and-unknown",
        history: {
          strangers: ["clean-dedicated"],
          cmds: ["kms-desc-bad", "tags-ok", "tags-bad", "cfn-delete-bad", "cfn-delete-dup-opt", "unknown-iam"],
        },
      },
    ],
  },
  model: runToyAws,
  targets: [
    { name: "real", kind: "real", drive: (h, obs) => obs("out", runRealAws(h)) },
    { name: "toy", kind: "toy", drive: (h, obs) => obs("out", runToyAws(h)) },
  ],
  differential: { against: ["real", "toy"], project: (t) => t.find((o) => o.checkpoint == "out")?.value },
  check: (_h, trace, expected) => {
    const actual = trace.find((o: Observation) => o.checkpoint == "out")?.value as AwsTrace | undefined;
    if (!actual) return violation("deploy.verify.safe-aws.law", "out", "missing out");
    return differs("deploy.verify.safe-aws.law", "out", actual, expected, "AWS verify guard diverged") ?? pass;
  },
  calibrations: [
    {
      name: "catches-cfn-eq-opt-bypass",
      law: "deploy.verify.safe-aws.law",
      difference: /diverged/,
      history: "aws-bypass-guards-eq-opt-dup-key-and-multi-instance",
      corrupt: (t) =>
        t.map((o) =>
          o.checkpoint == "out"
            ? { ...o, value: { ...(o.value as AwsTrace), cmds: (o.value as AwsTrace).cmds.map((v, i) => (i == 0 ? true : v)) } }
            : o
        ),
    },
  ],
  determinism: true,
});

// ============================================================================
// Law 3: deploy.verify.only-here
// ============================================================================

const OnlyHereHistorySchema = Schema.Struct({
  stack: Schema.Literals(["erga-verify-5-test", "erga-verify", "erga-prod", ""]),
  ipMode: Schema.Literals(["v4Only", "v6Only", "dual"]),
  restrictMode: Schema.Literals(["oneDist", "twoDistsAndOther", "zeroDists", "exactLimit", "overLimit"]),
});
type OnlyHereHistory = typeof OnlyHereHistorySchema.Type;

interface OnlyHereTrace {
  readonly stackOk: boolean;
  readonly stackName: string | null;
  readonly template: unknown;
  readonly restrictCount: number | null;
  readonly restrictWroteAll: boolean;
  readonly restrictUnchangedOnError: boolean;
}

function specOnlyHereTemplate(name: string, ipMode: "v4Only" | "v6Only" | "dual") {
  const tags = [{ Key: "erga", Value: name }];
  const sets =
    ipMode == "v4Only"
      ? [{ id: "Address4", version: "IPV4", cidr: "203.0.113.7/32" }]
      : ipMode == "v6Only"
        ? [{ id: "Address6", version: "IPV6", cidr: "2001:db8::7/128" }]
        : [
            { id: "Address4", version: "IPV4", cidr: "203.0.113.7/32" },
            { id: "Address6", version: "IPV6", cidr: "2001:db8::7/128" },
          ];
  const vis = (m: string) => ({ SampledRequestsEnabled: false, CloudWatchMetricsEnabled: false, MetricName: m });
  const refs = sets.map((s) => ({ IPSetReferenceStatement: { Arn: { "Fn::GetAtt": [s.id, "Arn"] } } }));
  return {
    AWSTemplateFormatVersion: "2010-09-09",
    Description: "Erga's verify suite: only the machine of the run reaches the run's CloudFront distributions.",
    Resources: {
      ...Object.fromEntries(
        sets.map((s) => [
          s.id,
          {
            Type: "AWS::WAFv2::IPSet",
            Properties: {
              Name: `${name}-${s.version.toLowerCase()}`,
              Scope: "CLOUDFRONT",
              IPAddressVersion: s.version,
              Addresses: [s.cidr],
              Tags: tags,
            },
          },
        ])
      ),
      Acl: {
        Type: "AWS::WAFv2::WebACL",
        Properties: {
          Name: name,
          Scope: "CLOUDFRONT",
          DefaultAction: { Block: {} },
          VisibilityConfig: vis("only-here"),
          Rules: [
            {
              Name: "this-machine",
              Priority: 0,
              Action: { Allow: {} },
              Statement: refs.length == 1 ? refs[0] : { OrStatement: { Statements: refs } },
              VisibilityConfig: vis("this-machine"),
            },
          ],
          Tags: tags,
        },
      },
    },
    Outputs: { Acl: { Value: { "Fn::GetAtt": ["Acl", "Arn"] } } },
  };
}

function runToyOnlyHere(h: OnlyHereHistory): OnlyHereTrace {
  const stackOk = toyOurs(`${h.stack}-only-here`);
  const restrictCount = h.restrictMode == "oneDist" || h.restrictMode == "exactLimit" ? 1 : h.restrictMode == "twoDistsAndOther" ? 2 : null;
  return {
    stackOk,
    stackName: stackOk ? `${h.stack}-only-here` : null,
    template: specOnlyHereTemplate("erga-verify-5-only-here", h.ipMode),
    restrictCount,
    restrictWroteAll: restrictCount != null,
    restrictUnchangedOnError: restrictCount == null,
  };
}

function runRealOnlyHere(h: OnlyHereHistory): OnlyHereTrace {
  let stackOk = false;
  let stackName: string | null = null;
  try {
    stackName = onlyHereStack(h.stack);
    stackOk = true;
  } catch {
    stackOk = false;
  }
  const addrs =
    h.ipMode == "v4Only"
      ? { v4: "203.0.113.7", v6: null }
      : h.ipMode == "v6Only"
        ? { v4: null, v6: "2001:db8::7" }
        : { v4: "203.0.113.7", v6: "2001:db8::7" };
  const template = onlyHereTemplate("erga-verify-5-only-here", addrs);

  const dir = mkdtempSync(join(tmpdir(), "erga-only-here-oracle-"));
  let restrictCount: number | null = null;
  let restrictWroteAll = false;
  let restrictUnchangedOnError = false;
  try {
    const file = join(dir, "tpl.json");
    const aclArn = "arn:aws:wafv2:us-east-1:123456789012:global/webacl/erga-verify-5-only-here/abc";
    const sizedDoc = (targetBytes: number) => {
      const probe = {
        Resources: {
          D1: { Type: "AWS::CloudFront::Distribution", Properties: { DistributionConfig: { Comment: "", WebACLId: aclArn } } },
        },
      };
      const overhead = Buffer.byteLength(`${JSON.stringify(probe, null, 2)}\n`);
      return {
        Resources: {
          D1: {
            Type: "AWS::CloudFront::Distribution",
            Properties: { DistributionConfig: { Comment: "x".repeat(targetBytes - overhead) } },
          },
        },
      };
    };
    const doc =
      h.restrictMode == "oneDist"
        ? { Resources: { D1: { Type: "AWS::CloudFront::Distribution", Properties: { DistributionConfig: { Enabled: true } } } } }
        : h.restrictMode == "twoDistsAndOther"
          ? {
              Resources: {
                D1: { Type: "AWS::CloudFront::Distribution", Properties: { DistributionConfig: { Enabled: true } } },
                D2: { Type: "AWS::CloudFront::Distribution", Properties: { DistributionConfig: { Enabled: true } } },
                Bucket: { Type: "AWS::S3::Bucket", Properties: {} },
              },
            }
          : h.restrictMode == "zeroDists"
            ? { Resources: { Bucket: { Type: "AWS::S3::Bucket", Properties: {} } } }
            : h.restrictMode == "exactLimit"
              ? sizedDoc(TEMPLATE_MAX)
              : sizedDoc(TEMPLATE_MAX + 1);
    const before = JSON.stringify(doc);
    writeFileSync(file, before);
    try {
      restrictCount = restrict(file, aclArn);
      const after = JSON.parse(readFileSync(file, "utf8")) as {
        Resources: Record<string, { Type: string; Properties: { DistributionConfig?: { WebACLId?: string } } }>;
      };
      const dists = Object.values(after.Resources).filter((r) => r.Type == "AWS::CloudFront::Distribution");
      const others = Object.values(after.Resources).filter((r) => r.Type != "AWS::CloudFront::Distribution");
      restrictWroteAll =
        dists.every((d) => d.Properties.DistributionConfig?.WebACLId == aclArn) &&
        others.every((o) => o.Properties.DistributionConfig == null);
    } catch {
      restrictCount = null;
      restrictUnchangedOnError = readFileSync(file, "utf8") == before;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  return { stackOk, stackName, template, restrictCount, restrictWroteAll, restrictUnchangedOnError };
}

defineOracle<OnlyHereHistory, OnlyHereHistory, OnlyHereTrace>({
  id: "deploy.verify.only-here",
  owns: ["deploy/verify/only-here.ts"],
  law: {
    id: "deploy.verify.only-here.law",
    statement:
      "onlyHereStack enforces suite naming; onlyHereTemplate emits a default-Block CLOUDFRONT WAFv2 WebACL allowing only the run's IPv4/IPv6 /32-/128 addresses; and restrict attaches WebACLId to every CloudFront distribution up to exactly TEMPLATE_MAX bytes while refusing 0-distribution or >TEMPLATE_MAX templates without modifying the file.",
    authority: "deploy/verify/only-here.ts",
  },
  arbitrary: Arbitrary.schema(OnlyHereHistorySchema),
  histories: {
    fixedSeeds: [631],
    runs: 20,
    random: true,
    fixed: [
      { name: "v4-only-one-dist", history: { stack: "erga-verify-5-test", ipMode: "v4Only", restrictMode: "oneDist" } },
      { name: "v6-only-two-dists", history: { stack: "erga-verify", ipMode: "v6Only", restrictMode: "twoDistsAndOther" } },
      { name: "dual-exact-limit-allowed", history: { stack: "erga-verify", ipMode: "dual", restrictMode: "exactLimit" } },
      { name: "dual-zero-dists-refused", history: { stack: "erga-prod", ipMode: "dual", restrictMode: "zeroDists" } },
      { name: "dual-over-limit-refused", history: { stack: "", ipMode: "dual", restrictMode: "overLimit" } },
    ],
  },
  model: runToyOnlyHere,
  targets: [
    { name: "real", kind: "real", drive: (h, obs) => obs("out", runRealOnlyHere(h)) },
    { name: "toy", kind: "toy", drive: (h, obs) => obs("out", runToyOnlyHere(h)) },
  ],
  differential: { against: ["real", "toy"], project: (t) => t.find((o) => o.checkpoint == "out")?.value },
  check: (_h, trace, expected) => {
    const actual = trace.find((o: Observation) => o.checkpoint == "out")?.value as OnlyHereTrace | undefined;
    if (!actual) return violation("deploy.verify.only-here.law", "out", "missing out");
    return differs("deploy.verify.only-here.law", "out", actual, expected, "only-here WAF template/restrict diverged") ?? pass;
  },
  calibrations: [
    {
      name: "catches-default-allow-webacl",
      law: "deploy.verify.only-here.law",
      difference: /diverged/,
      history: "v4-only-one-dist",
      corrupt: (t) => t.map((o) => (o.checkpoint == "out" ? { ...o, value: { ...(o.value as OnlyHereTrace), restrictCount: 0 } } : o)),
    },
  ],
  determinism: true,
});
