// A gate stops a gaps run whole (SIGSTOP of the coordinator and its workers, dev/turn.ts pauseHeavyJobs), and
// starts it again at its end. Its clock went on meanwhile: a fault's time limit would end at the restart, before its
// worker could answer, and a law with a timer of its own may fail for the pause. So a fault's time counts only while
// the run is awake, and a fault whose run was stopped meanwhile runs again.

/** How late a tick may come before it counts as a stop of the run, not a busy moment. */
const LATE_MS = 1_000;
const TICK_MS = 250;

/** The run's stops so far: the end of the last one (0: none). One meter for the run. */
let lastStopEnd = 0;
let meter: ReturnType<typeof setInterval> | null = null;

function startMeter(): void {
  if (meter) return;
  let last = Date.now();
  meter = setInterval(() => {
    const now = Date.now();
    if (now - last - TICK_MS >= LATE_MS) lastStopEnd = now;
    last = now;
  }, TICK_MS);
  meter.unref();
}

/** Whether the run was stopped at some time since `from` (a Date.now()). */
export function stoppedSince(from: number): boolean {
  startMeter();
  return lastStopEnd >= from;
}

/** Calls `expire` after `ms` of the run's awake time: a stop of the run does not count. `stop()` cancels it. */
export function awakeTimeout(ms: number, expire: () => void): { stop(): void } {
  let left = ms,
    last = Date.now();
  const t = setInterval(() => {
    const now = Date.now(),
      d = now - last;
    last = now;
    // (A tick that came very late: the run was stopped. Only one tick's worth of that time counts.)
    left -= d - TICK_MS >= LATE_MS ? TICK_MS : d;
    if (left <= 0) {
      clearInterval(t);
      expire();
    }
  }, TICK_MS);
  return { stop: () => clearInterval(t) };
}

/** `p`'s value, or "late" once `ms` of the run's awake time passed without it. */
export function awakeRace<T>(p: Promise<T>, ms: number): Promise<T | "late"> {
  return new Promise((done, fail) => {
    const t = awakeTimeout(ms, () => done("late"));
    p.then(
      (v) => (t.stop(), done(v)),
      (e) => (t.stop(), fail(e))
    );
  });
}
