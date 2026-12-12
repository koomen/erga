// gaps.ts plants no fault in deploy code outside the sandbox (dev/oracles/deploy-sandbox.ts): a fault there can ask
// the real network or read a real login. The sandbox is known by a file that it keeps from being read.

import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { refusal } from "../../../dev/oracles/deploy-sandbox";

const ORACLE = "dev/oracles/api/api.oracle.test.ts";
const denied = () => {
  throw Object.assign(new Error("not permitted"), { code: "EPERM" });
};
const missing = () => {
  throw Object.assign(new Error("no such file"), { code: "ENOENT" });
};

test("a file of deploy/ or an oracle of dev/oracles/deploy/ is refused where no sandbox denies the probe", () => {
  expect(refusal(["server/api.ts"], ORACLE, undefined)).toBeNull();
  expect(refusal([], ORACLE, undefined)).toBeNull();
  for (const [files, oracle] of [
    [["deploy/audit.ts"], ORACLE],
    [["server/api.ts", resolve(import.meta.dir, "../../../deploy/own/flow.ts")], ORACLE],
    [["gate/build.ts"], "dev/oracles/deploy/deploy.oracle.test.ts"],
    [[], "dev/oracles/deploy/deploy.oracle.test.ts"],
  ] as const) {
    expect(refusal([...files], oracle, undefined)).toContain("deploy-sandbox.ts");
    // The variable alone is no sandbox: the file is read, or is not there.
    expect(refusal([...files], oracle, "/probe", () => "x")).toContain("deploy-sandbox.ts");
    expect(refusal([...files], oracle, "/probe", missing)).toContain("deploy-sandbox.ts");
    expect(refusal([...files], oracle, "/probe", denied)).toBeNull();
  }
});

test("gaps.ts stops at once for a deploy file outside the sandbox", async () => {
  // (Files that are not there: were the refusal gone, the run would fail on them and plant nothing.)
  const { ERGA_DEPLOY_SANDBOX: _, ...env } = process.env;
  const p = Bun.spawn(["bun", "dev/oracles/gaps.ts", "deploy/no-such-file.ts", "--oracle", "dev/oracles/deploy/no-such.oracle.test.ts"], {
    cwd: resolve(import.meta.dir, "../../.."),
    env,
    stdout: "ignore",
    stderr: "pipe",
  });
  const [code, err] = await Promise.all([p.exited, new Response(p.stderr).text()]);
  expect(err).toContain("gaps.ts plants no fault in deploy code outside the sandbox");
  expect(code).toBe(2);
});
