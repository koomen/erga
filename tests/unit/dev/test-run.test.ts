// A run of the tests on a tree (dev/workflow/test-run.ts), on a real clone with a fake suite: its record under the tree,
// a tree that never runs twice, one run at a time, a failed run, and a run whose process is gone.

import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { failureOf } from "../../../deploy/cli/flow";
import { takeLock } from "../../../dev/workflow/jobs";
import { mergeTree } from "../../../deploy/cli/observe";
import {
  beforeTypingNote,
  beforeTypingOf,
  classifyGateFailure,
  isTimeLimitOnly,
  mainBeforeTyping,
  parseStepSeconds,
  telemetryPath,
  unitFailedOf,
} from "../../../dev/workflow/telemetry";
import {
  canSkipBrowserTests,
  failedOf,
  NON_RUNTIME_PATH,
  readRuns,
  runPath,
  type Suite,
  testRun,
  treeOf,
} from "../../../dev/workflow/test-run";
import { scratchRoot } from "../../../deploy/root";
import { commit, gitWorld, sh } from "../../helpers/git-world.ts";
import { runOf } from "../../helpers/pass.ts";

/** A clone whose origin has main (a.txt) and a branch `feature` with one more file. */
function world() {
  const { clone, base: main } = gitWorld("erga-testrun-");
  sh(clone, "git", "switch", "--quiet", "-c", "feature");
  commit(clone, "b.txt", "two");
  sh(clone, "git", "push", "--quiet", "origin", "feature");
  return { clone, dir: join(clone, ".erga"), main, tree: mergeTree("origin/main", "origin/feature", clone).tree! };
}

const result = (status: string, title: string, selected = true) => ({
  file: "tests/e2e/smoke/a.e2e.ts",
  titlePath: ["group", title],
  status,
  selected,
});
const REPORT = {
  run: { results: [result("passed", "one"), result("failed", "two"), result("timedOut", "three"), result("skipped", "four", false)] },
};
const FAILED = ["tests/e2e/smoke/a.e2e.ts: group › two", "tests/e2e/smoke/a.e2e.ts: group › three"];
/** A suite that passes, and counts its runs. */
const passing = (count = { runs: 0 }): Suite & { count: { runs: number } } =>
  Object.assign((_: string, log: string) => (count.runs++, writeFileSync(log, "all passing (1 s)\n"), null), { count });

test("the failed tests of e2e's report, by file and title; a test that did not run does not count", () => {
  expect(failedOf(REPORT)).toEqual(FAILED);
  expect(failedOf(null)).toEqual([]);
});

test("a branch's merge runs in a folder of its own, under its tree; the same tree never runs again", async () => {
  const w = world();
  const s = passing();
  let during = "";
  const suite: Suite = (at, log) => {
    // The folder has the merge's files, on main's head; the record says running, with the branch.
    const r = readRuns(w.dir)[0];
    during = `${r.state} ${r.branch} ${readFileSync(join(at, "b.txt"), "utf8")} ${sh(at, "git", "rev-parse", "HEAD^") == w.main}`;
    // Not in a Mac's own temp folder, where each bun process of the suite is slow (deploy/root.ts).
    expect(dirname(at)).toBe(scratchRoot());
    return s(at, log);
  };
  const said: string[] = [];
  const o = { dir: w.dir, clone: w.clone, tree: w.tree, what: "feature on main", branch: "feature", log: (l: string) => said.push(l) };
  const r = await testRun({ ...o, suite });
  expect(during).toBe("running feature two true");
  expect([r.state, r.failed]).toEqual(["passed", []]);
  expect(JSON.parse(readFileSync(runPath(w.dir, w.tree), "utf8"))).toEqual(r);
  expect(said.at(-1)).toBe("PASS  The tests passed on feature on main.");
  // The scratch folder is gone, and the lock is free.
  expect(sh(w.clone, "git", "worktree", "list").split("\n").length).toBe(1);
  expect(existsSync(join(w.dir, "jobs", "tests.lock"))).toBe(false);
  // The merge's commit has the same tree: its run is this record, and the suite does not run.
  sh(w.clone, "git", "switch", "--quiet", "--detach", "origin/main");
  sh(w.clone, "git", "merge", "--quiet", "--squash", "origin/feature");
  sh(w.clone, "git", "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--quiet", "-m", "feature");
  expect(treeOf(w.clone, "HEAD")).toBe(w.tree);
  expect(await testRun({ ...o, commit: "HEAD", what: "the merged commit", suite })).toEqual(r);
  expect(s.count.runs).toBe(1);
});

test("a failed run names its failed tests and the end of the step that failed, and no second run makes it pass", async () => {
  const w = world();
  const out =
    "== unit tests: passed (9 s)\n\n== smoke run (tests/e2e/smoke)\n2 failed\n== smoke run (tests/e2e/smoke): FAILED (9 s)\n\nFAILED (20 s)\n";
  const suite: Suite = (_, log) => (writeFileSync(log, out), REPORT);
  const said: string[] = [];
  const o = { dir: w.dir, clone: w.clone, tree: w.tree, what: "feature", log: (l: string) => said.push(l) };
  const r = await testRun({ ...o, suite });
  expect([r.state, r.failed]).toEqual(["failed", FAILED]);
  expect(r.note).toBe("== smoke run (tests/e2e/smoke)\n2 failed\n== smoke run (tests/e2e/smoke): FAILED (9 s)\n\nFAILED (20 s)");
  expect(said.at(-1)).toBe(`FAIL  2 tests failed on feature. The log: ${r.log}`);
  expect((await testRun({ ...o, suite: passing() })).state).toBe("failed");
});

test("one run at a time: a second run waits for the lock, and takes the record that came while it waited", async () => {
  const w = world();
  const s = passing();
  const o = { dir: w.dir, clone: w.clone, tree: w.tree, what: "feature", log: () => {}, suite: s, waitMs: 5 };
  const free = takeLock(w.dir, "tests", "bun erga test: other");
  const waits = testRun(o);
  await Bun.sleep(0);
  expect([readRuns(w.dir), s.count.runs]).toEqual([[], 0]);
  free();
  expect((await waits).state).toBe("passed");
  expect(s.count.runs).toBe(1);
  // The other run was this tree's: the one that waited runs nothing.
  const tree = treeOf(w.clone, w.main)!;
  const again = takeLock(w.dir, "tests", "bun erga test: other");
  const second = testRun({ ...o, tree, commit: w.main });
  await Bun.sleep(0);
  writeFileSync(runPath(w.dir, tree), JSON.stringify(runOf(tree)));
  expect((await second).state).toBe("passed");
  expect(s.count.runs).toBe(1);
  again();
});

test("a run with no end whose process is gone is no record: its tree waits again", async () => {
  const w = world();
  await testRun({ dir: w.dir, clone: w.clone, tree: w.tree, what: "feature", log: () => {}, suite: passing() });
  const file = runPath(w.dir, w.tree);
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), state: "running", ended: undefined }));
  expect(readRuns(w.dir, () => true).map((r) => r.state)).toEqual(["running"]);
  expect(readRuns(w.dir, () => false)).toEqual([]);
});

test("the failure shown is the failed step's part of the test run, its last lines", () => {
  const out =
    "\n== format and lint\n== format and lint: passed (1 s)\n\n== unit tests\nexpected 1, got 2\n== unit tests: FAILED (1 s)\n\nFAILED (2 s)\n";
  expect(failureOf(out)).toEqual(["== unit tests", "expected 1, got 2", "== unit tests: FAILED (1 s)", "", "FAILED (2 s)"]);
  expect(failureOf(out, 2)).toEqual(["", "FAILED (2 s)"]);
  expect(failureOf("bun: not found")).toEqual(["bun: not found"]);
});

test("canSkipBrowserTests allows only non-runtime files on a passed base", () => {
  expect(canSkipBrowserTests(["dev/oracles/a.oracle.test.ts", "tests/unit/a.test.ts", "tests/rules/r.test.ts", "README.md"], true)).toBe(
    true
  );
  expect(
    canSkipBrowserTests(
      [
        "dev/workflow/SKILL.md",
        "deploy/hosts/aws/README.md",
        "deploy/hosts/aws/terraform.ts",
        "deploy/live/checks.ts",
        "deploy/own/plan.ts",
        "deploy/verify/idp.ts",
        "deploy/deployer/look.ts",
      ],
      true
    )
  ).toBe(true);
  expect(canSkipBrowserTests(["dev/oracles/a.oracle.test.ts"], false)).toBe(false);
  expect(canSkipBrowserTests([], true)).toBe(false);
  expect(canSkipBrowserTests(null, true)).toBe(false);
  for (const runtime of [
    "server/app.ts",
    "client/shell/main.ts",
    "agents/document/PROMPT.md",
    "templates/shared/typst/NOTICE.md",
    "tests/e2e/COVERAGE.md",
    "tests/e2e/smoke/a.e2e.ts",
    "dev/unit.ts",
    "deploy/cli/feedback.ts",
    "deploy/deployer/instance.ts",
    "deploy/deployer/control.ts",
    "deploy/root.ts",
  ])
    expect(canSkipBrowserTests(["dev/oracles/a.oracle.test.ts", runtime], true)).toBe(false);

  // Structural guarantee: no file under tests/e2e/ imports any path matched by NON_RUNTIME_PATH.
  const root = resolve(import.meta.dir, "../../..");
  const e2eFiles: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (name.endsWith(".ts")) e2eFiles.push(p);
    }
  };
  walk(join(root, "tests/e2e"));
  const leaks: string[] = [];
  for (const file of e2eFiles) {
    const src = readFileSync(file, "utf8");
    for (const m of src.matchAll(/(?:from\s+|import\s*\(\s*)["'](\.[^"']+)["']/g)) {
      const resolved = relative(root, resolve(dirname(file), m[1])).replace(/\\/g, "/");
      const target = resolved.endsWith(".ts") ? resolved : `${resolved}.ts`;
      if (NON_RUNTIME_PATH.test(target)) leaks.push(`${relative(root, file)} -> ${target}`);
    }
  }
  expect(leaks).toEqual([]);
});

test("testRun skips browser tests only when base passed and diff touches non-runtime files", async () => {
  const { top, clone, base: main } = gitWorld("erga-skip-e2e-");
  const dir = join(top, ".erga");
  const addFile = (path: string, text: string) => {
    mkdirSync(dirname(join(clone, path)), { recursive: true });
    commit(clone, path, text);
  };
  sh(clone, "git", "switch", "--quiet", "-c", "oracles-only");
  addFile("dev/oracles/sample.oracle.test.ts", "// oracle\n");
  addFile("README.md", "# docs\n");
  sh(clone, "git", "push", "--quiet", "origin", "oracles-only");
  const oracleTree = mergeTree("origin/main", "origin/oracles-only", clone).tree!;

  // Without a passed base record, browser tests still run.
  const seen: boolean[] = [];
  const spy: Suite = (_, log, opts) => {
    seen.push(!!opts?.skipE2e);
    writeFileSync(log, "== unit tests: passed (5 s)\n\nthe run: 6 s\n\nall passing (6 s)\n");
    return null;
  };
  await testRun({ dir, clone, tree: oracleTree, what: "oracles-only", branch: "oracles-only", log: () => {}, suite: spy });
  expect(seen).toEqual([false]);

  // Once origin/main has a passed record, a non-runtime diff skips browser tests.
  const baseTree = treeOf(clone, main)!;
  mkdirSync(join(dir, "tests"), { recursive: true });
  writeFileSync(runPath(dir, baseTree), JSON.stringify(runOf(baseTree)));
  sh(clone, "git", "switch", "--quiet", "-c", "oracles-only-2", "origin/main");
  addFile("tests/unit/new.test.ts", "// unit\n");
  sh(clone, "git", "push", "--quiet", "origin", "oracles-only-2");
  const unitTree = mergeTree("origin/main", "origin/oracles-only-2", clone).tree!;
  const said: string[] = [];
  await testRun({ dir, clone, tree: unitTree, what: "oracles-only-2", branch: "oracles-only-2", log: (l) => said.push(l), suite: spy });
  expect(seen).toEqual([false, true]);
  expect(said.some((l) => l.includes("Skipping browser tests"))).toBe(true);

  // Touching a runtime markdown prompt forces browser tests to run even on a passed base.
  sh(clone, "git", "switch", "--quiet", "-c", "prompt-edit", "origin/main");
  addFile("agents/document/PROMPT.md", "# prompt\n");
  sh(clone, "git", "push", "--quiet", "origin", "prompt-edit");
  const promptTree = mergeTree("origin/main", "origin/prompt-edit", clone).tree!;
  await testRun({ dir, clone, tree: promptTree, what: "prompt-edit", branch: "prompt-edit", log: () => {}, suite: spy });
  expect(seen).toEqual([false, true, false]);
});

test("time-limit-only failures are not cached and can run again, while telemetry classifies and logs them", async () => {
  const limitOut = [
    "== format and lint: passed (1 s)",
    "== typecheck: passed (4 s)",
    "== unit tests: passed (45 s)",
    "== browser tests: passed (62 s)",
    "",
    "the run: 64 s",
    "",
    "== time limit",
    "The suite took 64 s: its limit is 60 s on this machine.",
    "== time limit: FAILED (64 s)",
    "",
    "FAILED (64 s)",
  ].join("\n");
  expect(isTimeLimitOnly(limitOut, [])).toBe(true);
  expect(isTimeLimitOnly(limitOut, ["tests/e2e/a.e2e.ts: x"])).toBe(false);
  expect(isTimeLimitOnly(`${limitOut}\n== unit tests: FAILED (45 s)\n`, [])).toBe(false);
  expect(classifyGateFailure(limitOut, [])).toBe("time-limit");
  // A unit test's failure is in the telemetry by its name, one time, though bun prints it again in its summary.
  const unitOut =
    "(pass) a [1.00ms]\n(fail) bridge-daemon-deep > [real] real > enumerated (2 histories) [600.76ms]\n(fail) x > y [2.1s]\n\n(fail) bridge-daemon-deep > [real] real > enumerated (2 histories) [600.76ms]\n";
  expect(unitFailedOf(unitOut)).toEqual(["bridge-daemon-deep > [real] real > enumerated (2 histories)", "x > y"]);
  expect(parseStepSeconds(limitOut)).toEqual({
    "format and lint": 1,
    typecheck: 4,
    "unit tests": 45,
    "browser tests": 62,
    "time limit": 64,
    suite: 64,
  });

  const w = world();
  const said: string[] = [];
  const slow: Suite = (_, log) => (writeFileSync(log, `${limitOut}\n`), null);
  const first = await testRun({
    dir: w.dir,
    clone: w.clone,
    tree: w.tree,
    what: "feature",
    branch: "feature",
    log: (l) => said.push(l),
    suite: slow,
  });
  expect(first.state).toBe("failed");
  expect(existsSync(runPath(w.dir, w.tree))).toBe(false);
  expect(said.some((l) => l.includes("not cached"))).toBe(true);

  // Same tree can run again without --rerun and pass once load drops.
  const second = await testRun({
    dir: w.dir,
    clone: w.clone,
    tree: w.tree,
    what: "feature",
    branch: "feature",
    log: () => {},
    suite: passing(),
  });
  expect(second.state).toBe("passed");
  expect(existsSync(runPath(w.dir, w.tree))).toBe(true);

  const events = readFileSync(telemetryPath(w.dir), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l))
    .filter((e) => e.kind != "load_spike");
  expect(events.map((e) => [e.kind, e.ok, e.failReason, e.cached])).toEqual([
    ["gate", false, "time-limit", false],
    ["gate", true, null, true],
  ]);
});

test("--rerun clears a cached failed tree, logs the rerun, and never re-runs a passed tree", async () => {
  const w = world();
  const flakyOut = "== browser tests: FAILED (20 s)\nTest timeout of 30000ms exceeded\nFAILED (20 s)\n";
  /** Where the browser tests put a failure's screen, in the folder that the run takes away at its end. */
  const screen = ".e2e/artifacts/web/a-journey/default/attempt-0/failure/screen.txt";
  const flaky: Suite = (at, log) => {
    mkdirSync(dirname(join(at, screen)), { recursive: true });
    writeFileSync(join(at, screen), "button Cancel [focused]");
    writeFileSync(log, flakyOut);
    return REPORT;
  };
  const base = { dir: w.dir, clone: w.clone, tree: w.tree, what: "feature", branch: "feature" };

  const first = await testRun({ ...base, log: () => {}, suite: flaky });
  expect(first.state).toBe("failed");
  // The failure's screens stay beside its log: the run's folder goes (2026-12-11: a gate's log named a screen.txt that was gone).
  const kept = (s: string) => readFileSync(join(first.log!.replace(/\.log$/, s), screen.replace(".e2e/artifacts/", "")), "utf8");
  expect(kept("-artifacts")).toBe("button Cancel [focused]");
  expect(existsSync(runPath(w.dir, w.tree))).toBe(true);

  // Without --rerun, the cached failure is returned.
  const p = passing();
  expect((await testRun({ ...base, log: () => {}, suite: p })).state).toBe("failed");
  expect(p.count.runs).toBe(0);

  // With --rerun, the failed cache is cleared, logged, and re-executed.
  const said: string[] = [];
  const rerun = await testRun({ ...base, rerun: true, log: (l) => said.push(l), suite: p });
  expect(rerun.state).toBe("passed");
  expect(p.count.runs).toBe(1);
  expect(said.some((l) => l.includes("--rerun; previous failure logged"))).toBe(true);
  // The failed run's log stays, beside the rerun's (2026-12-11: two reruns wrote over the only text of a flaky failure).
  expect(readFileSync(first.log!.replace(/\.log$/, "-failed.log"), "utf8")).toBe(flakyOut);
  expect(kept("-failed-artifacts")).toBe("button Cancel [focused]");

  // A passed tree never re-runs, even with --rerun.
  expect((await testRun({ ...base, rerun: true, log: () => {}, suite: p })).state).toBe("passed");
  expect(p.count.runs).toBe(1);

  const events = readFileSync(telemetryPath(w.dir), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l))
    .filter((e) => e.kind != "load_spike");
  expect(events.map((e) => [e.kind, e.ok ?? null, e.failReason ?? null, e.rerun ?? null])).toEqual([
    ["gate", false, "flaky", false],
    ["rerun", null, null, null],
    ["gate", true, null, true],
  ]);
  expect(events.find((e) => e.kind == "rerun").prevLog).toBe(first.log!.replace(/\.log$/, "-failed.log"));
});

test("testRun starts pauseHeavy guard before the suite and always resumes on pass, failure, or throw", async () => {
  const w = world();
  const order: string[] = [];
  const makeGuard = () => {
    order.push("pause");
    return {
      pausedCount: () => 1,
      pausedCommands: () => ["999:bun dev/oracles/gaps.ts"],
      resume: () => {
        order.push("resume");
      },
    };
  };
  await testRun({
    dir: w.dir,
    clone: w.clone,
    tree: w.tree,
    what: "feature",
    log: () => {},
    pauseHeavy: makeGuard,
    suite: () => {
      order.push("suite-throw");
      throw new Error("boom");
    },
  });
  expect(order).toEqual(["pause", "suite-throw", "resume"]);
});

test("a unit test's temp folder is its own: a gate's log there (erga-tests-<tree>.log) is never a test's", () => {
  // 2026-12-11: a deploy test ran the tests' gate on the clone's own HEAD with a fake failing suite, and wrote
  // "FAILED (1 s)" over the passed gate's log of that tree (tests/helpers/no-real-erga.ts).
  expect(process.env.ERGA_GATE_TMPDIR).toBeTruthy();
  expect(tmpdir()).not.toBe(process.env.ERGA_GATE_TMPDIR);
});

test("a pass with journeys over their budget says so in a WARN line, for the READY report", async () => {
  const w = world();
  const over = "tests/e2e/templates/slides.e2e.ts: 4.1 s of 1.5 s, tests/e2e/shell/open.e2e.ts: 16.9 s of 7.5 s";
  const slow: Suite = (_, log) => (writeFileSync(log, `over their budget (tests/e2e/COVERAGE.md): ${over}\nall passing (50 s)\n`), null);
  const said: string[] = [];
  expect((await testRun({ dir: w.dir, clone: w.clone, tree: w.tree, what: "feature", log: (l) => said.push(l), suite: slow })).state).toBe(
    "passed"
  );
  expect(said.filter((l) => l.startsWith("WARN"))).toEqual([
    `WARN  Over their budget (tests/e2e/COVERAGE.md; say so in the READY report): ${over}`,
  ]);
  // Within its budgets: no WARN.
  const v = world();
  const quiet: string[] = [];
  await testRun({ dir: v.dir, clone: v.clone, tree: v.tree, what: "feature", log: (l) => quiet.push(l), suite: passing() });
  expect(quiet.filter((l) => l.startsWith("WARN"))).toEqual([]);
});

test("at a load of 60 or more the gate waits before its tests, up to its limit, and its record says how long", async () => {
  // 2026-12-11: of 433 gates, the 21 that started at a one-minute load of 60 or more failed 24% of the time, against 9 to 17%.
  const w = world();
  const loads = [72, 65, 61, 40];
  const said: string[] = [];
  const p = passing();
  const run = await testRun({
    dir: w.dir,
    clone: w.clone,
    tree: w.tree,
    what: "feature",
    log: (l) => said.push(l),
    suite: p,
    load: () => loads.shift() ?? 40,
    loadPollMs: 5,
  });
  expect(run.state).toBe("passed");
  expect(loads).toEqual([]);
  expect(said.filter((l) => l.includes("load"))).toEqual([
    "NOTE  The machine's one-minute load is 72: the gate waits for it to fall under 60 (at most 3 min).",
  ]);
  const gate = readFileSync(telemetryPath(w.dir), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l))
    .find((e) => e.kind == "gate");
  expect(gate.waitedForLoadMs).toBeGreaterThan(0);
  expect(gate.load1m).toBe(40);

  // It never waits past its limit: a load that stays up, and the tests run anyway.
  const v = world();
  const high = await testRun({
    dir: v.dir,
    clone: v.clone,
    tree: v.tree,
    what: "feature",
    log: () => {},
    suite: passing(),
    load: () => 90,
    loadPollMs: 5,
    loadWaitMaxMs: 30,
  });
  expect(high.state).toBe("passed");
});

// picture-description's merge gate (2026-12-13 06:24Z) failed on two count holds, and its telemetry said "flaky": the
// only "timeout" in its log was the type checker's warning about `setTimeout`, which every gate's log has. A test's own
// timeout is flaky; the words of a diagnostic, or of the source that a failure quotes, are not.
test("a failure is flaky for a timeout of its own, not for the word in a warning or in quoted source", () => {
  const picture = [
    " FAIL  |web| tests/e2e/editor/typing.e2e.ts > typing on a page > a key in a paragraph styles 11 elements again and lays out 6, and sends the room 29 bytes at most",
    'ASSERTION_FAILED: expected {"styled":13,"laidOut":6} to equal {"styled":11,"laidOut":6}',
    " ❯ tests/e2e/editor/typing.e2e.ts:54:97",
    "     52|     const socket = await socketBytes(ed.page);",
    " FAIL  |web| tests/e2e/shell/release.e2e.ts > the editor's scripts before it takes typing are at most 649 KB",
    "ASSERTION_FAILED: 669259 bytes; held at 649 KB (tests/e2e/shell/release.e2e.ts): expected 669259 to be less than or equal to 664576",
    "tests/helpers/clock.ts(22,19): warning TS377073: This Effect code uses `setTimeout`, the corresponding timer API in this context is `Effect.sleep or Schedule` from Effect. effect(globalTimersInEffect)",
    "== typecheck: passed (11 s)",
    "== browser tests: FAILED (62 s)",
  ].join("\n");
  const failed = [
    "tests/e2e/editor/typing.e2e.ts: typing on a page › a key in a paragraph styles 11 elements again and lays out 6, and sends the room 29 bytes at most",
    "tests/e2e/shell/release.e2e.ts: the editor's scripts before it takes typing are at most 649 KB",
  ];
  expect(classifyGateFailure(picture, failed)).toBe("real");
  // (Source that a failure quotes, by its line numbers: biome's and e2e's.)
  expect(classifyGateFailure(`${picture}\n    190|           .poll(async () => x, { timeout: 20_000 })`, failed)).toBe("real");
  expect(classifyGateFailure(`${picture}\n  > 487 │   setTimeout(r, 10);\n    486 486 │     clearTimeout(t);`, failed)).toBe("real");
  // A test's own timeout, an expectation's, a hook's, a connection's: flaky.
  for (const line of [
    "     → test timed out after 35000 ms in phase body",
    "ASSERTION_FAILED: expect.poll(...).toBe(...) timed out after 6500 ms",
    'error: Test "x" timed out after 5000ms',
    "error: connect ECONNREFUSED 127.0.0.1:8787",
  ])
    expect(classifyGateFailure(`${picture}\n${line}`, failed), line).toBe("flaky");
});

// Each gate says the bytes of the editor's scripts before it takes typing, and what the branch adds or removes against
// main's, passed or failed: the hold (tests/e2e/shell/release.e2e.ts) has 16 KB of room, and creep shows before it.
test("the gate's line on the scripts before typing: the bytes, and the change against main's last gate", () => {
  const out = "== format and lint: passed (2 s)\n\n== build: the editor's scripts before it takes typing: 666070 bytes\n";
  expect(beforeTypingOf(out)).toBe(666070);
  expect(beforeTypingOf("== build: FAILED (3 s)")).toBe(null);
  const rows = [
    { kind: "gate", tree: "main1", beforeTypingBytes: 660000 },
    { kind: "gate", tree: "other", beforeTypingBytes: 1 },
    { kind: "merge", tree: "main1", beforeTypingBytes: 2 },
    { kind: "gate", tree: "main1", beforeTypingBytes: 664786 },
    { kind: "gate", tree: "main1" },
  ]
    .map((r) => JSON.stringify(r))
    .join("\n");
  expect(mainBeforeTyping(rows, "main1")).toBe(664786);
  expect(mainBeforeTyping(rows, "main2")).toBe(null);
  expect(beforeTypingNote(666070, 664786)).toBe(
    "NOTE  The editor's scripts before it takes typing: 666,070 bytes, +1,284 against main's 664,786."
  );
  expect(beforeTypingNote(664000, 664786)).toContain("664,000 bytes, −786 against main's 664,786.");
  expect(beforeTypingNote(664786, 664786)).toContain("±0 against");
  expect(beforeTypingNote(664786, null)).toContain("(main's number is not known yet)");
});
