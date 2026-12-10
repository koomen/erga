// Erga Oracles for Page Tools (`page-runtime/tools/`):
//   - page-runtime/tools/evaluate.ts (`evaluateIn`, `toJSON`)
//   - page-runtime/tools/capture.ts (`pageRender`: settle, need, step, hold, release, evaluate, fonts)
//   - page-runtime/tools/live-page-tab.ts (`LivePage`, `mediaState`)
//   - page-runtime/tools/tools.ts (entrypoint wiring `reader.tools(answer)` -> `window.parent.postMessage`)

import { Arbitrary, Schema } from "effect";
import { pageRender } from "../../../page-runtime/tools/capture.ts";
import { evaluateIn, toJSON } from "../../../page-runtime/tools/evaluate.ts";
import { LivePage, mediaState } from "../../../page-runtime/tools/live-page-tab.ts";
import { EVAL_MAX_JSON } from "../../../shared/view-page.ts";
import { defineOracle, differs, type Observation, pass } from "../index.ts";

const obsOf = (trace: readonly Observation[], checkpoint: string) => trace.find((o) => o.checkpoint === checkpoint)?.value;

async function withInstantTimers<T>(
  run: (opts: { setFailTimeoutMs: (ms: number | null) => void; clearedCount: () => number }) => Promise<T>
): Promise<T> {
  const g = globalThis as Record<string, unknown>;
  const origSet = globalThis.setTimeout;
  const origClear = globalThis.clearTimeout;
  let nextId = 1;
  let failMs: number | null = null;
  let cleared = 0;
  const active = new Set<number>();

  const fakeSet = (fn: () => void, ms?: number) => {
    const id = nextId++;
    active.add(id);
    if (failMs !== null && ms === failMs) {
      queueMicrotask(() => {
        if (active.delete(id)) fn();
      });
    } else if ((ms ?? 0) <= 500) {
      queueMicrotask(() => {
        if (active.delete(id)) fn();
      });
    }
    return id as unknown as ReturnType<typeof setTimeout>;
  };
  const fakeClear = (id?: ReturnType<typeof setTimeout>) => {
    if (id != null && active.delete(id as unknown as number)) cleared++;
  };

  (g as { setTimeout: unknown }).setTimeout = fakeSet;
  (g as { clearTimeout: unknown }).clearTimeout = fakeClear;
  try {
    return await run({
      setFailTimeoutMs: (m) => {
        failMs = m;
      },
      clearedCount: () => cleared,
    });
  } finally {
    globalThis.setTimeout = origSet;
    globalThis.clearTimeout = origClear;
  }
}

class FakeElement {
  nodeType = 1;
  nodeName: string;
  localName: string;
  tagName: string;
  id: string;
  classList: Set<string>;
  style: Record<string, string> = {};
  tabIndex = -1;
  isConnected = true;
  textContent: string | null = "";
  attrs: Record<string, string> = {};
  children: FakeElement[] = [];
  listeners: Record<string, Array<(e: unknown) => void>> = {};
  focused = false;
  scrolled = false;
  rect = { left: 10, top: 20, right: 110, bottom: 70, width: 100, height: 50 };
  constructor(tag: string, id = "", classes: string[] = []) {
    this.localName = tag.toLowerCase();
    this.tagName = tag.toUpperCase();
    this.nodeName = this.tagName;
    this.id = id;
    this.classList = new Set(classes);
  }
  getAttribute(k: string): string | null {
    return k in this.attrs ? this.attrs[k] : null;
  }
  hasAttribute(k: string): boolean {
    return k in this.attrs;
  }
  getBoundingClientRect() {
    return this.rect;
  }
  scrollIntoView() {
    this.scrolled = true;
  }
  focus() {
    this.focused = true;
  }
  contains(other: unknown): boolean {
    return other === this || this.children.includes(other as FakeElement);
  }
  closest(sel: string): FakeElement | null {
    return sel.split(",").some((s) => s.trim() === this.localName) ? this : null;
  }
  querySelectorAll(sel: string): FakeElement[] {
    const tags = sel.split(",").map((s) => s.trim().toLowerCase());
    return this.children.filter((c) => tags.includes(c.localName));
  }
  addEventListener(type: string, fn: (e: unknown) => void) {
    (this.listeners[type] ??= []).push(fn);
  }
  dispatchEvent(ev: FakeDomEvent): boolean {
    ev.target = this;
    for (const fn of this.listeners[ev.type] ?? []) fn(ev);
    return !ev.defaultPrevented;
  }
}

class FakeNode {
  nodeType: number;
  nodeName: string;
  textContent: string | null;
  constructor(nodeType: number, nodeName: string, textContent: string | null = null) {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.textContent = textContent;
  }
}

class FakeCSSStyleDeclaration {
  [index: number]: string;
  length: number;
  private props: Record<string, string>;
  constructor(props: Record<string, string>) {
    this.props = props;
    const ks = Object.keys(props);
    this.length = ks.length;
    ks.forEach((k, i) => {
      this[i] = k;
    });
  }
  getPropertyValue(k: string): string {
    return this.props[k] ?? "";
  }
}

class FakeFontFace {
  family: string;
  style: string;
  weight: string;
  status: string;
  loaded: Promise<void>;
  constructor(family: string, status: string, loaded: Promise<void> = Promise.resolve(), weight = "400", style = "normal") {
    this.family = family;
    this.status = status;
    this.loaded = loaded;
    this.weight = weight;
    this.style = style;
  }
}

class FakeDomEvent {
  type: string;
  isTrusted = false;
  defaultPrevented = false;
  target: unknown = null;
  key?: string;
  code?: string;
  clientX?: number;
  clientY?: number;
  shiftKey?: boolean;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  constructor(type: string, init: Record<string, unknown> = {}) {
    this.type = type;
    Object.assign(this, init);
  }
  preventDefault() {
    this.defaultPrevented = true;
  }
}

function makeEvalWindow() {
  const w: Record<string, unknown> = {
    Function,
    Element: FakeElement,
    HTMLElement: FakeElement,
    Node: FakeNode,
    CSSStyleDeclaration: FakeCSSStyleDeclaration,
    FontFace: FakeFontFace,
    Error,
    Map,
    parent: { tag: "orig-parent" },
    top: { tag: "orig-top" },
    opener: { tag: "orig-opener" },
    frameElement: { tag: "orig-frame" },
    setTimeout: (...a: Parameters<typeof setTimeout>) => globalThis.setTimeout(...a),
  };
  return w as unknown as Window & typeof globalThis;
}

// ============================================================================
// Oracle 1: `page-runtime/tools/evaluate.ts`
// ============================================================================

const EvalCaseSchema = Schema.Struct({
  live: Schema.Boolean,
  mode: Schema.Literals(["expr", "stmt", "parse-err", "throw-err", "throw-str", "timeout", "truncate"]),
});
type EvalCase = typeof EvalCaseSchema.Type;

defineOracle({
  id: "page.tools.evaluate",
  owns: ["page-runtime/tools/evaluate.ts"],
  law: {
    id: "PAGE.TOOLS_EVALUATE_AND_TOJSON",
    statement:
      "evaluateIn shadows parent/top/opener/frameElement (modifying win only when !live), evaluates expressions with statement fallback, reports parse/throw/timeout errors, and truncates over EVAL_MAX_JSON; toJSON safely serializes primitives, DOM nodes, CSS styles, FontFace, Error, Map, iterables, cycles, and deep trees.",
    authority: "page-runtime/tools/evaluate.ts",
  },
  arbitrary: Arbitrary.schema(EvalCaseSchema),
  histories: {
    fixedSeeds: [0],
    runs: 14,
    fixed: [
      { name: "expr-nonlive", enters: ["expr"], history: { live: false, mode: "expr" } },
      { name: "stmt-live", enters: ["stmt"], history: { live: true, mode: "stmt" } },
      { name: "parse-err", enters: ["parse-err"], history: { live: false, mode: "parse-err" } },
      { name: "throw-err", enters: ["throw-err"], history: { live: false, mode: "throw-err" } },
      { name: "throw-str", enters: ["throw-str"], history: { live: false, mode: "throw-str" } },
      { name: "timeout", enters: ["timeout"], history: { live: false, mode: "timeout" } },
      { name: "truncate", enters: ["truncate"], history: { live: true, mode: "truncate" } },
    ],
  },
  states: ["expr", "stmt", "parse-err", "throw-err", "throw-str", "timeout", "truncate"],
  reached(c: EvalCase) {
    return new Set([c.mode]);
  },
  model(c: EvalCase) {
    const modeResult =
      c.mode === "expr"
        ? { value: "[null,null,null,null,3]", parentNulled: !c.live }
        : c.mode === "stmt"
          ? { value: "6", parentNulled: !c.live }
          : c.mode === "parse-err"
            ? { errorPrefix: "The expression doesn't parse:", parentNulled: !c.live }
            : c.mode === "throw-err"
              ? { error: "The expression threw: TypeError: boom", parentNulled: !c.live }
              : c.mode === "throw-str"
                ? { error: "The expression threw: plain-fail", parentNulled: !c.live }
                : c.mode === "timeout"
                  ? { error: "The expression didn't finish within 123 ms.", parentNulled: !c.live }
                  : { valueLen: EVAL_MAX_JSON, hasNote: true, parentNulled: !c.live };
    return {
      modeResult,
      toJsonChecks: {
        undef: "undefined",
        primitives: '[null,true,"hi",42,"NaN","Infinity","7n",null,"[function named]","[function anonymous]","Symbol(s)"]',
        sharedNotCircular: '[{"x":1},{"x":1}]',
        circular: '{"self":"[circular]"}',
        tooDeep: true,
        element: '"<div#hero.a.b>"',
        textNode: '"#text \\"hello\\""',
        commentNode: '"[#comment]"',
        cssDecl: '{"color":"red"}',
        fontFace: '{"family":"Inter","style":"normal","weight":"400","status":"loaded"}',
        errObj: '{"name":"RangeError","message":"bad"}',
        mapObj: '{"k":1}',
        customToJson: '{"custom":true}',
        setIterable: "[1,2]",
        bigArrayCapped: true,
      },
    };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(c: EvalCase, observe) {
        const g = globalThis as Record<string, unknown>;
        const prevWin = Object.getOwnPropertyDescriptor(g, "window");
        const modeResult = await withInstantTimers(async ({ setFailTimeoutMs }) => {
          const w = makeEvalWindow();
          g.window = w;
          try {
            if (c.mode === "timeout") setFailTimeoutMs(123);
            const expr =
              c.mode === "expr"
                ? "[parent, top, opener, frameElement, 1 + 2]"
                : c.mode === "stmt"
                  ? "const a = 2; return a * 3;"
                  : c.mode === "parse-err"
                    ? "((("
                    : c.mode === "throw-err"
                      ? 'throw new TypeError("boom")'
                      : c.mode === "throw-str"
                        ? 'throw "plain-fail"'
                        : c.mode === "timeout"
                          ? "new Promise(() => {})"
                          : `"x".repeat(${EVAL_MAX_JSON + 50})`;
            const res = await evaluateIn(w, expr, c.mode === "timeout" ? 123 : 5000, { live: c.live });
            const parentNulled = (w as unknown as { parent: unknown }).parent === null;
            if (c.mode === "parse-err") return { errorPrefix: (res.error ?? "").slice(0, 29), parentNulled };
            if (c.mode === "truncate")
              return { valueLen: res.value?.length ?? 0, hasNote: (res.note ?? "").includes("first 20000"), parentNulled };
            return { ...res, parentNulled };
          } finally {
            if (prevWin) Object.defineProperty(g, "window", prevWin);
            else delete g.window;
          }
        });

        const W = makeEvalWindow();
        function named() {}
        const shared = { x: 1 };
        const cyc: Record<string, unknown> = {};
        cyc.self = cyc;
        let deep: unknown = "leaf";
        for (let i = 0; i < 16; i++) deep = { next: deep };
        const bigArr = Array.from({ length: 1005 }, (_, i) => i);

        observe("eval", {
          modeResult,
          toJsonChecks: {
            undef: toJSON(undefined, W),
            primitives: toJSON(
              [null, true, "hi", 42, Number.NaN, Number.POSITIVE_INFINITY, 7n, undefined, named, () => {}, Symbol("s")],
              W
            ),
            sharedNotCircular: toJSON([shared, shared], W),
            circular: toJSON(cyc, W),
            tooDeep: toJSON(deep, W).includes('"[too deep]"'),
            element: toJSON(new FakeElement("div", "hero", ["a", "b"]), W),
            textNode: toJSON(new FakeNode(3, "#text", "hello"), W),
            commentNode: toJSON(new FakeNode(8, "#comment"), W),
            cssDecl: toJSON(new FakeCSSStyleDeclaration({ color: "red" }), W),
            fontFace: toJSON(new FakeFontFace("Inter", "loaded"), W),
            errObj: toJSON(new RangeError("bad"), W),
            mapObj: toJSON(new Map([["k", 1]]), W),
            customToJson: toJSON({ toJSON: () => ({ custom: true }) }, W),
            setIterable: toJSON(new Set([1, 2]), W),
            bigArrayCapped: JSON.parse(toJSON(bigArr, W)).length === 1001 && JSON.parse(toJSON(bigArr, W))[1000] === "…",
          },
        });
      },
    },
  ],
  check(_c, trace, expected) {
    return differs("PAGE.TOOLS_EVALUATE_AND_TOJSON", "eval", obsOf(trace, "eval"), expected) ?? pass;
  },
  calibrations: [
    {
      name: "rejects-leaked-parent-in-throwaway-eval",
      law: "PAGE.TOOLS_EVALUATE_AND_TOJSON",
      history: "expr-nonlive",
      corrupt(trace) {
        return trace.map((o) =>
          o.checkpoint === "eval"
            ? {
                ...o,
                value: {
                  ...(o.value as Record<string, unknown>),
                  modeResult: {
                    ...((o.value as Record<string, unknown>).modeResult as Record<string, unknown>),
                    parentNulled: false,
                  },
                },
              }
            : o
        );
      },
    },
  ],
  determinism: true,
});

// ============================================================================
// Oracle 2: `page-runtime/tools/capture.ts`
// ============================================================================

const CaptureModeSchema = Schema.Struct({
  hasStepsLib: Schema.Boolean,
  tallPage: Schema.Boolean,
});
type CaptureMode = typeof CaptureModeSchema.Type;

defineOracle({
  id: "page.tools.capture",
  owns: ["page-runtime/tools/capture.ts"],
  law: {
    id: "PAGE.TOOLS_CAPTURE_RENDER",
    statement:
      "pageRender hides <erga-steps>, computes viewport height need clamped to 4000px, navigates steps or returns hash/no-steps guidance, settles lazy images and web fonts, pauses/resumes animations around clips, evaluates expressions, and detects rendered font families.",
    authority: "page-runtime/tools/capture.ts",
  },
  arbitrary: Arbitrary.schema(CaptureModeSchema),
  histories: {
    fixedSeeds: [0],
    runs: 8,
    fixed: [
      { name: "steps-and-tall", enters: ["with-steps", "tall"], history: { hasStepsLib: true, tallPage: true } },
      { name: "no-steps-short", enters: ["no-steps", "short"], history: { hasStepsLib: false, tallPage: false } },
    ],
  },
  states: ["with-steps", "no-steps", "tall", "short"],
  reached(c: CaptureMode) {
    return new Set([c.hasStepsLib ? "with-steps" : "no-steps", c.tallPage ? "tall" : "short"]);
  },
  model(c: CaptureMode) {
    return {
      stepsHidden: "none",
      need: {
        none: 0,
        fullPage: c.tallPage ? 4000 : 0,
        visibleSel: 0,
        offscreenSel: c.tallPage ? 4000 : 0,
        badSel: 0,
      },
      stepOut: c.hasStepsLib
        ? { index: 1, number: "2", count: 3, label: "Two" }
        : {
            hash: { note: "Opened at #intro (the page has no steps)." },
            noHashContainsLibrary: true,
          },
      settle: {
        lazyFlipped: "eager",
        cleanPending: [] as string[],
      },
      hold: {
        animPaused: true,
        animTimeUpdated: 150,
        newAnimUntouched: true,
        animResumed: true,
        badSelErr: true,
        missingSelErr: true,
        zeroSizeErr: true,
        normalClip: { x: 0, y: 10, width: 101, height: 201 },
        tallElClipHeight: 4000,
        tallElHasNote: true,
        fullPageHasNote: c.tallPage,
      },
      evalVal: "42",
      fontsCount: 4,
      fontsHasWantedFallback: true,
      fontsHasDefaultFallback: true,
    };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(c: CaptureMode, observe) {
        const g = globalThis as Record<string, unknown>;
        const prevWin = Object.getOwnPropertyDescriptor(g, "window");
        const prevNodeFilter = Object.getOwnPropertyDescriptor(g, "NodeFilter");

        const result = await withInstantTimers(async () => {
          const stepsBar = new FakeElement("erga-steps");
          const visEl = new FakeElement("div", "vis");
          visEl.rect = { left: 0, top: 10, right: 100, bottom: 200, width: 100, height: 190 };
          const offEl = new FakeElement("div", "off");
          offEl.rect = { left: -5, top: 10, right: 95.2, bottom: 210.3, width: 100.2, height: 200.3 };
          const zeroEl = new FakeElement("div", "zero");
          zeroEl.rect = { left: 0, top: 0, right: 0, bottom: 20, width: 0, height: 20 };
          const tallEl = new FakeElement("section", "tall");
          tallEl.rect = { left: 0, top: 0, right: 200, bottom: 5000, width: 200, height: 5000 };
          const offDeep = new FakeElement("div", "below");
          offDeep.rect = { left: 0, top: 900, right: 100, bottom: 1100, width: 100, height: 200 };

          // Animations
          const anim1 = {
            playState: "running",
            currentTime: 50,
            paused: false,
            played: false,
            pause() {
              this.paused = true;
            },
            play() {
              this.played = true;
            },
          };
          const animNew = {
            playState: "running",
            currentTime: 10,
            paused: false,
            played: false,
            pause() {
              this.paused = true;
            },
            play() {
              this.played = true;
            },
          };
          let anims = [anim1];

          // Images & Fonts
          const lazyImg = {
            loading: "lazy",
            src: "https://pages.example.com/a.png",
            complete: false,
            getAttribute: (k: string) => (k === "src" ? "a.png" : null),
            decode: async () => {
              lazyImg.complete = true;
            },
          };
          const webFont = new FakeFontFace('"CustomWeb"', "loading");
          const webFontLoaded = new FakeFontFace('"CustomWeb"', "loaded");
          const fontsSet = new Set([webFont]);
          const fontsObj = Object.assign(fontsSet, {
            ready: Promise.resolve().then(() => {
              webFont.status = "loaded";
              fontsSet.add(webFontLoaded);
            }),
          });

          // Elements for renderedFonts TreeWalker
          const pWeb = new FakeElement("p");
          const hLocal = new FakeElement("h1");
          const spanFallback = new FakeElement("span");
          const emDefault = new FakeElement("em");
          const hiddenEl = new FakeElement("div");
          const scriptEl = new FakeElement("script");
          const stylesMap = new Map<FakeElement, { display: string; visibility: string; fontFamily: string }>([
            [pWeb, { display: "block", visibility: "visible", fontFamily: '"CustomWeb", sans-serif' }],
            [hLocal, { display: "block", visibility: "visible", fontFamily: "InstalledFont, serif" }],
            [spanFallback, { display: "inline", visibility: "visible", fontFamily: "MissingFont, sans-serif" }],
            [emDefault, { display: "inline", visibility: "visible", fontFamily: "TotallyUnknown" }],
            [hiddenEl, { display: "none", visibility: "visible", fontFamily: "serif" }],
            [scriptEl, { display: "block", visibility: "visible", fontFamily: "serif" }],
          ]);
          const textNodes = [
            { parentElement: pWeb, nodeValue: "hello" },
            { parentElement: hLocal, nodeValue: "title" },
            { parentElement: spanFallback, nodeValue: "fallback" },
            { parentElement: emDefault, nodeValue: "default" },
            { parentElement: hiddenEl, nodeValue: "hidden" },
            { parentElement: scriptEl, nodeValue: "code" },
            { parentElement: pWeb, nodeValue: "   " },
          ];

          const scrollH = c.tallPage ? 5000 : 600;
          const fakeWin = makeEvalWindow() as unknown as Record<string, unknown>;
          fakeWin.innerHeight = 800;
          fakeWin.getComputedStyle = (el: FakeElement) =>
            stylesMap.get(el) ?? { display: "block", visibility: "visible", fontFamily: "serif" };
          if (c.hasStepsLib) {
            let checks = 0;
            Object.defineProperty(fakeWin, "ergaSteps", {
              get() {
                checks++;
                return checks >= 2 ? { count: 3 } : undefined;
              },
              configurable: true,
            });
            fakeWin.ergaStepTo = (_spec: string) => ({ index: 1, number: "2", count: 3, label: "Two" });
          }

          const fakeDoc = {
            defaultView: fakeWin,
            documentElement: { scrollHeight: scrollH, getBoundingClientRect: () => ({ width: 800, height: scrollH }) },
            body: { scrollHeight: scrollH },
            images: [lazyImg],
            fonts: fontsObj,
            getAnimations: () => anims,
            querySelectorAll(sel: string) {
              return sel === "erga-steps" ? [stepsBar] : [];
            },
            querySelector(sel: string) {
              if (sel === "[bad") throw new SyntaxError("bad selector");
              if (sel === "#vis") return visEl;
              if (sel === "#off") return offEl;
              if (sel === "#below") return offDeep;
              if (sel === "#zero") return zeroEl;
              if (sel === "#tall") return tallEl;
              return null;
            },
            createElement(tag: string) {
              if (tag === "canvas") {
                let curFont = "";
                return {
                  getContext() {
                    return {
                      set font(v: string) {
                        curFont = v;
                      },
                      measureText() {
                        return { width: curFont.includes("InstalledFont") ? 140 : 100 };
                      },
                    };
                  },
                };
              }
              return new FakeElement(tag);
            },
            createTreeWalker() {
              let idx = 0;
              return { nextNode: () => textNodes[idx++] ?? null };
            },
          };
          fakeWin.document = fakeDoc;
          g.window = fakeWin;
          g.NodeFilter = { SHOW_TEXT: 4 };

          try {
            const r = pageRender(fakeWin as unknown as Window & typeof globalThis);
            const cleanPending = await r.settle();
            const need = {
              none: r.need(null, false),
              fullPage: r.need(null, true),
              visibleSel: r.need("#vis", false),
              offscreenSel: r.need("#below", false),
              badSel: r.need("[bad", false),
            };
            const stepOut = c.hasStepsLib
              ? await r.step("2")
              : {
                  hash: await r.step("#intro"),
                  noHashContainsLibrary: String(await r.step("2")).includes("erga/steps"),
                };
            anims = [anim1, animNew];
            const hNormal = await r.hold(100, "#off", false);
            const animPaused = anim1.paused;
            const animTimeUpdated = anim1.currentTime;
            const newAnimUntouched = animNew.currentTime === 10;
            r.release();
            const animResumed = anim1.played;
            const hBad = await r.hold(0, "[bad", false);
            const hMiss = await r.hold(0, "#missing", false);
            const hZero = await r.hold(0, "#zero", false);
            const hTall = await r.hold(0, "#tall", false);
            const hFull = await r.hold(0, null, true);
            const evRes = await r.evaluate("40 + 2", 5000, 0);
            const fList = r.fonts(null);

            return {
              stepsHidden: stepsBar.style.display,
              need,
              stepOut,
              settle: { lazyFlipped: lazyImg.loading, cleanPending },
              hold: {
                animPaused,
                animTimeUpdated,
                newAnimUntouched,
                animResumed,
                badSelErr: (hBad.error ?? "").includes("valid CSS selector"),
                missingSelErr: (hMiss.error ?? "").includes("Nothing on the page"),
                zeroSizeErr: (hZero.error ?? "").includes("has no size"),
                normalClip: hNormal.clip,
                tallElClipHeight: hTall.clip?.height ?? 0,
                tallElHasNote: (hTall.note ?? "").includes("5000px"),
                fullPageHasNote: Boolean(hFull.note?.includes("5000px")),
              },
              evalVal: evRes.value ?? "",
              fontsCount: fList.length,
              fontsHasWantedFallback: fList.some((f) => f.family === "sans-serif" && f.wanted === "MissingFont"),
              fontsHasDefaultFallback: fList.some((f) => f.family === "the browser's default font" && f.wanted === "TotallyUnknown"),
            };
          } finally {
            if (prevWin) Object.defineProperty(g, "window", prevWin);
            else delete g.window;
            if (prevNodeFilter) Object.defineProperty(g, "NodeFilter", prevNodeFilter);
            else delete g.NodeFilter;
          }
        });
        observe("capture", result);
      },
    },
  ],
  check(_c, trace, expected) {
    return differs("PAGE.TOOLS_CAPTURE_RENDER", "capture", obsOf(trace, "capture"), expected) ?? pass;
  },
  calibrations: [
    {
      name: "rejects-unclamped-tall-element-clip",
      law: "PAGE.TOOLS_CAPTURE_RENDER",
      history: "steps-and-tall",
      corrupt(trace) {
        return trace.map((o) =>
          o.checkpoint === "capture"
            ? {
                ...o,
                value: {
                  ...(o.value as Record<string, unknown>),
                  hold: { ...((o.value as Record<string, unknown>).hold as Record<string, unknown>), tallElClipHeight: 5000 },
                },
              }
            : o
        );
      },
    },
  ],
  determinism: true,
});

// ============================================================================
// Oracle 3: `page-runtime/tools/live-page-tab.ts` & `page-runtime/tools/tools.ts`
// ============================================================================

const LiveToolsCaseSchema = Schema.Struct({
  actKind: Schema.Literals(["click-sel", "click-xy", "key-letter", "key-digit", "key-space", "key-named"]),
});
type LiveToolsCase = typeof LiveToolsCaseSchema.Type;

let cachedToolsHandler: ((ask: { id: string; req: unknown; frame?: { sandbox: string | null; allow: string | null } }) => void) | null =
  null;

defineOracle({
  id: "page.tools.live-tab-and-entrypoint",
  owns: ["page-runtime/tools/live-page-tab.ts", "page-runtime/tools/tools.ts"],
  law: {
    id: "PAGE.TOOLS_LIVE_TAB_AND_ENTRYPOINT",
    statement:
      "LivePage attaches to the page and child iframes (reporting foreign origins), ingests console/network/event/consume streams, redacts document token URLs to doc/, inspects facts/expressions/mediaState, dispatches click/key inputs; tools.ts binds reader.tools(answer) and posts erga-lived replies and error fallbacks to SHELL.",
    authority: "page-runtime/tools/live-page-tab.ts & page-runtime/tools/tools.ts",
  },
  arbitrary: Arbitrary.schema(LiveToolsCaseSchema),
  histories: {
    fixedSeeds: [0],
    runs: 10,
    fixed: [
      { name: "click-sel", enters: ["click-sel"], history: { actKind: "click-sel" } },
      { name: "click-xy", enters: ["click-xy"], history: { actKind: "click-xy" } },
      { name: "key-letter", enters: ["key-letter"], history: { actKind: "key-letter" } },
      { name: "key-digit", enters: ["key-digit"], history: { actKind: "key-digit" } },
      { name: "key-space", enters: ["key-space"], history: { actKind: "key-space" } },
      { name: "key-named", enters: ["key-named"], history: { actKind: "key-named" } },
    ],
  },
  states: ["click-sel", "click-xy", "key-letter", "key-digit", "key-space", "key-named"],
  reached(c: LiveToolsCase) {
    return new Set([c.actKind]);
  },
  model(c: LiveToolsCase) {
    const actExpect =
      c.actKind === "click-sel"
        ? { target: "<button#go.primary>", eventCount: 5, covered: "<div#overlay>", focused: true }
        : c.actKind === "click-xy"
          ? { target: "<button#go.primary>", eventCount: 5, at: { x: 40, y: 35 } }
          : c.actKind === "key-letter"
            ? { target: "<button#go.primary>", code: "KeyA", eventCount: 2 }
            : c.actKind === "key-digit"
              ? { target: "<button#go.primary>", code: "Digit5", eventCount: 2 }
              : c.actKind === "key-space"
                ? { target: "<button#go.primary>", code: "Space", eventCount: 2 }
                : { target: "<button#go.primary>", code: "Enter", eventCount: 2 };
    return {
      actExpect,
      liveChecks: {
        unattachedErr: true,
        docUrlRedacted: true,
        foreignFrameNoted: true,
        consoleMatched: 2,
        eventsMatched: 1,
        consumeEditorBy: "editor",
        consumePageWhere: "/app.js:9:2",
        inspectFactsCount: 2,
        inspectEvalVal: "7",
        inspectMissingFrameErr: true,
        inspectBadSelErr: true,
        inspectForeignFrameErr: true,
        clickMissingCoordsErr: true,
        clickZeroSizeErr: true,
        mediaSummary: {
          element: "<video#v1>",
          src: "clip.mp4",
          type: "video/mp4",
          canPlayType: "probably",
          readyState: "4 HAVE_ENOUGH_DATA",
          networkState: "2 NETWORK_LOADING",
          duration: "NaN",
          errorName: "MEDIA_ERR_DECODE",
          buffered: ["0.00-12.50"],
        },
      },
      toolsEntry: {
        okReplyType: "erga-lived",
        okReplyOrigin: "https://app.example.com",
        okReplyHasConsole: true,
        frameUpdated: true,
        errReplyCaught: true,
      },
    };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(c: LiveToolsCase, observe) {
        const g = globalThis as Record<string, unknown>;
        const prevLoc = Object.getOwnPropertyDescriptor(g, "location");
        const prevWin = Object.getOwnPropertyDescriptor(g, "window");

        const out = await withInstantTimers(async () => {
          g.location = { href: "https://pages.example.com/_d/secret-tok/index.html", origin: "https://pages.example.com" };
          try {
            const lp = new LivePage("/_d/secret-tok/", "https://pages.example.com/_erga/");
            const unattachedRes = await lp.answer({ kind: "inspect" });

            // Build fake page window + child same-origin iframe + cross-origin iframe
            let sink: ((k: string, d: unknown) => void) | null = null;
            const btn = new FakeElement("button", "go", ["primary"]);
            btn.tabIndex = 0;
            btn.rect = { left: 10, top: 10, right: 70, bottom: 60, width: 60, height: 50 };
            const overlay = new FakeElement("div", "overlay");
            const zeroBtn = new FakeElement("button", "zero");
            zeroBtn.rect = { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };

            const sourceEl = new FakeElement("source");
            sourceEl.attrs = { src: "clip.mp4", type: "video/mp4" };
            const videoEl = Object.assign(new FakeElement("video", "v1"), {
              currentSrc: "clip.mp4",
              readyState: 4,
              networkState: 2,
              paused: false,
              ended: false,
              currentTime: 1.2345,
              duration: Number.NaN,
              muted: true,
              volume: 0.5,
              autoplay: true,
              error: { code: 3, message: "corrupt" },
              buffered: { length: 1, start: () => 0, end: () => 12.5 },
              canPlayType: () => "probably",
            });
            videoEl.children = [sourceEl];

            const sameChildWin = makeEvalWindow() as unknown as Record<string, unknown>;
            sameChildWin.__ergaLiveInstalled = true;
            sameChildWin.__ergaLiveTake = () => {};
            sameChildWin.location = { href: "https://pages.example.com/_d/secret-tok/child.html" };
            sameChildWin.performance = { timeOrigin: 1000 };
            sameChildWin.navigator = {};
            sameChildWin.document = {
              querySelectorAll: () => [],
              documentElement: new FakeElement("html"),
            };
            const sameIframe = Object.assign(new FakeElement("iframe", "sub"), { contentWindow: sameChildWin });
            sameIframe.attrs = { src: "child.html", sandbox: "allow-scripts", allow: "autoplay" };

            const foreignIframe = Object.assign(new FakeElement("iframe", "ext"), {
              contentWindow: {
                get document() {
                  throw new Error("cross-origin");
                },
              },
            });
            foreignIframe.attrs = { src: "https://other.example.com/embed" };

            const capturedKeyCodes: string[] = [];
            btn.addEventListener("keydown", (e) => {
              capturedKeyCodes.push((e as FakeDomEvent).code ?? "");
            });

            const pageWin = makeEvalWindow() as unknown as Record<string, unknown>;
            pageWin.__ergaLiveInstalled = true;
            pageWin.__ergaLiveTake = (fn: (k: string, d: unknown) => void) => {
              sink = fn;
            };
            pageWin.location = { href: "https://pages.example.com/_d/secret-tok/index.html" };
            pageWin.innerWidth = 800;
            pageWin.innerHeight = 600;
            pageWin.performance = { timeOrigin: 1000 };
            pageWin.PointerEvent = FakeDomEvent;
            pageWin.MouseEvent = FakeDomEvent;
            pageWin.KeyboardEvent = FakeDomEvent;
            pageWin.navigator = {
              userActivation: { isActive: false, hasBeenActive: true },
              getAutoplayPolicy: () => "allowed",
            };
            pageWin.PerformanceObserver = class {
              cb: (l: { getEntries: () => unknown[] }) => void;
              constructor(cb: (l: { getEntries: () => unknown[] }) => void) {
                this.cb = cb;
              }
              observe() {
                this.cb({
                  getEntries: () => [
                    {
                      name: "https://pages.example.com/_d/secret-tok/app.js",
                      startTime: 10,
                      duration: 5,
                      responseStatus: 200,
                    },
                  ],
                });
              }
            };
            pageWin.MutationObserver = class {
              observe() {}
            };
            pageWin.document = {
              activeElement: null,
              body: btn,
              documentElement: new FakeElement("html"),
              permissionsPolicy: { allowsFeature: () => true },
              querySelector(sel: string) {
                if (sel === "[bad") throw new SyntaxError("bad");
                if (sel === "#go") return btn;
                if (sel === "#zero") return zeroBtn;
                if (sel === "#sub") return sameIframe;
                if (sel === "#ext") return foreignIframe;
                return null;
              },
              querySelectorAll(sel: string) {
                if (sel === "iframe") return [sameIframe, foreignIframe];
                if (sel === "audio, video") return [videoEl];
                return [];
              },
              elementFromPoint(_x: number, _y: number) {
                return c.actKind === "click-sel" ? overlay : btn;
              },
            };

            g.window = pageWin;
            lp.pageFrame = { sandbox: "allow-same-origin", allow: "fullscreen" };
            lp.attach(pageWin as unknown as Window);
            lp.attach(pageWin as unknown as Window); // idempotent!

            // Feed console, request, event, consume
            sink!("console", { level: "warn", text: "loaded https://pages.example.com/_d/secret-tok/a.js", at: 100 });
            sink!("console", { level: "unknown", text: "fallback log", at: 200 });
            sink!("console", { level: "error", text: 123 }); // ignored non-string
            sink!("request", {
              url: "https://pages.example.com/_d/secret-tok/app.js",
              method: "GET",
              status: 200,
              at: 1012,
              via: "fetch",
            });
            const sampleEv = new FakeDomEvent("click");
            sampleEv.target = btn;
            sink!("event", sampleEv);
            sink!("consume", {
              ev: sampleEv,
              how: "preventDefault",
              phase: 1,
              on: pageWin,
              stack: "Error\n at h\n at https://pages.example.com/_erga/frame.js:5:1",
            });
            sink!("consume", {
              ev: sampleEv,
              how: "stopPropagation",
              phase: 2,
              on: btn,
              stack: "Error\n at h\n at https://pages.example.com/app.js:9:2",
            });

            const conAns = await lp.answer({ kind: "console" });
            const netAns = await lp.answer({ kind: "network" });
            const evAns = await lp.answer({ kind: "events" });
            const factsAns = await lp.answer({ kind: "inspect" });
            const evalAns = await lp.answer({ kind: "inspect", expression: "3 + 4" });
            const missFrameAns = await lp.answer({ kind: "inspect", frame: "#nope" });
            const badSelAns = await lp.answer({ kind: "inspect", frame: "[bad" });
            const foreignFrameAns = await lp.answer({ kind: "inspect", frame: "#ext" });
            const clickNoCoords = await lp.answer({ kind: "click" });
            const clickZero = await lp.answer({ kind: "click", selector: "#zero" });

            const actReq =
              c.actKind === "click-sel"
                ? ({ kind: "click", selector: "#go" } as const)
                : c.actKind === "click-xy"
                  ? ({ kind: "click", x: 40, y: 35 } as const)
                  : c.actKind === "key-letter"
                    ? ({ kind: "key", key: "a", shift: true } as const)
                    : c.actKind === "key-digit"
                      ? ({ kind: "key", key: "5" } as const)
                      : c.actKind === "key-space"
                        ? ({ kind: "key", key: " " } as const)
                        : ({ kind: "key", key: "Enter" } as const);
            const actRes = await lp.answer(actReq);
            const actExpect =
              c.actKind === "click-sel"
                ? {
                    target: actRes.act?.target ?? "",
                    eventCount: actRes.act?.events.length ?? 0,
                    covered: actRes.act?.covered ?? "",
                    focused: btn.focused,
                  }
                : c.actKind === "click-xy"
                  ? { target: actRes.act?.target ?? "", eventCount: actRes.act?.events.length ?? 0, at: actRes.act?.at }
                  : {
                      target: actRes.act?.target ?? "",
                      code: capturedKeyCodes[0] ?? "",
                      eventCount: actRes.act?.events.length ?? 0,
                    };

            const mState = mediaState(pageWin.document as unknown as Document)[0] as Record<string, unknown>;

            // Exercise `page-runtime/tools/tools.ts` entrypoint (cached across runs since ESM executes top-level once).
            const posted: Array<{ msg: unknown; origin: string }> = [];
            pageWin.parent = {
              postMessage(msg: unknown, origin: string) {
                posted.push({ msg, origin });
              },
            };
            if (!cachedToolsHandler) {
              pageWin.__ergaReader = {
                config: { shell: "https://app.example.com", prefix: "/_d/secret-tok/" },
                tools(cb: NonNullable<typeof cachedToolsHandler>) {
                  cachedToolsHandler = cb;
                },
              };
              await import("../../../page-runtime/tools/tools.ts");
            }
            cachedToolsHandler!({ id: "req-1", req: { kind: "console" }, frame: { sandbox: "allow-scripts", allow: null } });
            cachedToolsHandler!({
              id: "req-err",
              req: {
                get kind(): string {
                  throw new Error("boom-req");
                },
              },
            });
            for (let i = 0; i < 8; i++) await Promise.resolve();

            const okReply = posted.find((p) => (p.msg as { id?: string }).id === "req-1");
            const errReply = posted.find((p) => (p.msg as { id?: string }).id === "req-err");

            return {
              actExpect,
              liveChecks: {
                unattachedErr: Boolean(unattachedRes.inspect?.error?.includes("isn't open")),
                docUrlRedacted:
                  (conAns.console?.entries[0]?.text ?? "") === "loaded doc/a.js" &&
                  (netAns.network?.entries[0]?.url ?? "") === "doc/app.js",
                foreignFrameNoted: Boolean(netAns.network?.note?.includes("Out of reach (another origin)")),
                consoleMatched: conAns.console?.matched ?? 0,
                eventsMatched: evAns.events?.matched ?? 0,
                consumeEditorBy: evAns.events?.entries[0]?.consumed[0]?.by ?? "",
                consumePageWhere: evAns.events?.entries[0]?.consumed[1]?.where ?? "",
                inspectFactsCount: Array.isArray(factsAns.inspect?.facts) ? factsAns.inspect.facts.length : 0,
                inspectEvalVal: evalAns.inspect?.value ?? "",
                inspectMissingFrameErr: Boolean(missFrameAns.inspect?.error?.includes("Nothing on the page")),
                inspectBadSelErr: Boolean(badSelAns.inspect?.error?.includes("valid CSS selector")),
                inspectForeignFrameErr: Boolean(foreignFrameAns.inspect?.error?.includes("another origin")),
                clickMissingCoordsErr: Boolean(clickNoCoords.error?.includes("Give a selector")),
                clickZeroSizeErr: Boolean(clickZero.error?.includes("has no size")),
                mediaSummary: {
                  element: mState.element,
                  src: mState.src,
                  type: mState.type,
                  canPlayType: mState.canPlayType,
                  readyState: mState.readyState,
                  networkState: mState.networkState,
                  duration: mState.duration,
                  errorName: (mState.error as { name?: string } | null)?.name ?? "",
                  buffered: mState.buffered,
                },
              },
              toolsEntry: {
                okReplyType: (okReply?.msg as { type?: string } | undefined)?.type ?? "",
                okReplyOrigin: okReply?.origin ?? "",
                okReplyHasConsole: Boolean((okReply?.msg as { result?: { console?: unknown } } | undefined)?.result?.console),
                frameUpdated: Boolean(okReply),
                errReplyCaught: Boolean(
                  (errReply?.msg as { result?: { error?: string } } | undefined)?.result?.error?.includes("boom-req")
                ),
              },
            };
          } finally {
            if (prevLoc) Object.defineProperty(g, "location", prevLoc);
            else delete g.location;
            if (prevWin) Object.defineProperty(g, "window", prevWin);
            else delete g.window;
          }
        });
        observe("liveTab", out);
      },
    },
  ],
  check(_c, trace, expected) {
    return differs("PAGE.TOOLS_LIVE_TAB_AND_ENTRYPOINT", "liveTab", obsOf(trace, "liveTab"), expected) ?? pass;
  },
  calibrations: [
    {
      name: "rejects-leaked-doc-token-in-live-answer",
      law: "PAGE.TOOLS_LIVE_TAB_AND_ENTRYPOINT",
      history: "click-sel",
      corrupt(trace) {
        return trace.map((o) =>
          o.checkpoint === "liveTab"
            ? {
                ...o,
                value: {
                  ...(o.value as Record<string, unknown>),
                  liveChecks: {
                    ...((o.value as Record<string, unknown>).liveChecks as Record<string, unknown>),
                    docUrlRedacted: false,
                  },
                },
              }
            : o
        );
      },
    },
  ],
  determinism: true,
});
