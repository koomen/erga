// Erga Oracle for an agent's eval in the page (`page-runtime/tools/evaluate.ts`: `evaluateIn`, `toJSON`): it cannot
// reach the parent frame.

import { Arbitrary, Schema } from "effect";
import { evaluateIn, toJSON } from "../../../page-runtime/tools/evaluate.ts";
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
