// Shared write-coalescing state machine & timer owner (shared/coalesce.ts), used by kept replicas in IndexedDB
// (page-runtime/room/kept.ts), agent draft persistence in localStorage (client/agent/person-agent.ts), and
// remote-to-disk mirroring in the bridge (bridge/core/yjs-sync.ts).

import { describe, expect, test } from "bun:test";
import { coalesceStep, createCoalescer, type CoalesceEvent, type CoalesceState } from "../../../shared/coalesce.ts";
import { textHash } from "../../../page-runtime/room/kept.ts";
import { until } from "../../helpers/until.ts";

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
    expect(run([{ type: "flush" }])).toEqual([{ state: { at: "idle" }, effects: [] }]);

    const fromWaiting = run([{ type: "dirty", now: false }, { type: "flush" }, { type: "done", hidden: false }]);
    expect(fromWaiting[1]).toEqual({ state: { at: "flushing", more: "none" }, effects: ["clearTimers", "write"] });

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

  test("urgent dirty while waiting flushes immediately; discard clears timers and drops queued edits", () => {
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

describe("createCoalescer", () => {
  test("coalesces synchronous writes and flushes inline on flush() (localStorage / pagehide)", () => {
    let writes = 0;
    let latest = "";
    let persisted = "";
    const c = createCoalescer({
      debounceMs: 500,
      maxWaitMs: 2000,
      write: () => {
        writes++;
        persisted = latest;
      },
    });
    for (let i = 1; i <= 25; i++) {
      latest = `key-${i}`;
      c.dirty();
    }
    expect(writes).toBe(0);
    expect(c.idle).toBe(false);
    // Synchronous write finishes before flush() even yields.
    void c.flush();
    expect(writes).toBe(1);
    expect(persisted).toBe("key-25");
    expect(c.idle).toBe(true);
  });

  test("coalesces async writes during flight and drains on flush() without losing edits", async () => {
    const releases: (() => void)[] = [];
    let latest = 0;
    const written: number[] = [];
    const c = createCoalescer({
      debounceMs: 20,
      maxWaitMs: 200,
      write: () =>
        new Promise<void>((resolve) => {
          written.push(latest);
          releases.push(resolve);
        }),
    });

    latest = 1;
    c.dirty(true);
    expect(written).toEqual([1]);

    // Rapid edits while write 1 is in flight coalesce into a single follow-up write.
    for (let i = 2; i <= 20; i++) {
      latest = i;
      c.dirty();
    }
    const flushed = c.flush();
    expect(written).toEqual([1]);

    releases.shift()!();
    await until(() => written.length == 2);
    expect(written).toEqual([1, 20]);

    releases.shift()!();
    await flushed;
    expect(c.idle).toBe(true);
  });

  test("flushes automatically after debounceMs and honours immediate() when hidden", async () => {
    let writes = 0;
    let hidden = false;
    const c = createCoalescer({
      debounceMs: 15,
      maxWaitMs: 200,
      immediate: () => hidden,
      write: () => {
        writes++;
      },
    });
    c.dirty();
    c.dirty();
    expect(writes).toBe(0);
    await until(() => writes == 1);
    expect(c.idle).toBe(true);

    hidden = true;
    c.dirty();
    expect(writes).toBe(2);
    expect(c.idle).toBe(true);
  });
});

describe("textHash", () => {
  test("produces stable fingerprints and distinguishes single-character edits", () => {
    const base = "<h1>Hello</h1>".repeat(500);
    expect(textHash(base)).toBe(textHash(base));
    expect(textHash(base)).not.toBe(textHash(`${base}!`));
    expect(textHash(base)).not.toBe(textHash(base.replace("Hello", "Hallo")));
  });
});
