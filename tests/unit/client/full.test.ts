/// <reference path="../../../client/inline/globals.d.ts" />
// Full screen where the browser has none (an iPhone): client/viewer/full.ts. The page's frame goes over Erga's bars
// only on a page whose own controls have the way out, and never stays there on a page that has none.
import { afterAll, expect, test } from "bun:test";
import { mountFull } from "../../../client/viewer/full";

const g = globalThis as Record<string, unknown>;
const KEYS = ["HTMLElement", "document", "addEventListener", "dispatchEvent", "ergaFrames"];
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
  g.ergaFrames = { from: () => true, send() {}, frame: { focus() {} } };
  mountFull();
  return {
    /** The page in the frame says it. */
    says: (data: object) => on.message({ data }),
    /** A press on Erga's Full screen button. */
    press: () => on.click({ target: { closest: () => ({}) }, preventDefault() {} }),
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
