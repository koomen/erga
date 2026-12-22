// Unit tests for client/viewer/tree.ts: verifies the viewer's pages-tree preloader does not fire a redundant
// POST /api/tools/ls during ?edit boot and defers viewer-mode preloading until after window load.

import { expect, test } from "bun:test";
import { mountTree } from "../../../client/viewer/tree.ts";
import { fakeEvents, setGlobals } from "../../helpers/fake-browser.ts";

function setupDom(opts: { editing: boolean; readyState: string }) {
  const page = fakeEvents();
  const btn = fakeEvents();
  const idleQueue: (() => void)[] = [];
  const fetches: string[] = [];
  const storage = new Map<string, string>();
  const classes = new Set<string>(opts.editing ? ["erga-editing"] : []);

  const button = {
    addEventListener: btn.addEventListener,
    setAttribute() {},
    contains: () => false,
    focus() {},
  };
  const card = {
    hidden: true,
    addEventListener() {},
    contains: () => false,
    replaceChildren() {},
  };

  const restore = setGlobals({
    location: new URL("https://erga.example/ada/notes"),
    window: { requestIdleCallback: (cb: () => void) => idleQueue.push(cb) },
    document: {
      readyState: opts.readyState,
      activeElement: null,
      body: { classList: { contains: (c: string) => classes.has(c) } },
      querySelector: () => null,
      querySelectorAll: (sel: string) => (sel == ".erga-tree-btn" ? [button] : []),
      getElementById: (id: string) => (id == "erga-tree" ? card : null),
      addEventListener() {},
    },
    addEventListener: page.addEventListener,
    sessionStorage: { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v) },
    fetch: async (input: string | Request) => {
      fetches.push(typeof input == "string" ? input : input.url);
      return Response.json({ ok: true, result: { entries: [{ path: "index.html", type: "page" }], canEdit: true } });
    },
  });

  const fireLoad = () => page.fire("load");
  const fireIdle = () => {
    for (const fn of idleQueue.splice(0)) fn();
  };
  const fireButton = (type: string) => btn.fire(type);
  return { classes, fetches, fireLoad, fireIdle, fireButton, restore };
}

test("viewer tree skips idle ls in ?edit mode, then still preloads on pointerenter after exiting edit", async () => {
  const dom = setupDom({ editing: true, readyState: "complete" });
  try {
    mountTree("data:text/javascript,export default {}", "abcd1234", "/ada/notes", "");
    dom.fireIdle();
    await Promise.resolve();
    expect(dom.fetches).toEqual([]);

    // Exiting edit mode and hovering the viewer crumb preloads normally.
    dom.classes.delete("erga-editing");
    dom.fireButton("pointerenter");
    await Promise.resolve();
    expect(dom.fetches).toEqual(["/api/tools/ls"]);
  } finally {
    dom.restore();
  }
});

test("viewer tree defers idle ls until after window load so it does not contend with initial frame load", async () => {
  const dom = setupDom({ editing: false, readyState: "interactive" });
  try {
    mountTree("data:text/javascript,export default {}", "abcd1234", "/ada/notes", "");
    // Before load fires, idle queue is empty and no ls request has gone out.
    dom.fireIdle();
    expect(dom.fetches).toEqual([]);

    // Once load fires, idle preload runs ls.
    dom.fireLoad();
    dom.fireIdle();
    await Promise.resolve();
    expect(dom.fetches).toEqual(["/api/tools/ls"]);
  } finally {
    dom.restore();
  }
});
