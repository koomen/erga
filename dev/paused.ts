// A gate's pause, told to the run that it paused. pauseHeavyJobs (dev/turn.ts) SIGSTOPs other heavy test runs for the
// gate's whole length and marks each paused PID here; at SIGCONT the run (tests/helpers/paused-note.ts: bun test's preload, and tests/e2e/run.ts) reads
// its mark and says on stderr how long it stood still. Bun's per-test timer counts that time too, so without the line
// a test that was in flight looks slow (2026-12-10: `fixed seed 3` "took 33 s" of a 49 s gate).
// A wait on a paused child that says exit 145 (128 + SIGSTOP; 147 on Linux) is the pause: not a failure, never retry on it, as it
// resumes after the gate (2026-12-11: a retry loop on it started one gaps run 4 times, and the paused ones resumed later).

import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// (The machine's temp folder, also in a unit test, which has one of its own: tests/helpers/no-real-erga.ts.)
const DIR = join(process.env.ERGA_GATE_TMPDIR ?? tmpdir(), "erga-paused");

/** Marks a PID as paused now by `by` (a gate). */
export function markPaused(pid: number, by: string, at = Date.now(), dir = DIR): void {
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, String(pid)), JSON.stringify({ at, by }));
  } catch {}
}

/** The line for a run that was paused, and its mark taken away; null when no gate paused it. */
export function takePauseNote(pid: number, now = Date.now(), dir = DIR): string | null {
  const file = join(dir, String(pid));
  let mark: { at: number; by: string };
  try {
    mark = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
  rmSync(file, { force: true });
  const s = Math.round((now - mark.at) / 1000);
  return `NOTE  paused ${s} s by a gate (${mark.by}): a test's time limit counted those ${s} s too. If a shell's wait said exit 145 for it, that was the pause: not a failure, never retry on it.`;
}
