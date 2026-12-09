// Unit tests for document-only find: state machine transitions, keyboard predicates,
// accessible counter/live-region formatting, substring matching, and postMessage decoding.

import { describe, expect, test } from "bun:test";
import { decodeFromPage } from "../../../contracts/page/messages";
import {
  FIND_MAX,
  findAnnouncement,
  findCounter,
  findOccurrences,
  findStep,
  INITIAL_FIND,
  isFindKey,
  isFindNextKey,
  normalizeSelection,
} from "../../../shared/browser/find";

describe("findStep state machine", () => {
  test("opens with selection, searches, receives matches, steps with wrap-around, and closes", () => {
    const opened = findStep(INITIAL_FIND, { type: "open", selection: "  May\n  in Lisbon  " });
    expect(opened.state).toEqual({ open: true, query: "May in Lisbon", total: 0, index: -1 });
    expect(opened.effects).toEqual([{ do: "focus-input" }, { do: "search", query: "May in Lisbon", index: 0 }]);

    const found = findStep(opened.state, { type: "matches", query: "May in Lisbon", total: 3, index: 0 });
    expect(found.state).toEqual({ open: true, query: "May in Lisbon", total: 3, index: 0 });
    expect(found.effects).toEqual([]);

    // Forward stepping wraps around from last to first
    const s1 = findStep(found.state, { type: "step", dir: 1 });
    expect(s1.state.index).toBe(1);
    expect(s1.effects).toEqual([{ do: "step", dir: 1 }]);
    const s2 = findStep(s1.state, { type: "step", dir: 1 });
    expect(s2.state.index).toBe(2);
    const s3 = findStep(s2.state, { type: "step", dir: 1 });
    expect(s3.state.index).toBe(0);

    // Backward stepping wraps around from first to last
    const prev = findStep(s3.state, { type: "step", dir: -1 });
    expect(prev.state.index).toBe(2);
    expect(prev.effects).toEqual([{ do: "step", dir: -1 }]);

    // Closing clears highlights, returns focus, and remembers the last query
    const closed = findStep(prev.state, { type: "close", returnFocus: true });
    expect(closed.state).toEqual({ open: false, query: "May in Lisbon", total: 0, index: -1 });
    expect(closed.effects).toEqual([{ do: "clear" }, { do: "focus-doc" }]);

    // Reopening without selection restores the previous query
    const reopened = findStep(closed.state, { type: "open" });
    expect(reopened.state.query).toBe("May in Lisbon");
    expect(reopened.effects).toEqual([{ do: "focus-input" }, { do: "search", query: "May in Lisbon", index: 0 }]);
  });

  test("ignores stale match responses and handles empty queries", () => {
    const opened = findStep(INITIAL_FIND, { type: "open" });
    expect(opened.state).toEqual({ open: true, query: "", total: 0, index: -1 });
    expect(opened.effects).toEqual([{ do: "focus-input" }, { do: "search", query: "", index: 0 }]);

    const typed = findStep(opened.state, { type: "query", query: "launch" });
    expect(typed.effects).toEqual([{ do: "search", query: "launch", index: 0 }]);

    // Stale reply for an older query is ignored
    const stale = findStep(typed.state, { type: "matches", query: "laun", total: 9, index: 0 });
    expect(stale.state).toEqual(typed.state);

    // Clearing the query keeps the bar open and asks the frame to clear highlights
    const cleared = findStep(typed.state, { type: "query", query: "" });
    expect(cleared.state).toEqual({ open: true, query: "", total: 0, index: -1 });
    expect(cleared.effects).toEqual([{ do: "search", query: "", index: 0 }]);

    // Stepping with zero matches is a no-op
    expect(findStep(cleared.state, { type: "step", dir: 1 }).effects).toEqual([]);
  });

  test("re-runs search when frame reloads while find bar is open", () => {
    const opened = findStep(INITIAL_FIND, { type: "open", selection: "budget" });
    const reloaded = findStep(opened.state, { type: "frame-loaded" });
    expect(reloaded.effects).toEqual([{ do: "search", query: "budget", index: 0 }]);
    const closed = findStep(reloaded.state, { type: "close", returnFocus: false });
    expect(findStep(closed.state, { type: "frame-loaded" }).effects).toEqual([]);
  });
});

describe("keyboard predicates and formatting", () => {
  const key = (k: string, mods: Partial<{ metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean }> = {}) => ({
    key: k,
    metaKey: !!mods.metaKey,
    ctrlKey: !!mods.ctrlKey,
    shiftKey: !!mods.shiftKey,
    altKey: !!mods.altKey,
  });

  test("isFindKey matches Cmd+F on Mac and Ctrl+F elsewhere", () => {
    expect(isFindKey(key("f", { metaKey: true }), true)).toBe(true);
    expect(isFindKey(key("F", { metaKey: true }), true)).toBe(true);
    expect(isFindKey(key("f", { ctrlKey: true }), true)).toBe(false);
    expect(isFindKey(key("f", { ctrlKey: true }), false)).toBe(true);
    expect(isFindKey(key("f", { metaKey: true, shiftKey: true }), true)).toBe(false);
    expect(isFindKey(key("f", { metaKey: true, altKey: true }), true)).toBe(false);
  });

  test("isFindNextKey matches Cmd/Ctrl+G and Shift+Cmd/Ctrl+G", () => {
    expect(isFindNextKey(key("g", { metaKey: true }), true)).toBe(1);
    expect(isFindNextKey(key("G", { metaKey: true, shiftKey: true }), true)).toBe(-1);
    expect(isFindNextKey(key("g", { ctrlKey: true }), false)).toBe(1);
    expect(isFindNextKey(key("g", { ctrlKey: true, shiftKey: true }), false)).toBe(-1);
    expect(isFindNextKey(key("g", { metaKey: true, altKey: true }), true)).toBe(0);
    expect(isFindNextKey(key("k", { metaKey: true }), true)).toBe(0);
  });

  test("findCounter and findAnnouncement format match states accessibly", () => {
    expect(findCounter("", 0, -1)).toBe("");
    expect(findCounter("x", 0, -1)).toBe("0 of 0");
    expect(findCounter("x", 4, 0)).toBe("1 of 4");
    expect(findCounter("x", 4, 2)).toBe("3 of 4");

    expect(findAnnouncement("", 0, -1)).toBe("");
    expect(findAnnouncement("x", 0, -1)).toBe("No matches");
    expect(findAnnouncement("x", 1, 0)).toBe("1 of 1 match");
    expect(findAnnouncement("x", 4, 2)).toBe("3 of 4 matches");
  });

  test("normalizeSelection trims whitespace and rejects oversized selections", () => {
    expect(normalizeSelection("  hello\n\tworld  ")).toBe("hello world");
    expect(normalizeSelection("   ")).toBe("");
    expect(normalizeSelection("a".repeat(201))).toBe("");
  });
});

describe("findOccurrences", () => {
  test("finds case-insensitive non-overlapping spans and honors limit", () => {
    expect(findOccurrences("May in may, MAY!", "may")).toEqual([
      { start: 0, end: 3 },
      { start: 7, end: 10 },
      { start: 12, end: 15 },
    ]);
    expect(findOccurrences("aaaa", "aa")).toEqual([
      { start: 0, end: 2 },
      { start: 2, end: 4 },
    ]);
    expect(findOccurrences("hello", "")).toEqual([]);
    expect(findOccurrences("a".repeat(20), "a", 5)).toHaveLength(5);
    expect(FIND_MAX).toBe(5000);
  });
});

describe("decodeFromPage find messages", () => {
  test("decodes valid find messages and rejects invalid ones", () => {
    expect(decodeFromPage({ type: "erga-find-open", selection: "May" })).toEqual({ type: "erga-find-open", selection: "May" });
    expect(decodeFromPage({ type: "erga-find-open" })).toEqual({ type: "erga-find-open" });
    expect(decodeFromPage({ type: "erga-find-type", text: "l" })).toEqual({ type: "erga-find-type", text: "l" });
    expect(decodeFromPage({ type: "erga-find-type", text: "" })).toBeNull();
    expect(decodeFromPage({ type: "erga-find-step", dir: 1 })).toEqual({ type: "erga-find-step", dir: 1 });
    expect(decodeFromPage({ type: "erga-find-step", dir: -1 })).toEqual({ type: "erga-find-step", dir: -1 });
    expect(decodeFromPage({ type: "erga-find-step", dir: 2 })).toBeNull();
    expect(decodeFromPage({ type: "erga-find-state", query: "May", total: 3, index: 1 })).toEqual({
      type: "erga-find-state",
      query: "May",
      total: 3,
      index: 1,
    });
    expect(decodeFromPage({ type: "erga-find-state", query: "May", total: Number.NaN, index: 0 })).toBeNull();
  });
});
