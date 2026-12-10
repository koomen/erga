// Helpers for the AWS deploy oracles (./aws-deployer-install.ts).

import type { AwsEntry } from "../../../deploy/cli/config.ts";
import { type Ended } from "../../../deploy/hosts/aws/cli.ts";

export const okJson = (v: unknown): Ended => ({ exitCode: 0, stdout: JSON.stringify(v), stderr: "" });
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
