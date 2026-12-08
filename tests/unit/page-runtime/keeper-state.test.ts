// Coalescing scheduler for kept replicas (page-runtime/room/keeper-state.ts): bursts of edits while typing merge into
// one IndexedDB write after a short debounce (or at the max-wait ceiling during steady typing), while hidden tabs,
// pagehide, base writes, and stop(true) flush immediately without losing edits.

import { describe, expect, test } from "bun:test";
import { coalesceStep, type CoalesceEvent, type CoalesceState } from "../../../page-runtime/room/keeper-state";

function run(events: CoalesceEvent[], initial: CoalesceState = { at: "idle" }) {
  let state = initial;
  return events.map((e) => {
    const r = coalesceStep(state, e);
    state = r.state;
    return r;
  });
}

describe("coalesceStep", () => {
  test("initial urgent write flushes immediately with no timers", () => {
    const steps = run([
      { type: "dirty", now: true },
      { type: "done", hidden: false },
    ]);
    expect(steps).toEqual([
      { state: { at: "flushing", more: "none" }, effects: ["write"] },
      { state: { at: "idle" }, effects: [] },
    ]);
  });

  test("burst of edits starts debounce + maxWait once, resets only debounce, and flushes once on debounce", () => {
    const steps = run([
      { type: "dirty", now: false },
      { type: "dirty", now: false },
      { type: "dirty", now: false },
      { type: "debounce" },
      { type: "done", hidden: false },
    ]);
    expect(steps).toEqual([
      { state: { at: "waiting" }, effects: ["startDebounce", "startMaxWait"] },
      { state: { at: "waiting" }, effects: ["startDebounce"] },
      { state: { at: "waiting" }, effects: ["startDebounce"] },
      { state: { at: "flushing", more: "none" }, effects: ["clearTimers", "write"] },
      { state: { at: "idle" }, effects: [] },
    ]);
  });

  test("continuous typing flushes at the maxWait ceiling", () => {
    const steps = run([{ type: "dirty", now: false }, { type: "dirty", now: false }, { type: "maxWait" }, { type: "done", hidden: false }]);
    expect(steps[2]).toEqual({ state: { at: "flushing", more: "none" }, effects: ["clearTimers", "write"] });
    expect(steps[3]).toEqual({ state: { at: "idle" }, effects: [] });
  });

  test("edits during an in-flight write coalesce after done when visible, or flush immediately when hidden", () => {
    const visible = run([
      { type: "dirty", now: true },
      { type: "dirty", now: false },
      { type: "done", hidden: false },
      { type: "debounce" },
      { type: "done", hidden: false },
    ]);
    expect(visible[1]).toEqual({ state: { at: "flushing", more: "dirty" }, effects: [] });
    expect(visible[2]).toEqual({ state: { at: "waiting" }, effects: ["startDebounce", "startMaxWait"] });
    expect(visible[3]).toEqual({ state: { at: "flushing", more: "none" }, effects: ["clearTimers", "write"] });
    expect(visible[4]).toEqual({ state: { at: "idle" }, effects: [] });

    const hidden = run([
      { type: "dirty", now: true },
      { type: "dirty", now: false },
      { type: "done", hidden: true },
      { type: "done", hidden: true },
    ]);
    expect(hidden[2]).toEqual({ state: { at: "flushing", more: "none" }, effects: ["write"] });
    expect(hidden[3]).toEqual({ state: { at: "idle" }, effects: [] });
  });

  test("flush (pagehide / hidden / stop(true)) flushes waiting writes immediately and upgrades in-flight dirty to urgent", () => {
    // From idle: nothing to write.
    expect(run([{ type: "flush" }])).toEqual([{ state: { at: "idle" }, effects: [] }]);

    // From waiting: clears timers and writes at once.
    const fromWaiting = run([{ type: "dirty", now: false }, { type: "flush" }, { type: "done", hidden: false }]);
    expect(fromWaiting[1]).toEqual({ state: { at: "flushing", more: "none" }, effects: ["clearTimers", "write"] });

    // From flushing with queued edits: flushes immediately on done even when visible.
    const fromFlushing = run([
      { type: "dirty", now: true },
      { type: "dirty", now: false },
      { type: "flush" },
      { type: "done", hidden: false },
      { type: "done", hidden: false },
    ]);
    expect(fromFlushing[2]).toEqual({ state: { at: "flushing", more: "urgent" }, effects: [] });
    expect(fromFlushing[3]).toEqual({ state: { at: "flushing", more: "none" }, effects: ["write"] });
    expect(fromFlushing[4]).toEqual({ state: { at: "idle" }, effects: [] });
  });

  test("urgent dirty (base write or hidden edit) while waiting flushes immediately; discard clears timers and drops queued edits", () => {
    const urgent = run([
      { type: "dirty", now: false },
      { type: "dirty", now: true },
      { type: "done", hidden: false },
    ]);
    expect(urgent[1]).toEqual({ state: { at: "flushing", more: "none" }, effects: ["clearTimers", "write"] });

    const discardedWaiting = run([{ type: "dirty", now: false }, { type: "discard" }, { type: "debounce" }]);
    expect(discardedWaiting[1]).toEqual({ state: { at: "idle" }, effects: ["clearTimers"] });
    expect(discardedWaiting[2]).toEqual({ state: { at: "idle" }, effects: [] });

    const discardedFlushing = run([
      { type: "dirty", now: true },
      { type: "dirty", now: false },
      { type: "discard" },
      { type: "done", hidden: false },
    ]);
    expect(discardedFlushing[2]).toEqual({ state: { at: "idle" }, effects: [] });
    expect(discardedFlushing[3]).toEqual({ state: { at: "idle" }, effects: [] });
  });
});
