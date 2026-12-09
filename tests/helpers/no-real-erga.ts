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

import { dirname, join, resolve } from "node:path";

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
