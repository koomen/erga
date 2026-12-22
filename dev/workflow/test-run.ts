// A run of the tests (bun run test: the one suite, about a minute) on a git tree, in a scratch worktree: the gate's IO
// (gate.ts decides). Its record is .erga/tests/<tree>.json. A tree with an ended record never runs again: testRun gives
// the record back. Two narrow exceptions: a time-limit-only failure (all tests passed, only wall-clock exceeded the limit)
// is not cached so the same tree can run again when load drops, and `--rerun` clears a cached failed record for a confirmed
// load flake and logs the rerun to .erga/telemetry.jsonl. When the diff against a passed origin/main tree touches only
// non-runtime files (oracles, unit/rule tests, docs), browser tests are skipped while format, lint, typecheck and all
// unit/oracle/model/rule tests still run. One run at a time on this machine (the lock .erga/jobs/tests.lock), so that
// one run's load does not fail another's tests: a second run waits for the lock. `bun erga test [--rerun] [<branch>|<commit>]`
// runs it in a terminal, and a merge or a deploy runs it for a tree with no record.
//
// Trap: the key is the tree, not the commit. A branch's merge has no commit before the merge: its tree comes from
// git merge-tree (observe.ts, mergeTree), and is the tree of the commit that `git merge --squash` then makes.

import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { loadavg } from "node:os";
import { join } from "node:path";
import { machineActive, pauseHeavyJobs, type PauseGuard, waitUntilClear } from "../turn";
import { failuresOf } from "./flakes";
import { gateRefusal, type TestRun } from "./gate";
import { takeLock } from "./jobs";
import { alive, ownStart } from "./pid";
import {
  beforeTypingNote,
  beforeTypingOf,
  classifyGateFailure,
  isTimeLimitOnly,
  mainBeforeTyping,
  parseStepSeconds,
  recordLoadSpike,
  recordTelemetry,
  telemetryPath,
  unitFailedOf,
} from "./telemetry";
import { markErgaNoIndex, scratchRoot, sh } from "../../deploy/root";

export const runPath = (dir: string, tree: string) => join(dir, "tests", `${tree}.json`);

/** Paths that cannot change runtime or browser behavior (never imported by server, worker, client, gate or e2e). */
export const NON_RUNTIME_PATH =
  /^(?:dev\/oracles\/|tests\/unit\/|tests\/rules\/|deploy\/(?:hosts|live|own|verify)\/|deploy\/deployer\/look\.ts$|(?:dev|deploy)\/.*\.md$|[^/]+\.md$)/;

/** True when a tree's diff against a passed base tree touches non-runtime files only, so browser e2e can be skipped. */
export function canSkipBrowserTests(changed: string[] | null, basePassed: boolean): boolean {
  return basePassed && !!changed && changed.length > 0 && changed.every((f) => NON_RUNTIME_PATH.test(f));
}

/** The browser tests that failed, by file and title, from e2e's report (.e2e/report.json). */
export function failedOf(report: unknown): string[] {
  return failuresOf(report).map((f) => `${f.file}: ${f.test}`);
}

/** Each record of .erga/tests/. A run with no end whose process is gone is no record: its tree waits again. */
export function readRuns(dir: string, isAlive: (pid: number, start: unknown) => boolean = alive): TestRun[] {
  const at = join(dir, "tests");
  if (!existsSync(at)) return [];
  return readdirSync(at)
    .filter((f) => f.endsWith(".json"))
    .flatMap((f) => {
      try {
        const r = JSON.parse(readFileSync(join(at, f), "utf8")) as TestRun;
        return r.state != "running" || isAlive(r.pid, r.pidStart) ? [r] : [];
      } catch {
        return [];
      }
    });
}

/** The failed step's part of a test run's output (tests/e2e/run.ts: "== <step>" to the end), its last `max` lines. */
export function failureOf(out: string, max = 80): string[] {
  const lines = out.trimEnd().split("\n");
  const failed = /^== (.+): FAILED/m.exec(out)?.[1];
  return lines.slice(failed ? lines.lastIndexOf(`== ${failed}`) : 0).slice(-max);
}

/** The tree of a commit, or null: the clone has no such commit. */
export function treeOf(clone: string, commit: string): string | null {
  const r = sh(["git", "rev-parse", "--verify", "--quiet", `${commit}^{tree}`], { cwd: clone });
  return r.ok ? r.out : null;
}

export interface SuiteOptions {
  /** Skip browser tests (non-runtime diff against a passed base tree). */
  skipE2e?: boolean;
}

/** The suite, in a folder that has the tree's files, with its output into the file `log`: e2e's report (null: none). The tests give a fake. */
export type Suite = (dir: string, log: string, opts?: SuiteOptions) => unknown | Promise<unknown>;

const suite: Suite = async (dir, log, opts) => {
  // No scripts: workerd's check of its binary takes 3 s of each run, and the tests start it all the same; and a folder
  // that goes after the run needs no git hook (package.json, prepare).
  const install = Bun.spawn(["bun", "install", "--frozen-lockfile", "--ignore-scripts"], {
    cwd: dir,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  });
  const [installCode, installErr] = await Promise.all([install.exited, new Response(install.stderr).text()]);
  if (installCode != 0) writeFileSync(log, `bun install failed: ${installErr.slice(-600)}\n`);
  else {
    // Async spawn keeps the event loop alive so pauseHeavyJobs() sweeps mid-gate and SIGINT/SIGTERM resume cleanly.
    const env = opts?.skipE2e ? { ...process.env, ERGA_SKIP_E2E: "1" } : process.env;
    const proc = Bun.spawn(["sh", "-c", 'exec bun run test > "$0" 2>&1', log], {
      cwd: dir,
      env,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    await proc.exited;
  }
  try {
    return JSON.parse(readFileSync(join(dir, ".e2e/report.json"), "utf8"));
  } catch {
    return null;
  }
};

/** The one-minute load at which a gate waits before its tests (at most 3 min). */
export const LOAD_WAIT_AT = 60;

/**
 * The run of the tests on `tree`: its ended record, if it has one, else a new run in a scratch worktree of `clone`.
 * `commit`: a commit with that tree; without one, it makes a commit of the tree on origin/main (a branch's merge).
 * `rerun`: clears a cached failed record for this tree (for confirmed load flakes) and logs the rerun.
 * `baseTree`: override for the passed base tree used for selective browser-test skip (default: origin/main).
 * `suite` and `waitMs` are for the tests.
 */
export async function testRun(o: {
  dir: string;
  clone: string;
  tree: string;
  commit?: string;
  what: string;
  branch?: string;
  rerun?: boolean;
  baseTree?: string;
  log: (line: string) => void;
  suite?: Suite;
  waitMs?: number;
  /** The one-minute load, and how often and how long the gate looks at it before its tests (for the tests). */
  load?: () => number;
  loadPollMs?: number;
  loadWaitMaxMs?: number;
  /** Override heavy-process pause guard (default: active for real suite runs, disabled for fake suites in unit tests). */
  pauseHeavy?: () => PauseGuard;
}): Promise<TestRun> {
  const git = (...args: string[]) => sh(["git", ...args], { cwd: o.clone });
  const say = (r: TestRun) => {
    if (r.state == "passed") {
      o.log(`PASS  The tests passed on ${o.what}.`);
      // Journeys over their budget (tests/e2e/run.ts says so in the log): growth that a READY report names.
      const over =
        existsSync(r.log ?? "") && /^over their budget \(tests\/e2e\/budget\.ts\): (.+)$/m.exec(readFileSync(r.log!, "utf8"))?.[1];
      if (over) o.log(`WARN  Over their budget (tests/e2e/budget.ts; say so in the READY report): ${over}`);
    } else o.log(`FAIL  ${(gateRefusal(r, o.what) ?? "").split("\n")[0]} The log: ${r.log}`);
    return r;
  };
  let initialFailedEnd: string | undefined;
  let free: (() => void) | null = null;
  let waited = false;
  const tWait0 = Date.now();
  while (!free) {
    const had = readRuns(o.dir).find((r) => r.tree == o.tree && r.state != "running");
    if (had) {
      if (had.state == "passed" || !o.rerun)
        return (o.log(`      The tests ran on this tree before (${runPath(o.dir, o.tree)}).`), say(had));
      if (initialFailedEnd !== undefined && (had.ended ?? had.started) != initialFailedEnd)
        return (o.log(`      The tests ran on this tree before (${runPath(o.dir, o.tree)}).`), say(had));
      initialFailedEnd ??= had.ended ?? had.started;
    }
    await waitUntilClear({
      dir: o.dir,
      slots: ["live"],
      what: `bun erga test: ${o.what}`,
      log: (l) => o.log(`NOTE  ${l}`),
      pollMs: o.waitMs,
    });
    try {
      free = takeLock(o.dir, "tests", `bun erga test: ${o.what}`);
    } catch (e) {
      if (!/ is locked: /.test((e as Error).message)) throw e;
      if (!waited) o.log("NOTE  Another run of the tests holds the lock. This one waits for it.");
      waited = true;
      await Bun.sleep(o.waitMs ?? 2000);
    }
  }
  const waitedMs = Date.now() - tWait0;
  const guard: PauseGuard = o.pauseHeavy
    ? o.pauseHeavy()
    : !o.suite && !process.env.ERGA_TEST_RUN
      ? pauseHeavyJobs({ dir: o.dir, log: o.log, what: `bun erga test: ${o.what}` })
      : { pausedCount: () => 0, pausedCommands: () => [], resume() {} };
  // At a load of LOAD_WAIT_AT or more the tests wait, with the lock and the heavy jobs paused, for at most 3 min:
  // 2026-12-11, of 433 gates the 21 that started so failed 24% of the time, against 9 to 17% below it.
  const loadOf = o.load ?? (o.suite || process.env.ERGA_TEST_RUN || process.env.ERGA_NO_LOAD_WAIT == "1" ? () => 0 : () => loadavg()[0]);
  const tLoad0 = Date.now();
  let waitedForLoadMs = 0;
  for (let l = loadOf(); l >= LOAD_WAIT_AT && Date.now() - tLoad0 < (o.loadWaitMaxMs ?? 180_000); l = loadOf()) {
    if (!waitedForLoadMs)
      o.log(
        `NOTE  The machine's one-minute load is ${Math.round(l)}: the gate waits for it to fall under ${LOAD_WAIT_AT} (at most 3 min).`
      );
    await Bun.sleep(o.loadPollMs ?? 10_000);
    waitedForLoadMs = Date.now() - tLoad0;
  }
  const load1mStart = Math.round((o.load ? loadOf() : loadavg()[0]) * 100) / 100;
  recordLoadSpike(o.dir, { trigger: "gate:start", active: machineActive(o.dir) });
  const key = o.tree.slice(0, 12);
  markErgaNoIndex(o.clone, o.dir);
  const logFile = join(tmpdir(), `erga-tests-${key}.log`);
  // A failure's screens (.e2e/artifacts: screen.txt, the page's tree as it failed) stay beside the log: the run's folder goes.
  const screens = join(tmpdir(), `erga-tests-${key}-artifacts`);
  const failedScreens = join(tmpdir(), `erga-tests-${key}-failed-artifacts`);
  const dir = join(scratchRoot(), `erga-tests-${key}-${process.pid}`);
  let run: TestRun = {
    tree: o.tree,
    what: o.what,
    ...(o.branch ? { branch: o.branch } : {}),
    state: "running",
    started: new Date().toISOString(),
    pid: process.pid,
    pidStart: ownStart(),
    failed: [],
    log: logFile,
  };
  const set = (change: Partial<TestRun>) => {
    run = { ...run, ...change };
    mkdirSync(join(o.dir, "tests"), { recursive: true });
    writeFileSync(runPath(o.dir, o.tree), `${JSON.stringify(run, null, 2)}\n`);
    return run;
  };
  const end = (change: Partial<TestRun>) => say(set({ ...change, ended: new Date().toISOString() }));
  let skipE2e = false;
  const recordGate = (r: TestRun, out: string, cached: boolean) => {
    const durationSec = Math.max(0, Math.round((Date.parse(r.ended!) - Date.parse(r.started)) / 1000));
    const ok = r.state == "passed";
    const load1mEnd = Math.round(loadavg()[0] * 100) / 100;
    recordLoadSpike(o.dir, { trigger: "gate:end", active: machineActive(o.dir) });
    recordTelemetry(o.dir, {
      id: `gate:${r.tree}:${r.started}`,
      kind: "gate",
      ts: r.started,
      endedAt: r.ended,
      durationSec,
      waitedMs,
      tree: r.tree,
      branch: r.branch ?? null,
      what: r.what,
      ok,
      failReason: ok ? null : classifyGateFailure(out, r.failed, r.note),
      cached,
      skipE2e,
      rerun: !!o.rerun,
      failedCount: r.failed.length,
      failedTests: [...r.failed, ...unitFailedOf(out)].slice(0, 10),
      steps: parseStepSeconds(out),
      beforeTypingBytes: beforeTypingOf(out),
      pausedHeavy: guard.pausedCommands(),
      load1m: load1mStart,
      waitedForLoadMs,
      load1mEnd,
    });
  };
  try {
    const had = readRuns(o.dir).find((r) => r.tree == o.tree && r.state != "running");
    if (had) {
      if (had.state == "passed" || !o.rerun || (initialFailedEnd !== undefined && (had.ended ?? had.started) != initialFailedEnd))
        return (o.log(`      The tests ran on this tree before (${runPath(o.dir, o.tree)}).`), say(had));
      rmSync(runPath(o.dir, o.tree), { force: true });
      // The failed run's log stays beside the rerun's, which starts empty at the same address: the failure's only text.
      const failedLog = logFile.replace(/\.log$/, "-failed.log");
      if (had.log && existsSync(had.log)) copyFileSync(had.log, failedLog);
      if (existsSync(screens)) {
        rmSync(failedScreens, { recursive: true, force: true });
        renameSync(screens, failedScreens);
      }
      const ts = new Date().toISOString();
      o.log(`NOTE  Rerunning failed tree ${key} (--rerun; previous failure logged).`);
      recordTelemetry(o.dir, {
        id: `rerun:${o.tree}:${ts}`,
        kind: "rerun",
        ts,
        tree: o.tree,
        branch: o.branch ?? null,
        what: o.what,
        prevStarted: had.started,
        prevEnded: had.ended ?? null,
        prevFailed: had.failed,
        prevNote: had.note ?? null,
        prevLog: existsSync(failedLog) ? failedLog : had.log,
      });
    }
    const baseTree = o.baseTree ?? treeOf(o.clone, "origin/main");
    const basePassed = !!baseTree && baseTree != o.tree && readRuns(o.dir).some((r) => r.tree == baseTree && r.state == "passed");
    const diff = basePassed
      ? git("-c", "core.quotepath=false", "diff-tree", "--no-commit-id", "--name-only", "-r", baseTree, o.tree)
      : null;
    const changed = diff?.ok ? diff.out.split("\n").filter(Boolean) : null;
    skipE2e = canSkipBrowserTests(changed, basePassed);
    writeFileSync(logFile, "");
    set({});
    const made = o.commit
      ? { ok: true, out: o.commit, err: "" }
      : git("-c", "user.name=erga", "-c", "user.email=erga@localhost", "commit-tree", o.tree, "-p", "origin/main", "-m", o.what);
    const add = made.ok ? git("worktree", "add", "--quiet", "--detach", dir, made.out) : made;
    if (!add.ok) {
      const failedRun = end({ state: "failed", note: `git could not make the folder for the tests: ${add.err}` });
      recordGate(failedRun, "", true);
      return failedRun;
    }
    if (skipE2e)
      o.log(
        `NOTE  Skipping browser tests: diff against passed base touches non-runtime files only (${changed!.length} ${changed!.length == 1 ? "file" : "files"}).`
      );
    o.log(`      bun run test on ${o.what} ... (the log: ${logFile})`);
    const failed = failedOf(await (o.suite ?? suite)(dir, logFile, { skipE2e }));
    const out = readFileSync(logFile, "utf8");
    const before = beforeTypingOf(out);
    if (before != null) {
      const rows = existsSync(telemetryPath(o.dir)) ? readFileSync(telemetryPath(o.dir), "utf8") : "";
      o.log(beforeTypingNote(before, baseTree ? mainBeforeTyping(rows, baseTree) : null));
    }
    if (/^all passing/m.test(out)) {
      const passedRun = end({ state: "passed" });
      recordGate(passedRun, out, true);
      return passedRun;
    }
    // The end of the step that failed: the whole story when no browser test failed (the format check, a unit test).
    const note = failureOf(out, 30).join("\n").slice(-2000);
    if (isTimeLimitOnly(out, failed)) {
      rmSync(runPath(o.dir, o.tree), { force: true });
      o.log("NOTE  Time-limit-only failure (all tests passed): not cached, so this tree can run again.");
      const failedRun: TestRun = { ...run, state: "failed", failed, note, ended: new Date().toISOString() };
      recordGate(failedRun, out, false);
      return say(failedRun);
    }
    rmSync(screens, { recursive: true, force: true });
    if (existsSync(join(dir, ".e2e/artifacts"))) {
      cpSync(join(dir, ".e2e/artifacts"), screens, { recursive: true });
      o.log(`      The failure's screens: ${screens}`);
    }
    const failedRun = end({ state: "failed", failed, note });
    recordGate(failedRun, out, true);
    return failedRun;
  } catch (e) {
    const failedRun = end({ state: "failed", note: (e as Error).message });
    recordGate(failedRun, "", true);
    return failedRun;
  } finally {
    guard.resume();
    if (existsSync(dir)) git("worktree", "remove", "--force", dir);
    free();
  }
}
