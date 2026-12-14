// Oracle for `page-runtime/reader/` (imported by runtime-reader-laws.ts),
// `page-runtime.reader.port-view-and-files`:
//   - `page-runtime/reader/parent-fetch.ts` (SW port recovery throttle, controllerchange bypass, handPortToWorker)
//   - `page-runtime/reader/page-view.ts` (viewOf/showView/readView/initView, scrollRestoration=manual, caps)
//   - `page-runtime/reader/page-files.ts` (static vs fetched tracking, 500-entry eviction, overflow, CSSOM restyle)
//
// Survivors: 90 of the 94 faults that gaps.ts plants in page-view.ts are caught.
//   - `text.length < STATE_MOST` as <= (1): only a state of exactly 100 000 characters differs. The file's comment
//     says "at most" that many are kept, the code keeps fewer than that many: no law holds either.
//   - `text ?? "null"` as "" or as text (2): JSON.parse of "" throws and of null gives null; both end as no view.
//   - `"scrollRestoration" in w.history` (1): in a browser without it, the property that is set then does nothing.
//
// Survivors: 98 of the 111 faults that gaps.ts plants in page-files.ts are caught.
//   - the two joins of an address, `files + path...` and `location.origin + opts.prefix()` (2): the tool plants a
//     fault only in a sum of numbers, never in the joining of two texts. A history reads the fetched address whole.
//   - `if (!p) return` and `if (p) used.add(p)` (2): a null in a set matches no changed path.
//   - `if (!href) return` (1): an empty address resolves to the page itself, and nobody asks page-files.ts about a
//     page (shared/browser/live-scope.ts keeps pages apart for both callers).
//   - `if (first != null)` as true (1): the set is full there, so it has a first.
//   - `typeof PerformanceObserver == "function"` as true (1): `new` of what is not there throws into the same catch.
//   - `Promise.resolve(true)` as false (1): the first link of the chain; nobody reads its value.
//   - `return false` as undefined, three times (3): the caller only asks whether it is true.
//   - `if (done.some((d) => !d)) return false` as if (false) (1): taking the null apart throws into the catch below,
//     which gives false too.
//   - `decision.action != "reload"` (1): a reload never comes with data paths (shared/browser/live-scope.ts).

import { Arbitrary, Schema } from "effect";
import { mountPageFiles } from "../../../page-runtime/reader/page-files.ts";
import { goToPartOnParse, initView, readView, showView, type View, viewOf } from "../../../page-runtime/reader/page-view.ts";
import { handPortToWorker, watchParentFetchPort } from "../../../page-runtime/reader/parent-fetch.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { withDomLock } from "./admin-dom-harness.ts";

// ============================================================================
// Oracle 1: parent-fetch, page-view, and page-files
// ============================================================================

const PortViewFilesSchema = Schema.Struct({
  hasSw: Schema.Boolean,
  hasController: Schema.Boolean,
  keeping: Schema.Boolean,
  stateKind: Schema.Literals(["plain", "huge", "circular", "null"]),
  fileScenario: Schema.Literals([
    "skip-unused",
    "data-fetched",
    "restyle-ok",
    "restyle-import",
    "restyle-404",
    "restyle-offline",
    "restyle-unlinked",
    "reload-static",
    "overflow",
  ]),
  // The browser's PerformanceObserver: it works, its observe() throws (no "resource" type), or there is none.
  observer: Schema.Literals(["works", "throws", "none"]),
});
type PortViewFilesCase = typeof PortViewFilesSchema.Type;

interface PortViewFilesObs {
  failed: string[];
}

async function runPortViewFiles(c: PortViewFilesCase): Promise<PortViewFilesObs> {
  const failed: string[] = [];
  const check = (name: string, cond: boolean) => {
    if (!cond) failed.push(name);
  };

  await withDomLock(async () => {
    const g = globalThis as unknown as Record<string, unknown>;
    const origNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    const origLoc = Object.getOwnPropertyDescriptor(globalThis, "location");
    const origDoc = Object.getOwnPropertyDescriptor(globalThis, "document");
    const origPerf = Object.getOwnPropertyDescriptor(globalThis, "performance");
    const origPO = g.PerformanceObserver;
    const origCSS = g.CSSStyleSheet;
    const origFetch = globalThis.fetch;
    const origDispatch = g.dispatchEvent;
    const origNow = Date.now;

    let clock = 10_000;
    Date.now = () => clock;

    try {
      // ---- 1. parent-fetch.ts ----
      const swListeners = new Map<string, ((ev: { data?: { type?: string } }) => void)[]>();
      const ctrlMsgs: { msg: unknown; xfer: unknown[] }[] = [];
      const activeMsgs: { msg: unknown; xfer: unknown[] }[] = [];
      let startMessagesCalled = false;
      const fakeSw = {
        controller: c.hasController
          ? {
              postMessage(msg: unknown, xfer: unknown[]) {
                ctrlMsgs.push({ msg, xfer });
              },
            }
          : null,
        ready: Promise.resolve({
          active: {
            postMessage(msg: unknown, xfer: unknown[]) {
              activeMsgs.push({ msg, xfer });
            },
          },
        }),
        addEventListener(type: string, fn: (ev: { data?: { type?: string } }) => void) {
          let arr = swListeners.get(type);
          if (!arr) swListeners.set(type, (arr = []));
          arr.push(fn);
        },
        startMessages() {
          startMessagesCalled = true;
        },
      };
      Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: c.hasSw ? { serviceWorker: fakeSw } : {},
      });

      const told: unknown[] = [];
      watchParentFetchPort((m) => told.push(m));
      const fakePort = { id: "port-1" } as unknown as MessagePort;
      handPortToWorker(fakePort);
      await Promise.resolve();

      if (!c.hasSw) {
        check("pfNoSw", told.length === 0 && ctrlMsgs.length === 0 && activeMsgs.length === 0);
      } else {
        check("pfStartMessages", startMessagesCalled);
        const emitSw = (type: string, ev: { data?: { type?: string } } = {}) => {
          for (const fn of swListeners.get(type) ?? []) fn(ev);
        };
        emitSw("message", { data: { type: "unrelated" } });
        check("pfIgnoresOther", told.length === 0);
        emitSw("message", { data: { type: "erga-pf-need-port" } });
        check("pfFirstAsk", told.length === 1 && (told[0] as { type?: string }).type === "erga-pf-ready");
        clock += 149;
        emitSw("message", { data: { type: "erga-pf-need-port" } });
        check("pfThrottled149", told.length === 1);
        clock += 1; // 150ms elapsed
        emitSw("message", { data: { type: "erga-pf-need-port" } });
        check("pfAllowedAt150", told.length === 2);
        // controllerchange resets lastAsk immediately (even at +10ms)
        clock += 10;
        emitSw("controllerchange");
        check("pfControllerChangeImmediate", told.length === 3);
        // An ask has a number: the same while no port came (the worker asks again, the viewer answers one time), the
        // next one for a new worker, and for the ask after a port came.
        clock += 150;
        handPortToWorker(fakePort);
        await Promise.resolve();
        (c.hasController ? ctrlMsgs : activeMsgs).pop();
        emitSw("message", { data: { type: "erga-pf-need-port" } });
        const asks = told.map((m) => (m as { ask?: number }).ask!);
        check("pfAskNumbers", Number.isInteger(asks[0]) && asks.map((a) => a - asks[0]!).join() === "0,0,1,2");
        if (c.hasController) {
          check(
            "pfHandToCtrl",
            ctrlMsgs.length === 1 &&
              (ctrlMsgs[0]!.msg as { type?: string }).type === "erga-pf-port" &&
              ctrlMsgs[0]!.xfer[0] === fakePort &&
              activeMsgs.length === 0
          );
        } else {
          check(
            "pfHandToReadyActive",
            ctrlMsgs.length === 0 &&
              activeMsgs.length === 1 &&
              (activeMsgs[0]!.msg as { type?: string }).type === "erga-pf-port" &&
              activeMsgs[0]!.xfer[0] === fakePort
          );
        }
      }

      // ---- 2. page-view.ts ----
      const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
      const makeBox = (tagName: string, parent: unknown, isConnected = true) => {
        const box = {
          tagName,
          parentElement: parent as { children: unknown[] } | null,
          children: [] as unknown[],
          isConnected,
          scrollLeft: 0,
          scrollTop: 0,
          scrollToCalls: 0,
          maxScroll: 1000,
          scrollTo(x: number, y: number) {
            box.scrollToCalls++;
            box.scrollLeft = Math.min(x, box.maxScroll);
            box.scrollTop = Math.min(y, box.maxScroll);
          },
        };
        if (parent) (parent as { children: unknown[] }).children.push(box);
        return box;
      };
      const htmlEl = makeBox("HTML", null);
      const bodyEl = makeBox("BODY", htmlEl);
      const scrollerA = makeBox("DIV", bodyEl);
      const scrollerZero = makeBox("DIV", bodyEl);
      const scrollerDown = makeBox("DIV", bodyEl);
      const scrollerAcross = makeBox("DIV", bodyEl);
      const disconnected = makeBox("SECTION", null, false);
      // The page's scrolled elements, where they are scrolled to: both ways, down only, across only, and <html> itself.
      const places: [ReturnType<typeof makeBox>, number, number][] = [
        [scrollerA, 15, 240],
        [scrollerDown, 0, 80],
        [scrollerAcross, 30, 0],
        [htmlEl, 0, 7],
      ];
      const place = (at: "scrolled" | "start") => {
        for (const [box, left, top] of places) {
          box.scrollLeft = at == "scrolled" ? left : 0;
          box.scrollTop = at == "scrolled" ? top : 0;
        }
      };
      const elScrollCalls = () => places.map(([box]) => box.scrollToCalls);
      place("scrolled");
      disconnected.scrollTop = 99;

      const histState =
        c.stateKind == "plain"
          ? { page: 2, filter: "open" }
          : c.stateKind == "huge"
            ? { blob: "x".repeat(100_005) }
            : c.stateKind == "circular"
              ? (() => {
                  const o: Record<string, unknown> = {};
                  o.self = o;
                  return o;
                })()
              : null;

      let winScrollX = 0;
      let winScrollY = 0;
      let winScrollCalls = 0;
      // How far down the page goes yet (its content may still be coming).
      let winMaxY = Number.POSITIVE_INFINITY;
      let replacedState: unknown = Symbol("unset");
      const storage = new Map<string, string>();
      const sessionStorage = {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => void storage.set(k, v),
        removeItem: (k: string) => void storage.delete(k),
      };
      const href = "https://doc.pages.example.com/alice/demo/";
      const fakeWin = {
        get scrollX() {
          return winScrollX;
        },
        get scrollY() {
          return winScrollY;
        },
        scrollTo(x: number, y: number) {
          winScrollCalls++;
          winScrollX = x;
          winScrollY = Math.min(y, winMaxY);
        },
        document: { documentElement: htmlEl },
        location: { href },
        history: {
          scrollRestoration: "auto",
          state: histState,
          replaceState(st: unknown) {
            replacedState = st;
          },
        },
        sessionStorage,
      } as unknown as Window;

      winScrollX = 12;
      winScrollY = 350;
      const tracked = new Set<Element>(
        [scrollerA, scrollerZero, disconnected, scrollerDown, scrollerAcross, htmlEl].map((b) => b as unknown as Element)
      );
      const v = viewOf(fakeWin, tracked);
      check("viewOfScrollAndPrune", v.x === 12 && v.y === 350 && !tracked.has(disconnected as unknown as Element));
      // Each element that is not at its start, by its path from <html> ("" is <html> itself); the one at its start is not kept.
      check(
        "viewOfEls",
        same(v.els, [
          ["0/0", "DIV", 15, 240],
          ["0/2", "DIV", 0, 80],
          ["0/3", "DIV", 30, 0],
          ["", "HTML", 0, 7],
        ])
      );
      check("viewOfState", c.stateKind == "plain" ? same(v.state, { page: 2, filter: "open" }) : v.state === undefined);
      // Of 45 scrolled elements the first 40 are kept, and that view is still one that reads back.
      const crowd = Array.from({ length: 45 }, () => Object.assign(makeBox("P", bodyEl), { scrollTop: 5 }));
      const crowded = viewOf(fakeWin, new Set(crowd.map((b) => b as unknown as Element)));
      check("viewOfKeepsAtMost40", crowded.els.length === 40 && same(crowded.els[39], ["0/43", "P", 0, 5]));
      check("readViewTakes40", readView(JSON.stringify(crowded))?.els.length === 40);

      // readView: what viewOf wrote reads back whole; anything else is no view.
      const parsed = readView(JSON.stringify(v));
      check("readViewRoundTrip", same(parsed, v));
      const notViews: Record<string, string | null> = {
        tooManyEls: JSON.stringify({ x: 0, y: 0, els: Array.from({ length: 41 }, (_, i) => [`0/${i}`, "DIV", 0, 1]) }),
        badTuple: JSON.stringify({ x: 0, y: 0, els: [["0/0", "DIV", "bad", 1]] }),
        badJson: "{broken",
        nullText: null,
        xNotFinite: '{"x":1e999,"y":0,"els":[]}',
        xNotNumber: JSON.stringify({ x: "12", y: 0, els: [] }),
        yNotNumber: JSON.stringify({ x: 0, y: null, els: [] }),
        elsNotList: JSON.stringify({ x: 0, y: 0, els: {} }),
        elNotList: JSON.stringify({ x: 0, y: 0, els: [{ 0: "0/0", 1: "DIV", 2: 0, 3: 1 }] }),
        pathNotText: JSON.stringify({ x: 0, y: 0, els: [[5, "DIV", 0, 1]] }),
        tagNotText: JSON.stringify({ x: 0, y: 0, els: [["0/0", 5, 0, 1]] }),
      };
      for (const [name, text] of Object.entries(notViews)) check(`readViewRefuses:${name}`, readView(text) === null);

      // showView: scrolls the window and each element to its place, each once; says true when all are there.
      winScrollX = 0;
      winScrollY = 0;
      place("start");
      const targetSet = new Set<Element>();
      const ok1 = showView(fakeWin, v, targetSet);
      check(
        "showViewRestoresAll",
        ok1 === true &&
          same([winScrollX, winScrollY, winScrollCalls], [12, 350, 1]) &&
          same(
            places.map(([box]) => [box.scrollLeft, box.scrollTop]),
            places.map(([, left, top]) => [left, top])
          ) &&
          same(elScrollCalls(), [1, 1, 1, 1]) &&
          targetSet.size === 4 &&
          [...targetSet].every((el, i) => el === (places[i]![0] as unknown as Element))
      );
      // Within 1px of its place is there: nothing scrolls again.
      winScrollY = 349;
      const ok2 = showView(fakeWin, v, targetSet);
      check("showViewNearIsThere", ok2 === true && winScrollCalls === 1 && same(elScrollCalls(), [1, 1, 1, 1]));
      // 2px away is not, on either axis alone: the window scrolls.
      winScrollY = 348;
      const okDown = showView(fakeWin, v, targetSet);
      winScrollX = 10;
      const okAcross = showView(fakeWin, v, targetSet);
      check("showViewScrollsOneAxis", okDown === true && okAcross === true && same([winScrollX, winScrollY, winScrollCalls], [12, 350, 3]));
      // The page is still short: the window can't go down to its place yet, and showView says so until it can.
      winMaxY = 100;
      winScrollY = 0;
      const okShort = showView(fakeWin, v, targetSet);
      winMaxY = Number.POSITIVE_INFINITY;
      const okGrown = showView(fakeWin, v, targetSet);
      check("showViewWaitsForWindow", okShort === false && okGrown === true && winScrollY === 350);
      scrollerA.maxScroll = 50; // clamp below 240 -> returns false
      scrollerA.scrollTop = 0;
      const okClamped = showView(fakeWin, v, targetSet);
      // An element that is no longer where the view says (another tag there): not there, and it is not added.
      const wrongTagView: View = { x: 12, y: 350, els: [["0/0", "SPAN", 0, 50]] };
      const okWrongTag = showView(fakeWin, wrongTagView, targetSet);
      check("showViewExact", okClamped === false && okWrongTag === false && targetSet.size === 4 && [...targetSet].every(Boolean));

      // goToPartOnParse: a link to a part (#s%203) goes there once the page is parsed (the loader's reload doesn't), by
      // its id, else by its name; not when something moved the page first, and not for an empty hash.
      const into: string[] = [];
      const partWin = (hash: string, ready: string, y: number) => {
        let onParse: (() => void) | null = null;
        const el = (n: string) => ({ scrollIntoView: () => into.push(n) });
        const w = {
          scrollX: 0,
          scrollY: y,
          location: { hash },
          document: {
            readyState: ready,
            getElementById: (id: string) => (id == "s 3" ? el("id") : null),
            getElementsByName: (n: string) => (n == "old" ? [el("name")] : []),
            addEventListener: (_t: string, f: () => void) => (onParse = f),
          },
        } as unknown as Window;
        goToPartOnParse(w);
        return () => (onParse as (() => void) | null)?.();
      };
      const parse = partWin("#s%203", "loading", 0);
      const early = into.length;
      parse();
      partWin("#old", "interactive", 0);
      partWin("#s%203", "interactive", 40)();
      partWin("#", "loading", 0)();
      check("goToPart", early === 0 && into.join() === "id,name");

      // initView: every load sets scrollRestoration="manual"; keeping=true restores state; keeping=false removes storage key
      storage.set("k-view", JSON.stringify(v));
      const initRes = initView(fakeWin, "k-view", c.keeping);
      if (c.keeping) {
        check(
          "initViewKeep",
          same(initRes, v) &&
            fakeWin.history.scrollRestoration === "manual" &&
            (c.stateKind == "plain" ? same(replacedState, { page: 2, filter: "open" }) : typeof replacedState === "symbol")
        );
      } else {
        // (Not only erga-keep: the loader's location.reload() would put a place set before the load event back to 0.)
        check("initViewDrop", initRes === null && !storage.has("k-view") && fakeWin.history.scrollRestoration === "manual");
      }
      // The state goes back with the browser's own replaceState (same state, no title, the page's address), not with
      // one that a script has put on the page's history.
      const ownReplace: unknown[][] = [];
      let pageReplace = 0;
      const patchedHistory = {
        scrollRestoration: "auto",
        state: null,
        replaceState() {
          pageReplace++;
        },
      };
      const patchedWin = {
        History: {
          prototype: {
            replaceState(this: unknown, ...args: unknown[]) {
              ownReplace.push([this === patchedHistory, ...args]);
            },
          },
        },
        history: patchedHistory,
        location: { href },
        sessionStorage,
      } as unknown as Window;
      storage.set("k-patched", JSON.stringify({ x: 1, y: 2, els: [], state: { page: 3 } }));
      const patchedRes = initView(patchedWin, "k-patched", true);
      check(
        "initViewOwnReplaceState",
        same(patchedRes, { x: 1, y: 2, els: [], state: { page: 3 } }) &&
          same(ownReplace, [[true, { page: 3 }, "", href]]) &&
          pageReplace === 0
      );

      // ---- 3. page-files.ts ----
      const origin = "https://doc.pages.example.com";
      const prefix = "/alice/demo/";
      Object.defineProperty(globalThis, "location", {
        configurable: true,
        value: { origin, href: `${origin}${prefix}index.html`, pathname: `${prefix}index.html` },
      });

      const makeSheet = (rules: string[]) => ({
        rules,
        get cssRules() {
          return rules.map((cssText) => ({ cssText }));
        },
        deleteRule(i: number) {
          rules.splice(i, 1);
        },
        insertRule(r: string, i: number) {
          rules.splice(i, 0, r);
        },
      });
      // The page's elements that name a file: two linked stylesheets (one in a folder, a space in its name), one of
      // Erga's own scripts, a picture with a srcset, an <object>.
      const el = (tag: string, attrs: Record<string, string>, more: Record<string, unknown> = {}) => ({
        tag,
        hasAttribute: (a: string) => a in attrs,
        getAttribute: (a: string) => attrs[a] ?? null,
        ...more,
      });
      const styleSheet = makeSheet(["h1 { color: black; }"]);
      const mainSheet = makeSheet(["p { margin: 0; }"]);
      const pageEls = [
        el("link", { rel: "stylesheet", href: "style.css" }, { href: `${origin}${prefix}style.css`, sheet: styleSheet }),
        el(
          "link",
          { rel: "Stylesheet alternate", href: "css/main style.css" },
          { href: `${origin}${prefix}css/main%20style.css`, sheet: mainSheet }
        ),
        el("script", { "data-erga": "", src: "erga-ignored.js" }),
        el("img", { src: "hero.png", srcset: "pic-1x.png 1x, pic-2x.png 2x" }),
        el("object", { data: "chart.svg" }),
      ];
      // As much of a selector as a browser needs for page-files.ts: `tag[attr]`, `tag[attr~="word" i]`, lists of them.
      const matches = (e: (typeof pageEls)[number], sel: string) =>
        sel.split(",").some((part) => {
          const m = /^\s*(\w+)((?:\[[^\]]+\])+)\s*$/.exec(part);
          return (
            m?.[1] == e.tag &&
            [...m[2]!.matchAll(/\[([\w-]+)(?:~="([^"]*)"(?: i)?)?\]/g)].every(
              ([, name, word]) =>
                e.hasAttribute(name!) && (word == null || e.getAttribute(name!)!.toLowerCase().split(/\s+/).includes(word.toLowerCase()))
            )
          );
        });
      Object.defineProperty(globalThis, "document", {
        configurable: true,
        value: { querySelectorAll: (sel: string) => pageEls.filter((e) => matches(e, sel)) },
      });

      type Entry = { name: string; initiatorType: string };
      const entry = (path: string, initiatorType: string): Entry => ({ name: `${origin}${prefix}${path}`, initiatorType });
      // The browser's buffer of what the page loaded: a data file its script fetched, a script another script added,
      // and a stylesheet that style.css imports (no element names either of the last two).
      const buffer: Entry[] = [entry("data.json", "fetch"), entry("lazy.js", "script"), entry("theme.css", "css")];
      const clearThrows = c.fileScenario == "overflow" && c.observer == "works";
      const perfListeners = new Map<string, (() => void)[]>();
      let perfCleared = false;
      Object.defineProperty(globalThis, "performance", {
        configurable: true,
        value: {
          addEventListener(type: string, fn: () => void) {
            let arr = perfListeners.get(type);
            if (!arr) perfListeners.set(type, (arr = []));
            arr.push(fn);
          },
          getEntriesByType: (type: string) => (type == "resource" ? [...buffer] : []),
          clearResourceTimings() {
            if (clearThrows) throw new Error("clear failed");
            buffer.length = 0;
            perfCleared = true;
          },
        },
      });

      // An observer hears of the entries of the type it asked for, and of those from before it only if it asked for
      // the buffered ones.
      let poCallback: ((list: { getEntries: () => Entry[] }) => void) | null = null;
      let poAsked: { type?: string; buffered?: boolean } = {};
      if (c.observer == "none") delete g.PerformanceObserver;
      else
        g.PerformanceObserver = class FakePO {
          constructor(cb: typeof poCallback) {
            poCallback = cb;
          }
          observe(o: { type?: string; buffered?: boolean }) {
            if (c.observer == "throws") throw new Error("unsupported");
            poAsked = o;
          }
        };
      const observed = (entries: Entry[], early: boolean) => {
        if (poCallback && poAsked.type == "resource" && (!early || poAsked.buffered)) poCallback({ getEntries: () => entries });
      };
      g.CSSStyleSheet = class FakeCSSStyleSheet {
        cssRules: { cssText: string }[] = [];
        replaceSync(t: string) {
          const text = String(t).trim();
          this.cssRules = text ? [{ cssText: text }] : [];
        }
      };

      const dispatchedEvents: { type: string; detail: unknown }[] = [];
      g.dispatchEvent = (ev: CustomEvent) => {
        dispatchedEvents.push({ type: ev.type, detail: ev.detail });
        return true;
      };
      const fetched: [string, string | undefined][] = [];
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const u = String(input);
        fetched.push([u, init?.cache]);
        if (c.fileScenario == "restyle-offline") throw new TypeError("Failed to fetch");
        if (c.fileScenario == "restyle-404") return new Response("missing", { status: 404 });
        if (c.fileScenario == "restyle-import") return new Response('@import "other.css"; body { color: red; }', { status: 200 });
        if (u.endsWith("main%20style.css")) return new Response("p { margin: 1em; }", { status: 200 });
        if (u.endsWith("style.css")) return new Response("h1 { color: teal; }", { status: 200 });
        return new Response("ok", { status: 200 });
      }) as unknown as typeof fetch;

      let dirtyCalls = 0;
      const pf = mountPageFiles({ prefix: () => prefix, dirty: () => dirtyCalls++ });
      check("pfDocPath", pf.docPath(`${origin}${prefix}sub/a.css`) === "sub/a.css" && pf.docPath("https://other.example/a.css") === null);

      // What the observer hears: a picture that a stylesheet loaded before this script ran, then 502 data files and
      // data.json that the page's script fetched (more than the 500 that are remembered).
      observed([entry("bg.png", "css")], true);
      observed([...Array.from({ length: 502 }, (_, i) => entry(`d${i}.json`, "fetch")), entry("data.json", "fetch")], false);
      const changedEvents = () => dispatchedEvents.filter((e) => e.type == "erga-files-changed").map((e) => e.detail);
      const untouched = () => same([styleSheet.rules, mainSheet.rules, dirtyCalls], [["h1 { color: black; }"], ["p { margin: 0; }"], 0]);
      if (c.fileScenario == "overflow") {
        // The buffer is full and can't be read into an observer's record (none, or the clear fails): from then on
        // nothing is known to be unused.
        for (const fn of perfListeners.get("resourcetimingbufferfull") ?? []) fn();
        const r = await pf.applyFiles(["unused-during-overflow.js"]);
        check("pfOverflowReloads", r === "reload");
      } else {
        if (c.observer == "works") {
          for (const fn of perfListeners.get("resourcetimingbufferfull") ?? []) fn();
          check("pfBufferCleared", perfCleared && buffer.length === 0);
        }
        if (c.fileScenario == "skip-unused") {
          const r = await pf.applyFiles(["unrelated.js", "erga-ignored.js"]);
          check("pfSkipUnused", r === "skip" && dispatchedEvents.length === 0);
        } else if (c.fileScenario == "data-fetched") {
          const r = await pf.applyFiles(["data.json"]);
          check("pfDataEmits", r === "skip" && same(changedEvents(), [{ paths: ["data.json"] }]));
          if (c.observer == "works") {
            // Of the files fetched, the 500 newest are remembered: d0..d2 are forgotten (no event for them).
            const r2 = await pf.applyFiles(["d0.json", "d2.json", "d3.json", "d501.json"]);
            check("pfRemembers500Fetched", r2 === "skip" && same(changedEvents()[1], { paths: ["d3.json", "d501.json"] }));
          }
          // Files that were on their way and came (the editor's elements load them in place): the page never loads
          // again for one, and hears of the one that it fetched, or took itself (a drop: page-runtime/room/drop-files.ts).
          const before = changedEvents().length;
          pf.took("taken.png");
          const r3 = await pf.applyFiles([], undefined, ["data.json", "lazy.js", "taken.png", "unrelated.js"]);
          check("pfCameEmits", r3 === "skip" && same(changedEvents().slice(before), [{ paths: ["data.json", "taken.png"] }]));
        } else if (c.fileScenario == "restyle-ok") {
          const r = await pf.applyFiles(["style.css"]);
          check(
            "pfRestyled",
            r === "restyled" &&
              dirtyCalls === 1 &&
              same(styleSheet.rules, ["h1 { color: teal; }"]) &&
              same(fetched, [[`${origin}${prefix}style.css`, "no-store"]])
          );
          // A stylesheet in a folder, from the address the viewer gives for the files: each part of the path is encoded.
          const r2 = await pf.applyFiles(["css/main style.css"], "https://files.example.com/v2/");
          check(
            "pfRestyledFromGivenFiles",
            r2 === "restyled" &&
              dirtyCalls === 2 &&
              same(mainSheet.rules, ["p { margin: 1em; }"]) &&
              same(fetched[1], ["https://files.example.com/v2/css/main%20style.css", "no-store"])
          );
        } else if (c.fileScenario == "restyle-import") {
          const r = await pf.applyFiles(["style.css"]);
          check("pfImportReloads", r === "reload" && untouched());
        } else if (c.fileScenario == "restyle-404") {
          const r = await pf.applyFiles(["style.css"]);
          check("pf404Reloads", r === "reload" && untouched());
        } else if (c.fileScenario == "restyle-offline") {
          const r = await pf.applyFiles(["style.css"]);
          check("pfOfflineReloads", r === "reload" && fetched.length === 1 && untouched());
        } else if (c.fileScenario == "restyle-unlinked") {
          // A stylesheet the page uses through another one's @import has no <link> to restyle: the page loads again.
          const r = await pf.applyFiles(["theme.css"]);
          check("pfUnlinkedCssReloads", r === "reload" && fetched.length === 0 && untouched());
        } else {
          // A file the page uses that is no linked stylesheet: known from the browser's buffer (asked first: the
          // buffer is read at the ask), an element's src, srcset or data, or the observer alone.
          const fromBuffer = await pf.applyFiles(["lazy.js"]);
          const fromSrc = await pf.applyFiles(["hero.png"]);
          const fromSrcset = await pf.applyFiles(["pic-2x.png"]);
          const fromData = await pf.applyFiles(["chart.svg"]);
          const fromObserver = c.observer == "works" ? await pf.applyFiles(["bg.png"]) : "reload";
          check("pfStaticReloads", same([fromBuffer, fromSrc, fromSrcset, fromData, fromObserver], Array(5).fill("reload")));
          check("pfStaticNoEvent", dispatchedEvents.length === 0);
        }
      }
    } finally {
      Date.now = origNow;
      // A stub with nothing before it goes away: a `document` left behind mounts client/viewer/viewer.ts at its import
      // in the oracles after this one in the same process.
      for (const [key, was] of [
        ["navigator", origNav],
        ["location", origLoc],
        ["document", origDoc],
        ["performance", origPerf],
      ] as const) {
        if (was) Object.defineProperty(globalThis, key, was);
        else delete g[key];
      }
      if (origPO === undefined) delete g.PerformanceObserver;
      else g.PerformanceObserver = origPO;
      if (origCSS === undefined) delete g.CSSStyleSheet;
      else g.CSSStyleSheet = origCSS;
      globalThis.fetch = origFetch;
      if (origDispatch === undefined) delete g.dispatchEvent;
      else g.dispatchEvent = origDispatch;
    }
  });

  return { failed };
}

const pvfFixed: readonly { name: string; enters: string[]; history: PortViewFilesCase }[] = [
  {
    name: "pvf-sw-ctrl-keep-plain-restyle",
    enters: ["reader:port", "reader:view", "reader:files"],
    history: { hasSw: true, hasController: true, keeping: true, stateKind: "plain", fileScenario: "restyle-ok", observer: "works" },
  },
  {
    name: "pvf-sw-ready-drop-huge-data",
    enters: ["reader:port", "reader:view", "reader:files"],
    history: { hasSw: true, hasController: false, keeping: false, stateKind: "huge", fileScenario: "data-fetched", observer: "works" },
  },
  {
    name: "pvf-nosw-keep-circular-import",
    enters: ["reader:port", "reader:view", "reader:files"],
    history: {
      hasSw: false,
      hasController: false,
      keeping: true,
      stateKind: "circular",
      fileScenario: "restyle-import",
      observer: "throws",
    },
  },
  {
    name: "pvf-overflow-no-observer",
    enters: ["reader:port", "reader:view", "reader:files"],
    history: { hasSw: true, hasController: true, keeping: true, stateKind: "null", fileScenario: "overflow", observer: "throws" },
  },
  {
    name: "pvf-overflow-clear-throws",
    enters: ["reader:port", "reader:view", "reader:files"],
    history: { hasSw: true, hasController: false, keeping: false, stateKind: "plain", fileScenario: "overflow", observer: "works" },
  },
  {
    name: "pvf-skip-unused-and-404-and-static",
    enters: ["reader:port", "reader:view", "reader:files"],
    history: { hasSw: true, hasController: true, keeping: true, stateKind: "plain", fileScenario: "skip-unused", observer: "works" },
  },
  {
    name: "pvf-restyle-404",
    enters: ["reader:port", "reader:view", "reader:files"],
    history: { hasSw: true, hasController: true, keeping: true, stateKind: "plain", fileScenario: "restyle-404", observer: "works" },
  },
  {
    name: "pvf-reload-static",
    enters: ["reader:port", "reader:view", "reader:files"],
    history: { hasSw: true, hasController: true, keeping: true, stateKind: "plain", fileScenario: "reload-static", observer: "works" },
  },
  {
    name: "pvf-reload-static-from-buffer",
    enters: ["reader:port", "reader:view", "reader:files"],
    history: { hasSw: false, hasController: false, keeping: false, stateKind: "null", fileScenario: "reload-static", observer: "throws" },
  },
  {
    name: "pvf-data-fetched-from-buffer",
    enters: ["reader:port", "reader:view", "reader:files"],
    history: { hasSw: true, hasController: false, keeping: true, stateKind: "huge", fileScenario: "data-fetched", observer: "throws" },
  },
  {
    name: "pvf-overflow-no-observer-class",
    enters: ["reader:port", "reader:view", "reader:files"],
    history: { hasSw: true, hasController: true, keeping: false, stateKind: "circular", fileScenario: "overflow", observer: "none" },
  },
  {
    name: "pvf-restyle-unlinked",
    enters: ["reader:port", "reader:view", "reader:files"],
    history: { hasSw: true, hasController: true, keeping: true, stateKind: "plain", fileScenario: "restyle-unlinked", observer: "works" },
  },
  {
    name: "pvf-restyle-unlinked-from-buffer",
    enters: ["reader:port", "reader:view", "reader:files"],
    history: { hasSw: false, hasController: false, keeping: true, stateKind: "null", fileScenario: "restyle-unlinked", observer: "none" },
  },
  {
    name: "pvf-restyle-offline",
    enters: ["reader:port", "reader:view", "reader:files"],
    history: { hasSw: true, hasController: false, keeping: false, stateKind: "plain", fileScenario: "restyle-offline", observer: "works" },
  },
];

defineOracle({
  id: "page-runtime.reader.port-view-and-files",
  owns: ["page-runtime/reader/parent-fetch.ts", "page-runtime/reader/page-view.ts", "page-runtime/reader/page-files.ts"],
  law: {
    id: "page-runtime-reader-port-view-and-files-invariants",
    statement:
      "watchParentFetchPort throttles erga-pf-need-port at 150 ms while resetting on controllerchange, numbers each ask (the same number until a port came or a new worker took over), and handPortToWorker transfers port to controller or ready.active; viewOf/showView/readView/initView serialize scroll & plain JSON state (<100 KB, <=40 elements), refuse a kept view of any other shape, scroll the window and each element (also <html>) back until all are within 2px, set scrollRestoration=manual on every load, go to a link's part (#id, else name) once parsed unless the page moved, restore state with the browser's own replaceState when keeping, and drop storage when not keeping; mountPageFiles skips unused files, emits erga-files-changed for runtime-fetched files (the 500 newest) and for those it took itself, says the same of a file that was on its way and came without a reload for it, hot-swaps linked CSS without @import from the files address it is given, and reloads on overflow, @import, HTTP or network failure, CSS that no <link> names, or static media (known from an element, the resource buffer or the observer).",
    authority: "page-runtime/reader/parent-fetch.ts, page-runtime/reader/page-view.ts, page-runtime/reader/page-files.ts",
  },
  arbitrary: Arbitrary.schema(PortViewFilesSchema),
  histories: { fixedSeeds: [6001], runs: 20, fixed: pvfFixed },
  states: ["reader:port", "reader:view", "reader:files"],
  model: () => ({ failed: [] as string[] }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        const obs = await runPortViewFiles(h);
        if (obs.failed.length === 0) {
          observe("reach", "reader:port");
          observe("reach", "reader:view");
          observe("reach", "reader:files");
        }
        observe("pvf", obs);
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "pvf")?.value;
    return differs("page-runtime-reader-port-view-and-files-invariants", "pvf", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "css-import-silently-restyled-caught",
      law: "page-runtime-reader-port-view-and-files-invariants",
      history: "pvf-nosw-keep-circular-import",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "pvf" ? { ...o, value: { failed: ["pfImportReloads"] } } : o)),
    },
  ],
});
