// AWS machine scripts and live-release reader (deploy/hosts/aws/machine.ts, deploy/cli/running.ts).
// Nothing real is touched: fake binaries and a fake AWS CLI function only.

import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AwsEntry } from "../../../deploy/cli/config";
import { instanceReader } from "../../../deploy/cli/running";
import type { Aws } from "../../../deploy/hosts/aws/cli";
import { liveOnAws } from "../../../deploy/hosts/aws/deploy";
import { liveParam } from "../../../deploy/hosts/aws/deployer/aws";
import { deployScript, factsScript, healthScript, paramPath, provisionScript, sqlScript } from "../../../deploy/hosts/aws/machine";

const ADMIN_SQL = "SELECT 'admin:' || login AS who FROM users WHERE role = 'admin' LIMIT 1";
const adminIn = (out: string) => /admin:([^\s"'|,]+)/.exec(out)?.[1] ?? null;

test("the machine reads its secrets by the path its role allows; the first release loads the Worker before the migrations", () => {
  const script = deployScript({ bucket: "bucket", region: "us-west-2", stack: "erga", version: "v1" });
  // The first release: celld's node has no lease before it has a deployment, and the migrations need that node.
  const at = script.indexOf('if [ -s "$live/nodes.txt" ]; then');
  expect(script).toContain("aws s3 ls s3://bucket/fleet/nodes/");
  const [later, first] = script.slice(at, script.indexOf("\nfi\n", at)).split("\nelse\n");
  expect(later.indexOf("\n  migrate")).toBeLessThan(later.indexOf("\n  load"));
  expect(first.indexOf("  load")).toBeLessThan(first.indexOf("\n  migrate"));
  expect([later.indexOf("\n  migrate"), first.indexOf("  load")].every((i) => i >= 0)).toBe(true);
  expect(script).toContain("aws ssm get-parameters-by-path --path /erga/erga --with-decryption");
});

test("celld has a listener of its own on the loopback, and the machine's setup fails when celld doesn't listen", () => {
  const script = provisionScript({ bucket: "bucket", region: "us-west-2" });
  expect(script).toContain("CELLD_ADDR=0.0.0.0:8080");
  expect(script).toContain("Environment=CELLD_INTERNAL_ADDR=127.0.0.1:");
  expect(script).toContain(`listens || { echo "celld doesn't start:`);
});

test("celld gives cells back at 40% of the machine's memory, and the ones nobody used for 10 minutes", () => {
  const script = provisionScript({ bucket: "bucket", region: "us-west-2" });
  const unit = script.slice(
    script.indexOf("cat > /etc/systemd/system/celld.service"),
    script.indexOf("cat > /etc/systemd/system/chrome.service")
  );
  expect(unit).toContain("\nEnvironment=CELLD_MAX_RSS_MB=$celld_mb\n");
  expect(unit.indexOf("CELLD_MAX_RSS_MB")).toBeLessThan(unit.indexOf("ExecStart=/usr/local/bin/celld"));
  // And gives back a cell nobody used for 10 minutes: else every cell since its start stays, and a deploy doubles them.
  expect(unit).toContain("\nEnvironment=CELLD_IDLE_EVICT_S=600\n");
  // The setup's own line, run on a t4g.small's /proc/meminfo: 1,885,000 kB.
  const line = script.split("\n").find((l) => l.startsWith("celld_mb="));
  const dir = mkdtempSync(join(tmpdir(), "erga-meminfo-"));
  writeFileSync(join(dir, "meminfo"), "MemTotal:        1885000 kB\nMemFree:          553000 kB\n");
  const run = Bun.spawnSync(["bash", "-c", `${line?.replace("/proc/meminfo", join(dir, "meminfo"))}; echo $celld_mb`]);
  expect(run.stdout.toString().trim()).toBe("736");
  // Setup writes the unit, then restarts celld with it.
  expect(script.indexOf("systemctl restart celld chrome")).toBeGreaterThan(script.indexOf("cat > /etc/systemd/system/celld.service"));
});

test("a deploy again of the same release runs this deploy's settings, not those of the release the machine ran before", () => {
  const dir = mkdtempSync(join(tmpdir(), "erga-machine-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  // The machine's commands, faked: the bucket gives release.tgz, celld keeps the settings it loaded.
  const tool = (name: string, body: string) => writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  tool(
    "aws",
    `case "$1 $2" in
  "s3 cp") if [ "$4" = - ]; then cat "$FAKE/release.tgz"; else cat "$FAKE/release.tgz" > "$4"; fi ;;
  "s3 ls") echo node ;;
  "ssm get-parameters-by-path") echo '{"Parameters":[{"Name":"/erga/erga/SESSION_SECRET","Value":"s"}]}' ;;
esac`
  );
  tool("celld", `[ "$1" = deploy ] && cp wrangler.json "$FAKE/loaded.json"; true`);
  // The release answers its own health check on the loopback: healthy, as release v1, with the name of the load that celld got.
  tool(
    "curl",
    `python3 -c 'import json, os
upload = json.load(open(os.environ["FAKE"] + "/loaded.json"))["vars"]["ERGA_UPLOAD"]
print(json.dumps({"ok": True, "version": "v1", "upload": upload, "checks": {}}))'`
  );
  // (macOS's sed needs a suffix after -i.)
  tool(
    "sed",
    `if [ "$1" = -i ] && [ "$(uname)" = Darwin ]; then shift; exec ${Bun.which("sed")} -i '' "$@"; fi; exec ${Bun.which("sed")} "$@"`
  );
  const scriptOf = () =>
    deployScript({ bucket: "bucket", region: "us-west-2", stack: "erga", version: "v1" }).replaceAll("/var/lib/erga", join(dir, "state"));
  const run = (setting: string, script: string, more: Record<string, string> = {}) => {
    const release = join(dir, "release");
    mkdirSync(release, { recursive: true });
    writeFileSync(join(release, "wrangler.json"), JSON.stringify({ vars: { A_SETTING: setting } }));
    Bun.spawnSync(["tar", "-czf", join(dir, "release.tgz"), "-C", release, "."]);
    rmSync(join(dir, "loaded.json"), { force: true });
    return Bun.spawnSync(["bash", "-c", script], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE: dir, ...more },
    });
  };
  const deploy = (setting: string, script = scriptOf(), more: Record<string, string> = {}) => {
    const r = run(setting, script, more);
    expect([r.exitCode, r.stderr.toString()]).toEqual([0, ""]);
    // Each load has a name of its own, which the health check wants (tests/unit/deploy/aws-deployer.test.ts): the rest is the release's.
    const { ERGA_UPLOAD, ...vars } = JSON.parse(readFileSync(join(dir, "loaded.json"), "utf8")).vars;
    expect(ERGA_UPLOAD).toMatch(/^[0-9a-f]{32}$/);
    return vars;
  };
  try {
    expect(deploy("old")).toEqual({ A_SETTING: "old", SESSION_SECRET: "s" });
    expect(deploy("new")).toEqual({ A_SETTING: "new", SESSION_SECRET: "s" });
    expect(scriptOf()).toContain("health() { curl -sS -m 10 localhost:8080/api/health 2>/dev/null; }");
    expect(healthScript()).toBe("curl -sS -m 10 localhost:8080/api/health 2>/dev/null || true");
    // A stray GATE_KEY in the machine's environment is not loaded into the release.
    expect(deploy("new", scriptOf(), { GATE_KEY: "stray" })).toEqual({ A_SETTING: "new", SESSION_SECRET: "s" });
    expect(readFileSync(join(dir, "state", "deployed"), "utf8")).toBe("v1\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("what an instance on AWS runs, and its health: the parameter that each deploy and rollback writes, and the machine's own check", async () => {
  // Not in the stack's folder: the machine loads every parameter of that folder into the Worker's settings.
  expect(liveParam("erga")).toBe("/erga-live/erga");
  expect(liveParam("erga").startsWith(paramPath("erga"))).toBe(false);
  const calls: string[] = [];
  let live: string | null = null;
  // What the server answers the machine on the loopback (GET /api/health), or nothing.
  let report = JSON.stringify({ ok: true, version: "abc123def456", checks: { db: { ok: true } } });
  const fake: Aws = async (...args) => {
    calls.push(args.slice(0, 2).join(" "));
    const op = args[1];
    if (op == "send-command") {
      // The machine's command is the health check, and nothing else.
      expect(JSON.parse(args[args.indexOf("--parameters") + 1]).commands).toEqual([healthScript()]);
      return { Command: { CommandId: "c-1" } } as never;
    }
    if (op == "get-command-invocation") return { Status: "Success", StandardOutputContent: report, StandardErrorContent: "" } as never;
    if (op != "get-parameter") throw new Error(`aws ${args.slice(0, 2).join(" ")} failed: not faked`);
    expect(args.slice(2)).toEqual(["--name", "/erga-live/erga-example-com"]);
    if (!live)
      throw new Error("aws ssm get-parameter failed: An error occurred (ParameterNotFound) when calling the GetParameter operation: ");
    return { Parameter: { Value: live } } as never;
  };
  expect(await liveOnAws(fake, "erga-example-com")).toBeNull();
  const entry: AwsEntry = {
    host: "erga.example.com",
    repo: "github.com/example/erga",
    branch: "main",
    profile: "work",
    aws: {
      account: "123456789012",
      region: "eu-west-1",
      stack: "erga-example-com",
      bucket: "b",
      machine: "i-1",
      app: "erga.example.com",
      pages: { kind: "domain", domain: "example-pages.com" },
    },
    vars: {},
  };
  const places: string[] = [];
  const ask = instanceReader({ aws: (where) => (places.push(`${where.profile} in ${where.region}`), fake) });
  // Before the first deploy with this code: no record, and the answer says what makes one.
  expect(await ask(entry)).toEqual({ version: null, error: "no release on record yet: bun erga deploy erga.example.com", healthy: true });
  live = "abc123def456";
  expect(await ask(entry)).toEqual({ version: "abc123def456", healthy: true });
  expect(places.at(-1)).toBe("work in eu-west-1");
  // Only AWS's API was asked: the parameter, and one command on the machine.
  expect([...new Set(calls)].sort()).toEqual(["ssm get-command-invocation", "ssm get-parameter", "ssm send-command"]);
  // The server's own report says a check fails; it runs another release; it gives no report.
  report = JSON.stringify({ ok: false, version: "abc123def456", checks: { documents: { ok: false, error: "no host" } } });
  expect(await ask(entry)).toEqual({ version: "abc123def456", healthy: false, health: "documents: no host" });
  report = JSON.stringify({ ok: true, version: "000000000000", checks: {} });
  expect(await ask(entry)).toEqual({ version: "abc123def456", healthy: false, health: "it runs 000000000000" });
  report = "";
  expect(await ask(entry)).toEqual({ version: "abc123def456", healthy: null, health: "the machine's server gave no health report" });
  // An AWS error is the answer's error.
  const broken = instanceReader({ aws: () => async () => Promise.reject(new Error("aws ssm get-parameter failed: ExpiredToken")) });
  expect((await broken(entry)).error).toBe("aws ssm get-parameter failed: ExpiredToken");
  // With expectVersion (watchRelease polling), SSM health checks are skipped while liveParam is still on an older release.
  calls.length = 0;
  report = JSON.stringify({ ok: true, version: "def456abc123", checks: { db: { ok: true } } });
  const polling = instanceReader({ aws: () => fake, expectVersion: "def456abc1230000000000000000000000000000" });
  expect(await polling(entry)).toEqual({ version: "abc123def456", healthy: null });
  expect(calls).toEqual(["ssm get-parameter"]);
  live = "def456abc123";
  expect(await polling(entry)).toEqual({ version: "def456abc123", healthy: true });
  expect(calls).toContain("ssm send-command");
});

test("on the machine: a release's deploy facts for bun erga register, and setup's look for an admin in the database", () => {
  const dir = mkdtempSync(join(tmpdir(), "erga-machine-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const tool = (name: string, body: string) => writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  // The bucket gives the release that the machine's list names last; celld prints its command's rows as a table.
  tool("aws", `[ "$1 $2" = "s3 cp" ] && { echo "$3" > "$FAKE/asked"; cat "$FAKE/release.tgz"; }`);
  tool("celld", `echo "$@" > "$FAKE/celld"; printf '| who |\\n| admin:ada@example.com |\\n'`);
  const facts = { aws: { stack: "erga" }, vars: { A_SETTING: "p" } };
  const release = join(dir, "release");
  mkdirSync(release);
  writeFileSync(join(release, "wrangler.json"), JSON.stringify({ vars: { ERGA_DEPLOY: JSON.stringify(facts), SESSION_SECRET: "never" } }));
  Bun.spawnSync(["tar", "-czf", join(dir, "release.tgz"), "-C", release, "."]);
  mkdirSync(join(dir, "state"));
  writeFileSync(join(dir, "state", "deployed"), "v0\nv1\n");
  const run = (script: string) => {
    const r = Bun.spawnSync(["bash", "-c", script.replaceAll("/var/lib/erga", join(dir, "state"))], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE: dir },
    });
    expect([r.exitCode, r.stderr.toString()]).toEqual([0, ""]);
    return r.stdout.toString();
  };
  try {
    // The facts: one line of JSON, the release's ERGA_DEPLOY and nothing else of its settings.
    expect(JSON.parse(run(factsScript({ bucket: "bucket", region: "us-west-2", version: "v1" })))).toEqual(facts);
    expect(readFileSync(join(dir, "asked"), "utf8").trim()).toBe("s3://bucket/releases/v1.tgz");
    // The admin: the statement reaches celld whole, in the release that runs (the list's last), and its mark is read.
    const out = run(sqlScript({ bucket: "bucket", region: "us-west-2", sql: ADMIN_SQL }));
    expect(readFileSync(join(dir, "asked"), "utf8").trim()).toBe("s3://bucket/releases/v1.tgz");
    expect(readFileSync(join(dir, "celld"), "utf8").trim()).toBe(`d1 execute erga . --bucket s3://bucket/fleet --command ${ADMIN_SQL}`);
    expect(adminIn(out)).toBe("ada@example.com");
    // Once healthy.tgz is on disk, sqlScript and matching-version factsScript extract wrangler.json locally with zero S3 downloads.
    rmSync(join(dir, "asked"), { force: true });
    writeFileSync(join(dir, "state", "healthy.tgz"), readFileSync(join(dir, "release.tgz")));
    expect(adminIn(run(sqlScript({ bucket: "bucket", region: "us-west-2", sql: ADMIN_SQL })))).toBe("ada@example.com");
    expect(readFileSync(join(dir, "celld"), "utf8").trim()).toBe(`d1 execute erga . --bucket s3://bucket/fleet --command ${ADMIN_SQL}`);
    expect(JSON.parse(run(factsScript({ bucket: "bucket", region: "us-west-2", version: "v1" })))).toEqual(facts);
    expect(() => readFileSync(join(dir, "asked"))).toThrow();
    // Asking factsScript for a different version falls back to S3.
    expect(JSON.parse(run(factsScript({ bucket: "bucket", region: "us-west-2", version: "v0" })))).toEqual(facts);
    expect(readFileSync(join(dir, "asked"), "utf8").trim()).toBe("s3://bucket/releases/v0.tgz");
    // Once plain wrangler.json is cached beside healthy.tgz, sqlScript and matching-version factsScript read it directly (no tar or S3).
    rmSync(join(dir, "asked"), { force: true });
    rmSync(join(dir, "state", "healthy.tgz"), { force: true });
    writeFileSync(join(dir, "state", "wrangler.json"), readFileSync(join(release, "wrangler.json")));
    expect(adminIn(run(sqlScript({ bucket: "bucket", region: "us-west-2", sql: ADMIN_SQL })))).toBe("ada@example.com");
    expect(JSON.parse(run(factsScript({ bucket: "bucket", region: "us-west-2", version: "v1" })))).toEqual(facts);
    expect(() => readFileSync(join(dir, "asked"))).toThrow();
    // No admin: no row. celld's echo of the statement is not a row.
    expect(adminIn("| who |\n")).toBeNull();
    expect(adminIn(`Executing: ${ADMIN_SQL}`)).toBeNull();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
