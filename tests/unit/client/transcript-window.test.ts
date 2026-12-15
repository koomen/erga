// Virtual-window math for the agent panel's transcript (client/agent/transcript-window.ts):
// short threads mount directly without spacers; long transcripts omit folded steps and mount only the viewport window
// plus overscan, keeping spacer heights exact under flex gap.

import { describe, expect, test } from "bun:test";
import type { Log } from "../../../contracts/http/agent-log.ts";
import {
  buildRows,
  computeOffsets,
  computeWindow,
  followStep,
  GAP_PX,
  initialFollow,
  WINDOW_THRESHOLD,
} from "../../../client/agent/transcript-window.ts";

function makeLongLog(count: number): Log {
  const items: Log["items"] = [];
  let t = 1_700_000_000_000;
  let turn = 0;
  while (items.length < count) {
    t += 60_000;
    items.push({ kind: "user", text: `Turn ${turn}`, at: t });
    if (items.length >= count) break;
    items.push({ kind: "thinking", text: `Thought ${turn}`, at: (t += 1000) });
    for (let k = 0; k < 3 && items.length < count - 1; k++) {
      items.push({ kind: "tool", id: `c-${turn}-${k}`, name: "read", path: "a.html", status: "done", at: (t += 500), end: t + 200 });
    }
    if (items.length >= count) break;
    items.push({ kind: "assistant", text: `Reply ${turn}\n\nParagraph with details.`, at: (t += 1000) });
    turn++;
  }
  return { items, busy: false, undoable: 0 };
}

describe("transcript-window", () => {
  test("short transcripts keep hidden folded steps and disable virtualization", () => {
    const log = makeLongLog(18);
    const plan = buildRows(log, new Set(), 1_700_100_000_000);
    // Short log includes folded steps as hidden rows (so existing DOM counts & time attributes stay intact).
    expect(plan.rows.some((r) => r.kind == "item" && r.as == "hidden")).toBe(true);
    const metrics = computeOffsets(plan.rows, log.items, new Map());
    const win = computeWindow({ metrics, count: plan.rows.length, scrollTop: 0, clientHeight: 800, following: true });
    expect(win).toEqual({ start: 0, end: plan.rows.length, topPad: 0, bottomPad: 0, virtualized: false });
  });

  test("long transcripts omit folded steps and mount only the viewport window + overscan", () => {
    const log = makeLongLog(2000);
    const now = log.items.at(-1)!.at! + 1000;
    const plan = buildRows(log, new Set(), now);
    // Folded thinking + tool calls are collapsed into `worked` rows, never mounted as hidden DOM nodes.
    expect(plan.rows.some((r) => r.kind == "item" && r.as == "hidden")).toBe(false);
    expect(plan.rows.length).toBeLessThan(1200);
    expect(plan.rows.length).toBeGreaterThan(WINDOW_THRESHOLD);

    const metrics = computeOffsets(plan.rows, log.items, new Map());
    const tail = computeWindow({
      metrics,
      count: plan.rows.length,
      scrollTop: metrics.total,
      clientHeight: 800,
      following: true,
    });
    expect(tail.virtualized).toBe(true);
    expect(tail.end).toBe(plan.rows.length);
    expect(tail.bottomPad).toBe(0);
    expect(tail.topPad).toBeGreaterThan(0);
    expect(tail.end - tail.start).toBeLessThan(80);
    // Exact flex-gap invariant: topPad + GAP_PX == offsets[start].
    expect(tail.topPad + GAP_PX).toBe(Math.round(metrics.offsets[tail.start]));

    // Scrolling up to the middle shifts the mounted slice and keeps top + mounted + bottom == total height.
    const midScroll = Math.floor(metrics.total / 2);
    const mid = computeWindow({
      metrics,
      count: plan.rows.length,
      scrollTop: midScroll,
      clientHeight: 800,
      following: false,
    });
    expect(mid.virtualized).toBe(true);
    expect(mid.start).toBeGreaterThan(0);
    expect(mid.end).toBeLessThan(plan.rows.length);
    expect(mid.topPad).toBeGreaterThan(0);
    expect(mid.bottomPad).toBeGreaterThan(0);
    expect(mid.end - mid.start).toBeLessThan(80);
    expect(mid.topPad + GAP_PX).toBe(Math.round(metrics.offsets[mid.start]));
    expect(Math.round(metrics.offsets[mid.end]) + mid.bottomPad).toBe(Math.round(metrics.total));
  });

  test("opening a folded stretch inserts only that stretch's steps as whole rows", () => {
    const log = makeLongLog(2000);
    const closed = buildRows(log, new Set(), log.items.at(-1)!.at!);
    const firstWorked = closed.rows.find((r) => r.kind == "worked");
    expect(firstWorked).toBeDefined();
    if (!firstWorked || firstWorked.kind != "worked") return;

    const opened = buildRows(log, new Set([firstWorked.from]), log.items.at(-1)!.at!);
    // One thinking + three tool steps revealed.
    expect(opened.rows.length).toBe(closed.rows.length + 4);
    expect(opened.rows.filter((r) => r.kind == "item" && r.as == "whole").length).toBe(4);
    // Each step stands closer to the "Worked" line or the step before it (`.pull`); a line does not.
    const at = opened.rows.findIndex((r) => r.key == firstWorked.key);
    expect(opened.rows.slice(at + 1, at + 6).map((r) => r.kind == "item" && `${r.as}:${r.pull}`)).toEqual([
      "whole:true",
      "whole:true",
      "whole:true",
      "whole:true",
      "line:false",
    ]);
  });
});

describe("followStep", () => {
  test("small upward trackpad scroll within BOTTOM_PX unpins immediately and never snaps back", () => {
    let st = initialFollow(true, 5000);
    // Initial wheel deltaY < 0 before scroll moves: immediately leaves following mode.
    let res = followStep(st, { t: "intent-up" });
    st = res.state;
    expect(st).toEqual({ mode: "reading", lastTop: 5000, leaving: true });
    expect(res.effects).toEqual([]);

    // Browser scrolls up 3 px (still within 8 px of bottom, so atBottom is true): MUST stay reading and never pin!
    res = followStep(st, { t: "scroll", scrollTop: 4997, dist: 3, atBottom: true, atTail: true, programmatic: false });
    st = res.state;
    expect(st).toEqual({ mode: "reading", lastTop: 4997, leaving: true });
    expect(res.effects).toEqual([]);

    // Stationary/trailing scroll event near bottom while leaving: still stays reading.
    res = followStep(st, { t: "scroll", scrollTop: 4997, dist: 3, atBottom: true, atTail: true, programmatic: false });
    st = res.state;
    expect(st.mode).toBe("reading");
    expect(res.effects).toEqual([]);

    // Scrolling further up clears leaving once past BOTTOM_PX.
    res = followStep(st, { t: "scroll", scrollTop: 4900, dist: 100, atBottom: false, atTail: true, programmatic: false });
    st = res.state;
    expect(st).toEqual({ mode: "reading", lastTop: 4900, leaving: false });
  });

  test("scrollbar drag up (pure scroll decrease without wheel) immediately unpins even within BOTTOM_PX", () => {
    const st = initialFollow(true, 5000);
    const res = followStep(st, { t: "scroll", scrollTop: 4998, dist: 2, atBottom: true, atTail: true, programmatic: false });
    expect(res.state).toEqual({ mode: "reading", lastTop: 4998, leaving: true });
    expect(res.effects).toEqual([]);
  });

  test("browser clamping scrollTop downward when a stretch folds (dist == 0) stays following, and asks for the end again", () => {
    const st = initialFollow(true, 400);
    // Content shrank by 60 px so the browser clamped scrollTop from 400 to 340, still flush at the bottom (dist == 0).
    // The content may be gone for a frame only (at the top, emptied): `repin` takes the log to its end when it is back.
    const res = followStep(st, { t: "scroll", scrollTop: 340, dist: 0, atBottom: true, atTail: true, programmatic: false });
    expect(res.state).toEqual({ mode: "following", lastTop: 340, leaving: false });
    expect(res.effects).toEqual(["repin"]);
    // Reading: a clamp asks for nothing.
    expect(
      followStep(initialFollow(false, 400), { t: "scroll", scrollTop: 340, dist: 0, atBottom: true, atTail: true, programmatic: false })
        .effects
    ).toEqual([]);
  });

  test("programmatic scroll events never flip reading back to following or vice versa", () => {
    // ResizeObserver or anchor adjustment pushing scrollTop down while reading must not re-pin.
    const reading = initialFollow(false, 4980);
    const r1 = followStep(reading, { t: "scroll", scrollTop: 5000, dist: 0, atBottom: true, atTail: true, programmatic: true });
    expect(r1.state).toEqual({ mode: "reading", lastTop: 5000, leaving: false });
    expect(r1.effects).toEqual([]);

    // Programmatic pin while following preserves following.
    const following = initialFollow(true, 5000);
    const r2 = followStep(following, { t: "scroll", scrollTop: 5050, dist: 0, atBottom: true, atTail: true, programmatic: true });
    expect(r2.state).toEqual({ mode: "following", lastTop: 5050, leaving: false });
    expect(r2.effects).toEqual([]);
  });

  test("scrolling back down to the bottom re-pins cleanly without mid-gesture pin yank", () => {
    let st = initialFollow(false, 4500);
    // Mid-way scroll down (not at bottom yet): stays reading.
    let res = followStep(st, { t: "scroll", scrollTop: 4800, dist: 200, atBottom: false, atTail: true, programmatic: false });
    st = res.state;
    expect(st.mode).toBe("reading");

    // Reaches bottom at tail: re-pins without emitting a mid-gesture `pin` write.
    res = followStep(st, { t: "scroll", scrollTop: 5000, dist: 0, atBottom: true, atTail: true, programmatic: false });
    st = res.state;
    expect(st).toEqual({ mode: "following", lastTop: 5000, leaving: false });
    expect(res.effects).toEqual([]);

    // Explicit `set` (Jump to latest / sending message) pins.
    const explicit = followStep(initialFollow(false, 1200), { t: "set", on: true, scrollTop: 1200 });
    expect(explicit.state.mode).toBe("following");
    expect(explicit.effects).toEqual(["pin"]);
  });

  test("intent-down at bottom re-pins immediately without yanking scrollTop, and stays reading when above bottom", () => {
    const mid = followStep(initialFollow(false, 2000), { t: "intent-down", atBottom: false, atTail: true });
    expect(mid.state).toEqual({ mode: "reading", lastTop: 2000, leaving: false });
    expect(mid.effects).toEqual([]);

    const bottom = followStep({ mode: "reading", lastTop: 5000, leaving: true }, { t: "intent-down", atBottom: true, atTail: true });
    expect(bottom.state).toEqual({ mode: "following", lastTop: 5000, leaving: false });
    expect(bottom.effects).toEqual([]);
  });
});
