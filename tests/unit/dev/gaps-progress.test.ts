// A long run of gaps.ts says how far it is while it runs (dev/oracles/gaps-progress.ts): faults done of all, and the
// time left at the pace so far.

import { expect, test } from "bun:test";
import { progressLine } from "../../../dev/oracles/gaps-progress";

test("a run's progress: done of all, the share, and the time left at the pace so far", () => {
  expect(progressLine(0, 800, 5_000)).toBe("gaps: 0/800 faults (0%), no estimate yet");
  expect(progressLine(200, 800, 40 * 60_000)).toBe("gaps: 200/800 faults (25%), about 2h00m left");
  expect(progressLine(790, 800, 60 * 60_000)).toBe("gaps: 790/800 faults (98%), about 1m left");
  expect(progressLine(800, 800, 60 * 60_000)).toBe("gaps: 800/800 faults (100%), about 0m left");
});
