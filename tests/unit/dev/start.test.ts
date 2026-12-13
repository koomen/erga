// bun start (dev/start.ts): what stops it before anything starts.

import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../../..");

test("the dev server does not start as a reserved DEV_LOGIN: it says what the name reads as, and where to change it", () => {
  const dir = mkdtempSync(join(tmpdir(), "erga-start-"));
  try {
    writeFileSync(join(dir, ".dev.vars"), "DEV_LOGIN=Adm1n\nSESSION_SECRET=0\n");
    // (Its own state, and a time limit: a start that goes on would be a server on this checkout's state.)
    const run = Bun.spawnSync([process.execPath, "dev/start.ts", "--no-open"], {
      cwd: ROOT,
      env: { ...process.env, ERGA_ENV_DIR: dir, ERGA_STATE_DIR: dir },
      timeout: 10_000,
    });
    expect([run.exitCode, run.stderr.toString().trim()]).toEqual([
      2,
      `"adm1n" reads as "admin", which is reserved: choose another. Change DEV_LOGIN in ${join(dir, ".dev.vars")}.`,
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
