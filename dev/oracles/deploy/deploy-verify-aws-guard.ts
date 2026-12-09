// Oracle for deploy/verify/aws-guard.ts (the verify suite's AWS CLI firewall wrapper).
// Imported by dev/oracles/deploy/deploy-verify-safe.oracle.test.ts.

import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Arbitrary, Schema } from "effect";
import { guardAws, guarded } from "../../../deploy/verify/aws-guard.ts";
import { defineOracle, differs, pass } from "../index.ts";

const GUARD_PATH = resolve(import.meta.dir, "../../../deploy/verify/aws-guard.ts");

const GuardScenarioSchema = Schema.Literals([
  "no-env-refused",
  "forbidden-command-blocked",
  "allowed-resource-discovered-and-env-scrubbed",
  "stranger-stack-resource-still-blocked",
  "cached-ids-skip-discovery",
  "guardAws-reexec-and-unguarded-throw",
]);

const GuardHistorySchema = Schema.Struct({
  scenario: GuardScenarioSchema,
});
type GuardHistory = typeof GuardHistorySchema.Type;

function makeFakeAws(dir: string, filename = "real-aws") {
  const logFile = join(dir, "real-aws.log");
  const script = join(dir, filename);
  writeFileSync(
    script,
    `#!/bin/sh
printf '%s|%s|%s|%s|%s\\n' "$*" "$AWS_PROFILE" "$AWS_ACCESS_KEY_ID" "$AWS_SECRET_ACCESS_KEY" "$AWS_SESSION_TOKEN" >> ${JSON.stringify(logFile)}
case "$1 $2" in
  "cloudformation list-stacks")
    echo '["erga-verify-run1","prod-stranger-stack"]'
    ;;
  "cloudformation describe-stack-resources")
    case "$*" in
      *"erga-verify-run1"*) echo '["i-ours123"]' ;;
      *) echo '["i-stranger999"]' ;;
    esac
    ;;
  "cloudformation describe-stacks")
    case "$*" in
      *"erga-verify-run1"*) echo '["out-ours-secret"]' ;;
      *) echo '["out-stranger"]' ;;
    esac
    ;;
  "route53 list-hosted-zones")
    echo '[{"Id":"/hostedzone/ZOURS111","Name":"verify-shell.example."},{"Id":"/hostedzone/ZOTHER999","Name":"prod.example."}]'
    ;;
  *)
    echo "REAL_AWS_RAN:$*"
    ;;
esac
`
  );
  chmodSync(script, 0o700);
  return { script, logFile };
}

defineOracle({
  id: "deploy.verify.aws-guard",
  owns: ["deploy/verify/aws-guard.ts"],
  law: {
    id: "verify-aws-cli-guard-firewall",
    statement:
      "aws-guard refuses running outside the suite, blocks disallowed AWS commands without executing the real CLI, discovers and caches IDs/zones strictly from erga-verify-* stacks and test zones, scrubs AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY/AWS_SESSION_TOKEN while forcing AWS_PROFILE, and guardAws re-execs with the wrapper first in PATH and throws if ERGA_VERIFY_AWS is set without the wrapper.",
    authority: "deploy/verify/aws-guard.ts",
  },
  arbitrary: Arbitrary.schema(GuardHistorySchema),
  histories: {
    fixedSeeds: [],
    runs: 1,
    fixed: [
      { name: "aws-guard-no-env-refused", enters: ["guard:blocked"], history: { scenario: "no-env-refused" } },
      { name: "aws-guard-forbidden-blocked", enters: ["guard:blocked"], history: { scenario: "forbidden-command-blocked" } },
      {
        name: "aws-guard-allowed-discovered-scrubbed",
        enters: ["guard:allowed"],
        history: { scenario: "allowed-resource-discovered-and-env-scrubbed" },
      },
      {
        name: "aws-guard-stranger-blocked",
        enters: ["guard:blocked"],
        history: { scenario: "stranger-stack-resource-still-blocked" },
      },
      { name: "aws-guard-cached-ids", enters: ["guard:cached"], history: { scenario: "cached-ids-skip-discovery" } },
      { name: "aws-guard-reexec-and-throw", enters: ["guard:reexec"], history: { scenario: "guardAws-reexec-and-unguarded-throw" } },
    ],
  },
  states: ["guard:blocked", "guard:allowed", "guard:cached", "guard:reexec"],
  model: (h: GuardHistory) => ({
    outcome: h.scenario,
  }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        const dir = mkdtempSync(join(tmpdir(), "erga-aws-guard-oracle-"));
        let outcome = "bad";
        try {
          const { script: realAws, logFile } = makeFakeAws(dir);
          const guardCfg = JSON.stringify({
            real: realAws,
            profile: "verify-prof",
            zones: ["verify-shell.example"],
            dir,
          });
          const readCalls = () =>
            existsSync(logFile)
              ? readFileSync(logFile, "utf8")
                  .trim()
                  .split("\n")
                  .filter(Boolean)
                  .map((l) => {
                    const [rawArgs = "", profile = "", k = "", s = "", t = ""] = l.split("|");
                    return {
                      args: rawArgs.split(" ").filter(Boolean),
                      profile: profile || null,
                      hasKey: Boolean(k),
                      hasSecret: Boolean(s),
                      hasSession: Boolean(t),
                    };
                  })
              : [];
          const runGuard = (args: string[], withEnv = true) => {
            const env: Record<string, string | undefined> = {
              ...process.env,
              AWS_ACCESS_KEY_ID: "AKIA_LEAKED",
              AWS_SECRET_ACCESS_KEY: "SECRET_LEAKED",
              AWS_SESSION_TOKEN: "TOK_LEAKED",
            };
            if (withEnv) env.ERGA_VERIFY_AWS = guardCfg;
            else delete env.ERGA_VERIFY_AWS;
            return Bun.spawnSync([process.execPath, GUARD_PATH, ...args], { env, stdout: "pipe", stderr: "pipe" });
          };

          if (h.scenario == "no-env-refused") {
            const r = runGuard(["sts", "get-caller-identity"], false);
            if (r.exitCode == 2 && r.stderr.toString().includes("runs only inside a step of the suite") && readCalls().length == 0) {
              outcome = h.scenario;
              observe("reach", "guard:blocked");
            }
          } else if (h.scenario == "forbidden-command-blocked") {
            const r = runGuard(["s3", "rm", "s3://prod-bucket/secret.txt", "--profile", "verify-prof"]);
            const calls = readCalls();
            const ranS3 = calls.some((c) => c.args[0] == "s3");
            if (r.exitCode == 2 && r.stderr.toString().includes("The verify suite does not run aws") && !ranS3) {
              outcome = h.scenario;
              observe("reach", "guard:blocked");
            }
          } else if (h.scenario == "allowed-resource-discovered-and-env-scrubbed") {
            const r = runGuard(["ec2", "describe-instances", "--instance-ids", "i-ours123", "--profile", "verify-prof"]);
            const calls = readCalls();
            const ec2Call = calls.find((c) => c.args[0] == "ec2");
            const saved = existsSync(join(dir, "ids.json"))
              ? (JSON.parse(readFileSync(join(dir, "ids.json"), "utf8")) as { ids: string[]; zones: string[] })
              : null;
            const ok =
              r.exitCode == 0 &&
              r.stdout.toString().includes("REAL_AWS_RAN:ec2 describe-instances --instance-ids i-ours123") &&
              Boolean(ec2Call) &&
              ec2Call!.profile == "verify-prof" &&
              !ec2Call!.hasKey &&
              !ec2Call!.hasSecret &&
              !ec2Call!.hasSession &&
              Boolean(saved?.ids.includes("i-ours123")) &&
              Boolean(saved?.ids.includes("out-ours-secret")) &&
              !saved?.ids.includes("i-stranger999") &&
              saved?.zones.join(",") == "ZOURS111";
            if (ok) {
              outcome = h.scenario;
              observe("reach", "guard:allowed");
            }
          } else if (h.scenario == "stranger-stack-resource-still-blocked") {
            const r = runGuard(["ec2", "describe-instances", "--instance-ids", "i-stranger999", "--profile", "verify-prof"]);
            const ranEc2 = readCalls().some((c) => c.args[0] == "ec2");
            if (r.exitCode == 2 && !ranEc2 && r.stderr.toString().includes("The verify suite does not run aws")) {
              outcome = h.scenario;
              observe("reach", "guard:blocked");
            }
          } else if (h.scenario == "cached-ids-skip-discovery") {
            writeFileSync(join(dir, "ids.json"), JSON.stringify({ ids: ["i-cached777"], zones: ["ZCACHED"] }));
            const r = runGuard(["ec2", "describe-instances", "--instance-ids", "i-cached777", "--profile", "verify-prof"]);
            const calls = readCalls();
            const didLook = calls.some((c) => c.args[0] == "cloudformation");
            if (r.exitCode == 0 && calls.length == 1 && !didLook && calls[0]?.args[0] == "ec2") {
              outcome = h.scenario;
              observe("reach", "guard:cached");
            }
          } else if (h.scenario == "guardAws-reexec-and-unguarded-throw") {
            // 1. In-process guarded() and guardAws() branch matrix (exact exit code 2 + stderr text, already-guarded noop, bypass throw, no-aws noop)
            const prevEnv = process.env.ERGA_VERIFY_AWS;
            const origSync = Bun.spawnSync;
            const origWhich = Bun.which;
            let inProcessOk = false;
            try {
              let syncCalls = 0;
              let syncArgsOk = true;
              let whichArg = "";
              let stubRes = { exitCode: 2, stderr: Buffer.from("The verify suite does not run aws erga-verify-canary") };
              Bun.spawnSync = ((cmd: string[], opts?: { stdout?: string; stderr?: string }) => {
                syncCalls++;
                if (cmd[0] != "aws" || cmd[1] != "erga-verify-canary" || opts?.stdout != "ignore" || opts?.stderr != "pipe")
                  syncArgsOk = false;
                return stubRes;
              }) as unknown as typeof Bun.spawnSync;
              delete process.env.ERGA_VERIFY_AWS;
              const gNoEnv = guarded() === false && syncCalls == 0;
              process.env.ERGA_VERIFY_AWS = guardCfg;
              const gTrue = guarded() === true && syncCalls == 1;
              await guardAws("verify-prof", ["verify-shell.example"]); // returns cleanly when already guarded
              stubRes = { exitCode: 0, stderr: Buffer.from("The verify suite does not run aws erga-verify-canary") };
              const gWrongCode = guarded() === false;
              stubRes = { exitCode: 2, stderr: Buffer.from("unrelated error") };
              const gWrongMsg = guarded() === false;
              let threwWhenBypassed = false;
              try {
                await guardAws("verify-prof", ["verify-shell.example"]);
              } catch (e) {
                threwWhenBypassed = e instanceof Error && e.message.includes("not in front of the AWS CLI");
              }
              delete process.env.ERGA_VERIFY_AWS;
              Bun.which = ((bin: string) => {
                whichArg = bin;
                return null;
              }) as unknown as typeof Bun.which;
              await guardAws("verify-prof", ["verify-shell.example"]); // returns cleanly when aws missing
              inProcessOk = gNoEnv && gTrue && gWrongCode && gWrongMsg && threwWhenBypassed && syncArgsOk && whichArg == "aws";
            } finally {
              Bun.spawnSync = origSync;
              Bun.which = origWhich;
              if (prevEnv === undefined) delete process.env.ERGA_VERIFY_AWS;
              else process.env.ERGA_VERIFY_AWS = prevEnv;
            }
            // 2. Subprocess calls guardAws -> re-execs with wrapper first in PATH -> guarded() returns true and canary is refused
            const binDir = join(dir, "bin");
            const childScript = join(dir, "child.ts");
            writeFileSync(
              childScript,
              `import { guardAws, guarded } from ${JSON.stringify(GUARD_PATH)};
await guardAws("verify-prof", ["verify-shell.example"]);
console.log("GUARDED:" + guarded());
`
            );
            const fakePathAws = join(dir, "aws");
            writeFileSync(fakePathAws, `#!/bin/sh\necho '[]'\n`);
            chmodSync(fakePathAws, 0o700);
            const env: Record<string, string | undefined> = { ...process.env, PATH: `${dir}:${process.env.PATH}` };
            delete env.ERGA_VERIFY_AWS;
            const sub = Bun.spawnSync([process.execPath, childScript], { env, stdout: "pipe", stderr: "pipe" });
            // 3. No `aws` on PATH -> guardAws returns cleanly without spawning
            const noAwsSub = Bun.spawnSync([process.execPath, childScript], {
              env: { ...env, PATH: binDir },
              stdout: "pipe",
              stderr: "pipe",
            });
            if (
              inProcessOk &&
              sub.exitCode == 0 &&
              sub.stdout.toString().includes("GUARDED:true") &&
              noAwsSub.exitCode == 0 &&
              noAwsSub.stdout.toString().includes("GUARDED:false")
            ) {
              outcome = h.scenario;
              observe("reach", "guard:reexec");
            }
          }
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }

        observe("guard", { outcome });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "guard")?.value;
    return differs("verify-aws-cli-guard-firewall", "guard", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "forbidden-aws-command-executed-caught",
      law: "verify-aws-cli-guard-firewall",
      history: "aws-guard-forbidden-blocked",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "guard"
            ? { ...o, value: { ...(o.value as Record<string, unknown>), outcome: "allowed-resource-discovered-and-env-scrubbed" } }
            : o
        ),
    },
  ],
});
