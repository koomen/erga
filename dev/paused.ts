// A gate's pause, told to the run that it paused. pauseHeavyJobs (dev/turn.ts) SIGSTOPs other heavy test runs for the
// gate's whole length and marks each paused PID here; at SIGCONT the run's preload (tests/helpers/paused-note.ts) reads
// its mark and says on stderr how long it stood still. Bun's per-test timer counts that time too, so without the line
// a test that was in flight looks slow (2026-12-10: `fixed seed 3` "took 33 s" of a 49 s gate).

import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DIR = join(tmpdir(), "erga-paused");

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
  return `NOTE  paused ${s} s by a gate (${mark.by}): a test's time limit counted those ${s} s too.`;
}
