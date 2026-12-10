// Dual-target & filesystem Erga Oracles for AWS Machine, CLI Flags & Keep-Last Retention:
//   - deploy/hosts/aws/machine.ts
//   - deploy/cli/flags.ts
//   - deploy/pipeline/keep-last.ts

import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { Arbitrary, Schema } from "effect";
import { flagsOf, refusalOf, TAKES } from "../../../deploy/cli/flags.ts";
import type { Release } from "../../../deploy/deployer/release-format.ts";
import { type Aws, pretendAws } from "../../../deploy/hosts/aws/cli.ts";
import {
  backScript,
  CELLD,
  CHROME,
  deployedScript,
  deployScript,
  documentScript,
  factsScript,
  healthScript,
  onMachine,
  PRIVATE_AGENT_CONF,
  PRIVATE_AGENT_LOCATIONS,
  privateAgentNginxConf,
  provisionScript,
  putObject,
  putPrograms,
  putRelease,
  readPrivateAgentNginxScript,
  recordScript,
  sqlScript,
  syncPrivateAgentNginxScript,
  untilReachable,
} from "../../../deploy/hosts/aws/machine.ts";
import { keepLast, releasesDir, withKept } from "../../../deploy/pipeline/keep-last.ts";
import { defineOracle, differs, pass, violation } from "../index.ts";
import "./aws-cli-protocol.ts";
import "./aws-stack-deploy.ts";
import "./aws-deployer-install.ts";
import { toyOnMachine, type ToyPollReply, toyUntilReachable } from "./toy.ts";

// ================================================================ 1. AWS Machine SSM Polling & Scripts (real <-> toy)

const PollReplySchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("not-yet") }),
  Schema.Struct({ kind: Schema.Literal("api-err"), msg: Schema.Literals(["AccessDenied", "Throttled"]) }),
  Schema.Struct({
    kind: Schema.Literal("status"),
    status: Schema.Literals(["Pending", "InProgress", "Delayed", "Success", "Failed", "TimedOut", "Cancelled"]),
    out: Schema.Literals(["", "line1\nruns aaaaaaaaaaaa", "a\nb\nc\nd\ne\nf\ng"]),
    err: Schema.Literals(["", "boom", "e1\ne2"]),
  }),
]);

const MachineHistorySchema = Schema.Struct({
  sendFails: Schema.Boolean,
  polls: Schema.Array(PollReplySchema).check(Schema.isMinLength(1), Schema.isMaxLength(6)),
  terminalPoll: Schema.Struct({
    kind: Schema.Literal("status"),
    status: Schema.Literals(["Success", "Failed"]),
    out: Schema.Literals(["ok-out", "fail-out"]),
    err: Schema.Literals(["", "fail-err"]),
  }),
  pingOnlineAt: Schema.Literals([0, 2, 95]),
  sqlPayload: Schema.Literals(["SELECT 1;", 'INSERT INTO x VALUES ("a", "$HOME", `id`, \\z);', "SELECT $(whoami);"]),
  putReleaseFails: Schema.Boolean,
});
type MachineHistory = typeof MachineHistorySchema.Type;

function fullPolls(h: MachineHistory): ToyPollReply[] {
  return [...h.polls, h.terminalPoll];
}

function makePings(onlineAt: number): (string | null)[] {
  if (onlineAt > 91) return ["ConnectionLost"];
  return Array.from({ length: onlineAt + 1 }, (_, i) => (i === onlineAt ? "Online" : "ConnectionLost"));
}

async function driveRealMachine(h: MachineHistory, observe: (cp: string, v: unknown) => void): Promise<void> {
  // Enable fast pause() in aws/cli.ts
  pretendAws(() => ({ exitCode: 0, stdout: "{}", stderr: "" }));

  // 1. onMachine polling state machine + exact CLI args check
  const polls = fullPolls(h);
  let pollIdx = 0;
  let sendArgsOk = false;
  let getArgsOk = true;
  let pingArgsOk = true;
  const headKeys: string[] = [];
  let putObjArgsOk = false;
  const mockAws = (async (...args: string[]) => {
    if (args[0] === "ssm" && args[1] === "send-command") {
      sendArgsOk =
        args[2] === "--instance-ids" &&
        args[3] === "i-0123456789abcdef0" &&
        args[4] === "--document-name" &&
        args[5] === "AWS-RunShellScript" &&
        args[6] === "--timeout-seconds" &&
        args[7] === "60" &&
        args[8] === "--parameters" &&
        args[9] === JSON.stringify({ commands: ["echo hi"], executionTimeout: ["60"] });
      if (h.sendFails) throw new Error("send-failed");
      return { Command: { CommandId: "cmd-1" } };
    }
    if (args[0] === "ssm" && args[1] === "get-command-invocation") {
      if (args[2] !== "--command-id" || args[3] !== "cmd-1" || args[4] !== "--instance-id" || args[5] !== "i-0123456789abcdef0") {
        getArgsOk = false;
      }
      const p = polls[Math.min(pollIdx++, polls.length - 1)]!;
      if (p.kind === "not-yet") throw new Error("InvocationDoesNotExist: not yet");
      if (p.kind === "api-err") throw new Error(p.msg);
      return { Status: p.status, StandardOutputContent: p.out, StandardErrorContent: p.err };
    }
    if (args[0] === "ssm" && args[1] === "describe-instance-information") {
      if (args[2] !== "--filters" || args[3] !== "Key=InstanceIds,Values=i-0123456789abcdef0") pingArgsOk = false;
      const pings = makePings(h.pingOnlineAt);
      const status = pings[Math.min(pingIdx++, pings.length - 1)] ?? null;
      return { InstanceInformationList: status ? [{ PingStatus: status }] : [] };
    }
    if (args[0] === "s3api" && args[1] === "head-object") {
      if (args[2] === "--bucket" && args[3] === "erga-bucket" && args[4] === "--key") headKeys.push(args[5]!);
      return { ContentLength: 100 };
    }
    if (args[0] === "s3api" && args[1] === "put-object") {
      putObjArgsOk = args[2] === "--bucket" && args[3] === "erga-bucket" && args[4] === "--key" && args[6] === "--body";
      if (h.putReleaseFails) throw new Error("s3-denied");
      return {};
    }
    throw new Error(`unexpected aws call: ${args.join(" ")}`);
  }) as Aws;

  let onRes: { ok: boolean; out: string; pollsUsed: number };
  try {
    const out = await onMachine(mockAws, "i-0123456789abcdef0", "echo hi", 60);
    onRes = { ok: true, out, pollsUsed: pollIdx };
  } catch (e) {
    onRes = { ok: false, out: e instanceof Error ? e.message : String(e), pollsUsed: pollIdx };
  }
  observe("reach", onRes.ok ? "onMachine:ok" : "onMachine:fail");
  observe("on_machine", onRes);

  // 2. untilReachable
  let pingIdx = 0;
  const waitLogs: string[] = [];
  let reachRes: { ok: boolean; pollsUsed: number; loggedWait: boolean };
  try {
    await untilReachable(mockAws, "i-0123456789abcdef0", (l) => waitLogs.push(l));
    reachRes = { ok: true, pollsUsed: pingIdx, loggedWait: waitLogs.length > 0 };
  } catch {
    reachRes = { ok: false, pollsUsed: pingIdx, loggedWait: waitLogs.length > 0 };
  }
  observe("reach", reachRes.ok ? "reachable:ok" : "reachable:timeout");
  observe("until_reachable", reachRes);

  // 3. putPrograms (when already in bucket, makes no fetch/upload) & putRelease + putObject
  const progLogs: string[] = [];
  await putPrograms(mockAws, "erga-bucket", (l) => progLogs.push(l));
  const putObjRes = await putObject(mockAws, "erga-bucket", "k", "/dev/null").then(
    () => true,
    () => false
  );
  const tgz = new Uint8Array([1, 2, 3, 4]);
  const putRelRes = await putRelease(mockAws, "erga-bucket", tgz, "aaaaaaaaaaaa").then(
    (n) => ({ ok: true, size: n }),
    () => ({ ok: false, size: 0 })
  );

  // 4. Script generation & bash double-quote escaping safety
  const dep = deployScript({
    bucket: "erga-bucket",
    region: "us-east-1",
    stack: "erga-example",
    version: "aaaaaaaaaaaa",
    first: h.sqlPayload,
  });
  const depPriv = deployScript({
    bucket: "erga-bucket",
    region: "us-east-1",
    stack: "erga-example",
    version: "aaaaaaaaaaaa",
    privateAgentKey: "arn:aws:secretsmanager:us-east-1:1:secret:priv",
  });
  const back = backScript({ bucket: "erga-bucket", region: "us-east-1", stack: "erga-example" });
  const doc = documentScript({ bucket: "erga-bucket", region: "us-east-1", stack: "erga-example" });
  const prov = provisionScript({ bucket: "erga-bucket", region: "us-east-1" });
  const sql = sqlScript({ bucket: "erga-bucket", region: "us-east-1", sql: h.sqlPayload });
  const rec = recordScript({ bucket: "erga-bucket", region: "us-east-1", sql: "SELECT 1" });
  const hlth = healthScript();
  const facts = factsScript({ bucket: "erga-bucket", region: "us-east-1", version: "aaaaaaaaaaaa" });
  const dpl = deployedScript();

  // Verify bash double-quoted `--command "..."` does not contain unescaped `$`, `` ` ``, or `"`
  const checkCmdEscaping = (script: string): boolean => {
    const m = /--command "((?:\\.|[^"\\])*)"/.exec(script);
    if (!m) return false;
    const inner = m[1]!;
    // Strip properly escaped sequences (\\, \", \$, \`) and ensure no bare $, `, or " remain
    const stripped = inner.replace(/\\./g, "");
    return !/[$`"]/.test(stripped);
  };

  const depSafe = checkCmdEscaping(dep);
  const sqlSafe = checkCmdEscaping(sql);
  observe("reach", depSafe && sqlSafe ? "scripts:escaped" : "scripts:injection-risk");

  const privRe = new RegExp(PRIVATE_AGENT_LOCATIONS);
  const privConf = privateAgentNginxConf("mcp.erga.example.com");
  const privSync = syncPrivateAgentNginxScript("mcp.erga.example.com");
  const privRead = readPrivateAgentNginxScript();
  const privB64 = Buffer.from(privConf, "utf8").toString("base64");
  const privLocationsOk =
    [
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-authorization-server",
      "/oauth/register",
      "/oauth/token",
      "/mcp",
      "/mcp/x",
    ].every((p) => privRe.test(p)) &&
    ["/", "/oauth/authorize", "/oauth/refresh", "/api/health", "/admin"].every((p) => !privRe.test(p)) &&
    privConf.includes(PRIVATE_AGENT_LOCATIONS) &&
    !privConf.includes("/oauth/refresh") &&
    privSync.includes(privB64) &&
    privSync.includes(PRIVATE_AGENT_CONF) &&
    privSync.includes("cmp -s") &&
    privSync.includes("nginx -t -c") &&
    privSync.includes("-s reload") &&
    privRead.includes(PRIVATE_AGENT_CONF) &&
    privRead.includes("MISSING") &&
    privRead.includes("base64");

  observe("scripts", {
    cliArgsOk: sendArgsOk && getArgsOk && pingArgsOk && putObjArgsOk,
    privLocationsOk,
    waitLogCountOk: h.pingOnlineAt === 0 ? waitLogs.length === 0 : waitLogs.length === 1,
    progCheckedBoth:
      progLogs.length === 0 &&
      headKeys.length === 2 &&
      headKeys[0] === `programs/celld-${CELLD.version}.gz` &&
      headKeys[1] === `programs/chrome-${CHROME.revision}.zip`,
    putObjMatches: putObjRes === !h.putReleaseFails,
    putRelOk: putRelRes.ok === !h.putReleaseFails && (!putRelRes.ok || putRelRes.size === 4),
    depSafe,
    sqlSafe,
    docHasActions:
      doc.includes("SSM_action") &&
      doc.includes("= load") &&
      doc.includes("= back") &&
      doc.includes("= deployed") &&
      doc.includes("= sql") &&
      !doc.slice(20).includes("set -euo pipefail"),
    provHasHashes:
      prov.includes(CELLD.sha256) &&
      prov.includes(CHROME.sha256) &&
      prov.includes("Environment=CELLD_INTERNAL_ADDR=127.0.0.1:8081") &&
      prov.includes("--remote-debugging-address=127.0.0.1 --remote-debugging-port=9222"),
    loadNudgesReload: [dep, back, doc].every((s) =>
      s.includes(
        "celld deploy . --bucket s3://erga-bucket/fleet 2>&1 | quiet | tail -2; curl -fsS -m 15 -X POST http://127.0.0.1:8081/reload >/dev/null 2>&1 || true;"
      )
    ),
    backHasKept: back.includes("/var/lib/erga/healthy.tgz") && back.includes("/var/lib/erga/wrangler.json"),
    depWranglerPlainBeforeSecrets:
      dep.includes('cp wrangler.json "$live/plain-wrangler.json"') &&
      dep.indexOf('cp wrangler.json "$live/plain-wrangler.json"') < dep.indexOf('json.dump(c, open("wrangler.json", "w"))'),
    depPrivateKeyBranches:
      dep.includes("unset PRIVATE_AGENT_KEY") &&
      !dep.includes("secretsmanager get-secret-value") &&
      !dep.includes('wait "$p_priv"') &&
      depPriv.includes("secretsmanager get-secret-value") &&
      depPriv.includes('wait "$p_priv"') &&
      !depPriv.includes("unset PRIVATE_AGENT_KEY"),
    noGateKey: !dep.includes("GATE_KEY") && !dep.includes("-H @- ") && !hlth.includes("GATE_KEY"),
    recHasGuard: rec.includes("no such table") && rec.includes("/var/lib/erga/wrangler.json"),
    factsHasDeploy: facts.includes("ERGA_DEPLOY") && facts.includes("/var/lib/erga/wrangler.json"),
    dplHasFile: dpl.includes("/var/lib/erga/deployed"),
  });
}

function driveToyMachine(h: MachineHistory, observe: (cp: string, v: unknown) => void): void {
  const onRes = toyOnMachine(h.sendFails, fullPolls(h));
  observe("reach", onRes.ok ? "onMachine:ok" : "onMachine:fail");
  observe("on_machine", onRes);

  const reachRes = toyUntilReachable(makePings(h.pingOnlineAt));
  observe("reach", reachRes.ok ? "reachable:ok" : "reachable:timeout");
  observe("until_reachable", reachRes);
  observe("reach", "scripts:escaped");
}

defineOracle({
  id: "deploy-aws-machine",
  owns: ["deploy/hosts/aws/machine.ts"],
  law: {
    id: "aws-machine-polling-and-scripts",
    statement:
      "onMachine and untilReachable match the polling toy model in lockstep; generated shell scripts include pinned hashes, gate wiring, all 4 SSM actions, and safely escape bash double-quote metacharacters in SQL payloads.",
    authority: "deploy/hosts/aws/machine.ts",
  },
  arbitrary: Arbitrary.schema(MachineHistorySchema),
  histories: {
    fixedSeeds: [1313, 1414],
    runs: 30,
    fixed: [
      {
        name: "happy-poll-and-shell-metachars-in-sql",
        enters: ["onMachine:ok", "reachable:ok", "scripts:escaped"],
        history: {
          sendFails: false,
          polls: [{ kind: "not-yet" }, { kind: "status", status: "InProgress", out: "", err: "" }],
          terminalPoll: { kind: "status", status: "Success", out: "ok-out", err: "" },
          pingOnlineAt: 2,
          sqlPayload: "SELECT $(whoami);",
          putReleaseFails: false,
        },
      },
      {
        name: "failed-poll-timeout-reach-and-backticks",
        enters: ["onMachine:fail", "reachable:timeout", "scripts:escaped"],
        history: {
          sendFails: false,
          polls: [{ kind: "status", status: "Pending", out: "", err: "" }],
          terminalPoll: { kind: "status", status: "Failed", out: "fail-out", err: "fail-err" },
          pingOnlineAt: 95,
          sqlPayload: 'INSERT INTO x VALUES ("a", "$HOME", `id`, \\z);',
          putReleaseFails: true,
        },
      },
      {
        name: "send-command-fails-immediate-online",
        enters: ["onMachine:fail", "reachable:ok"],
        history: {
          sendFails: true,
          polls: [{ kind: "api-err", msg: "AccessDenied" }],
          terminalPoll: { kind: "status", status: "Success", out: "ok-out", err: "" },
          pingOnlineAt: 0,
          sqlPayload: "SELECT 1;",
          putReleaseFails: false,
        },
      },
    ],
  },
  states: ["onMachine:ok", "onMachine:fail", "reachable:ok", "reachable:timeout", "scripts:escaped"],
  measured: ["scripts:injection-risk"],
  model: (h) => ({
    onMachine: toyOnMachine(h.sendFails, fullPolls(h)),
    untilReachable: toyUntilReachable(makePings(h.pingOnlineAt)),
  }),
  targets: [
    { name: "real", kind: "real", drive: driveRealMachine },
    { name: "toy", kind: "toy", drive: driveToyMachine },
  ],
  differential: {
    against: ["real", "toy"],
    project: (trace) => trace.filter((o) => o.checkpoint === "on_machine" || o.checkpoint === "until_reachable"),
  },
  check: (_h, trace, expected) => {
    const om = trace.find((o) => o.checkpoint === "on_machine")?.value;
    const ur = trace.find((o) => o.checkpoint === "until_reachable")?.value;
    const base =
      differs("aws-machine-polling-and-scripts", "on_machine", om, expected.onMachine) ??
      differs("aws-machine-polling-and-scripts", "until_reachable", ur, expected.untilReachable);
    if (base) return base;

    const sc = trace.find((o) => o.checkpoint === "scripts")?.value as Record<string, boolean> | undefined;
    if (sc) {
      for (const [k, v] of Object.entries(sc)) {
        if (!v)
          return violation("aws-machine-polling-and-scripts", "scripts", `script contract failed: ${k}`, { actual: sc, expected: true });
      }
    }
    return pass;
  },
  calibrations: [
    {
      name: "unescaped-sql-injection-caught",
      law: "aws-machine-polling-and-scripts",
      history: "happy-poll-and-shell-metachars-in-sql",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "scripts" ? { ...o, value: { ...(o.value as Record<string, boolean>), sqlSafe: false } } : o)),
    },
  ],
});

// ================================================================ 2. CLI Flags Parser (`deploy/cli/flags.ts`)

const FlagsHistorySchema = Schema.Struct({
  cmd: Schema.Literals([
    "",
    "start",
    "clean",
    "push",
    "deploy",
    "merge",
    "register",
    "track",
    "rollback",
    "verify",
    "live",
    "unknown-cmd",
    "constructor",
    "toString",
    "__proto__",
    "valueOf",
  ]),
  rest: Schema.Array(
    Schema.Literals([
      "--help",
      "-h",
      "--yes",
      "--dry-run",
      "--no-tests",
      "--domain",
      "--repo",
      "-m",
      "--bogus",
      "-x",
      "",
      "erga.example.com",
      "sha123",
      "-not-a-known-flag",
      "extra-word",
    ])
  ).check(Schema.isMaxLength(7)),
});

function modelFlags(cmd: string, rest: readonly string[]) {
  const empty = { help: false, unknown: [] as string[], problems: [] as string[], words: [] as string[] };
  if (!Object.hasOwn(TAKES, cmd)) return { asked: empty, refusal: null };
  const takes = TAKES[cmd]!;
  const names = new Set([...(takes.flags ?? []), ...(takes.options ?? []), "--help", "-h"]);
  const seen = new Set<string>();
  let help = false;
  const unknown: string[] = [];
  const problems: string[] = [];
  const words: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const x = rest[i]!;
    if (takes.options?.includes(x)) {
      const v = rest[i + 1];
      if (v === undefined || v === "" || names.has(v)) problems.push(`${x} needs a value`);
      else i++;
      if (seen.has(x) && !takes.many?.includes(x)) problems.push(`${x} is there 2 times`);
      seen.add(x);
    } else if (x === "--help" || x === "-h") {
      help = true;
    } else if (x.startsWith("-") && !takes.flags?.includes(x)) {
      unknown.push(x);
    } else if (!x.startsWith("-")) {
      words.push(x);
    }
  }
  const most = takes.words ?? 0;
  if (words.length > most) {
    problems.push(
      most
        ? `it takes ${most} plain argument${most > 1 ? "s" : ""} at most, not ${words.slice(most).join(" ")} too`
        : `it takes no plain argument, so not ${words.join(" ")}`
    );
  }
  const asked = { help, unknown, problems, words };
  const name = `bun erga${cmd ? ` ${cmd}` : ""}`;
  const refusal = unknown.length
    ? `${name} takes no ${unknown.join(", ")}. Nothing ran.`
    : problems.length
      ? `${name}: ${problems.join("; ")}. Nothing ran.`
      : null;
  return { asked, refusal };
}

defineOracle({
  id: "deploy-cli-flags",
  owns: ["deploy/cli/flags.ts"],
  law: {
    id: "cli-flags-contract",
    statement:
      "flagsOf ignores unknown and Object.prototype command names, consumes option values even with leading dashes, flags missing/duplicate options and excess words, and refusalOf prioritizes unknown flags before problems.",
    authority: "deploy/cli/flags.ts",
  },
  arbitrary: Arbitrary.schema(FlagsHistorySchema),
  histories: {
    fixedSeeds: [1515, 1616],
    runs: 40,
    fixed: [
      {
        name: "prototype-command-constructor",
        enters: ["cmd:unknown-or-proto"],
        history: { cmd: "constructor", rest: ["--bogus", "erga.example.com"] },
      },
      {
        name: "prototype-command-toString",
        enters: ["cmd:unknown-or-proto"],
        history: { cmd: "toString", rest: ["--help", "-x"] },
      },
      {
        name: "deploy-many-and-leading-dash-value",
        enters: ["cmd:known", "refusal:none"],
        history: {
          cmd: "deploy",
          rest: ["sha123", "erga.example.com", "--domain", "-not-a-known-flag", "--domain", "extra-word", "--dry-run"],
        },
      },
      {
        name: "register-duplicate-and-missing-val",
        enters: ["cmd:known", "refusal:problems"],
        history: { cmd: "register", rest: ["erga.example.com", "--repo", "--help", "--repo", "sha123", "extra-word"] },
      },
      {
        name: "push-unknown-flag",
        enters: ["cmd:known", "refusal:unknown"],
        history: { cmd: "push", rest: ["--bogus", "erga.example.com"] },
      },
      {
        name: "start-one-word-limit-and-empty-option-val",
        enters: ["cmd:known", "refusal:problems"],
        history: { cmd: "start", rest: ["erga.example.com", "extra-word"] },
      },
      {
        name: "clean-flag-only-and-merge-empty-val",
        enters: ["cmd:known", "refusal:problems"],
        history: { cmd: "merge", rest: ["-m", "", "erga.example.com"] },
      },
      {
        name: "clean-yes-ok",
        enters: ["cmd:known", "refusal:none"],
        history: { cmd: "clean", rest: ["--yes"] },
      },
    ],
  },
  states: ["cmd:unknown-or-proto", "cmd:known", "refusal:none", "refusal:unknown", "refusal:problems"],
  model: (h) => modelFlags(h.cmd, h.rest),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (h, observe) => {
        const asked = flagsOf(h.cmd, [...h.rest]);
        const refusal = refusalOf(h.cmd, asked);
        observe("reach", Object.hasOwn(TAKES, h.cmd) ? "cmd:known" : "cmd:unknown-or-proto");
        observe("reach", asked.unknown.length ? "refusal:unknown" : asked.problems.length ? "refusal:problems" : "refusal:none");
        observe("result", { asked, refusal });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint === "result")?.value;
    return differs("cli-flags-contract", "result", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "proto-cmd-treated-as-known-caught",
      law: "cli-flags-contract",
      history: "prototype-command-constructor",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result"
            ? {
                ...o,
                value: {
                  asked: { help: false, unknown: ["--bogus"], problems: [], words: ["erga.example.com"] },
                  refusal: "bun erga constructor takes no --bogus. Nothing ran.",
                },
              }
            : o
        ),
    },
  ],
});

// ================================================================ 3. Keep-Last Retention & Path Safety (`deploy/pipeline/keep-last.ts`)

const KeepLastHistorySchema = Schema.Struct({
  host: Schema.Literals(["erga.example.com", "127.0.0.1:8787/x", "..", ".", "", "../escape", "sub..host"]),
  versions: Schema.Array(Schema.Literals(["v10000000000", "v20000000000", "v30000000000", "../bad", ".hidden"])).check(
    Schema.isMinLength(2),
    Schema.isMaxLength(4)
  ),
  overlapAsset: Schema.Boolean,
  includeTraversalAsset: Schema.Boolean,
});

function makeAssetRelease(version: string, files: Record<string, string>): Release {
  return {
    version,
    built: "2026-12-01T00:00:00Z",
    worker: { name: "erga", compatibilityDate: "2026-11-01", env: {} },
    mainModule: "index.js",
    modules: {},
    assets: Object.fromEntries(Object.entries(files).map(([k, v]) => [k, new TextEncoder().encode(v)])),
    migrations: {},
  };
}

defineOracle({
  id: "deploy-keep-last-retention",
  owns: ["deploy/pipeline/keep-last.ts"],
  law: {
    id: "keep-last-retention-and-containment",
    statement:
      "releasesDir always stays strictly inside <dir>/releases/; keepLast retains at most two release folders, never inherits transitively from 2 releases back, never overwrites own assets, and never deletes sibling files outside releases/.",
    authority: "deploy/pipeline/keep-last.ts",
  },
  arbitrary: Arbitrary.schema(KeepLastHistorySchema),
  histories: {
    fixedSeeds: [1717, 1818],
    runs: 30,
    fixed: [
      {
        name: "adversarial-dotdot-host-containment",
        enters: ["host:contained", "sentinel:intact"],
        history: {
          host: "..",
          versions: ["v10000000000", "v20000000000", "v30000000000"],
          overlapAsset: true,
          includeTraversalAsset: true,
        },
      },
      {
        name: "adversarial-dot-and-empty-host",
        enters: ["host:contained", "sentinel:intact"],
        history: {
          host: ".",
          versions: ["v10000000000", "v20000000000"],
          overlapAsset: false,
          includeTraversalAsset: false,
        },
      },
      {
        name: "normal-three-step-non-transitive-retention",
        enters: ["host:contained", "sentinel:intact", "kept:bounded"],
        history: {
          host: "erga.example.com",
          versions: ["v10000000000", "v20000000000", "v30000000000"],
          overlapAsset: true,
          includeTraversalAsset: true,
        },
      },
      {
        name: "malicious-version-names-ignored",
        enters: ["host:contained", "sentinel:intact"],
        history: {
          host: "erga.example.com",
          versions: ["../bad", ".hidden", "v10000000000"],
          overlapAsset: false,
          includeTraversalAsset: false,
        },
      },
    ],
  },
  states: ["host:contained", "sentinel:intact", "kept:bounded"],
  model: (h) => {
    const isNamed = (v: string) => /^[A-Za-z0-9_.-]+$/.test(v) && !v.startsWith(".");
    const safeHost = h.host.replace(/[^A-Za-z0-9_.-]/g, "_");
    const hostDirName = !safeHost || safeHost === "." || safeHost === ".." ? "_" : safeHost;
    // Simulate exact keepLast storage & output assets across the version sequence
    const stored = new Map<string, Record<string, string>>();
    let serving: string | null = null;
    const stepAssets: Array<Record<string, string>> = [];
    const logKinds: string[] = [];
    for (let i = 0; i < h.versions.length; i++) {
      const ver = h.versions[i]!;
      const own: Record<string, string> = {
        [`/_erga/app-${i}.js`]: `code-${i}`,
        [`/_erga/sub/chunk-${i}.js`]: `sub-${i}`,
        "/index.html": `html-${i}`,
      };
      if (h.overlapAsset) own["/_erga/shared.css"] = `css-${i}`;
      if (h.includeTraversalAsset) own["/_erga/../escape.txt"] = "bad";

      const kept: Record<string, string> = {};
      if (serving && isNamed(serving) && serving !== ver && stored.has(serving)) {
        for (const [p, val] of Object.entries(stored.get(serving)!)) {
          if (!(p in own)) kept[p] = val;
        }
        logKinds.push(`kept:${Object.keys(kept).length}:${serving}`);
      } else if (serving !== ver) {
        logKinds.push(serving ? `missing:${serving}` : "none-yet");
      }
      if (isNamed(ver)) {
        const ownHashed: Record<string, string> = {};
        for (const [p, val] of Object.entries(own)) {
          if (p.startsWith("/_erga/") && !p.includes("..")) ownHashed[p] = val;
        }
        stored.set(ver, ownHashed);
        for (const k of [...stored.keys()]) {
          if (k !== ver && k !== serving) stored.delete(k);
        }
      }
      stepAssets.push({ ...kept, ...own });
      serving = ver;
    }
    return {
      hostDirName,
      contained: true,
      sentinelAlive: true,
      ownWins: true,
      maxDirsAtMost2: true,
      storedKeys: [...stored.keys()].sort(),
      stepAssets,
      logKinds,
    };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (h, observe) => {
        const dir = mkdtempSync(join(tmpdir(), "erga-keeplast-oracle-"));
        try {
          const sentinelFile = join(dir, "config.json");
          writeFileSync(sentinelFile, '{"ok":true}');
          mkdirSync(join(dir, "releases"), { recursive: true });
          const siblingHostDir = join(dir, "releases", "other-host.example.com");
          mkdirSync(siblingHostDir, { recursive: true });
          writeFileSync(join(siblingHostDir, "marker"), "keep");

          const rDir = releasesDir(dir, h.host);
          const relFromReleases = relative(resolve(dir, "releases"), resolve(rDir));
          const contained =
            relFromReleases.length > 0 &&
            relFromReleases !== "." &&
            relFromReleases !== ".." &&
            !relFromReleases.startsWith("../") &&
            !relFromReleases.includes("/");
          if (contained) observe("reach", "host:contained");

          const wk = withKept(makeAssetRelease("v10000000000", { "/_erga/own.js": "OWN" }), {
            "/_erga/own.js": new TextEncoder().encode("OLD"),
            "/_erga/prev.js": new TextEncoder().encode("PREV"),
          });
          const ownWins =
            new TextDecoder().decode(wk.assets["/_erga/own.js"]) === "OWN" &&
            new TextDecoder().decode(wk.assets["/_erga/prev.js"]) === "PREV";

          let serving: string | null = null;
          let maxDirs = 0;
          const stepAssets: Array<Record<string, string>> = [];
          const logKinds: string[] = [];

          for (let i = 0; i < h.versions.length; i++) {
            const ver = h.versions[i]!;
            const assets: Record<string, string> = {
              [`/_erga/app-${i}.js`]: `code-${i}`,
              [`/_erga/sub/chunk-${i}.js`]: `sub-${i}`,
              "/index.html": `html-${i}`,
            };
            if (h.overlapAsset) assets["/_erga/shared.css"] = `css-${i}`;
            if (h.includeTraversalAsset) assets["/_erga/../escape.txt"] = "bad";

            const out = keepLast(makeAssetRelease(ver, assets), { dir, host: h.host, serving }, (line) => {
              const mKept = /The release keeps (\d+) files of the release before \(([^)]+)\)/.exec(line);
              if (mKept) logKinds.push(`kept:${mKept[1]}:${mKept[2]}`);
              else if (line.includes("has no copy of the files of release")) logKinds.push(`missing:${serving}`);
              else if (line.includes("runs no release yet")) logKinds.push("none-yet");
              else logKinds.push(`other:${line}`);
            });

            stepAssets.push(
              Object.fromEntries(
                Object.entries(out.assets)
                  .sort(([a], [b]) => a.localeCompare(b))
                  .map(([k, v]) => [k, new TextDecoder().decode(v)])
              )
            );
            if (existsSync(rDir)) {
              const count = readdirSync(rDir).length;
              if (count > maxDirs) maxDirs = count;
            }
            serving = ver;
          }

          const sentinelAlive = existsSync(sentinelFile) && existsSync(join(siblingHostDir, "marker"));
          if (sentinelAlive) observe("reach", "sentinel:intact");
          if (maxDirs <= 2) observe("reach", "kept:bounded");

          observe("retention", {
            hostDirName: relFromReleases,
            contained,
            sentinelAlive,
            ownWins,
            maxDirsAtMost2: maxDirs <= 2,
            storedKeys: existsSync(rDir) ? readdirSync(rDir).sort() : [],
            stepAssets,
            logKinds,
          });
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint === "retention")?.value;
    return differs("keep-last-retention-and-containment", "retention", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "dotdot-host-escape-caught",
      law: "keep-last-retention-and-containment",
      history: "adversarial-dotdot-host-containment",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "retention" ? { ...o, value: { ...(o.value as Record<string, boolean>), contained: false } } : o
        ),
    },
  ],
});
