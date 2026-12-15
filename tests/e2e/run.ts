#!/usr/bin/env bun
// Runs the tests.
//
//   bun run test               the suite, all at once: the format check and lint, the typecheck, the unit tests (a process
//                              for each file, dev/unit.ts) and the browser tests (each journey file has its budget). One run
//                              at a time on this machine (dev/turn.ts): a second run waits for its turn. A change
//                              runs it one time: the gate's run, on its merge onto main (dev/workflow/test-run.ts).
//                              The unit tests have the gate model's check among them, in every run (dev/unit.ts,
//                              MODEL): the three test files of dev/machines/gate/model/, beside the rest.
//   bun run test:e2e [ARGS]    browser tests only, with no turn; ARGS go to `e2e run`: files or folders, --grep,
//                              --workers 2, --headed, --trace on ...; with no files, the suite's
//
// The suite has a time limit (LIMIT_S, on a machine with 16 cores or more): a run that takes longer fails, and says
// which journeys are over their budget (tests/e2e/budget.ts). The wait for the turn does not count. Each step prints
// "== <step>" and "== <step>: passed (n s)"; the steps that failed print last. `.e2e/run.json` keeps the times.
// Everything a test starts carries ERGA_TEST_RUN in its environment: what's left of it at the end is killed.
// Everything a test writes into the temp folder goes into the run's own (TMPDIR), which goes at the end: before, the
// runs left their folders in the machine's temp folder (2,900 in one hour), and that made every run slower
// (deploy/root.ts, scratchRoot).
// Telemetry is off (E2E_TELEMETRY_DISABLED: the CLI reads it before it reads the config).

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { availableParallelism, loadavg } from "node:os";
import { join, resolve } from "node:path";
import { typecheck } from "../../dev/typecheck";
import { Glob } from "bun";
import { ergaDir } from "../../deploy/cli/config";
import { ownTemp } from "../../dev/own-temp";
import { GATE_RUNS, noteRun, pauseHeavyJobs, type PauseGuard, takeSlot, takeTurn, type Turn } from "../../dev/turn";
import { fastGitEnv, markErgaNoIndex, scratchRoot } from "../../deploy/root";
import { MODEL, oracles, runUnit, UNIT_TIMES } from "../../dev/unit";
import { failuresOf, flakeRows, rerunFiles } from "../../dev/workflow/flakes";
import { recordTelemetry } from "../../dev/workflow/telemetry";
import { overBudget, suiteBudgets } from "./budget";
import { busyCores, suiteLimit, timeFactor } from "./helpers/cores";
import { buildWorkerAsync } from "./helpers/worker-build";
// A gate that paused this run: it says so as it goes on (a browser test timed out in the pause).
import "../helpers/paused-note.ts";

const ROOT = resolve(import.meta.dirname, "../..");
const E2E = join(ROOT, "node_modules/.bin/e2e");
const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  if (i < 0) return false;
  args.splice(i, 1);
  return true;
};
const e2eOnly = flag("--e2e");
const named = args.filter((a) => !a.startsWith("-") && /^tests\/e2e\//.test(a));
const flags = args.filter((a) => !named.includes(a));
const skipE2e = !e2eOnly && !named.length && process.env.ERGA_SKIP_E2E == "1";
const mark = `run-${process.pid}-${Date.now()}`;
/** The run's temp folder, for this process too (the Worker's build). */
const tmp = (process.env.TMPDIR = ownTemp(scratchRoot(), "erga-run-").dir);
markErgaNoIndex(ROOT, ergaDir(ROOT));
const env: Record<string, string | undefined> = fastGitEnv({
  ...process.env,
  E2E_TELEMETRY_DISABLED: "1",
  ERGA_TEST_RUN: mark,
});
const BROWSER = named.length ? "end-to-end tests" : "browser tests";

interface Step {
  name: string;
  ok: boolean;
  seconds: number;
  out: string;
}
const seconds = (since: number) => Math.round((Date.now() - since) / 100) / 10;

/** A command's result, with all that it printed. */
function sh(cmd: string[]): Promise<{ ok: boolean; out: string }> {
  return new Promise((done) => {
    const p = spawn(cmd[0], cmd.slice(1), { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    p.stdout.on("data", (c) => (out += c));
    p.stderr.on("data", (c) => (out += c));
    p.on("exit", (code) => done({ ok: code == 0, out: out.trim() }));
    p.on("error", (e) => done({ ok: false, out: e.message }));
  });
}
/** A step of commands, all at once after `first`: it passes when all pass. */
async function step(name: string, cmds: string[][], first?: string[]): Promise<Step> {
  const t = Date.now();
  const before = first ? await sh(first) : { ok: true, out: "" };
  const rs = before.ok ? await Promise.all(cmds.map(sh)) : [before];
  return {
    name,
    ok: rs.every((r) => r.ok),
    seconds: seconds(t),
    out: rs
      .map((r) => r.out)
      .filter(Boolean)
      .join("\n"),
  };
}

let browser: ChildProcess | null = null;
/** Stops the browser tests: an interrupt (e2e writes its report), then by force. */
function stop() {
  const p = browser;
  if (!p?.pid || p.exitCode != null) return;
  try {
    process.kill(-p.pid, "SIGINT");
  } catch {
    /* gone */
  }
  setTimeout(() => {
    try {
      process.kill(-p.pid!, "SIGKILL");
    } catch {
      /* gone */
    }
  }, 10_000).unref();
}
/** The browser tests: their output shows as it comes. */
function browserTests(files = named): Promise<Step> {
  const t = Date.now();
  console.log(`\n== ${BROWSER}${files == named ? "" : `: the failed files once more (dev/workflow/flakes.ts): ${files.join(", ")}`}`);
  return new Promise((done) => {
    const p = (browser = spawn(E2E, ["run", ...files, ...flags], {
      cwd: ROOT,
      env: { ...env, ERGA_E2E: files.length ? "all" : "suite", ...(workerBuild ? { ERGA_PREVIEW_ROOT: workerBuild } : {}) },
      stdio: "inherit",
      detached: true,
    }));
    p.on("exit", (code, signal) => done({ name: BROWSER, ok: code == 0 && !signal, seconds: seconds(t), out: "" }));
    p.on("error", (e) => done({ name: BROWSER, ok: false, seconds: seconds(t), out: e.message }));
  });
}
const REPORT = join(ROOT, ".e2e/report.json"),
  FIRST_REPORT = join(ROOT, ".e2e/report-first.json");
function readReport(path = REPORT): { run?: { summary?: { executed?: number } } } | null {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}
/** Kills whatever still carries this run's mark: what a killed worker left running (dev servers). */
function sweep() {
  // BSD form: "e" shows each process's environment, on a Mac and on Linux.
  const ps = spawnSync("ps", ["axeww", "-o", "pid=,command="], { encoding: "utf8", timeout: 30_000, maxBuffer: 64 << 20 }).stdout ?? "";
  for (const line of ps.split("\n")) {
    if (!line.includes(mark)) continue;
    const pid = Number(line.trim().split(/\s+/)[0]);
    if (pid && pid != process.pid)
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* gone */
      }
  }
}

let turn: Turn = { waitedMs: 0, free() {} };
let slot: Turn = { waitedMs: 0, free() {} };
let heavyGuard: PauseGuard = { pausedCount: () => 0, pausedCommands: () => [], resume() {} };
let workerBuild: string | null = null;
const end = (code: number): never => {
  heavyGuard.resume();
  turn.free();
  slot.free();
  sweep();
  // After this process: the folder holds each server's files and each browser's profile.
  spawn("rm", ["-rf", tmp], { stdio: "ignore", detached: true }).unref();
  process.exit(code);
};
process.on("SIGINT", () => {
  stop();
  end(130);
});
process.on("SIGTERM", () => {
  stop();
  end(143);
});

/** .erga in the main clone, where the turn's lock is; none outside a git clone. */
const erga = (() => {
  try {
    return e2eOnly ? null : ergaDir(ROOT);
  } catch {
    return null;
  }
})();
if (erga) turn = await takeTurn({ dir: erga, what: `bun run test in ${ROOT}`, log: console.log });
// At most GATE_RUNS test runs at once on the machine, from every worktree, the browser tests alone too (dev/turn.ts).
// The run that holds tests.lock goes at once: its gate stops the others, also the ones that hold the slots.
slot = await takeSlot({
  dir: scratchRoot(),
  kind: "gate",
  limit: GATE_RUNS,
  first: erga != null,
  what: `bun run test in ${ROOT}`,
  log: console.log,
});
if (erga && !turn.inherited) heavyGuard = pauseHeavyJobs({ dir: erga, log: console.log, what: "bun run test:e2e" });
// Measure load once the run actually starts (after any wait for the turn), and scale the per-test limits by it (1 on a
// quiet 16-core machine); the whole-suite limit (120 s quiet: tests/e2e/helpers/cores.ts) takes the larger of it and the factor at the end.
const given = Number(process.env.ERGA_TIME_FACTOR) || 0;
const factor = given || timeFactor(loadavg()[0], availableParallelism(), busyCores());
env.ERGA_TIME_FACTOR = String(factor);
const t0 = Date.now();
let aborted = false;
/** A static check: when it fails, the browser tests stop at once (the code is wrong before any test runs). */
const fast = async (s: Promise<Step>) => {
  const r = await s;
  if (!r.ok) {
    aborted = true;
    stop();
  }
  return r;
};
// Format & lint read only source files, so overlap them with client/build.ts right from t = 0.
const formatStep = e2eOnly
  ? null
  : fast(
      step("format and lint", [
        ["node_modules/.bin/biome", "format", "--colors=off", "."],
        ["node_modules/.bin/biome", "lint", "--colors=off", "."],
      ])
    );
// The editor's files and the inline code, built once: the typecheck, the unit tests and every dev server read them.
const built = await sh(["bun", "client/build.ts"]);
if (!built.ok) {
  console.log(`\n== build\n${built.out}\n== build: FAILED (${Math.round(seconds(t0))} s)\n\nFAILED (${Math.round(seconds(t0))} s)`);
  end(1);
}
env.ERGA_BUILT = "1";
// (Its size before typing, for the gate's line: dev/workflow/telemetry.ts, beforeTypingOf.)
const size = /the editor's scripts before it takes typing: \d+ bytes/.exec(built.out)?.[0];
if (size) console.log(`\n== build: ${size}`);
// Build the Worker asynchronously while non-release unit tests start immediately (only tests/helpers/release.ts waits for it).
const workerBuildP = skipE2e || process.env.ERGA_TEST_SERVER == "dev" ? Promise.resolve(null) : buildWorkerAsync();
/** Loads Vite's configuration, as `vite dev` does. */
const VITE_CONFIG = ["node", "--no-experimental-webstorage", "-e", "import('vite').then((v) => v.resolveConfig({}, 'serve'))"];
const unit = async (): Promise<Step> => {
  const t = Date.now();
  // The gate model's check, first: its files are the longest. Green oracles run beside unit tests.
  const files = [...MODEL, ...oracles(ROOT), ...[...new Glob("tests/**/*.test.ts").scanSync(ROOT)].sort()];
  // Beside 8 browser workers, cap unit workers to 3/8 of cores (6 on 16 cores) so browser startup isn't starved;
  // when browser tests are skipped, use up to 12 workers (leaving 4 cores headroom on 16-core machines).
  const cores = availableParallelism();
  const jobs = skipE2e ? Math.max(1, Math.min(12, cores - 4)) : Math.max(1, Math.ceil((cores * 3) / 8));
  const r = await runUnit(files, { env, jobs, releaseGate: workerBuildP, times: UNIT_TIMES });
  const said = `the gate model's check among them (${MODEL.map((f) => `${f.split("/").pop()?.split(".")[0]} ${Math.round((r.ms[f] ?? 0) / 1000)} s`).join(", ")})`;
  // The longest batches of this run, for whoever makes the step shorter (a batch's files share its time).
  const longest = [...r.batches]
    .sort((x, y) => y.ms - x.ms)
    .slice(0, 8)
    .map((b) => `${b.files[0]}${b.files.length > 1 ? ` (+${b.files.length - 1})` : ""} ${(b.ms / 1000).toFixed(1)} s`);
  const out = r.failed.length
    ? r.failed.map((f) => f.out).join("\n\n")
    : `${r.passed} pass in ${files.length} files, ${said}\nthe longest: ${longest.join(", ")}`;
  return { name: "unit tests", ok: !r.failed.length, seconds: seconds(t), out };
};
if (skipE2e) console.log("\n== browser tests: skipped (non-runtime diff on passed base)");
/** The seconds the failed files took the second time: not counted against the time limit. */
let rerunSeconds = 0;
const afterWorkerBuild = async (): Promise<Step | null> => {
  workerBuild = await workerBuildP;
  if (skipE2e || aborted) return null;
  const first = await browserTests();
  // The suite's failed files run once more (dev/workflow/flakes.ts); the first report stays for the budgets.
  const firstReport = first.ok || aborted || named.length || e2eOnly ? null : readReport();
  const failed = failuresOf(firstReport);
  const files = firstReport && rerunFiles(firstReport, failed);
  if (!files) return first;
  copyFileSync(REPORT, FIRST_REPORT);
  const again = await browserTests(files);
  rerunSeconds = again.seconds;
  if (erga)
    for (const f of flakeRows(failed, readReport(), again.ok))
      recordTelemetry(erga, { id: `flake:${mark}:${f.file}:${f.test}`.slice(0, 200), kind: "flake", ts: new Date().toISOString(), ...f });
  return { ...again, seconds: first.seconds + again.seconds };
};
const [fmt, typeStep, unitRes, browserRes] = await Promise.all([
  formatStep ?? Promise.resolve(null),
  e2eOnly ? Promise.resolve(null) : fast(step("typecheck", typecheck, VITE_CONFIG)),
  e2eOnly ? Promise.resolve(null) : unit(),
  afterWorkerBuild(),
]);
const steps: Step[] = [fmt, typeStep, unitRes, browserRes].filter((s): s is Step => !!s);
// The browser tests' output is above: their end first, then the other steps, the failed ones last.
steps.sort((a, b) => Number(!a.ok) - Number(!b.ok));
for (const s of steps) {
  if (s.name != BROWSER) console.log(`\n== ${s.name}${s.out ? `\n${s.out}` : ""}`);
  console.log(`== ${s.name}: ${s.ok ? "passed" : "FAILED"} (${Math.round(s.seconds)} s)`);
}
sweep();

let ok = steps.every((s) => s.ok);
// What the tests left in the run's temp folder: a test removes each folder it makes, and a test process its own
// (tests/helpers/no-real-erga.ts), also when it fails or is killed. Outside a run nothing else removes them: the
// machine's temp folder held 358,649 (2026-12-11). Browsers' profiles go with the run's folder.
// (erga-paused is the gate's note that it paused the run's tests: dev/paused.ts.)
const left = readdirSync(tmp).filter((n) => /^(erga-|miniflare)/.test(n) && n != "erga-paused");
if (left.length) {
  ok = false;
  const kinds = new Map<string, number>();
  for (const n of left) kinds.set(n.replace(/[^-]*$/, "*"), (kinds.get(n.replace(/[^-]*$/, "*")) ?? 0) + 1);
  console.log(
    `\n== temp folders\nThe tests left ${left.length} in the temp folder: ${[...kinds].map(([k, n]) => `${k} ${n}`).join(", ")}.`
  );
  console.log("Remove each where it is made (afterAll, finally), also when the test fails.\n== temp folders: FAILED");
}
const run = seconds(t0);
// The whole-suite limit, from the load at the start and now: the larger.
const endFactor = given || timeFactor(loadavg()[0], availableParallelism(), busyCores());
const LIMIT_S = suiteLimit(availableParallelism(), factor, endFactor, Number(process.env.ERGA_TEST_LIMIT_S) || 0);
// Each journey's time, from e2e's report, against the budget in its opening comment.
const report = skipE2e ? null : readReport(rerunSeconds ? FIRST_REPORT : REPORT);
const over = named.length ? [] : overBudget(report, suiteBudgets(ROOT));
const overText = over.map((o) => `${o.file}: ${o.seconds} s of ${o.budget} s`);
console.log(
  `\nthe run: ${Math.round(run)} s${rerunSeconds ? `, of which ${Math.round(rerunSeconds)} s ran the failed files once more (not counted against the limit)` : ""}${turn.waitedMs > 1000 ? `, after ${Math.round(turn.waitedMs / 1000)} s of wait for its turn` : ""}`
);
if (!e2eOnly && ok && LIMIT_S && run - rerunSeconds > LIMIT_S) {
  ok = false;
  const most = Math.max(factor, endFactor);
  const scaled =
    most > 1 && !Number(process.env.ERGA_TEST_LIMIT_S)
      ? ` (60 s × ${most}, the larger load factor of ${factor} at the start and ${endFactor} at the end)`
      : "";
  console.log(`\n== time limit\nThe suite took ${Math.round(run - rerunSeconds)} s: its limit is ${LIMIT_S} s on this machine${scaled}.`);
  console.log(
    over.length
      ? `Over their budget (tests/e2e/budget.ts):\n  ${overText.join("\n  ")}`
      : "No journey is over its budget: the machine was busy, or the common setup got slow."
  );
  console.log(`== time limit: FAILED (${Math.round(run)} s)`);
} else if (over.length) console.log(`over their budget (tests/e2e/budget.ts): ${overText.join(", ")}`);
if (!e2eOnly)
  try {
    mkdirSync(join(ROOT, ".e2e"), { recursive: true });
    const record = {
      ok,
      runSeconds: run,
      waitSeconds: Math.round(turn.waitedMs / 100) / 10,
      limitSeconds: LIMIT_S,
      steps: Object.fromEntries(steps.map((s) => [s.name, s.seconds])),
      browserTests: report?.run?.summary?.executed ?? 0,
      ...(skipE2e ? { skippedBrowserTests: true } : {}),
      over,
    };
    writeFileSync(join(ROOT, ".e2e/run.json"), `${JSON.stringify(record, null, 2)}\n`);
    if (erga && ok && !skipE2e) noteRun(erga, run - rerunSeconds);
  } catch {}
console.log(`\n${ok ? "all passing" : "FAILED"} (${Math.round(run)} s)`);
end(ok ? 0 : 1);
