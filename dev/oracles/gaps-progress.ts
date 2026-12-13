// What a run of gaps.ts says of itself: how far it is, while it runs (a long run, of hours, can be judged without
// stopping it), and why a worker that gave no answer went.

/** The time left at the pace so far. */
export const msLeft = (done: number, total: number, elapsedMs: number) => ((total - done) * elapsedMs) / done;

/** "gaps: 200/800 faults (25%), about 2h00m left": the time left at the pace so far. */
export function progressLine(done: number, total: number, elapsedMs: number): string {
  const head = `gaps: ${done}/${total} faults (${total ? Math.floor((done / total) * 100) : 100}%)`;
  if (!done) return `${head}, no estimate yet`;
  const m = Math.round(msLeft(done, total, elapsedMs) / 60_000);
  return `${head}, about ${m >= 60 ? `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m` : `${m}m`} left`;
}

/**
 * Why a worker gave no good answer: the timeout, or how it ended (its exit code, or the signal that ended it; `ended`
 * null: it still runs), then the last lines it wrote to stderr. "worker exited" alone named a timeout and a crash alike.
 */
export function whyGone(w: {
  timedOut: boolean;
  timeoutMs: number;
  ended: { exitCode: number | null; signal: string | null } | null;
  stderr: string;
}): string {
  const how = w.timedOut
    ? `no answer in ${Math.round(w.timeoutMs / 1000)} s (timeout)`
    : !w.ended
      ? "the worker's answer was not ok"
      : w.ended.signal
        ? `the worker was ended by ${w.ended.signal}`
        : `the worker exited with code ${w.ended.exitCode}`;
  const last = w.stderr.trim().split("\n").slice(-5).join("\n");
  return last ? `${how}; its last stderr lines:\n${last}` : `${how}; it wrote nothing to stderr`;
}
