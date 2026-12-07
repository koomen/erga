/// <reference path="../../../client/inline/globals.d.ts" />
// The page that loads again, in a second frame under the one that shows (client/common/frame-swap.ts and
// client/inline/viewer-frames.ts).
import { expect, test } from "bun:test";
import { initial, step, type Swap, type SwapEvent } from "../../../client/common/frame-swap";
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
  expect(run(initial, reload)).toEqual({ state: { at: "loading", n: 1 }, effects: ["mount"] });
  // The wait begins when the page is up.
  expect(run(initial, reload, { type: "up", n: 1 })).toEqual({ state: { at: "placing", n: 1 }, effects: ["mount", "wait"] });
  expect(run(initial, reload, { type: "up", n: 1 }, { type: "placed", n: 1 })).toEqual({
    state: { at: "one", n: 1 },
    effects: ["mount", "wait", "show"],
  });
  expect(run(initial, reload, { type: "up", n: 1 }, { type: "timeout", n: 1 }).effects).toEqual(["mount", "wait", "show"]);
  // Shown one time: the wait's end after the page was placed does nothing. Up one time: its hello, then its frame's load.
  expect(
    run(initial, reload, { type: "up", n: 1 }, { type: "up", n: 1 }, { type: "placed", n: 1 }, { type: "timeout", n: 1 }).effects
  ).toEqual(["mount", "wait", "show"]);
});

test("a page that takes longer to load than the wait: the old frame, with the editor and its keys, stays until the page is up", () => {
  const slow = run(initial, reload, { type: "timeout", n: 1 });
  expect(slow).toEqual({ state: { at: "loading", n: 1 }, effects: ["mount"] });
  expect(run(slow.state, { type: "up", n: 1 }, { type: "timeout", n: 1 })).toEqual({
    state: { at: "one", n: 1 },
    effects: ["wait", "show"],
  });
});

test("a second change while the new frame loads: that frame loads the newer page, and only the newer page shows", () => {
  const twice = run(initial, reload, { type: "up", n: 1 }, reload);
  expect(twice).toEqual({ state: { at: "loading", n: 2 }, effects: ["mount", "wait", "replace"] });
  // The first load's page, or its wait's end: not shown.
  expect(run(twice.state, { type: "up", n: 1 }, { type: "placed", n: 1 }, { type: "timeout", n: 1 })).toEqual({
    state: twice.state,
    effects: [],
  });
  expect(run(twice.state, { type: "up", n: 2 }, { type: "placed", n: 2 })).toEqual({
    state: { at: "one", n: 2 },
    effects: ["wait", "show"],
  });
});

test("a frame with entries of its own in the tab's history loads the page in place: no second frame", () => {
  expect(run(initial, { type: "reload", deep: true })).toEqual({ state: { at: "one", n: 1 }, effects: ["replace"] });
  expect(run(initial, { type: "reload", deep: true }, { type: "placed", n: 1 }).effects).toEqual(["replace"]);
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
  contentWindow: {
    readonly location: { readonly href: string };
    postMessage(msg: unknown, origin: string): void;
  };
  removeAttribute(name: string): void;
  addEventListener(): void;
  before(next: FakeFrame): void;
  remove(): void;
  focus(): void;
  blur(): void;
  cloneNode(): FakeFrame;
}

async function withViewerFrames(
  pages: string,
  body: (env: {
    frames: FakeFrame[];
    appended: FakeFrame[];
    ss: Map<string, string>;
    setFetch: (fn: (url: string, init?: RequestInit) => Promise<Response>) => void;
    emit: (from: FakeFrame, data: unknown, origin?: string) => void;
  }) => void | Promise<void>
) {
  const frames: FakeFrame[] = [];
  const makeFrame = (id: string): FakeFrame => {
    const f: FakeFrame = {
      id,
      src: "",
      style: { cssText: "", opacity: "" },
      offsetLeft: 0,
      offsetTop: 0,
      offsetWidth: 800,
      offsetHeight: 600,
      sameOrigin: false,
      posted: [],
      removed: false,
      focused: false,
      contentWindow: {
        get location() {
          return {
            get href() {
              if (!f.sameOrigin) throw new Error("cross-origin");
              return "https://erga.example.com/_edge/vouch";
            },
          };
        },
        postMessage(msg: unknown, origin: string) {
          f.posted.push({ msg, origin });
        },
      },
      removeAttribute(name: string) {
        if (name == "id") f.id = "";
      },
      addEventListener() {},
      before(next: FakeFrame) {
        frames.unshift(next);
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
        return makeFrame(f.id);
      },
    };
    return f;
  };
  frames.push(makeFrame("frame"));

  const listeners = new Map<string, ((e: unknown) => void)[]>();
  const timers: ReturnType<typeof setTimeout>[] = [];
  const g = globalThis as Record<string, unknown>;
  const keys = [
    "window",
    "document",
    "location",
    "getComputedStyle",
    "addEventListener",
    "removeEventListener",
    "setTimeout",
    "fetch",
    "sessionStorage",
    "performance",
  ] as const;
  const saved = Object.fromEntries(keys.map((k) => [k, g[k]]));
  const realSetTimeout = globalThis.setTimeout;
  const win: Record<string, unknown> = {};
  const metas: Record<string, string> = { "erga-doc": "abcd1234", "erga-pages": `${pages}/ada/notes/`, "erga-page": "index.html" };
  const ss = new Map<string, string>();
  const appended: FakeFrame[] = [];
  let fetchHandler: (url: string, init?: RequestInit) => Promise<Response> = async () =>
    Response.json({ pass: "fresh-pass-token" }, { status: 200 });

  const setG = (k: string, value: unknown) => Object.defineProperty(g, k, { value, configurable: true, writable: true });
  setG("window", win);
  setG("sessionStorage", {
    getItem: (k: string) => ss.get(k) ?? null,
    setItem: (k: string, v: string) => ss.set(k, v),
    removeItem: (k: string) => ss.delete(k),
  });
  setG("performance", { getEntriesByType: () => [{ type: "navigate" }] });
  setG("fetch", (url: string, init?: RequestInit) => fetchHandler(url, init));
  setG("document", {
    activeElement: null,
    hidden: false,
    body: {
      append(el: FakeFrame) {
        appended.push(el);
      },
    },
    createElement: () => {
      const el = makeFrame("");
      return Object.assign(el, { hidden: false, setAttribute() {} });
    },
    getElementById: (id: string) => frames.find((f) => f.id == id) ?? null,
    querySelector: (sel: string) => {
      const m = /meta\[name="([^"]+)"\]/.exec(sel);
      return m ? { content: metas[m[1]] ?? "" } : null;
    },
  });
  setG("location", { hash: "", search: "?edit" });
  setG("getComputedStyle", () => ({ transform: "none", transformOrigin: "0 0", clipPath: "none", zIndex: "auto", visibility: "visible" }));
  setG("addEventListener", (type: string, fn: (e: unknown) => void) => {
    const list = listeners.get(type) ?? [];
    list.push(fn);
    listeners.set(type, list);
  });
  setG("removeEventListener", (type: string, fn: (e: unknown) => void) => {
    listeners.set(
      type,
      (listeners.get(type) ?? []).filter((x) => x != fn)
    );
  });
  setG("setTimeout", ((fn: () => void, ms?: number) => {
    const id = realSetTimeout(fn, ms);
    timers.push(id);
    return id;
  }) as typeof setTimeout);

  try {
    viewerFrames(pages);
    await body({
      frames,
      appended,
      ss,
      setFetch: (fn: (url: string, init?: RequestInit) => Promise<Response>) => {
        fetchHandler = fn;
      },
      emit: (from, data, origin = pages) => {
        for (const fn of listeners.get("message") ?? []) fn({ source: from.contentWindow, origin, data });
      },
    });
  } finally {
    for (const id of timers) clearTimeout(id);
    for (const k of keys) setG(k, saved[k]);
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

test("viewerFrames handles erga-no-cookie via /erga-boot, refreshes expired boot passes, handles erga-need-pass from old swap frame, and recovers refused paths", async () => {
  const PAGES = "https://doc1-ada.pages.example.net";
  const makePass = (expSec: number) => `${Buffer.from(JSON.stringify({ e: expSec })).toString("base64url")}.sig`;
  const freshTok = makePass(Math.floor(Date.now() / 1000) + 60);
  const staleTok = makePass(Math.floor(Date.now() / 1000) - 10);
  let passCalls = 0;

  // Test 1: expired boot pass (e.g. Speculation Rules prefetch) fetches fresh pass before booting frame.
  await withViewerFrames(PAGES, async ({ frames, setFetch }) => {
    setFetch(async (url) => {
      passCalls++;
      expect(url).toBe("/d/abcd1234/api/pass");
      return Response.json({ pass: freshTok });
    });
    window.ergaFrames.boot(staleTok, true, false);
    await new Promise((r) => setTimeout(r, 0));
    expect(passCalls).toBe(1);
    expect(frames[0].src).toBe(`${PAGES}/ada/notes/index.html?erga-pass=${encodeURIComponent(freshTok)}&erga-edit`);
  });

  // Test 2: erga-no-cookie boots /erga-boot with the valid initial pass, sets sessionStorage, and recover() re-opens the refused path.
  await withViewerFrames(PAGES, async ({ frames, appended, ss, emit, setFetch }) => {
    setFetch(async () => Response.json({ pass: makePass(Math.floor(Date.now() / 1000) + 60) }));
    window.ergaFrames.boot(freshTok, true, false);
    emit(frames[0], { type: "erga-no-cookie" });
    expect(ss.get("erga:no-cookie")).toBe("1");
    expect(frames[0].src).toBe(
      `${PAGES}/erga-boot?erga-pass=${encodeURIComponent(freshTok)}&to=${encodeURIComponent("/ada/notes/index.html?erga-edit=")}`
    );
    emit(frames[0], { type: "erga-hello", deep: false });

    // During a reload swap, erga-need-pass from the outgoing `old` frame still triggers silent /erga-boot refresh.
    const old = frames[0];
    window.ergaFrames.reload("?erga-edit");
    emit(old, { type: "erga-need-pass" });
    await new Promise((r) => setTimeout(r, 0));
    expect(appended).toHaveLength(1);
    expect(appended[0].src).toContain(`${PAGES}/erga-boot?erga-pass=`);
    expect(appended[0].src).toContain("&silent=1");
    emit(appended[0], { type: "erga-boot-ready" });
    expect(appended[0].removed).toBe(true);

    // recover(path) re-opens the refused document path via /erga-boot and ignores out-of-prefix paths.
    expect(await window.ergaFrames.recover("/ada/notes/other.html?erga-edit")).toBe("recovered");
    expect(frames[0].src).toContain(encodeURIComponent("/ada/notes/other.html?erga-edit="));
    expect(await window.ergaFrames.recover("/bob/other/secret.html")).toBe("recovered");
    expect(frames[0].src).toContain(encodeURIComponent("/ada/notes/index.html?erga-edit="));

    // 401/403 from /api/pass escalates to reload; network error escalates to offline.
    setFetch(async () => new Response("nope", { status: 403 }));
    expect(await window.ergaFrames.recover()).toBe("reload");
    setFetch(async () => {
      throw new TypeError("offline");
    });
    expect(await window.ergaFrames.recover()).toBe("offline");
  });
});
