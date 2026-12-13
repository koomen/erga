// A gaps run that a gate stopped (dev/oracles/gaps-pause.ts): its faults' time limits count only its awake time, and
// it knows that it was stopped. Bun.sleepSync holds the run's event loop as a SIGSTOP does.

import { expect, test } from "bun:test";
import { awakeRace, awakeTimeout, stoppedSince } from "../../../dev/oracles/gaps-pause";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("a fault's time limit does not end in a stop of the run: only its awake time counts", async () => {
  let expired = false;
  const t = awakeTimeout(800, () => (expired = true));
  Bun.sleepSync(1_500); // stopped, longer than the limit
  await wait(300);
  expect(expired).toBe(false);
  await wait(800);
  expect(expired).toBe(true);
  t.stop();
});

test("the run knows that it was stopped since a time, and not before it", async () => {
  const from = Date.now();
  expect(stoppedSince(from)).toBe(false);
  await wait(300);
  expect(stoppedSince(from)).toBe(false);
  Bun.sleepSync(1_500);
  await wait(300);
  expect(stoppedSince(from)).toBe(true);
  await wait(300);
  expect(stoppedSince(Date.now())).toBe(false);
});

test("a fault that never ends, wherever it waits, is late after its awake time; one that ends gives its value", async () => {
  // 2026-12-13: a run waited 5 hours at 111 of 114 faults, its coordinator and its last worker both idle.
  expect(await awakeRace(new Promise(() => {}), 300)).toBe("late");
  expect(await awakeRace(Promise.resolve(7), 60_000)).toBe(7);
});
