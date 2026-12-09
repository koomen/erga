// Interruptible virtual Effect Clock for tests and oracles: each sleep yields a macrotask (so races and interruption
// behave like real timers without wall-clock waiting), records its requested delay in ms, and advances virtual time.

import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

export function virtualClock(start = 1_000_000) {
  let now = start;
  const sleeps: number[] = [];
  const nanos = () => BigInt(now) * 1_000_000n;
  const clock: Clock.Clock = {
    currentTimeMillisUnsafe: () => now,
    currentTimeMillis: Effect.sync(() => now),
    currentTimeNanosUnsafe: nanos,
    currentTimeNanos: Effect.sync(nanos),
    monotonicTimeNanosUnsafe: nanos,
    monotonicTimeNanos: Effect.sync(nanos),
    sleep: (d) =>
      Effect.callback<void>((resume) => {
        const ms = Duration.toMillis(d);
        const t = setTimeout(() => {
          sleeps.push(ms);
          now += ms;
          resume(Effect.void);
        }, 0);
        return Effect.sync(() => clearTimeout(t));
      }),
  };
  return { clock, sleeps, now: () => now };
}

/** Manual-advance virtual Effect Clock: sleeps stay pending until `advance(ms)` moves past them or the fiber is interrupted. */
export function manualClock(start = 1_000_000) {
  let now = start;
  const pending = new Set<{ at: number; resume: () => void }>();
  const nanos = () => BigInt(now) * 1_000_000n;
  const tick = () => new Promise<void>((r) => setTimeout(r, 0));
  const clock: Clock.Clock = {
    currentTimeMillisUnsafe: () => now,
    currentTimeMillis: Effect.sync(() => now),
    currentTimeNanosUnsafe: nanos,
    currentTimeNanos: Effect.sync(nanos),
    monotonicTimeNanosUnsafe: nanos,
    monotonicTimeNanos: Effect.sync(nanos),
    sleep: (d) =>
      Effect.callback<void>((resume) => {
        const entry = { at: now + Duration.toMillis(d), resume: () => resume(Effect.void) };
        pending.add(entry);
        return Effect.sync(() => {
          pending.delete(entry);
        });
      }),
  };
  const advance = async (ms: number) => {
    const target = now + ms;
    await tick();
    for (;;) {
      let next: { at: number; resume: () => void } | null = null;
      for (const p of pending) if (p.at <= target && (!next || p.at < next.at)) next = p;
      if (!next) break;
      pending.delete(next);
      now = Math.max(now, next.at);
      next.resume();
      await tick();
    }
    now = target;
  };
  return { clock, advance, tick, now: () => now };
}
