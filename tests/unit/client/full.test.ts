/// <reference path="../../../client/inline/globals.d.ts" />
// Full screen where the browser has none (an iPhone): client/viewer/full.ts. The page's frame goes over Erga's bars
// only on a page whose own controls have the way out, and never stays there on a page that has none.
import { afterAll, expect, test } from "bun:test";
import { mountFull } from "../../../client/viewer/full";

const g = globalThis as Record<string, unknown>;
const KEYS = ["HTMLElement", "document", "addEventListener", "dispatchEvent", "ergaFrames", "innerWidth"];
const saved = KEYS.map((k) => g[k]);
afterAll(() => KEYS.forEach((k, i) => (g[k] = saved[i])));

function phone() {
  const classes = new Set<string>(),
    on: Record<string, (e: unknown) => void> = {};
  const listen = (type: string, fn: (e: unknown) => void) => void (on[type] = fn);
  g.HTMLElement = class {};
  g.document = {
    activeElement: null,
    fullscreenEnabled: false,
    addEventListener: listen,
    documentElement: {
      classList: {
        add: (c: string) => classes.add(c),
        remove: (c: string) => classes.delete(c),
        contains: (c: string) => classes.has(c),
        toggle: (c: string, to: boolean) => (to ? classes.add(c) : classes.delete(c)),
      },
    },
  };
  g.addEventListener = listen;
  g.dispatchEvent = () => true;
  g.innerWidth = 390;
  g.ergaFrames = { from: () => true, send() {}, frame: { focus() {} } };
  mountFull();
  return {
    /** The page in the frame says it. */
    says: (data: object) => on.message({ data }),
    /** A press on Erga's Full screen button. */
    press: () => on.click({ target: { closest: () => ({}) }, preventDefault() {} }),
    /** A key pressed here, outside the page. */
    key: (key: string) => on.keydown({ key }),
    /** A talk on the page, and a press on the button: it is over Erga's bars. */
    present() {
      for (const m of [{ type: "erga-nav", path: "" }, { type: "erga-hello" }, { type: "erga-steps", on: true }]) on.message({ data: m });
      on.click({ target: { closest: () => ({}) }, preventDefault() {} });
    },
    full: () => classes.has("erga-full"),
  };
}

test("with no full screen of the browser's, a page with steps stays over Erga's bars when it loads again, and leaves them when its steps go", () => {
  const p = phone();
  p.says({ type: "erga-nav", path: "" });
  p.says({ type: "erga-hello" });
  // A plain page has no way out: the button (hidden there) does nothing.
  p.press();
  expect(p.full()).toBe(false);
  p.says({ type: "erga-steps", on: true });
  p.press();
  // The same page, loaded again (an edit).
  p.says({ type: "erga-nav", path: "" });
  p.says({ type: "erga-hello" });
  p.says({ type: "erga-steps", on: true });
  expect(p.full()).toBe(true);
  p.says({ type: "erga-steps", on: false });
  expect(p.full()).toBe(false);
});

test("another page in the frame is not left over Erga's bars, and has the button only with steps of its own", () => {
  const p = phone();
  p.says({ type: "erga-nav", path: "" });
  p.says({ type: "erga-hello" });
  p.says({ type: "erga-steps", on: true });
  p.press();
  // A link to the document's plain page, followed in the frame.
  p.says({ type: "erga-nav", path: "notes.html" });
  p.says({ type: "erga-hello" });
  expect(p.full()).toBe(false);
  p.press();
  expect(p.full()).toBe(false);
});

test("a page that shows after a load with no steps is not left over Erga's bars; a finger's tap at its edge leaves them too, and Escape", () => {
  const tap = (x: number) => ({ type: "erga-pointer", x, y: 400, tap: true, toolbar: false });
  let p = phone();
  p.present();
  // The talk loads again and shows: it stays, and a tap at its edge is its own (a step).
  for (const m of [
    { type: "erga-nav", path: "" },
    { type: "erga-hello" },
    { type: "erga-steps", on: true },
    { type: "erga-placed", keep: "k" },
    tap(380),
  ])
    p.says(m);
  expect(p.full()).toBe(true);
  // It loads again, a talk no more: the old page shows until the new one does.
  p.says({ type: "erga-nav", path: "" });
  p.says({ type: "erga-hello" });
  expect(p.full()).toBe(true);
  p.says({ type: "erga-placed", keep: "k" });
  expect(p.full()).toBe(false);
  // A page with no steps that never says it shows: a tap in its middle is the page's, as is a mouse that moves at
  // its edge; a tap at its edge leaves.
  p = phone();
  p.present();
  p.says({ type: "erga-hello" });
  p.says(tap(195));
  p.says({ ...tap(380), tap: false });
  expect(p.full()).toBe(true);
  p.says(tap(10));
  expect(p.full()).toBe(false);
  p = phone();
  p.present();
  p.key("Escape");
  expect(p.full()).toBe(false);
});
