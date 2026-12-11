// Before unit tests (bunfig.toml) and oracle mutation runs (dev/oracles/gaps-preload.ts):
// tests never write to the main clone's real .erga/ instance state (config.json, secrets.json,
// releases/, aws/). Setting ERGA_NO_REAL_ERGA makes deploy/root.ts forbidRealErga refuse any
// write targeting that path, even when a gaps.ts mutant bypasses --dry-run or a guard.
//
// Trap: a worktree shares the main clone's .erga/ (deploy/cli/config.ts, ergaDir). Any test or
// gaps.ts mutant that runs setup/deploy code against DIR instead of a temp dir will silently
// overwrite real config.json and secrets.json unless blocked here.
// Trap: never import deploy/ modules here — gaps-preload.ts loads this file before registering
// its Bun.plugin mutator, so any deploy/ module imported here would bypass mutation instrumentation.

import { afterAll } from "bun:test";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { ownTemp } from "../../dev/own-temp.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../..");

function findRealErga(): string | null {
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_COMMON_DIR;
  delete env.GIT_WORK_TREE;
  const r = Bun.spawnSync(["git", "rev-parse", "--path-format=absolute", "--git-common-dir"], {
    cwd: REPO_ROOT,
    env,
    stdout: "pipe",
    stderr: "ignore",
  });
  if (r.exitCode !== 0) return null;
  const common = r.stdout.toString().trim();
  return common ? resolve(join(dirname(common), ".erga")) : null;
}

if (!process.env.ERGA_NO_REAL_ERGA) {
  const dir = findRealErga();
  if (dir) process.env.ERGA_NO_REAL_ERGA = dir;
}

// Nor the machine's temp folder, where the gates keep their logs (dev/workflow/test-run.ts: erga-tests-<tree>.log): a
// test that runs the gate on the clone's own tree with a fake suite wrote "FAILED (1 s)" over a passed gate's log.
// Tests get a temp folder of their own; ERGA_GATE_TMPDIR is the machine's. It goes at the end: `bun test` fires no
// "exit", so after its last file; a gaps.ts worker, killed, leaves it to the next process (dev/own-temp.ts).
if (!process.env.ERGA_GATE_TMPDIR) {
  process.env.ERGA_GATE_TMPDIR = tmpdir();
  const own = ownTemp(tmpdir(), "erga-unit-");
  process.env.TMPDIR = own.dir;
  process.on("exit", own.gone);
  try {
    afterAll(own.gone);
  } catch {
    // Not under `bun test` (a gaps.ts worker): "exit" removes it.
  }
}
