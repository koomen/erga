// Oracle for AWS deploy CLI operations (`deploy/hosts/aws/deploy.ts`).
// Imported by dev/oracles/deploy/deploy-aws-cli.oracle.test.ts.

import { Arbitrary, Schema } from "effect";
import * as Effect from "effect/Effect";
import type { AwsEntry } from "../../../deploy/cli/config.ts";
import type { Release } from "../../../deploy/deployer/release-format.ts";
import { awsCli, type Ended, pretendAws } from "../../../deploy/hosts/aws/cli.ts";
import { awsApi, awsSql, deployToAws, factsOnAws, healthOnAws, liveOnAws } from "../../../deploy/hosts/aws/deploy.ts";
import { liveParam } from "../../../deploy/hosts/aws/deployer/aws.ts";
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

// ================================================================ deploy/hosts/aws/deploy.ts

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
