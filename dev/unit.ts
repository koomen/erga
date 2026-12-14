// Runs unit test files (bun test), many at once. Pure fast files are grouped by folder into small batches so one Bun
// process loads shared modules once; files that mutate process state (`ISOLATE`) or spawn subprocesses/servers/browsers
// (`HEAVY`) run solo and start first (LPT-first) so there is no straggler tail. `model.test.ts` and `bugs.test.ts` share
// one process so the gate model's 138,000-situation `suite()` runs once instead of twice.
//
// The files that read the one release in .build/release (tests/helpers/deploys.ts) wait for a single background build
// (tests/helpers/release.ts) without blocking workers on ready jobs; ERGA_RELEASE_READY tells each file to build none.
//
// The suite's batches start longest first by their times in its last run on this machine (`UNIT_TIMES`; a batch with
// no time yet, first): the gate's step was a 40 s oracle that started after the dev tools' files, and ended last.
//
// A file's output shows only when it fails. `limitMs` stops the run: the files that did not end are `unfinished`.
//
// The gate model's check (dev/machines/gate/model/) is three files more, in the suite only (`MODEL`).

import { Glob } from "bun";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { availableParallelism, loadavg } from "node:os";
import { join } from "node:path";
import { fastGitEnv, scratchRoot } from "../deploy/root";
import { timeFactor } from "../tests/e2e/helpers/cores";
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
  /** Each batch that ran, with its time. */
  batches: { files: string[]; ms: number }[];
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
/** Files that mutate module cache, env, cwd, or globals: always solo so nothing can bleed across files. */
const ISOLATE =
  /mock\.module|process\.chdir|process\.env(?:\.[A-Z0-9_]+|\[[^\]]+\])\s*=|delete\s+process\.env|(?:globalThis|global)\.[A-Za-z0-9_$]+\s*=|Object\.defineProperty\(\s*(?:globalThis|global)|setSystemTime|Date\.now\s*=|spyOn\(\s*(?:Date|console|process|globalThis|fetch)|\buseAssets\(/;
/** Files that start subprocesses, servers, browsers, Miniflare, or git repos: run solo and early (LPT-first). */
const HEAVY =
  /Bun\.spawn|spawnSync|\bspawn\(|\bexecFile|\bexecSync|\bserve(?:<[^>]*>)?\(|createServer|miniflare|verifyDemoSpec|helpers\/(?:erga-doc|git-world|browser|aws-machine|cloudflare-setup|cloudflare-move)/;
/** Subprocess-heavy files whose runtime exceeds what file byte size alone predicts: schedule first in LPT order. */
const VERY_SLOW = /helpers\/git-world|dev\/oracles\/gaps\.ts|bridge-updater/;

const MODEL_MAIN = "dev/machines/gate/model/model.test.ts";
const MODEL_BUGS = "dev/machines/gate/model/bugs.test.ts";
const BATCH_SIZE = 14;
/**
 * Each batch's time in the suite's last run on this machine, by its first file: its order in the next one. (Read as
 * tests/e2e/run.ts loads this module: it then gives the run a temp folder of its own, which goes at the end.)
 */
export const UNIT_TIMES = join(scratchRoot(), "erga-unit-times.json");
const timesIn = (path?: string): Record<string, number> => {
  if (!path) return {};
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return {};
  }
};

function chunk(xs: string[], size: number): string[][] {
  const out: string[][] = [];
  for (let i = 0; i < xs.length; i += size) out.push(xs.slice(i, i + size));
  return out;
}

/** Plans ready and release-waiting batches: heavy/model first, isolated solo, clean fast files chunked by folder. */
export function planUnitJobs(
  files: string[],
  textOf: (file: string) => string = (f) => readFileSync(join(ROOT, f), "utf8"),
  last: Record<string, number> = {}
): { ready: string[][]; waiting: string[][]; shared: Set<string>; waits: Set<string> } {
  const contents = new Map(files.map((f) => [f, textOf(f)]));
  const shared = new Set(files.filter((f) => SHARED.test(contents.get(f)!)));
  const waits = new Set(files.filter((f) => shared.has(f) || WIPES_BUILD.test(contents.get(f)!)));
  const fileSet = new Set(files);
  const combineModel = fileSet.has(MODEL_MAIN) && fileSet.has(MODEL_BUGS);
  let emittedModel = false;

  const modelJobs: string[][] = [];
  const oracleGroups = new Map<string, string[]>();
  const heavyReady: string[][] = [];
  const isolateReady: string[][] = [];
  const fastReadyByDir = new Map<string, string[]>();
  const heavyWait: string[][] = [];
  const isolateWait: string[][] = [];
  const fastWait: string[] = [];

  for (const f of files) {
    if (combineModel && (f == MODEL_MAIN || f == MODEL_BUGS)) {
      if (!emittedModel) {
        modelJobs.push([MODEL_MAIN, MODEL_BUGS]);
        emittedModel = true;
      }
      continue;
    }
    if (f.startsWith("dev/machines/gate/model/")) {
      modelJobs.push([f]);
      continue;
    }
    const om = /^(dev\/oracles\/[^/]+)\/.+\.oracle\.test\.ts$/.exec(f);
    if (om) {
      let group = oracleGroups.get(om[1]!);
      if (!group) {
        group = [];
        oracleGroups.set(om[1]!, group);
      }
      group.push(f);
      continue;
    }
    const text = contents.get(f)!;
    const isWait = waits.has(f);
    const isRule = f.startsWith("tests/rules/");
    const isIsolate = ISOLATE.test(text);
    const isHeavy = !isRule && HEAVY.test(text);
    if (isWait) {
      if (isHeavy || WIPES_BUILD.test(text)) heavyWait.push([f]);
      else if (isIsolate) isolateWait.push([f]);
      else fastWait.push(f);
    } else if (isHeavy) {
      heavyReady.push([f]);
    } else if (isIsolate) {
      isolateReady.push([f]);
    } else {
      const dir = f.slice(0, f.lastIndexOf("/"));
      let group = fastReadyByDir.get(dir);
      if (!group) {
        group = [];
        fastReadyByDir.set(dir, group);
      }
      group.push(f);
    }
  }

  // Largest oracle folders and heaviest solo files first (LPT-first) to avoid straggler tails.
  const byLenDesc = (a: string[], b: string[]) => (contents.get(b[0]!)?.length ?? 0) - (contents.get(a[0]!)?.length ?? 0);
  const byHeavyDesc = (a: string[], b: string[]) =>
    Number(VERY_SLOW.test(contents.get(b[0]!) ?? "")) - Number(VERY_SLOW.test(contents.get(a[0]!) ?? "")) || byLenDesc(a, b);
  heavyReady.sort(byHeavyDesc);
  heavyWait.sort(byHeavyDesc);
  isolateReady.sort(byLenDesc);
  isolateWait.sort(byLenDesc);
  const oracleJobs = [...oracleGroups.values()].flatMap((g) => chunk(g, 10)).sort((a, b) => b.length - a.length);
  const fastReadyJobs = [...fastReadyByDir.values()].flatMap((g) => chunk(g, BATCH_SIZE));
  const fastWaitJobs = chunk(fastWait, BATCH_SIZE);

  // Longest first by the last run's times; a batch with none keeps its place, ahead of those with one.
  const at = (b: string[]) => last[b[0]!] ?? Infinity;
  const byLast = (xs: string[][]) => [...xs].sort((a, b) => Number(at(a) < at(b)) - Number(at(a) > at(b)));
  return {
    ready: byLast([...modelJobs, ...heavyReady, ...oracleJobs, ...isolateReady, ...fastReadyJobs]),
    waiting: byLast([...heavyWait, ...isolateWait, ...fastWaitJobs]),
    shared,
    waits,
  };
}

export async function runUnit(
  files: string[],
  o: {
    jobs?: number;
    limitMs?: number;
    env?: Record<string, string | undefined>;
    releaseGate?: Promise<unknown>;
    /** A file of each batch's time from the last run (UNIT_TIMES): read for the order, written at the end. */
    times?: string;
    /** Called before spawning each test batch or release build (e.g. cooperative yield to an active gate/live round). */
    beforeBatch?: () => Promise<void>;
  } = {}
): Promise<UnitRun> {
  const out: UnitRun = { failed: [], unfinished: [], passed: 0, ms: {}, batches: [] };
  const { ready, waiting, shared, waits } = planUnitJobs(files, undefined, timesIn(o.times));
  const totalBatches = ready.length + waiting.length;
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
    const p = Bun.spawn(cmd, {
      cwd: ROOT,
      env: fastGitEnv({ ...process.env, ...o.env, ...more }),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    running.add(p);
    const [a, b, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    running.delete(p);
    return { a, b, code };
  };
  // The release, built one time (after any `releaseGate`, e.g. worker-build) while non-waiting jobs run.
  let releaseDone = !shared.size;
  const release = shared.size
    ? (o.releaseGate ? o.releaseGate.catch(() => {}) : Promise.resolve())
        .then(async () => {
          await o.beforeBatch?.();
          return stopped ? { a: "", b: "", code: 1 } : run(["bun", "tests/helpers/release.ts"]);
        })
        .then((r) => {
          releaseDone = true;
          return r;
        })
    : null;
  let noRelease = false;
  const explicitFactor = Math.max(1, Number(o.env?.ERGA_TIME_FACTOR ?? process.env.ERGA_TIME_FACTOR) || 1);
  const cores = availableParallelism();
  // In full/unlimited runs (no quick-check limitMs), scale bun:test's timeout and ERGA_TIME_FACTOR with current load
  // so subprocess-heavy tests and until() waits don't fail under machine load (and never below an explicit caller factor).
  const batchScaling = () => {
    if (o.limitMs) return { timeoutArgs: [] as string[], moreEnv: {} as Record<string, string> };
    const factor = Math.max(explicitFactor, timeFactor(loadavg()[0], cores));
    return {
      timeoutArgs: ["--timeout", String(Math.min(30_000, Math.round(15_000 * factor)))],
      moreEnv: { ERGA_TIME_FACTOR: String(factor) },
    };
  };
  const nextBatch = async (): Promise<string[] | undefined> => {
    if (stopped) return undefined;
    if (releaseDone && waiting.length) return waiting.shift();
    if (ready.length) return ready.shift();
    if (!waiting.length) return undefined;
    await release;
    return stopped ? undefined : waiting.shift();
  };
  const worker = async () => {
    for (let batch = await nextBatch(); batch && !stopped; batch = await nextBatch()) {
      const needsWait = batch.some((f) => waits.has(f));
      const needsRelease = batch.some((f) => shared.has(f));
      const built = release && needsWait ? await release : null;
      if (built && built.code != 0 && !stopped && needsRelease) {
        // No release: its files do not run, and the run fails one time with the build's words.
        if (!noRelease) out.failed.push({ file: "tests/helpers/release.ts", out: (built.a + built.b).trim() });
        noRelease = true;
        continue;
      }
      await o.beforeBatch?.();
      if (stopped) {
        out.unfinished.push(...batch);
        break;
      }
      const { timeoutArgs, moreEnv } = batchScaling();
      const t = performance.now();
      const { a, b, code } = stopped
        ? { a: "", b: "", code: 1 }
        : await run(["bun", "test", ...timeoutArgs, ...batch.map((f) => `./${f}`)], { ERGA_RELEASE_READY: "1", ...moreEnv });
      if (stopped && code != 0) {
        out.unfinished.push(...batch);
        break;
      }
      const elapsed = Math.round(performance.now() - t);
      for (const f of batch) out.ms[f] = elapsed;
      out.batches.push({ files: batch, ms: elapsed });
      out.passed += Number(/^\s*(\d+) pass$/m.exec(b)?.[1] ?? 0);
      if (code != 0) out.failed.push({ file: batch.join(", "), out: (a + b).trim() });
    }
  };
  await Promise.all(Array.from({ length: Math.min(o.jobs ?? Math.ceil(availableParallelism() / 2), totalBatches) }, worker));
  if (timer) clearTimeout(timer);
  if (o.times && out.batches.length)
    try {
      writeFileSync(`${o.times}.${process.pid}`, JSON.stringify(Object.fromEntries(out.batches.map((b) => [b.files[0]!, b.ms]))));
      renameSync(`${o.times}.${process.pid}`, o.times);
    } catch {
      /* the order stays the plan's */
    }
  for (const batch of [...ready, ...waiting]) out.unfinished.push(...batch);
  return out;
}
