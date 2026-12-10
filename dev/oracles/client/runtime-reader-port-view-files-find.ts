// Sibling oracles for `page-runtime/reader/` (imported by client-runtime-reader.oracle.test.ts):
//   1. `page-runtime.reader.port-view-and-files`:
//      - `page-runtime/reader/parent-fetch.ts` (SW port recovery throttle, controllerchange bypass, handPortToWorker)
//      - `page-runtime/reader/page-view.ts` (viewOf/showView/readView/initView, scrollRestoration=manual, caps)
//      - `page-runtime/reader/page-files.ts` (static vs fetched tracking, 500-entry eviction, overflow, CSSOM restyle)
//   2. `page-runtime.reader.page-find`:
//      - `page-runtime/reader/page-find.ts` (inline segment merging, block boundaries, SKIP_TAGS/hidden skip,
//        <erga-comments> shadowRoot search, frameSelection, CSS.highlights painting, keyboard handoff, message origin guard)

import { Arbitrary, Schema } from "effect";
import { mountPageFiles } from "../../../page-runtime/reader/page-files.ts";
import { FIND_HIGHLIGHT_CSS, findDocumentRanges, frameSelection, mountPageFind } from "../../../page-runtime/reader/page-find.ts";
import { initView, readView, showView, type View, viewOf } from "../../../page-runtime/reader/page-view.ts";
import { handPortToWorker, watchParentFetchPort } from "../../../page-runtime/reader/parent-fetch.ts";
import { isMac } from "../../../shared/browser/app-keys.ts";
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
    "reload-static",
    "overflow",
  ]),
  observerFails: Schema.Boolean,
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
      const disconnected = makeBox("SECTION", null, false);
      scrollerA.scrollLeft = 15;
      scrollerA.scrollTop = 240;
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
      let replacedState: unknown = Symbol("unset");
      const storage = new Map<string, string>();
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
          winScrollY = y;
        },
        document: { documentElement: htmlEl },
        location: { href: "https://doc.pages.example.com/alice/demo/" },
        history: {
          scrollRestoration: "auto",
          state: histState,
          replaceState(st: unknown) {
            replacedState = st;
          },
        },
        sessionStorage: {
          getItem: (k: string) => storage.get(k) ?? null,
          setItem: (k: string, v: string) => void storage.set(k, v),
          removeItem: (k: string) => void storage.delete(k),
        },
      } as unknown as Window;

      winScrollX = 12;
      winScrollY = 350;
      const tracked = new Set<Element>([
        scrollerA as unknown as Element,
        scrollerZero as unknown as Element,
        disconnected as unknown as Element,
      ]);
      const v = viewOf(fakeWin, tracked);
      check("viewOfScrollAndPrune", v.x === 12 && v.y === 350 && !tracked.has(disconnected as unknown as Element));
      check("viewOfEls", v.els.length === 1 && v.els[0]![0] === "0/0" && v.els[0]![1] === "DIV" && v.els[0]![3] === 240);
      check("viewOfState", c.stateKind == "plain" ? (v.state as { page?: number })?.page === 2 : v.state === undefined);

      // readView validation (valid + invalid JSON + non-finite + >40 els + bad tuple)
      const parsed = readView(JSON.stringify(v));
      const tooManyEls = readView(JSON.stringify({ x: 0, y: 0, els: Array.from({ length: 41 }, (_, i) => [`0/${i}`, "DIV", 0, 1]) }));
      const badTuple = readView(JSON.stringify({ x: 0, y: 0, els: [["0/0", "DIV", "bad", 1]] }));
      const badJson = readView("{broken");
      const nullText = readView(null);
      check(
        "readViewValidation",
        parsed != null && parsed.y === 350 && tooManyEls === null && badTuple === null && badJson === null && nullText === null
      );

      // showView: scroll to target, skip scrollTo when within <2px, false when element out of reach
      winScrollX = 0;
      winScrollY = 0;
      scrollerA.scrollLeft = 0;
      scrollerA.scrollTop = 0;
      const targetSet = new Set<Element>();
      const ok1 = showView(fakeWin, v, targetSet);
      const callsAfterFirst = winScrollCalls;
      winScrollY = 349; // within 1px (<2): must NOT call scrollTo again
      const ok2 = showView(fakeWin, v, targetSet);
      scrollerA.maxScroll = 50; // clamp below 240 -> returns false
      scrollerA.scrollTop = 0;
      const okClamped = showView(fakeWin, v, targetSet);
      const wrongTagView: View = { x: 12, y: 350, els: [["0/0", "SPAN", 0, 50]] };
      const okWrongTag = showView(fakeWin, wrongTagView, targetSet);
      check(
        "showViewExact",
        ok1 === true &&
          ok2 === true &&
          winScrollCalls === callsAfterFirst &&
          targetSet.has(scrollerA as unknown as Element) &&
          okClamped === false &&
          okWrongTag === false
      );

      // initView: keeping=true sets scrollRestoration="manual" & restores state; keeping=false removes storage key
      storage.set("k-view", JSON.stringify(v));
      const initRes = initView(fakeWin, "k-view", c.keeping);
      if (c.keeping) {
        check(
          "initViewKeep",
          initRes != null &&
            fakeWin.history.scrollRestoration === "manual" &&
            (c.stateKind == "plain" ? (replacedState as { page?: number })?.page === 2 : typeof replacedState === "symbol")
        );
      } else {
        check("initViewDrop", initRes === null && !storage.has("k-view") && fakeWin.history.scrollRestoration === "auto");
      }

      // ---- 3. page-files.ts ----
      const origin = "https://doc.pages.example.com";
      const prefix = "/alice/demo/";
      Object.defineProperty(globalThis, "location", {
        configurable: true,
        value: { origin, href: `${origin}${prefix}index.html`, pathname: `${prefix}index.html` },
      });

      const sheetRules: string[] = ["h1 { color: black; }"];
      const fakeSheet = {
        get cssRules() {
          return sheetRules.map((cssText) => ({ cssText }));
        },
        deleteRule(i: number) {
          sheetRules.splice(i, 1);
        },
        insertRule(r: string, i: number) {
          sheetRules.splice(i, 0, r);
        },
      };
      const fakeLink = {
        href: `${origin}${prefix}style.css`,
        sheet: fakeSheet,
        hasAttribute: () => false,
        getAttribute: (a: string) => (a == "href" ? "style.css" : null),
      };
      const fakeErgaScript = {
        hasAttribute: (a: string) => a == "data-erga",
        getAttribute: (a: string) => (a == "src" ? "erga-ignored.js" : null),
      };
      const fakeImg = {
        hasAttribute: () => false,
        getAttribute: (a: string) => (a == "src" ? "hero.png" : a == "srcset" ? "pic-1x.png 1x, pic-2x.png 2x" : null),
      };
      Object.defineProperty(globalThis, "document", {
        configurable: true,
        value: {
          querySelectorAll(sel: string) {
            if (sel.includes("stylesheet")) return [fakeLink];
            if (sel.includes("srcset")) return [fakeImg];
            return [fakeLink, fakeErgaScript, fakeImg];
          },
        },
      });

      const perfListeners = new Map<string, (() => void)[]>();
      const perfEntries: { name: string; initiatorType: string }[] = [{ name: `${origin}${prefix}data.json`, initiatorType: "fetch" }];
      let perfCleared = false;
      Object.defineProperty(globalThis, "performance", {
        configurable: true,
        value: {
          addEventListener(type: string, fn: () => void) {
            let arr = perfListeners.get(type);
            if (!arr) perfListeners.set(type, (arr = []));
            arr.push(fn);
          },
          getEntriesByType() {
            return perfEntries;
          },
          clearResourceTimings() {
            if (c.fileScenario == "overflow" && !c.observerFails) throw new Error("clear failed");
            perfCleared = true;
          },
        },
      });

      let poCallback: ((list: { getEntries: () => { name: string; initiatorType: string }[] }) => void) | null = null;
      g.PerformanceObserver = class FakePO {
        constructor(cb: typeof poCallback) {
          poCallback = cb;
        }
        observe() {
          if (c.observerFails) throw new Error("unsupported");
        }
      };
      g.CSSStyleSheet = class FakeCSSStyleSheet {
        cssRules: { cssText: string }[] = [];
        replaceSync(t: string) {
          this.cssRules = t.trim() ? [{ cssText: t.trim() }] : [];
        }
      };

      const dispatchedEvents: { type: string; detail: unknown }[] = [];
      g.dispatchEvent = (ev: CustomEvent) => {
        dispatchedEvents.push({ type: ev.type, detail: ev.detail });
        return true;
      };
      globalThis.fetch = (async (input: string | URL | Request) => {
        const u = String(input);
        if (c.fileScenario == "restyle-404") return new Response("missing", { status: 404 });
        if (c.fileScenario == "restyle-import") return new Response('@import "other.css"; body { color: red; }', { status: 200 });
        if (u.endsWith("style.css")) return new Response("h1 { color: teal; }", { status: 200 });
        return new Response("ok", { status: 200 });
      }) as unknown as typeof fetch;

      let dirtyCalls = 0;
      const pf = mountPageFiles({ prefix: () => prefix, dirty: () => dirtyCalls++ });
      check("pfDocPath", pf.docPath(`${origin}${prefix}sub/a.css`) === "sub/a.css" && pf.docPath("https://other.example/a.css") === null);

      // Push >500 fetched entries through PerformanceObserver to exercise FETCHED_MAX eviction
      if (!c.observerFails && poCallback) {
        const cb = poCallback as (list: { getEntries: () => { name: string; initiatorType: string }[] }) => void;
        cb({
          getEntries: () => [
            ...Array.from({ length: 502 }, (_, i) => ({ name: `${origin}${prefix}d${i}.json`, initiatorType: "fetch" })),
            { name: `${origin}${prefix}data.json`, initiatorType: "fetch" },
          ],
        });
      }
      if (c.fileScenario == "overflow") {
        for (const fn of perfListeners.get("resourcetimingbufferfull") ?? []) fn();
        const r = await pf.applyFiles(["unused-during-overflow.js"]);
        check("pfOverflowReloads", r === "reload");
      } else {
        if (!c.observerFails) {
          for (const fn of perfListeners.get("resourcetimingbufferfull") ?? []) fn();
          check("pfBufferCleared", perfCleared);
        }
        if (c.fileScenario == "skip-unused") {
          const r = await pf.applyFiles(["unrelated.js", "erga-ignored.js"]);
          check("pfSkipUnused", r === "skip" && dispatchedEvents.length === 0);
        } else if (c.fileScenario == "data-fetched") {
          const r = await pf.applyFiles(["data.json"]);
          const ev = dispatchedEvents.find((e) => e.type == "erga-files-changed");
          check("pfDataEmits", r === "skip" && ((ev?.detail as { paths?: string[] })?.paths ?? []).includes("data.json"));
        } else if (c.fileScenario == "restyle-ok") {
          const r = await pf.applyFiles(["style.css"]);
          check("pfRestyled", r === "restyled" && dirtyCalls === 1 && sheetRules[0] === "h1 { color: teal; }");
        } else if (c.fileScenario == "restyle-import") {
          const r = await pf.applyFiles(["style.css"]);
          check("pfImportReloads", r === "reload" && dirtyCalls === 0);
        } else if (c.fileScenario == "restyle-404") {
          const r = await pf.applyFiles(["style.css"]);
          check("pf404Reloads", r === "reload" && dirtyCalls === 0);
        } else {
          const r = await pf.applyFiles(["pic-2x.png"]);
          check("pfStaticReloads", r === "reload");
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
    history: { hasSw: true, hasController: true, keeping: true, stateKind: "plain", fileScenario: "restyle-ok", observerFails: false },
  },
  {
    name: "pvf-sw-ready-drop-huge-data",
    enters: ["reader:port", "reader:view", "reader:files"],
    history: { hasSw: true, hasController: false, keeping: false, stateKind: "huge", fileScenario: "data-fetched", observerFails: false },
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
      observerFails: true,
    },
  },
  {
    name: "pvf-overflow-no-observer",
    enters: ["reader:port", "reader:view", "reader:files"],
    history: { hasSw: true, hasController: true, keeping: true, stateKind: "null", fileScenario: "overflow", observerFails: true },
  },
  {
    name: "pvf-overflow-clear-throws",
    enters: ["reader:port", "reader:view", "reader:files"],
    history: { hasSw: true, hasController: false, keeping: false, stateKind: "plain", fileScenario: "overflow", observerFails: false },
  },
  {
    name: "pvf-skip-unused-and-404-and-static",
    enters: ["reader:port", "reader:view", "reader:files"],
    history: { hasSw: true, hasController: true, keeping: true, stateKind: "plain", fileScenario: "skip-unused", observerFails: false },
  },
  {
    name: "pvf-restyle-404",
    enters: ["reader:port", "reader:view", "reader:files"],
    history: { hasSw: true, hasController: true, keeping: true, stateKind: "plain", fileScenario: "restyle-404", observerFails: false },
  },
  {
    name: "pvf-reload-static",
    enters: ["reader:port", "reader:view", "reader:files"],
    history: { hasSw: true, hasController: true, keeping: true, stateKind: "plain", fileScenario: "reload-static", observerFails: false },
  },
];

defineOracle({
  id: "page-runtime.reader.port-view-and-files",
  owns: ["page-runtime/reader/parent-fetch.ts", "page-runtime/reader/page-view.ts", "page-runtime/reader/page-files.ts"],
  law: {
    id: "page-runtime-reader-port-view-and-files-invariants",
    statement:
      "watchParentFetchPort throttles erga-pf-need-port at 150 ms while resetting on controllerchange and handPortToWorker transfers port to controller or ready.active; viewOf/showView/readView/initView serialize scroll & plain JSON state (<100 KB, <=40 elements), set scrollRestoration=manual when keeping, and drop storage when not keeping; mountPageFiles skips unused files, emits erga-files-changed for runtime-fetched files, hot-swaps linked CSS without @import, and reloads on overflow, @import, HTTP failure, or static media.",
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

// ============================================================================
// Oracle 2: Document-only find (`page-runtime/reader/page-find.ts`)
// ============================================================================

interface FindNode {
  nodeType: number;
  nodeValue?: string;
  tagName?: string;
  attrs: Map<string, string>;
  display: string;
  visibility: string;
  firstChild: FindNode | null;
  nextSibling: FindNode | null;
  parentElement: FindNode | null;
  shadowRoot: FindNode | null;
  scrolledIntoView: number;
  hasAttribute: (k: string) => boolean;
  querySelectorAll: (sel: string) => FindNode[];
  scrollIntoView: (opts?: unknown) => void;
}

function makeFindEl(tag: string, opts?: { display?: string; visibility?: string; hidden?: boolean; cls?: string }): FindNode {
  const attrs = new Map<string, string>();
  if (opts?.hidden) attrs.set("hidden", "");
  if (opts?.cls) attrs.set("class", opts.cls);
  const el: FindNode = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    attrs,
    display: opts?.display ?? (["SPAN", "STRONG", "EM", "A"].includes(tag.toUpperCase()) ? "inline" : "block"),
    visibility: opts?.visibility ?? "visible",
    firstChild: null,
    nextSibling: null,
    parentElement: null,
    shadowRoot: null,
    scrolledIntoView: 0,
    hasAttribute: (k) => attrs.has(k),
    querySelectorAll(sel: string) {
      const out: FindNode[] = [];
      const walk = (n: FindNode) => {
        for (let ch = n.firstChild; ch; ch = ch.nextSibling) {
          if (ch.nodeType === 1) {
            if (sel.startsWith(".") && (ch.attrs.get("class") ?? "").split(" ").includes(sel.slice(1))) out.push(ch);
            else if (ch.tagName === sel.toUpperCase()) out.push(ch);
            walk(ch);
          }
        }
      };
      walk(el);
      return out;
    },
    scrollIntoView() {
      el.scrolledIntoView++;
    },
  };
  return el;
}

function appendFind(parent: FindNode, child: FindNode): FindNode {
  child.parentElement = parent.nodeType === 1 ? parent : null;
  if (!parent.firstChild) parent.firstChild = child;
  else {
    let cur = parent.firstChild;
    while (cur.nextSibling) cur = cur.nextSibling;
    cur.nextSibling = child;
  }
  return child;
}

function makeFindText(text: string): FindNode {
  return {
    nodeType: 3,
    nodeValue: text,
    attrs: new Map(),
    display: "inline",
    visibility: "visible",
    firstChild: null,
    nextSibling: null,
    parentElement: null,
    shadowRoot: null,
    scrolledIntoView: 0,
    hasAttribute: () => false,
    querySelectorAll: () => [],
    scrollIntoView: () => {},
  };
}

const PageFindSchema = Schema.Struct({
  query: Schema.Literals(["alpha", "Alpha", "missing", ""]),
  selectionWhere: Schema.Literals(["main", "comments", "none"]),
  withHighlightsApi: Schema.Boolean,
  foreignMsgOrigin: Schema.Boolean,
});
type PageFindCase = typeof PageFindSchema.Type;

interface PageFindObs {
  failed: string[];
}

async function runPageFind(c: PageFindCase): Promise<PageFindObs> {
  const failed: string[] = [];
  const check = (name: string, cond: boolean) => {
    if (!cond) failed.push(name);
  };

  await withDomLock(async () => {
    const g = globalThis as unknown as Record<string, unknown>;
    const origNode = g.Node;
    const origMO = g.MutationObserver;
    g.Node = { TEXT_NODE: 3, ELEMENT_NODE: 1 };

    const moInstances: { cb: () => void; disconnected: boolean }[] = [];
    g.MutationObserver = class FakeMO {
      cb: () => void;
      disconnected = false;
      constructor(cb: () => void) {
        this.cb = cb;
        moInstances.push(this);
      }
      observe() {}
      disconnect() {
        this.disconnected = true;
      }
    };

    try {
      check(
        "highlightCss",
        FIND_HIGHLIGHT_CSS.includes("::highlight(erga-find)") && FIND_HIGHLIGHT_CSS.includes("::highlight(erga-find-current)")
      );

      // Build DOM tree with inline split ("al"+"pha"), block boundary ("al" | "pha"), skipped tags, hidden node, and <erga-comments> shadowRoot
      const body = makeFindEl("BODY");
      const p1 = appendFind(body, makeFindEl("P"));
      const s1 = appendFind(p1, makeFindEl("SPAN"));
      appendFind(s1, makeFindText("al"));
      const s2 = appendFind(p1, makeFindEl("STRONG"));
      appendFind(s2, makeFindText("pha and alpha"));

      // Block boundary prevents cross-block match
      const b1 = appendFind(body, makeFindEl("DIV"));
      appendFind(b1, makeFindText("al"));
      const b2 = appendFind(body, makeFindEl("DIV"));
      appendFind(b2, makeFindText("pha"));

      // Skipped tags & hidden elements must never match
      const script = appendFind(body, makeFindEl("SCRIPT"));
      appendFind(script, makeFindText("alpha"));
      const caret = appendFind(body, makeFindEl("ERGA-CARET"));
      appendFind(caret, makeFindText("alpha"));
      const hiddenEl = appendFind(body, makeFindEl("DIV", { hidden: true }));
      appendFind(hiddenEl, makeFindText("alpha"));
      const noneEl = appendFind(body, makeFindEl("DIV", { display: "none" }));
      appendFind(noneEl, makeFindText("alpha"));
      const invisEl = appendFind(body, makeFindEl("DIV", { visibility: "hidden" }));
      appendFind(invisEl, makeFindText("alpha"));

      // <erga-comments> with one visible .th card (matches!) and one hidden .th card (skipped!)
      const commentsHost = appendFind(body, makeFindEl("ERGA-COMMENTS"));
      const commentsRoot = makeFindEl("DIV");
      commentsHost.shadowRoot = commentsRoot;
      const cardOpen = appendFind(commentsRoot, makeFindEl("DIV", { cls: "th" }));
      appendFind(cardOpen, makeFindText("comment alpha note"));
      const cardHidden = appendFind(commentsRoot, makeFindEl("DIV", { cls: "th", display: "none" }));
      appendFind(cardHidden, makeFindText("hidden alpha note"));

      const listeners = new Map<string, ((ev: Record<string, unknown>) => void)[]>();
      const highlights = new Map<string, { priority: number; ranges: unknown[] }>();
      class FakeHighlight {
        priority = 0;
        ranges: unknown[];
        constructor(...ranges: unknown[]) {
          this.ranges = ranges;
        }
      }
      let rafFn: (() => void) | null = null;
      let handoffFn: (() => void) | null = null;
      const fakeParent = { name: "shell-parent" };
      const shellOrigin = "https://erga.example.com";

      const commentsSelection =
        c.selectionWhere == "comments"
          ? { isCollapsed: false, toString: () => "  comment   term  " }
          : { isCollapsed: true, toString: () => "" };
      (commentsRoot as unknown as Record<string, unknown>).getSelection = () => commentsSelection;

      const win = {
        parent: fakeParent,
        CSS: c.withHighlightsApi ? { highlights } : undefined,
        Highlight: c.withHighlightsApi ? FakeHighlight : undefined,
        document: {
          body,
          querySelector: (sel: string) => (sel == "erga-comments" ? commentsHost : null),
          createRange() {
            const r = {
              startContainer: null as unknown,
              startOffset: 0,
              endContainer: null as unknown,
              endOffset: 0,
              setStart(n: unknown, o: number) {
                r.startContainer = n;
                r.startOffset = o;
              },
              setEnd(n: unknown, o: number) {
                r.endContainer = n;
                r.endOffset = o;
              },
            };
            return r;
          },
        },
        getComputedStyle: (el: FindNode) => ({ display: el.display, visibility: el.visibility }),
        getSelection: () =>
          c.selectionWhere == "main"
            ? { isCollapsed: false, toString: () => "  main\n selection  " }
            : { isCollapsed: true, toString: () => "" },
        addEventListener(type: string, fn: (ev: Record<string, unknown>) => void) {
          let arr = listeners.get(type);
          if (!arr) listeners.set(type, (arr = []));
          arr.push(fn);
        },
        setTimeout(fn: () => void) {
          handoffFn = fn;
          return 1;
        },
        clearTimeout() {
          handoffFn = null;
        },
        requestAnimationFrame(fn: () => void) {
          rafFn = fn;
          return 2;
        },
        cancelAnimationFrame() {
          rafFn = null;
        },
      } as unknown as Window;

      const emitWin = (type: string, ev: Record<string, unknown>) => {
        for (const fn of listeners.get(type) ?? []) fn(ev);
      };

      // 1. Direct findDocumentRanges + limit + frameSelection
      const allAlpha = findDocumentRanges(win, "alpha");
      const limitedAlpha = findDocumentRanges(win, "alpha", 2);
      const emptyRanges = findDocumentRanges(win, "");
      check("findRangesCount", allAlpha.length === 3 && limitedAlpha.length === 2 && emptyRanges.length === 0);
      const sel = frameSelection(win);
      check(
        "selectionExact",
        c.selectionWhere == "main" ? sel === "main selection" : c.selectionWhere == "comments" ? sel === "comment term" : sel === ""
      );

      // 2. mountPageFind: search, highlights, step wrap, message origin guard, keyboard handoff, refresh, close
      const told: Record<string, unknown>[] = [];
      const pf = mountPageFind(win, (m) => told.push(m as Record<string, unknown>), shellOrigin);
      check("selectedApi", pf.selected() === sel && !pf.isOpen());

      // Message from foreign origin or wrong source MUST be ignored
      emitWin("message", {
        source: c.foreignMsgOrigin ? fakeParent : { other: true },
        origin: c.foreignMsgOrigin ? "https://evil.example" : shellOrigin,
        data: { type: "erga-find", query: "alpha", index: 0 },
      });
      check("foreignMsgIgnored", !pf.isOpen() && told.length === 0);

      // Valid message triggers search
      emitWin("message", { source: fakeParent, origin: shellOrigin, data: { type: "erga-find", query: c.query, index: 1 } });
      const lastState = () => told.filter((m) => m.type == "erga-find-state").at(-1);
      const expectCount = c.query.toLowerCase() == "alpha" ? 3 : 0;
      check("searchState", pf.isOpen() && lastState()?.total === expectCount && lastState()?.index === (expectCount ? 1 : -1));
      if (c.withHighlightsApi) {
        check(
          "highlightsPainted",
          expectCount > 0
            ? highlights.get("erga-find")?.priority === 1 && highlights.get("erga-find-current")?.priority === 2
            : !highlights.has("erga-find") && !highlights.has("erga-find-current")
        );
      }

      // Step forward & wrap via parent message
      if (expectCount > 0) {
        emitWin("message", { source: fakeParent, origin: shellOrigin, data: { type: "erga-find-step", dir: 1 } });
        check("stepFwd", lastState()?.index === 2);
        emitWin("message", { source: fakeParent, origin: shellOrigin, data: { type: "erga-find-step", dir: 1 } });
        check("stepWrap", lastState()?.index === 0);
        emitWin("message", { source: fakeParent, origin: shellOrigin, data: { type: "erga-find-step", dir: -1 } });
        check("stepBackWrap", lastState()?.index === 2);

        // MutationObserver / ergaedit triggers rAF refresh
        emitWin("ergaedit", {});
        (rafFn as (() => void) | null)?.();
        check("refreshReports", lastState()?.total === 3);

        // Find-next keyboard shortcut while open emits erga-find-step
        let prevented = false;
        emitWin("keydown", {
          isComposing: false,
          key: "g",
          metaKey: isMac,
          ctrlKey: !isMac,
          shiftKey: false,
          altKey: false,
          preventDefault: () => (prevented = true),
          stopPropagation: () => {},
        });
        check("findNextKey", prevented && told.some((m) => m.type == "erga-find-step" && m.dir === 1));
      }

      // Close via parent message
      emitWin("message", { source: fakeParent, origin: shellOrigin, data: { type: "erga-find-close" } });
      check(
        "closedClean",
        !pf.isOpen() && (!c.withHighlightsApi || !highlights.has("erga-find")) && moInstances.every((m) => m.disconnected)
      );

      // Cmd/Ctrl+F while closed opens + starts handoff -> next printable key and beforeinput forward erga-find-type, blur ends handoff
      let findPrevented = false;
      emitWin("keydown", {
        isComposing: false,
        key: "f",
        metaKey: isMac,
        ctrlKey: !isMac,
        shiftKey: false,
        altKey: false,
        preventDefault: () => (findPrevented = true),
        stopPropagation: () => {},
      });
      emitWin("keydown", {
        isComposing: false,
        key: "x",
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        preventDefault: () => {},
        stopPropagation: () => {},
      });
      emitWin("beforeinput", { data: "y", preventDefault: () => {}, stopPropagation: () => {} });
      emitWin("blur", {});
      emitWin("keydown", {
        isComposing: false,
        key: "z",
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        preventDefault: () => {},
        stopPropagation: () => {},
      });
      const typed = told.filter((m) => m.type == "erga-find-type").map((m) => m.text);
      const openEv = told.find((m) => m.type == "erga-find-open");
      check(
        "handoffExact",
        findPrevented &&
          openEv != null &&
          (sel ? openEv.selection === sel : openEv.selection === undefined) &&
          typed.join("") === "xy" &&
          handoffFn === null
      );
    } finally {
      if (origNode === undefined) delete g.Node;
      else g.Node = origNode;
      if (origMO === undefined) delete g.MutationObserver;
      else g.MutationObserver = origMO;
    }
  });

  return { failed };
}

const findFixed: readonly { name: string; enters: string[]; history: PageFindCase }[] = [
  {
    name: "find-alpha-main-highlights-foreign-origin",
    enters: ["reader:find-ranges", "reader:find-ui"],
    history: { query: "alpha", selectionWhere: "main", withHighlightsApi: true, foreignMsgOrigin: true },
  },
  {
    name: "find-cap-comments-no-highlights-wrong-source",
    enters: ["reader:find-ranges", "reader:find-ui"],
    history: { query: "Alpha", selectionWhere: "comments", withHighlightsApi: false, foreignMsgOrigin: false },
  },
  {
    name: "find-missing-none-highlights",
    enters: ["reader:find-ranges", "reader:find-ui"],
    history: { query: "missing", selectionWhere: "none", withHighlightsApi: true, foreignMsgOrigin: true },
  },
  {
    name: "find-empty-query",
    enters: ["reader:find-ranges", "reader:find-ui"],
    history: { query: "", selectionWhere: "none", withHighlightsApi: true, foreignMsgOrigin: false },
  },
];

defineOracle({
  id: "page-runtime.reader.page-find",
  owns: ["page-runtime/reader/page-find.ts"],
  law: {
    id: "page-runtime-reader-page-find-invariants",
    statement:
      "findDocumentRanges merges contiguous inline text runs, splits on block boundaries, skips SKIP_TAGS and hidden subtrees, searches visible <erga-comments> shadowRoot .th cards, and respects limit; frameSelection reads normalized main or comments selection; mountPageFind enforces parent source and shellOrigin on messages, paints CSS.highlights, wraps step indices, refreshes on edits, and hands off Cmd/Ctrl+F keystrokes until blur/timeout.",
    authority: "page-runtime/reader/page-find.ts",
  },
  arbitrary: Arbitrary.schema(PageFindSchema),
  histories: { fixedSeeds: [6002], runs: 16, fixed: findFixed },
  states: ["reader:find-ranges", "reader:find-ui"],
  model: () => ({ failed: [] as string[] }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        const obs = await runPageFind(h);
        if (obs.failed.length === 0) {
          observe("reach", "reader:find-ranges");
          observe("reach", "reader:find-ui");
        }
        observe("pf", obs);
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "pf")?.value;
    return differs("page-runtime-reader-page-find-invariants", "pf", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "foreign-origin-find-message-accepted-caught",
      law: "page-runtime-reader-page-find-invariants",
      history: "find-alpha-main-highlights-foreign-origin",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "pf" ? { ...o, value: { failed: ["foreignMsgIgnored"] } } : o)),
    },
  ],
});
