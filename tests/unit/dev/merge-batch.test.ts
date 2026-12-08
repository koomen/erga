// `bun erga merge a b c` (dev/workflow/merge.ts), on a real origin and clone, with a fake suite: one commit for each
// branch, one run of the tests and one push of main for all, and no deploy; a branch that conflicts stays out; when the
// tests fail, the branches go one by one and the one that fails stays out; a tree that the tests ran on before (the
// ops page's run for the branch's row) runs no test, and a failed run refuses the merge with the tests' names. The
// gate's run is the suite's one run for a change: under the tests' lock, on the tree that the push puts on main.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeConfig } from "../../../deploy/cli/config";
import { TAKES } from "../../../deploy/cli/flags";
import { lockPath } from "../../../dev/workflow/jobs";
import { testRun, readRuns, type Suite, treeOf } from "../../../dev/workflow/test-run";
import { mergeTree } from "../../../deploy/cli/observe";
import { mergeBranches } from "../../../dev/workflow/merge";
import { gitWorld, sh } from "../../helpers/git-world.ts";
import { quietConsole } from "../../helpers/quiet.ts";

quietConsole();

let tmp = "";
let clone = "";
let dir = "";
let base = "";
const run = (...cmd: string[]) => sh(clone, ...cmd);
/** A branch from main's first commit with one commit that writes `files`, pushed to origin. */
const branch = (name: string, files: Record<string, string>) => {
  run("git", "checkout", "-q", "--detach", base);
  for (const [f, text] of Object.entries(files)) writeFileSync(join(clone, f), text);
  run("git", "add", "-A");
  run("git", "commit", "-q", "-m", `${name}: its first commit`);
  run("git", "push", "-q", "origin", `HEAD:refs/heads/${name}`);
};
const onOrigin = () =>
  run("git", "ls-remote", "--heads", "origin")
    .split("\n")
    .map((l) => l.split("refs/heads/")[1])
    .sort();
/** The subjects of the commits from main's first commit to `sha`, oldest first. */
const subjects = (sha: string) => run("git", "log", "--reverse", "--format=%s", `${base}..${sha}`).split("\n");

// The fake suite: a test fails where a file bad.txt is.
let tests = 0;
let lines: string[] = [];
/** main on origin now. */
const pushed = () => run("git", "ls-remote", "origin", "refs/heads/main").split(/\s/)[0];
const BROKEN = { run: { results: [{ file: "tests/e2e/full/bad.e2e.ts", titlePath: ["bad.txt breaks it"], status: "failed" }] } };
const suite: Suite = (at, log) => {
  tests++;
  const bad = existsSync(join(at, "bad.txt"));
  writeFileSync(log, bad ? "FAILED (1 s)\n" : "all passing (1 s)\n");
  return bad ? BROKEN : null;
};
const merge = (...names: string[]) =>
  mergeBranches({ dir, clone, merges: names.map((b) => ({ branch: b })), print: (l) => void lines.push(l), suite });

beforeEach(() => {
  ({ top: tmp, clone, base } = gitWorld("erga-batch-"));
  dir = join(tmp, ".erga");
  writeConfig(dir, {
    instances: [
      {
        host: "staging.example.com",
        repo: "example.com/team/erga",
        branch: "main",
        account: "acc",
        worker: "erga-staging",
        database: "erga-staging",
        app: { kind: "workers.dev" },
        pages: { kind: "zone", zoneName: "example-pages.com" },
        vars: {},
      },
    ],
  });
  run("git", "config", "user.name", "t");
  run("git", "config", "user.email", "t@t");
  tests = 0;
  lines = [];
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

test("many branches: one commit for each, one test run, one push of main, and no deploy", async () => {
  branch("a", { "a.txt": "a\n" });
  branch("b", { "b.txt": "b\n" });
  branch("c", { "c.txt": "c\n" });
  const r = await mergeBranches({
    dir,
    clone,
    merges: [{ branch: "a" }, { branch: "b", message: "B does its task" }, { branch: "c" }],
    print: (l) => void lines.push(l),
    suite,
  });
  expect(r.left).toEqual([]);
  expect(r.merged.map((m) => m.branch)).toEqual(["a", "b", "c"]);
  const tip = r.merged[2].sha;
  expect(subjects(tip)).toEqual(["a: its first commit", "B does its task", "c: its first commit"]);
  expect([tests, pushed()]).toEqual([1, tip]);
  // main takes only a commit whose tree has a passed run, and the merged branches leave GitHub. The merge deploys
  // nothing, and its job is main's. (What comes of the commit is the watch's, after it: tests/unit/deploy/release-status.test.ts.)
  expect(lines.some((l) => l.startsWith("Deploy"))).toBe(false);
  expect(readdirSync(join(dir, "jobs")).filter((f) => f.endsWith(".jsonl") && f.includes("-main-")).length).toBe(1);
  expect(readRuns(dir).map((x) => [x.tree, x.state, x.what])).toEqual([
    [treeOf(clone, tip)!, "passed", `a, b, c on main ${base.slice(0, 7)}`],
  ]);
  expect(onOrigin()).toEqual(["main"]);
});

test("a branch that conflicts stays out, and the run names it", async () => {
  branch("a", { "shared.txt": "from a\n" });
  branch("clash", { "shared.txt": "from clash\n" });
  branch("c", { "c.txt": "c\n" });
  const r = await merge("a", "clash", "c");
  expect(r.merged.map((m) => m.branch)).toEqual(["a", "c"]);
  expect(r.left.map((l) => l.branch)).toEqual(["clash"]);
  expect(r.left[0].why).toContain("clash conflicts with main in shared.txt");
  expect(subjects(pushed())).toEqual(["a: its first commit", "c: its first commit"]);
  expect([tests, pushed()]).toEqual([1, r.merged[1].sha]);
  expect(onOrigin()).toEqual(["clash", "main"]);
});

test("the tests fail: the branches go one by one, and the one that fails stays out", async () => {
  branch("a", { "a.txt": "a\n" });
  branch("bad", { "bad.txt": "bad\n" });
  branch("c", { "c.txt": "c\n" });
  const r = await merge("a", "bad", "c");
  expect(r.merged.map((m) => m.branch)).toEqual(["a", "c"]);
  expect(r.left.map((l) => l.branch)).toEqual(["bad"]);
  expect(r.left[0].why).toContain("1 test failed on bad on main");
  expect(r.left[0].why).toContain("\n  tests/e2e/full/bad.e2e.ts: bad.txt breaks it");
  // One run for the batch, then one for each branch; still one push, of a commit without the bad branch.
  expect([tests, pushed()]).toEqual([4, r.merged[1].sha]);
  expect(subjects(pushed())).toEqual(["a: its first commit", "c: its first commit"]);
  expect(run("git", "ls-tree", "--name-only", pushed())).not.toContain("bad.txt");
  expect(onOrigin()).toEqual(["bad", "main"]);
});

test("no branch merges: main stays, and the error says why", async () => {
  branch("bad", { "bad.txt": "bad\n" });
  await expect(merge("bad")).rejects.toThrow("Fix it on bad, push it, and merge again.");
  await expect(merge("nope")).rejects.toThrow("There is no branch nope on GitHub");
  expect(pushed()).toBe(base);
  expect(onOrigin()).toEqual(["bad", "main"]);
});

test("the gate before the merge: a branch whose merge passed before merges with no test run, and a failed one is refused", async () => {
  branch("a", { "a.txt": "a\n" });
  branch("bad", { "bad.txt": "bad\n" });
  // The ops page's runs, for each branch's row: the tree of its merge onto main.
  const row = (name: string) =>
    testRun({
      dir,
      clone,
      tree: mergeTree("origin/main", `origin/${name}`, clone).tree!,
      what: name,
      branch: name,
      log: () => {},
      suite,
    });
  expect([(await row("a")).state, (await row("bad")).state, tests]).toEqual(["passed", "failed", 2]);
  // The failed branch: the merge names its failed test, and runs nothing.
  await expect(merge("bad")).rejects.toThrow("1 test failed on bad on main");
  await expect(merge("bad")).rejects.toThrow("tests/e2e/full/bad.e2e.ts: bad.txt breaks it");
  // The passed branch: the merge's commit has the tree of its row's run.
  const r = await merge("a");
  expect([r.merged.map((m) => m.branch), tests, pushed()]).toEqual([["a"], 2, r.merged[0].sha]);
  // Main moved: the other branch's merge is a new tree, with no record. Its merge runs the tests itself.
  branch("c", { "c.txt": "c\n" });
  expect((await merge("c")).merged.length).toBe(1);
  expect(tests).toBe(3);
});

test("the gate runs the suite one time, under the tests' lock, on the tree that the push puts on main; nothing skips it", async () => {
  branch("a", { "a.txt": "a\n" });
  const seen: string[] = [];
  const watched: Suite = (at, log) => {
    seen.push(`${existsSync(lockPath(dir, "tests"))} ${sh(at, "git", "rev-parse", "HEAD^{tree}")}`);
    return suite(at, log);
  };
  const r = await mergeBranches({ dir, clone, merges: [{ branch: "a" }], print: (l) => void lines.push(l), suite: watched });
  expect(pushed()).toBe(r.merged[0].sha);
  expect(seen).toEqual([`true ${treeOf(clone, pushed())}`]);
  expect(existsSync(lockPath(dir, "tests"))).toBe(false);
  // main has only a commit whose tree has a passed record, and no argument of the command leaves the gate out.
  expect(readRuns(dir).map((x) => [x.tree, x.state])).toEqual([[treeOf(clone, pushed())!, "passed"]]);
  expect(TAKES.merge).toEqual({ options: ["-m"], many: ["-m"], words: Infinity });
  // A run that does not end with a pass, whatever it says: no record that passed, and no push.
  branch("b", { "b.txt": "b\n" });
  const silent: Suite = (_, log) => (writeFileSync(log, ""), null);
  await expect(mergeBranches({ dir, clone, merges: [{ branch: "b" }], print: () => {}, suite: silent })).rejects.toThrow(
    "The tests failed on b on main"
  );
  expect(pushed()).toBe(r.merged[0].sha);
});
