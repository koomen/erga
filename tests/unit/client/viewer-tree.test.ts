// Unit tests for client/viewer/tree.ts: verifies the viewer's pages-tree preloader does not fire a redundant
// POST /api/tools/ls during ?edit boot and defers viewer-mode preloading until after window load.

import { expect, test } from "bun:test";
import { mountTree } from "../../../client/viewer/tree.ts";

function setupDom(opts: { editing: boolean; readyState: string }) {
  const keys = ["window", "document", "location", "addEventListener", "fetch", "sessionStorage"] as const;
  const saved = Object.fromEntries(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));

  const winListeners = new Map<string, ((e?: unknown) => void)[]>();
  const btnListeners = new Map<string, ((e?: unknown) => void)[]>();
  const idleQueue: (() => void)[] = [];
  const fetches: string[] = [];
  const storage = new Map<string, string>();
  const classes = new Set<string>(opts.editing ? ["erga-editing"] : []);

  const button = {
    addEventListener: (type: string, fn: (e?: unknown) => void) => {
      const list = btnListeners.get(type) ?? [];
      list.push(fn);
      btnListeners.set(type, list);
    },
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

  Object.defineProperty(globalThis, "location", { value: new URL("https://erga.example/ada/notes"), configurable: true, writable: true });
  Object.defineProperty(globalThis, "window", {
    value: {
      requestIdleCallback: (cb: () => void) => {
        idleQueue.push(cb);
        return idleQueue.length;
      },
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "document", {
    value: {
      readyState: opts.readyState,
      activeElement: null,
      body: { classList: { contains: (c: string) => classes.has(c) } },
      querySelector: () => null,
      querySelectorAll: (sel: string) => (sel == ".erga-tree-btn" ? [button] : []),
      getElementById: (id: string) => (id == "erga-tree" ? card : null),
      addEventListener() {},
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "addEventListener", {
    value: (type: string, fn: (e?: unknown) => void) => {
      const list = winListeners.get(type) ?? [];
      list.push(fn);
      winListeners.set(type, list);
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "sessionStorage", {
    value: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "fetch", {
    value: async (input: string | Request) => {
      const url = typeof input == "string" ? input : input.url;
      fetches.push(url);
      return new Response(JSON.stringify({ ok: true, result: { entries: [{ path: "index.html", type: "page" }], canEdit: true } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
    configurable: true,
    writable: true,
  });

  const fireLoad = () => {
    for (const fn of winListeners.get("load") ?? []) fn();
  };
  const fireIdle = () => {
    for (const fn of idleQueue.splice(0)) fn();
  };
  const fireButton = (type: string) => {
    for (const fn of btnListeners.get(type) ?? []) fn();
  };
  const restore = () => {
    for (const k of keys) {
      const desc = saved[k];
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete (globalThis as Record<string, unknown>)[k];
    }
  };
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
