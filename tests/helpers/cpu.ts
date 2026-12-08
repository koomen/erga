// Load-independent CPU cost measurement for unit tests and oracles: process CPU time (user + system, immune to OS
// preemption) normalized against a fixed linear scan in the same process (immune to CPU speed and E/P-core shifts).

const SAMPLE = "The quick brown fox jumps over the lazy dog. 0123456789\n".repeat(1800); // ~100 KB

/** Deterministic O(N) CPU baseline: 50 FNV-1a passes over ~100 KB (~7 ms on M4 Max). */
function baseline(): number {
  let h = 2166136261;
  for (let r = 0; r < 50; r++) {
    for (let i = 0; i < SAMPLE.length; i++) h = Math.imul(h ^ SAMPLE.charCodeAt(i), 16777619);
  }
  return h;
}

/** Minimum process CPU time in microseconds across `runs` invocations (filters one-off JIT/GC thread spikes). */
export function minCpuUs(fn: () => unknown, runs = 3): number {
  let best = Infinity;
  for (let i = 0; i < runs; i++) {
    const start = process.cpuUsage();
    fn();
    const d = process.cpuUsage(start);
    best = Math.min(best, d.user + d.system);
  }
  return best;
}

/** One calibrated linear baseline in microseconds; reuse across multiple checks in the same test. */
export const calibrateCpuUs = (): number => Math.max(1, minCpuUs(baseline, 3));

/** Ratio of `fn`'s minimum CPU time to one deterministic 5M-char linear scan in the same process. */
export function cpuRatio(
  fn: () => unknown,
  opts: { runs?: number; baseUs?: number } = {}
): { ratio: number; cpuMs: number; baseMs: number } {
  const base = opts.baseUs ?? calibrateCpuUs();
  const work = minCpuUs(fn, opts.runs ?? 3);
  return { ratio: work / base, cpuMs: work / 1000, baseMs: base / 1000 };
}
