// Virtual-window math for the agent panel's transcript (client/agent/transcript-window.ts):
// short threads mount directly without spacers; long transcripts omit folded steps and mount only the viewport window
// plus overscan, keeping spacer heights exact under flex gap.

import { describe, expect, test } from "bun:test";
import type { Log } from "../../../contracts/http/agent-log.ts";
import { buildRows, computeOffsets, computeWindow, GAP_PX, WINDOW_THRESHOLD } from "../../../client/agent/transcript-window.ts";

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
  });
});
