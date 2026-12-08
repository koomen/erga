// Runs unit test files (bun test), each in a process of its own, many at once. `bun test` runs its files one after
// another in one process: 160 files took 14 s on a quiet machine, and 34 s on a busy one. One process for each file
// uses the cores: about 4 s. The quick check (dev/check.ts) and `bun run test` (tests/e2e/run.ts) both run them this way.
//
// One process at once for every 2 cores: with one for each core, the tests that wait a fixed time for a write (their
// number is in tests/rules/test-habits.test.ts) failed on a busy machine.
//
// The files that read the one release in .build/release (tests/helpers/deploys.ts) run at once too: the release is
// built here, one time (tests/helpers/release.ts), and ERGA_RELEASE_READY tells each file to build none. Before,
// they were one process (30 s on a quiet machine, 47 s beside the browser tests: the longest step of the suite).
//
// A file's output shows only when it fails. `limitMs` stops the run: the files that did not end are `unfinished`.
//
// The gate model's check (dev/machines/gate/model/) is three files more, in the suite only (`MODEL`): about 8 s each.
// One of them, the inputs' agreement, uses a thread for each of the model's 8 deployments.

import { Glob } from "bun";
import { readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { ROOT } from "./graph";

export interface UnitRun {
  /** The files that failed, each with what it printed. */
  failed: { file: string; out: string }[];
  /** The files that the time limit stopped, or that never started. */
  unfinished: string[];
  /** The tests that passed, in all files. */
  passed: number;
  /** Each finished file's time. */
  ms: Record<string, number>;
}

/**
 * The gate model's check, in every run of the suite: the nine inputs against the model's table, the table against the
 * gate's code, and one known failure for each listed bug.
 */
export const MODEL = ["agreement", "model", "bugs"].map((f) => `dev/machines/gate/model/${f}.test.ts`);

/** The Effect 4 behavioral oracles (dev/oracles/), run alongside unit tests in every suite run. */
export const oracles = (root = ROOT) => [...new Glob("dev/oracles/**/*.oracle.test.ts").scanSync(root)].sort();

/** The files that read the one release in .build/release: a build beside one of them takes the files that it reads. */
const SHARED = /\.build\/release|helpers\/(deploys|release)/;
/** Files that load Vite's build config (`resolveConfig(..., "build")` wipes .cloudflare/output mid-`cf build`). */
const WIPES_BUILD = /resolveConfig\([^)]*["']build["']/;

/** Groups `dev/oracles/<sys>/*.oracle.test.ts` by system folder so one Bun process loads Effect once per system. */
function batchJobs(files: string[]): string[][] {
  const jobs: string[][] = [];
  const groups = new Map<string, string[]>();
  for (const f of files) {
    const m = /^(dev\/oracles\/[^/]+)\/.+\.oracle\.test\.ts$/.exec(f);
    if (!m) {
      jobs.push([f]);
      continue;
    }
    let group = groups.get(m[1]!);
    if (!group) {
      group = [];
      groups.set(m[1]!, group);
      jobs.push(group);
    }
    group.push(f);
  }
  return jobs;
}

export async function runUnit(
  files: string[],
  o: { jobs?: number; limitMs?: number; env?: Record<string, string | undefined> } = {}
): Promise<UnitRun> {
  const out: UnitRun = { failed: [], unfinished: [], passed: 0, ms: {} };
  const queue = batchJobs(files);
  const running = new Set<ReturnType<typeof Bun.spawn>>();
  let stopped = false;
  const timer = o.limitMs
    ? setTimeout(() => {
        stopped = true;
        for (const p of running) p.kill("SIGKILL");
      }, o.limitMs)
    : null;
  /** A command's end: its exit code, and all that it printed (the second part: its errors). */
  const run = async (cmd: string[], more: Record<string, string> = {}) => {
    const p = Bun.spawn(cmd, { cwd: ROOT, env: { ...process.env, ...o.env, ...more }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    running.add(p);
    const [a, b, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    running.delete(p);
    return { a, b, code };
  };
  // The release, built one time while the other files run. A file that reads it (or wipes .cloudflare/output) waits for it.
  const contents = new Map(files.map((f) => [f, readFileSync(join(ROOT, f), "utf8")]));
  const shared = new Set(files.filter((f) => SHARED.test(contents.get(f)!)));
  const waits = new Set(files.filter((f) => shared.has(f) || WIPES_BUILD.test(contents.get(f)!)));
  const release = shared.size ? run(["bun", "tests/helpers/release.ts"]) : null;
  let noRelease = false;
  const factor = Math.max(1, Number(o.env?.ERGA_TIME_FACTOR ?? process.env.ERGA_TIME_FACTOR) || 1);
  // In the full suite (no quick-check limitMs), raise bun:test's 5 s per-test timeout so subprocess-heavy tests
  // don't get killed while unit, browser, typecheck, and release build all compete for the machine's CPUs.
  const timeoutArgs = o.limitMs ? [] : ["--timeout", String(Math.min(30_000, Math.round(15_000 * factor)))];
  const worker = async () => {
    for (let batch = queue.shift(); batch && !stopped; batch = queue.shift()) {
      const needsWait = batch.some((f) => waits.has(f));
      const needsRelease = batch.some((f) => shared.has(f));
      const built = release && needsWait ? await release : null;
      if (built && built.code != 0 && !stopped && needsRelease) {
        // No release: its files do not run, and the run fails one time with the build's words.
        if (!noRelease) out.failed.push({ file: "tests/helpers/release.ts", out: (built.a + built.b).trim() });
        noRelease = true;
        continue;
      }
      const t = performance.now();
      const { a, b, code } = stopped
        ? { a: "", b: "", code: 1 }
        : await run(["bun", "test", ...timeoutArgs, ...batch.map((f) => `./${f}`)], { ERGA_RELEASE_READY: "1" });
      if (stopped && code != 0) {
        out.unfinished.push(...batch);
        break;
      }
      const elapsed = Math.round(performance.now() - t);
      for (const f of batch) out.ms[f] = elapsed;
      out.passed += Number(/^\s*(\d+) pass$/m.exec(b)?.[1] ?? 0);
      if (code != 0) out.failed.push({ file: batch.join(", "), out: (a + b).trim() });
    }
  };
  await Promise.all(Array.from({ length: Math.min(o.jobs ?? Math.ceil(availableParallelism() / 2), queue.length) }, worker));
  if (timer) clearTimeout(timer);
  for (const batch of queue) out.unfinished.push(...batch);
  return out;
}
