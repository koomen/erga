// The suite's budgets: each journey file says its own in its opening comment ("// E1, budget 15 s (tests/e2e/budget.ts).
// The risk it covers: …"), so that a branch that changes a journey changes no file that others change too (one map of
// them all, tests/e2e/COVERAGE.md's table, was edited by nearly every branch). tests/e2e/run.ts reads each file's time
// from e2e's report and names the files that are over; tests/unit/dev/suite.test.ts holds every file to a budget.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Glob } from "bun";

/** The suite's whole budget of test time, in seconds: the sum of the journeys' budgets may not pass it. */
export const TOTAL_S = 422.5;

/** A journey file's budget, in seconds, from its opening comment's "// <Id>, budget <seconds> s" (0: it has none). */
export function budgetOf(text: string): number {
  return Number(/^(?:\/\/.*\n)*?\/\/ [A-Z]\d+, budget ([\d.]+) s\b/.exec(text)?.[1] ?? 0);
}

/** The suite's files: every e2e file but the live checks, which run by name only. */
export const suiteFiles = (root: string) =>
  [...new Glob("tests/e2e/**/*.e2e.ts").scanSync(root)].filter((f) => !f.startsWith("tests/e2e/live/")).sort();

/** The budget of each of the suite's files that has one. */
export function suiteBudgets(root: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const f of suiteFiles(root)) {
    const s = budgetOf(readFileSync(join(root, f), "utf8"));
    if (s > 0) out.set(f, s);
  }
  return out;
}

/** Each file's test time in e2e's report (.e2e/report.json), in seconds: its plain tests, and its journeys (a journey's time is its group's, not its steps'). */
export function fileSeconds(report: unknown): Map<string, number> {
  const out = new Map<string, number>();
  type Timed = { file?: string; attempts?: { durationMs?: number }[] };
  const run = (report as { run?: { results?: Timed[]; serialGroups?: Timed[] } } | null)?.run;
  for (const r of [...(run?.results ?? []), ...(run?.serialGroups ?? [])]) {
    const ms = (r.attempts ?? []).reduce((sum, a) => sum + (a.durationMs ?? 0), 0);
    if (r.file && ms) out.set(r.file, (out.get(r.file) ?? 0) + ms / 1000);
  }
  return out;
}

/** The files whose time in the report is over their budget, the worst first. */
export function overBudget(report: unknown, budget: Map<string, number>): { file: string; seconds: number; budget: number }[] {
  return [...fileSeconds(report)]
    .map(([file, s]) => ({ file, seconds: Math.round(s * 10) / 10, budget: budget.get(file) ?? 0 }))
    .filter((f) => f.budget && f.seconds > f.budget)
    .sort((a, b) => b.seconds / b.budget - a.seconds / a.budget);
}
