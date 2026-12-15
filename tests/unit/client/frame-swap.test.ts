/// <reference path="../../../client/inline/globals.d.ts" />
// The page that loads again, in a second frame under the one that shows (client/common/frame-swap.ts and
// client/inline/viewer-frames.ts), and silent network-error recovery (ERR_CONNECTION_CLOSED).
import { expect, test } from "bun:test";
import { initial, MAX_RETRIES, step, type Swap, type SwapEvent } from "../../../client/common/frame-swap";
import viewerFrames from "../../../client/inline/viewer-frames";

const run = (s: Swap, ...events: SwapEvent[]) => {
  const effects: string[] = [];
  for (const e of events) {
    const next = step(s, e);
    s = next.state;
    effects.push(...next.effects);
  }
  return { state: s, effects };
};

const reload: SwapEvent = { type: "reload", deep: false };

test("a page loads again in a new frame, which shows when its page has the view, or when its wait ends", () => {
  expect(run(initial, reload)).toEqual({ state: { at: "loading", n: 1, tries: 0 }, effects: ["mount"] });
  // The wait begins when the page is up.
  expect(run(initial, reload, { type: "up", n: 1 })).toEqual({ state: { at: "placing", n: 1, tries: 0 }, effects: ["mount", "wait"] });
  expect(run(initial, reload, { type: "up", n: 1 }, { type: "placed", n: 1 })).toEqual({
    state: { at: "one", n: 1, tries: 0 },
    effects: ["mount", "wait", "show"],
  });
  expect(run(initial, reload, { type: "up", n: 1 }, { type: "timeout", n: 1 }).effects).toEqual(["mount", "wait", "show"]);
  // Shown one time: the wait's end after the page was placed does nothing.
  expect(
    run(initial, reload, { type: "up", n: 1 }, { type: "up", n: 1 }, { type: "placed", n: 1 }, { type: "timeout", n: 1 }).effects
  ).toEqual(["mount", "wait", "show"]);
});

test("a page that takes longer to load than the wait: the old frame, with the editor and its keys, stays until the page is up", () => {
  const slow = run(initial, reload, { type: "timeout", n: 1 });
  expect(slow).toEqual({ state: { at: "loading", n: 1, tries: 0 }, effects: ["mount"] });
  expect(run(slow.state, { type: "up", n: 1 }, { type: "timeout", n: 1 })).toEqual({
    state: { at: "one", n: 1, tries: 0 },
    effects: ["wait", "show"],
  });
});

test("a second change while the new frame loads: that frame loads the newer page, and only the newer page shows", () => {
  const twice = run(initial, reload, { type: "up", n: 1 }, reload);
  expect(twice).toEqual({ state: { at: "loading", n: 2, tries: 0 }, effects: ["mount", "wait", "replace"] });
  // The first load's page, or its wait's end: not shown.
  expect(run(twice.state, { type: "up", n: 1 }, { type: "placed", n: 1 }, { type: "timeout", n: 1 })).toEqual({
    state: twice.state,
    effects: [],
  });
  expect(run(twice.state, { type: "up", n: 2 }, { type: "placed", n: 2 })).toEqual({
    state: { at: "one", n: 2, tries: 0 },
    effects: ["wait", "show"],
  });
});

test("a frame with entries of its own in the tab's history loads the page in place: no second frame", () => {
  expect(run(initial, { type: "reload", deep: true })).toEqual({ state: { at: "booting", n: 1, tries: 0 }, effects: ["replace"] });
  expect(run(initial, { type: "reload", deep: true }, { type: "up", n: 1 })).toEqual({
    state: { at: "one", n: 1, tries: 0 },
    effects: ["replace", "show"],
  });
});

test("a silent network error during swap retries up to MAX_RETRIES, then aborts and keeps old", () => {
  let s = step(initial, reload).state;
  for (let i = 0; i < MAX_RETRIES; i++) {
    expect(step(s, { type: "silent", n: 1 })).toEqual({ state: s, effects: ["backoff"] });
    const next = step(s, { type: "retry", n: 1 });
    expect(next).toEqual({ state: { at: "loading", n: 1, tries: i + 1 }, effects: ["retry"] });
    s = next.state;
  }
  expect(step(s, { type: "silent", n: 1 })).toEqual({ state: s, effects: ["backoff"] });
  expect(step(s, { type: "retry", n: 1 })).toEqual({ state: { at: "one", n: 1, tries: 0 }, effects: ["abort"] });
});

test("a frame whose loader got no worker (lost) retries as a silent load; after its page showed, it loads again as at boot", () => {
  const one = { at: "one" as const, n: 3, tries: 0 };
  const s = { at: "booting" as const, n: 3, tries: 0 };
  expect(step(s, { type: "lost", n: 3 })).toEqual({ state: s, effects: ["backoff"] });
  expect(step(one, { type: "lost", n: 3 })).toEqual({ state: s, effects: ["backoff"] });
  expect(step(one, { type: "lost", n: 2 })).toEqual({ state: one, effects: [] });
  // (A load that never spoke, after a page showed, is still nothing: a terminal page's late load event.)
  expect(step(one, { type: "silent", n: 3 })).toEqual({ state: one, effects: [] });
  expect(step({ ...s, tries: MAX_RETRIES }, { type: "retry", n: 3 })).toEqual({
    state: { at: "failed", n: 3, tries: 0 },
    effects: ["fail"],
  });
});

test("a silent network error during initial boot retries up to MAX_RETRIES, then fails to Erga recovery UI", () => {
  let s = step(initial, { type: "boot" }).state;
  expect(s).toEqual({ at: "booting", n: 1, tries: 0 });
  for (let i = 0; i < MAX_RETRIES; i++) {
    expect(step(s, { type: "silent", n: 1 })).toEqual({ state: s, effects: ["backoff"] });
    const next = step(s, { type: "retry", n: 1 });
    expect(next).toEqual({ state: { at: "booting", n: 1, tries: i + 1 }, effects: ["retry"] });
    s = next.state;
  }
  expect(step(s, { type: "silent", n: 1 })).toEqual({ state: s, effects: ["backoff"] });
  const failed = step(s, { type: "retry", n: 1 });
  expect(failed).toEqual({ state: { at: "failed", n: 1, tries: 0 }, effects: ["fail"] });
  const again = step(failed.state, { type: "again" });
  expect(again).toEqual({ state: { at: "booting", n: 2, tries: 0 }, effects: ["retry"] });
  expect(step(again.state, { type: "up", n: 2 })).toEqual({ state: { at: "one", n: 2, tries: 0 }, effects: ["show"] });
});

interface FakeFrame {
  id: string;
  src: string;
  style: Record<string, string>;
  offsetLeft: number;
  offsetTop: number;
  offsetWidth: number;
  offsetHeight: number;
  sameOrigin: boolean;
  posted: { msg: unknown; origin: string }[];
  removed: boolean;
  focused: boolean;
  loadHandlers: (() => void)[];
  ops: string[];
  contentWindow: {
    readonly location: { readonly href: string; replace(url: string): void };
    postMessage(msg: unknown, origin: string): void;
  };
  removeAttribute(name: string): void;
  addEventListener(type: string, fn: () => void): void;
  before(next: FakeFrame): void;
  replaceWith(next: FakeFrame): void;
  remove(): void;
  focus(): void;
  blur(): void;
  cloneNode(): FakeFrame;
  fireLoad(): void;
}

interface FakeEl {
  tagName: string;
  className: string;
  textContent: string;
  attrs: Record<string, string>;
  children: FakeEl[];
  clickHandlers: (() => void)[];
  removed: boolean;
  setAttribute(k: string, v: string): void;
  addEventListener(type: string, fn: () => void): void;
  append(...nodes: FakeEl[]): void;
  remove(): void;
}

async function withViewerFrames(
  pages: string,
  body: (env: {
    frames: FakeFrame[];
    alerts: FakeEl[];
    timers: { fn: () => void; ms: number; cleared: boolean }[];
    runTimers: () => void;
    emit: (from: FakeFrame, data: unknown, origin?: string) => void;
  }) => void | Promise<void>,
  opts: { handOff?: boolean; fetchImpl?: typeof fetch } = {}
) {
  const frames: FakeFrame[] = [];
  const alerts: FakeEl[] = [];
  const makeFrame = (id: string, initialSrc = ""): FakeFrame => {
    let _src = initialSrc;
    const ops: string[] = [];
    const f: FakeFrame = {
      id,
      get src() {
        return _src;
      },
      set src(v: string) {
        _src = v;
        ops.push("set-src");
      },
      style: { cssText: "", opacity: "" },
      offsetLeft: 0,
      offsetTop: 0,
      get offsetWidth() {
        ops.push("layout");
        return 800;
      },
      offsetHeight: 600,
      sameOrigin: false,
      posted: [],
      removed: false,
      focused: false,
      loadHandlers: [],
      ops,
      contentWindow: {
        get location() {
          return {
            get href() {
              if (!f.sameOrigin) throw new Error("cross-origin");
              return "https://erga.example.com/_edge/vouch";
            },
            replace(url: string) {
              f.src = url;
            },
          };
        },
        postMessage(msg: unknown, origin: string) {
          f.posted.push({ msg, origin });
        },
      },
      removeAttribute(name: string) {
        if (name == "id") f.id = "";
        if (name == "src") {
          _src = "";
          ops.push("strip-src");
        }
      },
      addEventListener(type: string, fn: () => void) {
        if (type == "load") {
          f.loadHandlers.push(fn);
          ops.push("watch-load");
        }
      },
      before(next: FakeFrame) {
        const i = frames.indexOf(f);
        frames.splice(i >= 0 ? i : 0, 0, next);
        next.ops.push(next.src ? "insert-with-src" : "insert");
      },
      replaceWith(next: FakeFrame) {
        f.removed = true;
        const i = frames.indexOf(f);
        if (i >= 0) frames.splice(i, 1, next);
        else frames.unshift(next);
        next.ops.push(next.src ? "insert-with-src" : "insert");
      },
      remove() {
        f.removed = true;
        const i = frames.indexOf(f);
        if (i >= 0) frames.splice(i, 1);
      },
      focus() {
        f.focused = true;
      },
      blur() {},
      cloneNode() {
        return makeFrame(f.id, _src);
      },
      fireLoad() {
        for (const fn of [...f.loadHandlers]) fn();
      },
    };
    return f;
  };
  const makeEl = (tag: string): FakeEl => {
    const el: FakeEl = {
      tagName: tag,
      className: "",
      textContent: "",
      attrs: {},
      children: [],
      clickHandlers: [],
      removed: false,
      setAttribute(k, v) {
        el.attrs[k] = v;
      },
      addEventListener(type, fn) {
        if (type == "click") el.clickHandlers.push(fn);
      },
      append(...nodes) {
        el.children.push(...nodes);
      },
      remove() {
        el.removed = true;
        const i = alerts.indexOf(el);
        if (i >= 0) alerts.splice(i, 1);
      },
    };
    return el;
  };
  frames.push(makeFrame("frame"));

  const listeners = new Map<string, ((e: unknown) => void)[]>();
  const timers: { fn: () => void; ms: number; cleared: boolean }[] = [];
  const g = globalThis as Record<string, unknown>;
  const keys = ["window", "document", "location", "getComputedStyle", "addEventListener", "setTimeout", "clearTimeout", "fetch"] as const;
  const saved = Object.fromEntries(keys.map((k) => [k, g[k]]));
  const win: Record<string, unknown> = {};
  const metas: Record<string, string> = { "erga-pages": `${pages}/t/tok/`, "erga-page": "index.html" };

  g.window = win;
  g.document = {
    activeElement: null,
    body: {
      append(el: FakeEl) {
        alerts.push(el);
      },
    },
    createElement: (tag: string) => makeEl(tag),
    getElementById: (id: string) => frames.find((f) => f.id == id) ?? null,
    querySelector: (sel: string) => {
      if (sel == ".erga-frame-failed") return alerts.find((a) => a.className.includes("erga-frame-failed")) ?? null;
      const m = /meta\[name="([^"]+)"\]/.exec(sel);
      return m ? { content: metas[m[1]] ?? "" } : null;
    },
  };
  g.location = { hash: "", search: "?edit", reload() {} };
  g.getComputedStyle = () => ({ transform: "none", transformOrigin: "0 0", clipPath: "none", zIndex: "auto", visibility: "visible" });
  g.addEventListener = (type: string, fn: (e: unknown) => void) => {
    const list = listeners.get(type) ?? [];
    list.push(fn);
    listeners.set(type, list);
  };
  g.setTimeout = ((fn: () => void, ms = 0) => {
    const entry = { fn, ms, cleared: false };
    timers.push(entry);
    return entry as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  g.clearTimeout = ((id: unknown) => {
    if (id && typeof id == "object" && "cleared" in id) (id as { cleared: boolean }).cleared = true;
  }) as typeof clearTimeout;
  if (opts.fetchImpl) g.fetch = opts.fetchImpl;

  try {
    viewerFrames(pages);
    await body({
      frames,
      alerts,
      timers,
      runTimers: () => {
        for (const t of timers.splice(0)) if (!t.cleared) t.fn();
      },
      emit: (from, data, origin = pages) => {
        for (const fn of listeners.get("message") ?? []) fn({ source: from.contentWindow, origin, data });
      },
    });
  } finally {
    for (const k of keys) g[k] = saved[k];
  }
}

test("viewerFrames blocks postMessage until a frame speaks from pages, and sends erga-leave to old after erga-nav then erga-hello", async () => {
  const PAGES = "https://doc1-ada.pages.example.net";
  await withViewerFrames(PAGES, ({ frames, emit }) => {
    const old = frames[0];
    // Before old has spoken from pages (e.g. still on about:blank or another origin's login page): never postMessage.
    window.ergaFrames.send({ type: "erga-mode", mode: "edit" });
    expect(old.posted).toEqual([]);

    // Old speaks from pages: send works when cross-origin, and stays quiet if same-origin.
    emit(old, { type: "erga-nav", path: "" });
    emit(old, { type: "erga-hello", deep: false });
    window.ergaFrames.send({ type: "erga-mode", mode: "edit" });
    expect(old.posted).toEqual([{ msg: { type: "erga-mode", mode: "edit" }, origin: PAGES }]);

    old.sameOrigin = true;
    window.ergaFrames.send({ type: "erga-mode", mode: "view" });
    expect(old.posted).toHaveLength(1);
    old.sameOrigin = false;

    // Reload mounts a new #frame under old. Before the new frame speaks, send stays quiet.
    window.ergaFrames.reload("?erga-edit");
    const next = frames[0];
    expect(next).not.toBe(old);
    expect(next.id).toBe("frame");
    expect(old.id).toBe("");
    window.ergaFrames.send({ type: "erga-mode", mode: "edit" });
    expect(next.posted).toEqual([]);

    // Reader sends erga-nav before erga-hello: old must still get erga-leave so held keys flush to the new page.
    emit(next, { type: "erga-nav", path: "" });
    emit(next, { type: "erga-hello", deep: false });
    expect(old.posted.at(-1)).toEqual({ msg: { type: "erga-leave" }, origin: PAGES });
    window.ergaFrames.send({ type: "erga-mode", mode: "edit" });
    expect(next.posted).toEqual([{ msg: { type: "erga-mode", mode: "edit" }, origin: PAGES }]);

    // Once placed, old is removed and the new frame is shown.
    const keep = new URL(next.src).searchParams.get("erga-keep");
    emit(next, { type: "erga-placed", keep });
    expect(old.removed).toBe(true);
    expect(next.style.opacity).toBe("");
  });
});

test("viewerFrames skips erga-leave on reload when the old frame never spoke from pages", async () => {
  const PAGES = "https://doc1-ada.pages.example.net";
  await withViewerFrames(PAGES, ({ frames, emit }) => {
    const old = frames[0];
    window.ergaFrames.reload("?erga-edit");
    const next = frames[0];
    emit(next, { type: "erga-nav", path: "" });
    emit(next, { type: "erga-hello", deep: false });
    expect(old.posted).toEqual([]);
  });
});

test("viewerFrames never swaps a silent error page over the working old frame: retries and recovers, or aborts back to old", async () => {
  const PAGES = "https://doc1-ada.pages.example.net";
  await withViewerFrames(PAGES, ({ frames, runTimers, emit }) => {
    const old = frames[0];
    old.style.cssText = "color: blue";
    emit(old, { type: "erga-hello", deep: false });

    // Start live reload -> hidden `to` frame hits ERR_CONNECTION_CLOSED (silent load).
    window.ergaFrames.reload("?erga-edit");
    const firstTry = frames[0];
    expect(firstTry).not.toBe(old);
    firstTry.fireLoad();
    // Backoff fires retry 1: replaces dead hidden frame with a fresh clone; old stays intact.
    runTimers();
    const retry1 = frames[0];
    expect(retry1).not.toBe(firstTry);
    expect(firstTry.removed).toBe(true);
    expect(old.removed).toBe(false);

    // Retry 1 succeeds!
    emit(retry1, { type: "erga-hello", deep: false });
    const keep = new URL(retry1.src).searchParams.get("erga-keep");
    emit(retry1, { type: "erga-placed", keep });
    expect(old.removed).toBe(true);
    expect(retry1.style.opacity).toBe("");

    // Now simulate persistent connection failures across all retries: must abort and restore the working frame!
    const working = frames[0];
    working.style.cssText = "border: 0";
    window.ergaFrames.reload("?erga-edit");
    for (let i = 0; i <= MAX_RETRIES; i++) {
      frames[0].fireLoad();
      runTimers();
    }
    expect(frames).toEqual([working]);
    expect(working.id).toBe("frame");
    expect(working.style.cssText).toBe("border: 0");
    expect(working.removed).toBe(false);
    expect(working.posted.at(-1)).toEqual({ msg: { type: "erga-reload-stop" }, origin: PAGES });
  });
});

test("viewerFrames recovers initial boot from transient ERR_CONNECTION_CLOSED and shows Erga recovery UI on persistent failure", async () => {
  const PAGES = "https://doc1-ada.pages.example.net";
  await withViewerFrames(PAGES, ({ frames, alerts, runTimers, emit }) => {
    const bootUrl = `${PAGES}/t/tok/index.html?erga-pass=abc&erga-edit`;
    window.ergaFrames.boot(bootUrl);
    expect(frames[0].src).toBe(bootUrl);

    // Fail all initial + retry loads silently -> must hide dead frame and show Erga's own recovery alert.
    for (let i = 0; i <= MAX_RETRIES; i++) {
      frames[0].fireLoad();
      runTimers();
    }
    expect(frames[0].style.opacity).toBe("0");
    expect(alerts).toHaveLength(1);
    expect(alerts[0].className).toContain("erga-frame-failed");

    // Clicking "Try again" clones the frame and retries; when it speaks, alert disappears and frame shows.
    const btn = alerts[0].children.find((c) => c.tagName == "button")!;
    btn.clickHandlers[0]();
    expect(alerts).toHaveLength(0);
    expect(frames[0].src).toBe(bootUrl);
    emit(frames[0], { type: "erga-hello", deep: false });
    expect(frames[0].style.opacity).toBe("");
  });
});

test("viewerFrames settles Erga's own missing/unavailable pages cleanly without retrying", async () => {
  const PAGES = "https://doc1-ada.pages.example.net";
  // Intentional Erga 404 (erga-missing) shows immediately without retrying.
  await withViewerFrames(PAGES, ({ frames, alerts, emit }) => {
    window.ergaFrames.boot(`${PAGES}/t/tok/missing.html`);
    emit(frames[0], { type: "erga-missing" });
    frames[0].fireLoad();
    expect(alerts).toHaveLength(0);
    expect(frames[0].style.opacity).toBe("");
  });
});

test("viewerFrames strips src, inserts, flushes parent layout, and attaches watchLoad before setting src on mount and cloneTo", async () => {
  const PAGES = "https://doc1-ada.pages.example.net";
  await withViewerFrames(PAGES, ({ frames, runTimers, emit }) => {
    const bootUrl = `${PAGES}/t/tok/index.html?erga-edit`;
    window.ergaFrames.boot(bootUrl);
    emit(frames[0], { type: "erga-hello", deep: false });

    // Live reload (`mount`): must strip cloned src, insert, flush layout (`offsetWidth`), attach watchLoad, then navigate.
    window.ergaFrames.reload("?erga-edit");
    const mounted = frames[0];
    expect(mounted.ops).toEqual(["strip-src", "insert", "layout", "watch-load", "set-src"]);

    // Retry (`cloneTo`): replacing the hidden frame must also strip src, insert, flush layout, attach watchLoad, then navigate.
    mounted.fireLoad();
    runTimers();
    const retried = frames[0];
    expect(retried).not.toBe(mounted);
    expect(retried.ops).toEqual(["strip-src", "insert", "layout", "watch-load", "set-src"]);
  });
});
