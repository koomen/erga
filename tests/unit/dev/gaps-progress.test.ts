// A long run of gaps.ts says how far it is while it runs (dev/oracles/gaps-progress.ts): faults done of all, and the
// time left at the pace so far. And of a worker that gave no good answer it says why: the timeout, or how it ended.

import { expect, test } from "bun:test";
import { progressLine, whyGone } from "../../../dev/oracles/gaps-progress";

test("a run's progress: done of all, the share, and the time left at the pace so far", () => {
  expect(progressLine(0, 800, 5_000)).toBe("gaps: 0/800 faults (0%), no estimate yet");
  expect(progressLine(200, 800, 40 * 60_000)).toBe("gaps: 200/800 faults (25%), about 2h00m left");
  expect(progressLine(790, 800, 60 * 60_000)).toBe("gaps: 790/800 faults (98%), about 1m left");
  expect(progressLine(800, 800, 60 * 60_000)).toBe("gaps: 800/800 faults (100%), about 0m left");
});

test("why a worker gave no good answer: the timeout, its exit code or its signal, and its last stderr lines", () => {
  const none = { timedOut: false, timeoutMs: 30_000, ended: null, stderr: "" };
  expect(whyGone({ ...none, timedOut: true, ended: { exitCode: null, signal: "SIGKILL" } })).toBe(
    "no answer in 30 s (timeout); it wrote nothing to stderr"
  );
  expect(whyGone({ ...none, ended: { exitCode: 1, signal: null }, stderr: "a\nb\nc\nd\ne\nerror: no such file\n" })).toBe(
    "the worker exited with code 1; its last stderr lines:\nb\nc\nd\ne\nerror: no such file"
  );
  expect(whyGone({ ...none, ended: { exitCode: null, signal: "SIGTERM" } })).toBe(
    "the worker was ended by SIGTERM; it wrote nothing to stderr"
  );
  expect(whyGone(none)).toBe("the worker's answer was not ok; it wrote nothing to stderr");
});
