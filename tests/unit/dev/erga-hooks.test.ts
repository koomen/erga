// The pre-push hook: `bun install` (dev/workflow/prepare.ts) turns it on in a clone only, and then a plain git push to
// main stops while a feature branch goes through.

import { expect, test } from "bun:test";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type Checkout, setsHooksPath } from "../../../dev/workflow/prepare";

const ROOT = join(import.meta.dir, "../../..");

test("prepare sets core.hooksPath only in a clone's top folder, with the hook, when nobody set it", () => {
  const clone: Checkout = { gitDir: "/r/.git", commonDir: "/r/.git", toplevel: "/r", dir: "/r", hooksPath: "", hook: true };
  expect(setsHooksPath(clone)).toBe(true);
  expect(setsHooksPath({ ...clone, gitDir: null })).toBe(false); // a tarball, or CI without .git
  expect(setsHooksPath({ ...clone, gitDir: "/r/.git/worktrees/w", dir: "/w", toplevel: "/w" })).toBe(false); // a linked worktree
  expect(setsHooksPath({ ...clone, dir: "/r/vendor/erga" })).toBe(false); // a copy inside another repository
  expect(setsHooksPath({ ...clone, hook: false })).toBe(false);
  expect(setsHooksPath({ ...clone, hooksPath: ".husky" })).toBe(false); // someone else's hooks
  expect(setsHooksPath({ ...clone, hooksPath: "dev/workflow/hooks" })).toBe(false); // on already
});

test("after prepare, a plain git push to main stops and a feature branch goes through", () => {
  const tmp = mkdtempSync(join(tmpdir(), "erga-hooks-"));
  try {
    const env = { ...process.env, ERGA_CLI_PUSH: "", PATH: `${dirname(process.execPath)}:${process.env.PATH}` };
    const run = (cwd: string, ...cmd: string[]) => {
      const r = Bun.spawnSync(cmd, { cwd, env, stdout: "pipe", stderr: "pipe" });
      return { code: r.exitCode, out: r.stdout.toString().trim(), err: r.stderr.toString() };
    };
    const repo = join(tmp, "repo");
    mkdirSync(join(repo, "dev/workflow/hooks"), { recursive: true });
    for (const f of ["dev/workflow/hooks/pre-push", "dev/workflow/pre-push.ts", "dev/workflow/rules.ts", "dev/workflow/prepare.ts"])
      copyFileSync(join(ROOT, f), join(repo, f));
    chmodSync(join(repo, "dev/workflow/hooks/pre-push"), 0o755);
    run(tmp, "git", "init", "-q", "--bare", "remote.git");
    run(repo, "git", "init", "-q", "-b", "work");
    run(repo, "git", "add", "-A");
    run(repo, "git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "c");

    // A linked worktree leaves the shared config alone; the clone sets it.
    run(repo, "git", "worktree", "add", "-q", join(tmp, "wt"));
    expect(run(join(tmp, "wt"), "bun", "dev/workflow/prepare.ts").code).toBe(0);
    expect(run(repo, "git", "config", "--get", "core.hooksPath").out).toBe("");
    expect(run(repo, "bun", "dev/workflow/prepare.ts").code).toBe(0);
    expect(run(repo, "git", "config", "--get", "core.hooksPath").out).toBe("dev/workflow/hooks");

    const main = run(repo, "git", "push", join(tmp, "remote.git"), "HEAD:main");
    expect(main.code).not.toBe(0);
    expect(main.err).toContain("erga: Don't push to main directly");
    expect(run(repo, "git", "push", join(tmp, "remote.git"), "HEAD:my-feature").code).toBe(0);

    // Outside a git checkout, prepare does nothing and does not fail.
    expect(run(tmp, "bun", join(repo, "dev/workflow/prepare.ts")).code).toBe(0);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
