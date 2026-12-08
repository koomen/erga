// Unit tests for the pure hold-and-clear state machine and problem formatters (shared/problem-hold.ts).

import { expect, test } from "bun:test";
import {
  DEFAULT_HOLD_MS,
  emptyHold,
  formatProblemNotice,
  holdStep,
  problemKey,
  sanitizeProblemMessage,
} from "../../../shared/problem-hold.ts";

test("flicker: problem following a save is cancelled when a fixing save lands within the hold", () => {
  let s = emptyHold<string>();
  let r = holdStep(s, { on: "save", paths: ["app.js"], at: 1_000 });
  s = r.state;
  expect(r.effects).toEqual([]);

  r = holdStep(s, { on: "problem", key: "syntax:app.js:10", paths: ["app.js"], now: 1_200, holdMs: DEFAULT_HOLD_MS, payload: "err" });
  s = r.state;
  expect(r.effects).toEqual([{ do: "schedule", id: 1, delayMs: 2_800 }]);

  // Fixing save at t=2_000 (within 3 s hold) cancels the pending notification.
  r = holdStep(s, { on: "save", paths: ["app.js"], at: 2_000 });
  s = r.state;
  expect(r.effects).toEqual([{ do: "cancel", id: 1 }]);
  expect(s.held).toEqual([]);

  // Even a late stale fire produces nothing.
  r = holdStep(s, { on: "fire", id: 1, now: 4_000 });
  expect(r.effects).toEqual([]);
});

test("persistent breakage: fires once after hold expires and deduplicates repeat reports", () => {
  let s = emptyHold<string>();
  s = holdStep(s, { on: "save", paths: ["app.js"], at: 1_000 }).state;
  const r1 = holdStep(s, { on: "problem", key: "syntax:app.js:407", paths: ["app.js"], now: 1_100, holdMs: 3_000, payload: "broken" });
  s = r1.state;
  expect(r1.effects).toEqual([{ do: "schedule", id: 1, delayMs: 2_900 }]);

  // Repeat report while still held is ignored.
  const dup = holdStep(s, { on: "problem", key: "syntax:app.js:407", paths: ["app.js"], now: 1_500, holdMs: 3_000, payload: "broken" });
  expect(dup.effects).toEqual([]);

  // Timer expires at t=4_000 -> notifies once.
  const fired = holdStep(s, { on: "fire", id: 1, now: 4_000 });
  s = fired.state;
  expect(fired.effects.length).toBe(1);
  expect(fired.effects[0].do).toBe("notify");

  // Another report of the same error before a new save is deduplicated.
  const again = holdStep(s, { on: "problem", key: "syntax:app.js:407", paths: ["app.js"], now: 5_000, holdMs: 3_000, payload: "broken" });
  expect(again.effects).toEqual([]);
});

test("multi-step still-broken save resets hold timer from the latest save", () => {
  let s = emptyHold<string>();
  s = holdStep(s, { on: "save", paths: ["app.js"], at: 1_000 }).state;
  let r = holdStep(s, { on: "problem", key: "syntax:app.js:10", paths: ["app.js"], now: 1_100, holdMs: 3_000, payload: "err" });
  s = r.state;
  expect(r.effects).toEqual([{ do: "schedule", id: 1, delayMs: 2_900 }]);

  // Another edit at t=2_500 that is still broken (keepHeld) reschedules to 2_500 + 3_000.
  r = holdStep(s, { on: "save", paths: ["app.js"], at: 2_500, keepHeld: ["app.js"], holdMs: 3_000 });
  s = r.state;
  expect(r.effects).toEqual([
    { do: "cancel", id: 1 },
    { do: "schedule", id: 2, delayMs: 3_000 },
  ]);
  expect(s.held[0].fireAt).toBe(5_500);
});

test("no recent save (human edit or old error) notifies immediately with zero delay", () => {
  const rNoSave = holdStep(emptyHold<string>(), {
    on: "problem",
    key: "err:app.js:5:boom",
    paths: ["app.js"],
    now: 10_000,
    holdMs: 3_000,
    payload: "boom",
  });
  expect(rNoSave.effects.length).toBe(1);
  expect(rNoSave.effects[0].do).toBe("notify");

  // Save happened 20 seconds ago -> already past 3 s hold -> immediate.
  const sOld = holdStep(emptyHold<string>(), { on: "save", paths: ["app.js"], at: 1_000 }).state;
  const rOld = holdStep(sOld, {
    on: "problem",
    key: "err:app.js:5:boom",
    paths: ["app.js"],
    now: 21_000,
    holdMs: 3_000,
    payload: "boom",
  });
  expect(rOld.effects.length).toBe(1);
  expect(rOld.effects[0].do).toBe("notify");
});

test("formatProblemNotice and problemKey deduplicate static and runtime SyntaxErrors", () => {
  const k1 = problemKey("projects/app/auth.js", 407, "SyntaxError: Unexpected keyword 'const'");
  const k2 = problemKey("projects/app/auth.js", 407, "Uncaught SyntaxError: Unexpected token 'const'");
  expect(k1).toBe(k2);

  expect(sanitizeProblemMessage("Uncaught TypeError: a\n\tb")).toBe("TypeError: a b");
  const msg = formatProblemNotice(
    {
      path: "projects/app/auth.js",
      line: 407,
      message: "Uncaught SyntaxError: Unexpected token 'const'",
      savedAt: Date.UTC(2026, 6, 1, 23, 12, 0),
    },
    { timeZone: "America/Los_Angeles" }
  );
  expect(msg).toBe("[erga] projects/app/auth.js:407 SyntaxError: Unexpected token 'const' (after your save at 4:12 PM PDT)");
});
