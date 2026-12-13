// `bun run perf <case> [--base <ref>] [--rounds <n>]`: how long a step takes at this folder's code against the base's,
// the base by default where the branch left origin/main. A case is a step that a journey measures with
// tests/e2e/helpers/cost.ts (its first argument). Each round runs the case's journey file once in each tree, the two in
// turn, and in the other order at the next round, so that the machine's load falls on both alike. It says faster,
// slower, the same or inconclusive from a 95% interval of the paired differences: one run alone is not evidence. A
// report, never a gate: the journeys hold the counts, which do not vary; a time does.
//
// Times: the page's main thread's busy time in the step, and the step's whole time until its change is drawn.

import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ROOT, scratchRoot, sh } from "../deploy/root";

export type Verdict = "faster" | "slower" | "the same" | "inconclusive";

/** A difference within this share of the base's mean, at both ends of the interval, is the same. */
export const SAME = 0.02;

/** Student's t at 97.5% for 1 to 30 degrees of freedom; more: 1.96. */
const T975 = [
  12.71, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228, 2.201, 2.179, 2.16, 2.145, 2.131, 2.12, 2.11, 2.101, 2.093, 2.086,
  2.08, 2.074, 2.069, 2.064, 2.06, 2.056, 2.052, 2.048, 2.045, 2.042,
];

const mean = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / xs.length;

/** Head against base, from pairs (one of each in a round): the means, and the 95% interval of the change, as shares of the base. */
export function compare(pairs: [base: number, head: number][]): { base: number; head: number; lo: number; hi: number; verdict: Verdict } {
  const base = mean(pairs.map(([b]) => b)),
    head = mean(pairs.map(([, h]) => h));
  const d = pairs.map(([b, h]) => h - b);
  if (d.length < 2 || base <= 0) return { base, head, lo: -Infinity, hi: Infinity, verdict: "inconclusive" };
  const m = mean(d);
  const sd = Math.sqrt(d.reduce((s, x) => s + (x - m) ** 2, 0) / (d.length - 1));
  const half = (T975[d.length - 2] ?? 1.96) * (sd / Math.sqrt(d.length));
  const lo = (m - half) / base,
    hi = (m + half) / base;
  const verdict: Verdict = lo >= -SAME && hi <= SAME ? "the same" : hi < 0 ? "faster" : lo > 0 ? "slower" : "inconclusive";
  return { base, head, lo, hi, verdict };
}

interface Step {
  name: string;
  busyMs: number;
  ms: number;
  styled: number;
  laidOut: number;
}

/** The journey file that measures `name`, in the tree at `dir`, or null. */
function fileOf(dir: string, name: string): string | null {
  const r = sh(["git", "grep", "-l", "-F", `"${name}"`, "--", "tests/e2e/*.e2e.ts"], { cwd: dir });
  return r.ok ? (r.out.split("\n")[0] ?? null) : null;
}

/**
 * One run of `file` in `dir`: the case's steps, or why there are none. (A run that fails after the step still gives
 * it: a change that breaks a count is the one whose time is asked.)
 */
function run(dir: string, file: string, name: string, out: string): Step[] | string {
  rmSync(out, { force: true });
  const r = sh(["bun", "run", "test:e2e", file], { cwd: dir, env: { ...process.env, ERGA_COST_OUT: out } });
  const steps = existsSync(out)
    ? readFileSync(out, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Step)
        .filter((s) => s.name == name)
    : [];
  return steps.length
    ? steps
    : `the run did not measure "${name}"${r.ok ? "" : `; it failed:\n${(r.out + r.err).split("\n").slice(-15).join("\n")}`}`;
}

async function main() {
  const args = process.argv.slice(2);
  const opt = (flag: string) => {
    const i = args.indexOf(flag);
    return i >= 0 ? args.splice(i, 2)[1] : undefined;
  };
  const rounds = Number(opt("--rounds") ?? 8);
  const baseRef = opt("--base");
  const name = args.join(" ");
  if (!name || !(rounds >= 2)) {
    console.log('Usage: bun run perf "<case>" [--base <ref>] [--rounds <n>, 2 or more]: a case is the name a journey gives cost().');
    process.exit(1);
  }
  const file = fileOf(ROOT, name);
  if (!file)
    return (
      console.log(`FAIL  No journey measures "${name}" here: its name is cost()'s first argument (tests/e2e/helpers/cost.ts).`),
      process.exit(1)
    );
  const base = baseRef ? sh(["git", "rev-parse", `${baseRef}^{commit}`]) : sh(["git", "merge-base", "HEAD", "origin/main"]);
  if (!base.ok) return (console.log(`FAIL  No base: ${base.err}`), process.exit(1));
  const dir = join(scratchRoot(), `erga-perf-${base.out.slice(0, 12)}-${process.pid}`);
  const add = sh(["git", "worktree", "add", "--quiet", "--detach", dir, base.out]);
  if (!add.ok) return (console.log(`FAIL  git worktree add: ${add.err}`), process.exit(1));
  try {
    if (fileOf(dir, name) != file)
      return console.log(`FAIL  The base (${base.out.slice(0, 12)}) has no "${name}" in ${file}: nothing to compare.`);
    const i = sh(["bun", "install", "--frozen-lockfile", "--ignore-scripts"], { cwd: dir });
    if (!i.ok) return console.log(`FAIL  bun install in the base's folder: ${i.err.slice(-600)}`);
    console.log(`${name}: ${file}, this folder against ${base.out.slice(0, 12)}, ${rounds} rounds`);
    const pairs: [Step, Step][] = [];
    for (let r = 0; r < rounds; r++) {
      const order = r % 2 ? (["head", "base"] as const) : (["base", "head"] as const);
      const got: Record<string, Step> = {};
      for (const which of order) {
        const steps = run(which == "head" ? ROOT : dir, file, name, join(dir, `.perf-${which}.jsonl`));
        if (typeof steps == "string") return console.log(`FAIL  Round ${r + 1}, ${which}: the run failed.\n${steps}`);
        // (A journey that measures the case more than once: its steps' mean.)
        got[which] = {
          name,
          busyMs: mean(steps.map((s) => s.busyMs)),
          ms: mean(steps.map((s) => s.ms)),
          styled: steps[0].styled,
          laidOut: steps[0].laidOut,
        };
      }
      pairs.push([got.base, got.head]);
      console.log(
        `  round ${r + 1}: busy ${got.base.busyMs.toFixed(1)} → ${got.head.busyMs.toFixed(1)} ms, to drawn ${got.base.ms.toFixed(1)} → ${got.head.ms.toFixed(1)} ms`
      );
    }
    const pct = (x: number) => `${x >= 0 ? "+" : ""}${(x * 100).toFixed(1)}%`;
    for (const [label, key] of [
      ["the page's main thread, busy", "busyMs"],
      ["the step, until drawn", "ms"],
    ] as const) {
      const c = compare(pairs.map(([b, h]) => [b[key], h[key]]));
      console.log(
        `${label}: ${c.base.toFixed(1)} → ${c.head.toFixed(1)} ms, 95% from ${pct(c.lo)} to ${pct(c.hi)}: ${c.verdict.toUpperCase()}`
      );
    }
    const [b, h] = pairs[0];
    console.log(`counts: styled ${b.styled} → ${h.styled}, laid out ${b.laidOut} → ${h.laidOut}`);
  } finally {
    sh(["git", "worktree", "remove", "--force", dir]);
  }
}

if (import.meta.main) await main();
