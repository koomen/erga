// Escape in a page asks the viewer to leave its full screen (page-runtime/reader/page-header.ts): where the browser
// has no full screen (an iPhone), the viewer's stands for it (client/viewer/full.ts), and the key is the page's.
import { afterAll, expect, test } from "bun:test";
import { watchHeader } from "../../../page-runtime/reader/page-header";

const g = globalThis as Record<string, unknown>;
const KEYS = ["document", "window", "addEventListener", "setTimeout"];
const saved = KEYS.map((k) => g[k]);
afterAll(() => KEYS.forEach((k, i) => (g[k] = saved[i])));

test("Escape that the page did not take, with no editor on it, asks the viewer to leave full screen", () => {
  const on: Record<string, (e: unknown) => void> = {},
    later: (() => void)[] = [],
    told: unknown[] = [];
  let editing = false;
  g.document = { addEventListener() {} };
  g.addEventListener = () => {};
  g.window = { addEventListener: (type: string, fn: (e: unknown) => void) => void (on[type] = fn) };
  g.setTimeout = (fn: () => void) => later.push(fn);
  watchHeader(
    (m) => told.push(m),
    () => editing,
    () => false,
    () => {}
  );
  /** A key, and what the page's own handlers did with it after this one. */
  const key = (key: string, taken = false, isComposing = false) => {
    const e = { key, isComposing, defaultPrevented: false };
    on.keydown(e);
    e.defaultPrevented = taken;
    for (const fn of later.splice(0)) fn();
  };
  key("Escape", true);
  key("a");
  // (It ends an input method's text.)
  key("Escape", false, true);
  editing = true;
  key("Escape");
  expect(told).toEqual([]);
  editing = false;
  key("Escape");
  expect(told).toEqual([{ type: "erga-full", on: false }]);
});
