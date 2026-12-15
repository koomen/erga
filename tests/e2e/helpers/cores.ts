// How many e2e workers to run at once (e2e.config.ts), from the cores this machine really has for us.
//
// In a container, os.availableParallelism() and nproc can report the host's cores, not the container's share:
// the cgroup's CPU quota (v2 cpu.max, v1 cpu.cfs_quota_us / cpu.cfs_period_us) says what it may use. The smallest
// wins. Memory caps it too: each worker runs a dev server (about 1.7 GB: Vite 1.2, workerd 0.4) and a Chromium
// (TEST_MEM_PER_JOB_MB, 2048 MB).
//
//   TEST_JOBS=n            exactly n at once
//   TEST_CORES_PER_JOB=c   one at once for every c usable cores (default 2)
//   TEST_MEM_PER_JOB_MB=m  one at once for every m MB of memory (default 2048)
//
//   bun tests/e2e/helpers/cores.ts     prints "<jobs> <cores> <why>"

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { availableParallelism, totalmem } from "node:os";
import { join } from "node:path";

const read = (path: string) => {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return null;
  }
};

/** The cores the cgroup's quota allows (rounded up, at least 1), or null with no quota. `root`: the cgroup folder. */
export function cgroupCores(root = "/sys/fs/cgroup"): { cores: number; from: string } | null {
  // v2: "max 100000" (no limit) or "<quota> <period>".
  const v2 = read(join(root, "cpu.max"))?.split(/\s+/);
  if (v2 && v2[0] != "max" && Number(v2[0]) > 0 && Number(v2[1]) > 0)
    return { cores: Math.max(1, Math.ceil(Number(v2[0]) / Number(v2[1]))), from: "cgroup v2 cpu.max" };
  // v1: a quota of -1 is no limit.
  for (const dir of [join(root, "cpu"), join(root, "cpu,cpuacct"), root]) {
    const quota = Number(read(join(dir, "cpu.cfs_quota_us"))),
      period = Number(read(join(dir, "cpu.cfs_period_us")));
    if (quota > 0 && period > 0) return { cores: Math.max(1, Math.ceil(quota / period)), from: "cgroup v1 cfs quota" };
  }
  return null;
}

/** The memory the cgroup allows, in bytes, or null with no limit. */
export function cgroupMemory(root = "/sys/fs/cgroup"): number | null {
  for (const file of ["memory.max", "memory/memory.limit_in_bytes", "memory.limit_in_bytes"]) {
    const v = Number(read(join(root, file)));
    // v1 says "no limit" with a huge number.
    if (v > 0 && v < 2 ** 60) return v;
  }
  return null;
}

export interface Plan {
  jobs: number;
  cores: number;
  why: string;
}

/** How many at once, and why. Everything it reads can be given, for tests. */
/** A run's browser workers at most: two runs at once on the machine (dev/turn.ts, GATE_RUNS) share its cores. */
export const E2E_MAX_JOBS = 4;

export function testJobs(opts: { env?: Record<string, string | undefined>; root?: string; reported?: number; memory?: number } = {}): Plan {
  const env = opts.env ?? process.env;
  const reported = opts.reported ?? availableParallelism();
  const quota = cgroupCores(opts.root);
  const cores = quota && quota.cores < reported ? quota.cores : reported;
  const coresWhy = quota && quota.cores < reported ? `${cores} cores (${quota.from}; the OS reports ${reported})` : `${cores} cores`;
  if (Number(env.TEST_JOBS) >= 1) return { jobs: Math.floor(Number(env.TEST_JOBS)), cores, why: `${coresWhy}; TEST_JOBS=${env.TEST_JOBS}` };
  const perJob = Number(env.TEST_CORES_PER_JOB) > 0 ? Number(env.TEST_CORES_PER_JOB) : 2;
  const byCores = Math.max(1, Math.floor(cores / perJob));
  const memory = Math.min(opts.memory ?? totalmem(), cgroupMemory(opts.root) ?? Infinity);
  const memPerJob = (Number(env.TEST_MEM_PER_JOB_MB) > 0 ? Number(env.TEST_MEM_PER_JOB_MB) : 2048) * 2 ** 20;
  const byMemory = Math.max(1, Math.floor(memory / memPerJob));
  const jobs = Math.min(E2E_MAX_JOBS, byCores, byMemory);
  const why =
    `${coresWhy}, ${perJob} a job${env.TEST_CORES_PER_JOB ? " (TEST_CORES_PER_JOB)" : ""}` +
    (byMemory < byCores ? `; capped by ${Math.round(memory / 2 ** 30)} GB of memory, ${memPerJob / 2 ** 20} MB a job` : "");
  return { jobs, cores, why };
}

/**
 * How much longer than on a quiet machine a step may take: the tests' time limits are multiplied by it (e2e.config.ts).
 * From 1 (a quiet machine) to 3. The larger of two measures as the run starts: the load of the last minute for each
 * core, and the cores that other processes use right now (`busy`: the load's minute is late when another test run has
 * just started). With other test runs on the machine, a step took 2 to 3 times as long, and a limit made for a quiet
 * machine failed it. A machine with fewer than 16 cores always has 3: the limits are the Mac Studio's, and GitHub's
 * runner (4 cores) is slow in bursts with one journey on it and no load to measure (tests/e2e/COVERAGE.md).
 */
export function timeFactor(load: number, cores: number, busy = 0): number {
  if (cores < 16) return 3;
  const n = Math.max(1, cores);
  return Math.min(3, Math.max(1, Math.round(Math.max(load / n, 1 + busy / n) * 10) / 10));
}

/**
 * The suite's whole-run time limit in seconds on a 16+ core machine: 60 s quiet with 8 browser workers, so 120 s with
 * E2E_MAX_JOBS (4: the browser tests took 122 s with 4 at load 30, 2026-12-15), scaled by the larger of the load
 * factors at the run's start and at its end (the load rises while it runs: 1.3 at the start and 3 at the end failed a
 * passing gate at 78 s, 2026-12-15); 0 on smaller machines.
 */
export function suiteLimit(cores: number, start: number, end: number, explicit = 0): number {
  if (explicit > 0) return explicit;
  return cores >= 16 ? Math.round(((60 * 8) / E2E_MAX_JOBS) * Math.max(1, start, end)) : 0;
}

/** Scales a millisecond timeout by `factor`, always returning a positive safe integer (e.g. `25_000 * 1.1` is a float). */
export const scaleMs = (ms: number, factor: number): number => Math.max(1, Math.round(ms * Math.max(1, factor)));

/** The cores in use right now, by all processes: the sum of `ps`'s CPU shares. 0 when `ps` gives none. */
export function busyCores(): number {
  const out = spawnSync("ps", ["-A", "-o", "%cpu="], { encoding: "utf8", timeout: 10_000 }).stdout ?? "";
  return out.split("\n").reduce((sum, line) => sum + (Number(line) || 0), 0) / 100;
}

if (import.meta.main) {
  const p = testJobs();
  console.log(`${p.jobs} ${p.cores} ${p.why}`);
}
