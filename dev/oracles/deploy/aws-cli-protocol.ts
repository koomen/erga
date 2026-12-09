// Oracle for deploy/hosts/aws/cli.ts (pretendAws, pause, awsNow, awsCli, whoAmI).
// Imported by dev/oracles/deploy/deploy-aws-cli.oracle.test.ts.

import { Arbitrary, Schema } from "effect";
import { awsCli, awsNow, type Ended, pause, pretendAws, whoAmI } from "../../../deploy/hosts/aws/cli.ts";
import { defineOracle, differs, pass } from "../index.ts";

const CliHistorySchema = Schema.Struct({
  profile: Schema.Literals(["", "erga-prod"]),
  region: Schema.Literals(["us-east-1", "eu-west-1"]),
  outcome: Schema.Literals(["json", "empty", "plain", "fail-multiline", "fail-enoent", "fail-not-found"]),
});
type CliHistory = typeof CliHistorySchema.Type;

defineOracle({
  id: "deploy.aws.cli-wrapper",
  owns: ["deploy/hosts/aws/cli.ts"],
  law: {
    id: "aws-cli-wrapper-contract",
    statement:
      "awsCli appends optional --profile plus --region/--output json, decodes JSON/empty/plain stdout, surfaces the last stderr line on non-zero exit; awsNow forwards raw args; pause resolves immediately under pretendAws; whoAmI classifies missing CLI vs login error.",
    authority: "deploy/hosts/aws/cli.ts",
  },
  arbitrary: Arbitrary.schema(CliHistorySchema),
  histories: {
    fixedSeeds: [3205, 3206],
    runs: 20,
    fixed: [
      {
        name: "cli-json-with-profile",
        enters: ["cli:json", "whoami:ok"],
        history: { profile: "erga-prod", region: "us-east-1", outcome: "json" },
      },
      {
        name: "cli-empty-no-profile",
        enters: ["cli:empty", "whoami:ok"],
        history: { profile: "", region: "eu-west-1", outcome: "empty" },
      },
      {
        name: "cli-plain-text",
        enters: ["cli:plain", "whoami:ok"],
        history: { profile: "", region: "us-east-1", outcome: "plain" },
      },
      {
        name: "cli-multiline-stderr-with-profile",
        enters: ["cli:fail", "whoami:not-logged-in"],
        history: { profile: "erga-prod", region: "us-east-1", outcome: "fail-multiline" },
      },
      {
        name: "cli-enoent-no-profile",
        enters: ["cli:fail", "whoami:not-installed"],
        history: { profile: "", region: "us-east-1", outcome: "fail-enoent" },
      },
      {
        name: "cli-command-not-found",
        enters: ["cli:fail", "whoami:not-installed"],
        history: { profile: "erga-prod", region: "eu-west-1", outcome: "fail-not-found" },
      },
    ],
  },
  states: ["cli:json", "cli:empty", "cli:plain", "cli:fail", "whoami:ok", "whoami:not-installed", "whoami:not-logged-in"],
  model: (h: CliHistory) => {
    const scope = [...(h.profile ? ["--profile", h.profile] : []), "--region", h.region, "--output", "json"];
    const cliResult =
      h.outcome == "json"
        ? { ok: true, value: { Buckets: ["a"] } }
        : h.outcome == "empty"
          ? { ok: true, value: null }
          : h.outcome == "plain"
            ? { ok: true, value: "raw-token" }
            : h.outcome == "fail-multiline"
              ? { ok: false, error: "aws s3api list-buckets failed: ExpiredToken" }
              : h.outcome == "fail-enoent"
                ? { ok: false, error: "aws s3api list-buckets failed: ENOENT" }
                : { ok: false, error: "aws s3api list-buckets failed: aws: command not found" };
    const who =
      h.outcome == "json" || h.outcome == "empty" || h.outcome == "plain"
        ? { account: "123456789012", arn: "arn:aws:iam::123456789012:user/ada" }
        : h.outcome == "fail-enoent" || h.outcome == "fail-not-found"
          ? { why: "The AWS CLI isn't installed: https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html" }
          : {
              why: `Not logged in to AWS${h.profile ? ` with the profile ${h.profile}` : ""}: aws sts get-caller-identity failed: ExpiredToken`,
            };
    return {
      pauseFast: true,
      nowArgs: ["configure", "list-profiles"],
      nowResult: { exitCode: 0, stdout: "default\n", stderr: "" },
      cliArgs: ["s3api", "list-buckets", "--max-items", "5", ...scope],
      cliResult,
      whoArgs: ["sts", "get-caller-identity", ...scope],
      who,
    };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        const seen: string[][] = [];
        pretendAws((args): Ended => {
          seen.push(args);
          if (args[0] == "configure") return { exitCode: 0, stdout: "default\n", stderr: "" };
          if (args[0] == "sts" && args[1] == "get-caller-identity") {
            if (h.outcome == "fail-multiline") return { exitCode: 255, stdout: "", stderr: "line1\nExpiredToken  \n" };
            if (h.outcome == "fail-enoent") return { exitCode: 127, stdout: "", stderr: "ENOENT" };
            if (h.outcome == "fail-not-found") return { exitCode: 127, stdout: "", stderr: "aws: command not found" };
            return { exitCode: 0, stdout: '{"Account":"123456789012","Arn":"arn:aws:iam::123456789012:user/ada"}', stderr: "" };
          }
          if (h.outcome == "json") return { exitCode: 0, stdout: '  {"Buckets":["a"]} \n', stderr: "" };
          if (h.outcome == "empty") return { exitCode: 0, stdout: "   \n ", stderr: "" };
          if (h.outcome == "plain") return { exitCode: 0, stdout: "  raw-token \n", stderr: "" };
          if (h.outcome == "fail-multiline") return { exitCode: 1, stdout: "", stderr: "trace line\nExpiredToken  \n" };
          if (h.outcome == "fail-enoent") return { exitCode: 127, stdout: "", stderr: "ENOENT\n" };
          return { exitCode: 127, stdout: "", stderr: "aws: command not found\n" };
        });

        const t0 = Date.now();
        await pause(60);
        const pauseFast = Date.now() - t0 < 25;

        const nowResult = awsNow("configure", "list-profiles");
        const where = h.profile ? { profile: h.profile, region: h.region } : { region: h.region };
        const aws = awsCli(where);

        let cliResult: { ok: true; value: unknown } | { ok: false; error: string };
        try {
          const value = await aws("s3api", "list-buckets", "--max-items", "5");
          cliResult = { ok: true, value };
          observe("reach", h.outcome == "json" ? "cli:json" : h.outcome == "empty" ? "cli:empty" : "cli:plain");
        } catch (e) {
          cliResult = { ok: false, error: e instanceof Error ? e.message : String(e) };
          observe("reach", "cli:fail");
        }

        const who = await whoAmI(where);
        if ("account" in who) observe("reach", "whoami:ok");
        else if (who.why.includes("isn't installed")) observe("reach", "whoami:not-installed");
        else observe("reach", "whoami:not-logged-in");

        observe("cli", {
          pauseFast,
          nowArgs: seen[0],
          nowResult,
          cliArgs: seen[1],
          cliResult,
          whoArgs: seen[2],
          who,
        });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "cli")?.value;
    return differs("aws-cli-wrapper-contract", "cli", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "dropped-profile-flag-caught",
      law: "aws-cli-wrapper-contract",
      history: "cli-json-with-profile",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "cli"
            ? { ...o, value: { ...(o.value as Record<string, unknown>), cliArgs: ["s3api", "list-buckets", "--region", "us-east-1"] } }
            : o
        ),
    },
  ],
});
