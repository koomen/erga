// The AWS CLI's error, as `awsCli` throws it (deploy/hosts/aws/cli.ts). The callers read the error's code in its
// message: a missing deployer, parameter, role policy, command or document is an answer, not a failure. AWS CLI 2.36
// writes lines after its error line ("Additional error details"), and a wrong call writes its help after it. The
// outputs below are AWS CLI 2.36.44's own, copied from a terminal; OLD_NO_FUNCTION has an older CLI's form of the line.

import { afterEach, describe, expect, test } from "bun:test";
import type { AwsEntry } from "../../../deploy/cli/config";
import { awsCli, pretendAws } from "../../../deploy/hosts/aws/cli";
import { liveOnAws } from "../../../deploy/hosts/aws/deploy";
import { syncDeployer } from "../../../deploy/hosts/aws/deployer";

const NO_FUNCTION =
  "\naws: [ERROR]: An error occurred (ResourceNotFoundException) when calling the GetFunctionConfiguration operation: Function not found: arn:aws:lambda:us-west-2:123456789012:function:erga-example-deployer\n\nAdditional error details:\nType: User\n";
const NO_PARAMETER = "\naws: [ERROR]: An error occurred (ParameterNotFound) when calling the GetParameter operation: \n";
const OLD_NO_FUNCTION =
  "\nAn error occurred (ResourceNotFoundException) when calling the GetFunctionConfiguration operation: Function not found: arn:aws:lambda:us-west-2:123456789012:function:erga-example-deployer\n";
const WRONG_CALL =
  "\naws: [ERROR]: An error occurred (ParamValidation): the following arguments are required: --function-name\n\nusage: aws [options] <command> <subcommand> [<subcommand> ...] [parameters]\nTo see help text, you can run:\n\n  aws help\n  aws <command> help\n  aws <command> <subcommand> help\n";

const failing = (stderr: string) => pretendAws(() => ({ exitCode: 254, stdout: "", stderr }));
const aws = awsCli({ profile: "example", region: "us-west-2" });
const said = (stderr: string) => {
  failing(stderr);
  return aws("lambda", "get-function-configuration").then(
    () => "no error",
    (e: Error) => e.message
  );
};

afterEach(() => pretendAws(null as never));

describe("awsCli's error", () => {
  test("is the CLI's error line, whatever the CLI writes after it", async () => {
    expect(await said(NO_FUNCTION)).toBe(
      "aws lambda get-function-configuration failed: An error occurred (ResourceNotFoundException) when calling the GetFunctionConfiguration operation: Function not found: arn:aws:lambda:us-west-2:123456789012:function:erga-example-deployer"
    );
    expect(await said(OLD_NO_FUNCTION)).toBe(await said(NO_FUNCTION));
    expect(await said(NO_PARAMETER)).toBe(
      "aws lambda get-function-configuration failed: An error occurred (ParameterNotFound) when calling the GetParameter operation:"
    );
    expect(await said(WRONG_CALL)).toBe(
      "aws lambda get-function-configuration failed: An error occurred (ParamValidation): the following arguments are required: --function-name"
    );
    expect(await said("\naws: [ERROR]: The config profile (example) could not be found\n")).toBe(
      "aws lambda get-function-configuration failed: The config profile (example) could not be found"
    );
  });

  test("is the last line, when no line is the CLI's error", async () => {
    expect(await said("One line.\nThe last line.\n")).toBe("aws lambda get-function-configuration failed: The last line.");
  });

  test("an instance with no deployer has none: bootstrap goes on", async () => {
    failing(NO_FUNCTION);
    const entry = {
      profile: "example",
      aws: { region: "us-west-2", stack: "erga-example" },
    } as AwsEntry;
    expect(await syncDeployer(entry, () => {}, aws)).toEqual({
      present: false,
      codeUpdated: false,
      envUpdated: false,
      roleUpdated: false,
    });
  });

  test("an instance that no deploy wrote runs no release", async () => {
    failing(NO_PARAMETER);
    expect(await liveOnAws(aws, "erga-example")).toBeNull();
  });
});
