// A failed journey file runs again once, in the same run (tests/e2e/run.ts): a file that passes the second time was a
// flake, and the run passes; a file that fails twice fails it. The whole file, not the step: a journey's steps go on
// from the state the steps before them left (fixtures.ts), so a step alone can't run again (e2e's own retries). Only the files that failed run again, and only a few
// (RERUN_FILES): a change that breaks many journeys fails at once. Each rerun is logged (.erga/telemetry.jsonl, kind
// "flake": file, test, error, and what the second run did), so a journey that flakes again and again gets fixed, not
// just run again. (2026-12-14: 20 of 108 gates failed, mostly on other branches' flakes; each cost its agent a round
// trip of 5 to 58 minutes for a --rerun.)

/** At most this many failed files run again: more is a broken change, not a flake. */
export const RERUN_FILES = 3;

export interface Failure {
  readonly file: string;
  readonly test: string;
  readonly error: string;
}

interface Report {
  run?: {
    results?: {
      testId?: string;
      file?: string;
      titlePath?: string[];
      status?: string;
      selected?: boolean;
      attempts?: { error?: { message?: string } }[];
    }[];
    serialGroups?: { attempts?: { members?: { testId?: string; error?: { message?: string } }[] }[] }[];
    errors?: unknown[];
  };
}

/** The tests that failed in e2e's report (.e2e/report.json), each with its error's first line. */
export function failuresOf(report: unknown): Failure[] {
  const run = (report as Report | null)?.run;
  const memberErrors = new Map<string, string>();
  for (const g of run?.serialGroups ?? [])
    for (const a of g.attempts ?? [])
      for (const m of a.members ?? []) if (m.testId && m.error?.message) memberErrors.set(m.testId, m.error.message);
  return (run?.results ?? [])
    .filter((r) => r.selected !== false && r.status != "skipped" && r.status != "passed")
    .map((r) => ({
      file: r.file ?? "?",
      test: (r.titlePath ?? []).join(" › "),
      error: (r.attempts?.at(-1)?.error?.message ?? memberErrors.get(r.testId ?? "") ?? r.status ?? "?").split("\n")[0]!.slice(0, 300),
    }));
}

/** The files to run again, or null: none failed, a run error that no test owns, or more than RERUN_FILES files. */
export function rerunFiles(report: unknown, failed = failuresOf(report)): string[] | null {
  if (!failed.length || ((report as Report | null)?.run?.errors ?? []).length) return null;
  const files = [...new Set(failed.map((f) => f.file))];
  // (A failure in a helper's file, or a file that is no journey, runs no test again: no rerun.)
  return files.length <= RERUN_FILES && files.every((f) => /^tests\/e2e\/.+\.e2e\.ts$/.test(f)) ? files : null;
}

/** What the run logs of a rerun: each first failure, and whether its file passed the second time. */
export function flakeRows(first: readonly Failure[], second: unknown, secondOk: boolean): (Failure & { again: "passed" | "failed" })[] {
  const still = new Set(failuresOf(second).map((f) => f.file));
  return first.map((f) => ({ ...f, again: secondOk || !still.has(f.file) ? "passed" : "failed" }));
}
