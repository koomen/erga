// The tests leave nothing in the temp folder (dev/own-temp.ts, tests/helpers/no-real-erga.ts): `bun test` fires no
// "exit", so each test process left its own folder there, and the machine's temp folder held 358,649 entries
// (2026-12-11).

import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { ROOT } from "../../../deploy/root";
import { ownTemp } from "../../../dev/own-temp";

test("a bun test process leaves nothing in the temp folder, with what its test made and did not remove", () => {
  const machine = mkdtempSync(join(tmpdir(), "machine-"));
  const file = join(mkdtempSync(join(tmpdir(), "file-")), "leaves.test.ts");
  writeFileSync(
    file,
    `import { test } from "bun:test"; import { mkdtempSync, writeFileSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path";
test("leaves a folder", () => writeFileSync(join(mkdtempSync(join(tmpdir(), "erga-left-")), "f"), "x"));`
  );
  const env: Record<string, string | undefined> = { ...process.env, TMPDIR: machine, ERGA_GATE_TMPDIR: undefined };
  const r = Bun.spawnSync(["bun", "test", file], { cwd: ROOT, env, stdout: "pipe", stderr: "pipe" });
  expect(r.exitCode, r.stderr.toString()).toBe(0);
  expect(readdirSync(machine)).toEqual([]);
});

test("a killed process's folder goes at the next start of one with the same prefix; a running one's stays", () => {
  const root = mkdtempSync(join(tmpdir(), "own-"));
  const dead = Bun.spawnSync(["true"]).pid;
  for (const pid of [dead, process.ppid]) mkdirSync(join(root, `erga-x-${pid}-abcdef`));
  mkdirSync(join(root, "erga-y-1-abcdef"));
  const own = ownTemp(root, "erga-x-");
  expect(readdirSync(root).sort()).toEqual([`erga-x-${process.ppid}-abcdef`, basename(own.dir), "erga-y-1-abcdef"].sort());
  own.gone();
  expect(existsSync(own.dir)).toBe(false);
});
