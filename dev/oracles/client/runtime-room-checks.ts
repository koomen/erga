// Deep behavioral boundary checks for page-runtime/room/{carry,check,moves,pending}.ts,
// imported by dev/oracles/client/runtime-room-laws.ts.

import { carried, carry } from "../../../page-runtime/room/carry.ts";
import { differ, editors, Ownership } from "../../../page-runtime/room/check.ts";
import { watchMoves } from "../../../page-runtime/room/moves.ts";
import { mountPending } from "../../../page-runtime/room/pending.ts";
import { makeMiniDoc, MiniEl, MiniNode, MiniText } from "./mini-dom.ts";

export const fail = (msg: string) => msg;
export const eq = <T>(a: T, b: T) => a === b;

/** MiniEl extended with DOM helpers needed by pending.ts (closest/rect) and change.ts (contains/scroll/focus). */
export class RoomEl extends MiniEl {
  scrollLeft = 0;
  scrollWidth = 200;
  clientWidth = 200;
  clientLeft = 0;
  rectLeft = 10;
  rectTop = 20;
  focused = 0;
  ownerDocument: unknown = null;
  override getBoundingClientRect() {
    return { left: this.rectLeft, top: this.rectTop, width: this.offsetWidth, height: this.offsetHeight };
  }
  contains(n: MiniNode | null): boolean {
    let cur: MiniNode | null = n;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  closest(sel: string): RoomEl | null {
    let cur: MiniNode | null = this;
    while (cur && cur.nodeType === 1) {
      const el = cur as RoomEl;
      if (sel === "[data-action]" && el.hasAttribute("data-action")) return el;
      if (sel === ".badge" && el.className.split(/\s+/).includes("badge")) return el;
      if (sel.startsWith("[") && sel.endsWith("]") && !sel.includes(":")) {
        const attr = sel.slice(1, -1);
        if (el.hasAttribute(attr)) return el;
      }
      if (sel.includes("contenteditable") && el.hasAttribute("contenteditable") && el.getAttribute("contenteditable") !== "false")
        return el;
      cur = cur.parentNode;
    }
    return null;
  }
  focus() {
    this.focused++;
  }
}

// ===========================================================================
// 1. carry.ts + check.ts + moves.ts boundaries
// ===========================================================================

export function checkCarryCheckMovesBoundaries(): string | null {
  // --- carry.ts ---
  const g = globalThis as Record<string, unknown>;
  const origLoc = g.location;
  const origSess = g.sessionStorage;
  try {
    const store = new Map<string, string>();
    g.location = { pathname: "/ada/doc" };
    g.sessionStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    };
    if (carried("index.html") !== null) return fail("carried empty storage");
    if (!carry({ path: "index.html", state: { ok: 1 }, view: null, focus: false })) return fail("reload blocked after saving");
    if (carried("other.html") !== null || store.size !== 0) return fail("carried mismatch must still remove key");
    // Throwing sessionStorage (private mode) must not throw
    g.sessionStorage = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
      removeItem: () => {
        throw new Error("denied");
      },
    };
    if (carry({ path: "index.html", state: null, view: null }) !== false) return fail("reload allowed after storage refused");
    if (carried("index.html") !== null) return fail("carried private mode");
  } finally {
    g.location = origLoc;
    g.sessionStorage = origSess;
  }

  // --- check.ts ---
  // editors(): data-erga-caret, data-erga, erga-*, and non-element (text node)
  if (!editors(new MiniEl("span", { "data-erga-caret": "" }) as unknown as Node)) return fail("editors data-erga-caret");
  if (!editors(new MiniEl("div", { "data-erga": "1" }) as unknown as Node)) return fail("editors data-erga");
  if (!editors(new MiniEl("erga-foo") as unknown as Node)) return fail("editors erga-*");
  if (editors(new MiniText("x") as unknown as Node)) return fail("editors text node");

  const runDiffer = (
    live: MiniEl,
    want: MiniEl,
    opts: {
      skip?: (n: Node) => boolean;
      foreign?: (n: Node) => boolean;
      theirs?: (e: Element, name: string) => boolean;
      bound?: (n: Node) => boolean;
    } = {}
  ) =>
    differ(
      live as unknown as Element,
      want as unknown as Element,
      opts.skip ?? (() => false),
      opts.foreign ?? (() => false),
      opts.theirs ?? (() => false),
      opts.bound ?? (() => false)
    );

  // Body attributes are ignored; non-body attributes are checked & sorted & space-separated
  if (runDiffer(new MiniEl("body", { class: "dark", "data-theme": "x" }), new MiniEl("body")) !== null)
    return fail("differ body attrs must be ignored");
  if (runDiffer(new MiniEl("div"), new MiniEl("p")) === null) return fail("differ root tag mismatch");
  if (runDiffer(new MiniEl("div"), new MiniEl("p"), { skip: () => true }) !== null) return fail("differ skip(live)");

  // Class filtering (erga-* stripped; only-erga class dropped; multiple classes keep space; non-class attr with erga- value preserved!)
  const liveClassOnly = new MiniEl("p", {
    class: "erga-empty erga-focus",
    spellcheck: "false",
    "data-erga-text": "1",
    "data-k": "erga-keep",
    "data-b": "2",
    "data-a": "1",
  });
  const wantClassOnly = new MiniEl("p", { "data-a": "1", "data-b": "2", "data-k": "erga-keep" });
  if (runDiffer(liveClassOnly, wantClassOnly) !== null) return fail("differ erga-* class drop & attr sort");

  // Two classes "a b" must NOT equal "ab", and non-class "erga-x" must NOT be stripped
  if (runDiffer(new MiniEl("p", { class: "a  erga-z  b" }), new MiniEl("p", { class: "ab" })) === null)
    return fail("differ class space separator");
  if (runDiffer(new MiniEl("p", { "data-k": "erga-foo" }), new MiniEl("p")) === null)
    return fail("differ non-class attr with erga- value must not be stripped");
  if (runDiffer(new MiniEl("p", { "data-a": "1", "data-b": "2" }), new MiniEl("p", { "data-a": "1", "data-b": "2" })) !== null)
    return fail("differ multi attr match");
  // Theirs skips attr on both live and want
  if (
    runDiffer(new MiniEl("p", { open: "1" }), new MiniEl("p", { open: "0" }), {
      theirs: (_e, name) => name === "open",
    }) !== null
  )
    return fail("differ theirs attr ignored");

  // Whitespace-only text & comment nodes are ignored by shown()
  const commentNode = new MiniNode(8, "#comment");
  const liveWS = new MiniEl("body", {}, [new MiniText("   \n\t "), commentNode, new MiniEl("p", {}, [new MiniText("ok")])]);
  const wantWS = new MiniEl("body", {}, [new MiniEl("p", {}, [new MiniText("ok")])]);
  if (runDiffer(liveWS, wantWS) !== null) return fail("differ whitespace/comment ignored");

  // where() path indexing, text truncation (>40 vs ==40), empty text, and nodeType==1 vs text
  const s40 = "a".repeat(40);
  const s45 = "b".repeat(45);
  const p0 = new MiniEl("p", {}, [new MiniText("first")]);
  const d0 = new MiniEl("div", {}, [new MiniText("mid")]);
  const p1 = new MiniEl("p", {}, [new MiniText(s40)]);
  const p2 = new MiniEl("p", {}, [new MiniText(s45)]);
  const livePath = new MiniEl("body", {}, [p0, d0, p1, p2]);
  const wantPath40 = new MiniEl("body", {}, [
    new MiniEl("p", {}, [new MiniText("first")]),
    new MiniEl("div", {}, [new MiniText("mid")]),
    new MiniEl("p", {}, [new MiniText("diff")]),
    new MiniEl("p", {}, [new MiniText(s45)]),
  ]);
  const diff40 = runDiffer(livePath, wantPath40);
  if (!diff40 || !diff40.message.includes(`body>p[1] “${s40}”`) || diff40.message.includes("…"))
    return fail(`where 40-char exact/index: ${diff40?.message}`);

  const wantPath45 = new MiniEl("body", {}, [
    new MiniEl("p", {}, [new MiniText("first")]),
    new MiniEl("div", {}, [new MiniText("mid")]),
    new MiniEl("p", {}, [new MiniText(s40)]),
    new MiniEl("p", {}, [new MiniText("diff")]),
  ]);
  const diff45 = runDiffer(livePath, wantPath45);
  if (!diff45 || !diff45.message.includes(`body>p[2] “${"b".repeat(37)}…”`)) return fail(`where 45-char truncate: ${diff45?.message}`);

  const emptyElDiff = runDiffer(new MiniEl("body", {}, [new MiniEl("div", { id: "x" })]), new MiniEl("body", {}, [new MiniEl("div")]));
  if (!emptyElDiff || !emptyElDiff.message.endsWith("body>div[0]")) return fail(`where empty text: ${emptyElDiff?.message}`);

  // Foreign text ignored; foreign element skipped before different tag; trailing foreign element ignored; extra text reported; skip(l) child & skip(lc[i]) trailing
  const fText = new MiniText("injected-by-script");
  const fEl = new MiniEl("aside", {}, [new MiniText("ad")]);
  const fTail = new MiniEl("footer", {}, [new MiniText("tail")]);
  const liveForeign = new MiniEl("body", {}, [fText, fEl, new MiniEl("p", {}, [new MiniText("hi")]), fTail]);
  const wantForeign = new MiniEl("body", {}, [new MiniEl("p", {}, [new MiniText("hi")])]);
  const fSet = new Set<MiniNode>([fText, fEl, fTail]);
  if (runDiffer(liveForeign, wantForeign, { foreign: (n) => fSet.has(n as unknown as MiniNode) }) !== null)
    return fail("differ foreign text/el/tail ignored");

  // Extra non-foreign text at end reported; missing text at end reported; element-vs-text & text-vs-element mismatches
  const extraText = runDiffer(new MiniEl("body", {}, [new MiniText("extra")]), new MiniEl("body"));
  if (!extraText || !extraText.message.includes("text “extra” that the HTML does not have"))
    return fail(`differ extra text: ${extraText?.message}`);
  const missingText = runDiffer(new MiniEl("body"), new MiniEl("body", {}, [new MiniText("needed")]));
  if (!missingText || !missingText.message.includes("missing text “needed”")) return fail(`differ missing text: ${missingText?.message}`);
  const elWhereText = runDiffer(new MiniEl("body", {}, [new MiniEl("p")]), new MiniEl("body", {}, [new MiniText("abc")]));
  if (!elWhereText || !elWhereText.message.includes("<p> where the HTML has text “abc”"))
    return fail(`differ el where text: ${elWhereText?.message}`);
  const textWhereEl = runDiffer(new MiniEl("body", {}, [new MiniText("abc")]), new MiniEl("body", {}, [new MiniEl("p")]));
  if (!textWhereEl || !textWhereEl.message.includes("text where the HTML has <p>"))
    return fail(`differ text where el: ${textWhereEl?.message}`);

  // skip(l) skips mismatched child; skip(lc[i]) skips extra trailing child
  const skipChild = new MiniEl("section", {}, [new MiniText("dynamic")]);
  const skipTail = new MiniEl("div", {}, [new MiniText("extra")]);
  const liveSkip = new MiniEl("body", {}, [skipChild, skipTail]);
  const wantSkip = new MiniEl("body", {}, [new MiniEl("p")]);
  if (runDiffer(liveSkip, wantSkip, { skip: (n) => n === (skipChild as unknown as Node) || n === (skipTail as unknown as Node) }) !== null)
    return fail("differ skip child & trailing");

  // Ownership: observe options, multiple attributes on same element, null attributeName ignored
  let obsArgs: { target: unknown; opts: unknown } | null = null;
  let ownCb: ((r: unknown[]) => void) | null = null;
  const ownBody = new MiniEl("body");
  const ownWin = {
    MutationObserver: class {
      constructor(cb: (r: unknown[]) => void) {
        ownCb = cb;
      }
      observe(target: unknown, opts: unknown) {
        obsArgs = { target, opts };
      }
      takeRecords() {
        return [];
      }
      disconnect() {}
    },
  };
  const own = new Ownership({ defaultView: ownWin, body: ownBody } as unknown as Document);
  const obsOpts = (obsArgs as { target: unknown; opts: Record<string, boolean> } | null)?.opts;
  if (!obsOpts?.childList || !obsOpts?.subtree || !obsOpts?.attributes) return fail("Ownership observe options");
  const emitOwn = (recs: unknown[]) => ownCb?.(recs);
  emitOwn([
    { type: "attributes", target: ownBody, attributeName: "data-a" },
    { type: "attributes", target: ownBody, attributeName: "data-b" },
    { type: "attributes", target: ownBody, attributeName: null },
  ]);
  if (
    !own.theirs(ownBody as unknown as Element, "data-a") ||
    !own.theirs(ownBody as unknown as Element, "data-b") ||
    own.theirs(ownBody as unknown as Element, "null")
  )
    return fail("Ownership preserves multiple changed attributes on same element");
  own.stop();

  // --- moves.ts ---
  const origNow = performance.now;
  let fakeNow = 1000;
  performance.now = () => fakeNow;
  try {
    const ls = new Map<string, { fn: EventListener; opts: unknown }[]>();
    const mutState: { opts: Record<string, boolean> | null; cb: ((recs: { target: Node | null }[]) => void) | null } = {
      opts: null,
      cb: null,
    };
    let rafSeq = 1;
    let cancelCalls = 0;
    let disconnectCount = 0;
    const rafs = new Map<number, FrameRequestCallback>();
    const mWin = {
      MutationObserver: class {
        constructor(cb: (recs: { target: Node | null }[]) => void) {
          mutState.cb = cb;
        }
        observe(_t: unknown, o: Record<string, boolean>) {
          mutState.opts = o;
        }
        disconnect() {
          disconnectCount++;
        }
      },
      requestAnimationFrame: (cb: FrameRequestCallback) => {
        const id = rafSeq++;
        rafs.set(id, cb);
        return id;
      },
      cancelAnimationFrame: (id: number) => {
        cancelCalls++;
        rafs.delete(id);
      },
    } as unknown as Window & typeof globalThis;
    const mDoc = {
      defaultView: mWin,
      addEventListener(t: string, fn: EventListener, opts?: unknown) {
        ls.set(t, [...(ls.get(t) ?? []), { fn, opts }]);
      },
      removeEventListener(t: string, fn: EventListener) {
        ls.set(
          t,
          (ls.get(t) ?? []).filter((x) => x.fn !== fn)
        );
      },
    } as unknown as Document;

    let aCalls = 0;
    let bCalls = 0;
    let unsubB!: () => void;
    const unsubA = watchMoves(mDoc, mWin, () => {
      aCalls++;
      if (aCalls === 1) unsubB();
    });
    unsubB = watchMoves(mDoc, mWin, () => {
      bCalls++;
    });

    // Check observer & listener options
    if (!mutState.opts?.attributes || !mutState.opts?.subtree) return fail("moves MutationObserver options");
    for (const ev of [
      "scroll",
      "wheel",
      "pointermove",
      "touchmove",
      "transitionrun",
      "animationstart",
      "transitioncancel",
      "animationend",
      "animationcancel",
    ]) {
      const entry = ls.get(ev)?.[0];
      const o = entry?.opts as { capture?: boolean; passive?: boolean } | undefined;
      if (!entry || !o?.capture || !o?.passive) return fail(`moves listener opts for ${ev}`);
    }

    const fire = (t: string, e: Record<string, unknown> = {}) => {
      for (const x of [...(ls.get(t) ?? [])]) x.fn(e as unknown as Event);
    };

    // Unsubscribing B during A's callback prevents B from being called!
    fire("wheel");
    if (aCalls !== 1 || bCalls !== 0) return fail(`moves snapshot safety: a=${aCalls} b=${bCalls}`);

    // All event types + ours(null) + ours(erga-*) filtering (assert immediately after each ignored vs fired event!)
    const divEl = new MiniEl("div");
    const ergaEl = new MiniEl("erga-caret");
    fire("touchmove");
    if (!eq(aCalls, 2)) return fail("moves touchmove");
    fire("pointermove", { buttons: 0 });
    if (!eq(aCalls, 2)) return fail("moves pointermove buttons=0 must be ignored");
    fire("pointermove", { buttons: 2 });
    if (!eq(aCalls, 3)) return fail("moves pointermove buttons=2");
    fire("transitioncancel", { target: ergaEl });
    if (!eq(aCalls, 3)) return fail("moves transitioncancel erga-* ignored");
    fire("transitioncancel", { target: divEl });
    if (!eq(aCalls, 4)) return fail("moves transitioncancel div");
    fire("animationend", { target: ergaEl });
    if (!eq(aCalls, 4)) return fail("moves animationend erga-* ignored");
    fire("animationend", { target: divEl });
    if (!eq(aCalls, 5)) return fail("moves animationend div");
    fire("animationcancel", { target: ergaEl });
    if (!eq(aCalls, 5)) return fail("moves animationcancel erga-* ignored");
    fire("animationcancel", { target: divEl });
    if (!eq(aCalls, 6)) return fail("moves animationcancel div");
    const emitMut = (recs: { target: Node | null }[]) => mutState.cb?.(recs);
    emitMut([{ target: ergaEl as unknown as Node }]);
    if (!eq(aCalls, 6)) return fail("moves MutationObserver erga-* ignored");
    emitMut([{ target: null }]);
    if (!eq(aCalls, 7)) return fail("moves MutationObserver null target fires");

    // follow(): ignores erga-* and targets without getAnimations; handles currentTime, NaN, FOLLOW_MAX cap, dedupe running, exact until boundary
    fire("transitionrun", { target: ergaEl });
    fire("transitionrun", { target: { nodeType: 1, localName: "div" } });
    if (!eq(rafs.size, 0)) return fail("moves follow must ignore erga-* and non-animated");

    // currentTime: 300, endTime: 400 -> left = 100 (NOT 700!), until = 1000 + 100 + 50 = 1150
    // NaN endTime ignored; null currentTime -> 0
    fire("animationstart", {
      target: {
        nodeType: 1,
        localName: "div",
        getAnimations: () => [
          { currentTime: 300, effect: { getComputedTiming: () => ({ endTime: 400 }) } },
          { currentTime: null, effect: { getComputedTiming: () => ({ endTime: Number.NaN }) } },
        ],
      },
    });
    if (!eq(rafs.size, 1)) return fail("moves animationstart schedules 1 rAF");
    // Second transitionrun while running must NOT schedule duplicate rAF
    fire("transitionrun", {
      target: {
        nodeType: 1,
        localName: "div",
        getAnimations: () => [{ currentTime: null, effect: { getComputedTiming: () => ({ endTime: 50 }) } }],
      },
    });
    if (!eq(rafs.size, 1)) return fail("moves follow dedupes running rAF");

    // Step frame at t=1149 (< 1150) -> fires and reschedules
    fakeNow = 1149;
    const stepRaf = () => {
      const first = [...rafs.entries()][0];
      if (!first) return false;
      rafs.delete(first[0]);
      first[1](fakeNow);
      return true;
    };
    stepRaf();
    if (!eq(aCalls, 8) || !eq(rafs.size, 1)) return fail("moves frame before until reschedules");
    // Step frame at t=1150 (== until) -> fires and STOPS scheduling (kills < vs <= & running=false)
    fakeNow = 1150;
    stepRaf();
    if (!eq(aCalls, 9) || !eq(rafs.size, 0)) return fail("moves frame at exact until stops");
    // A subsequent transitionrun must start a new rAF (proves running was reset to false!)
    fire("transitionrun", {
      target: {
        nodeType: 1,
        localName: "div",
        getAnimations: () => [{ currentTime: 0, effect: { getComputedTiming: () => ({ endTime: 10 }) } }],
      },
    });
    if (!eq(rafs.size, 1)) return fail("moves follow restarts after running=false");
    fakeNow = 1300;
    stepRaf();
    if (!eq(rafs.size, 0)) return fail("moves second animation finishes");

    // Calling unsub when no rAF pending must NOT call cancelAnimationFrame; calling twice does not double-stop!
    cancelCalls = 0;
    unsubA();
    unsubA();
    if (!eq(cancelCalls, 0) || !eq(disconnectCount, 1)) return fail("moves unsub without raf / double-unsub");

    // Stale unsub called again after new hub created must NOT affect new hub!
    let cCalls = 0;
    const unsubC = watchMoves(mDoc, mWin, () => cCalls++);
    unsubA(); // stale!
    fire("scroll");
    if (!eq(cCalls, 1)) return fail("moves re-subscribe after teardown & stale unsub guard");

    // Capture a rAF callback and invoke it AFTER unsubC (stopped=true guard)
    fire("transitionrun", {
      target: {
        nodeType: 1,
        localName: "div",
        getAnimations: () => [{ currentTime: 0, effect: { getComputedTiming: () => ({ endTime: 100 }) } }],
      },
    });
    const danglingRaf = [...rafs.values()][0];
    const danglingFollow = ls.get("transitionrun")?.[0]?.fn;
    unsubC();
    if (!eq(cancelCalls, 1)) return fail("moves unsub with pending raf calls cancelAnimationFrame");
    const beforeDangling = cCalls;
    danglingRaf?.(fakeNow);
    danglingFollow?.({
      target: {
        nodeType: 1,
        localName: "div",
        getAnimations: () => [{ currentTime: 0, effect: { getComputedTiming: () => ({ endTime: 100 }) } }],
      },
    } as unknown as Event);
    if (cCalls !== beforeDangling || rafs.size !== 0) return fail("moves stopped guards");
  } finally {
    performance.now = origNow;
  }

  return null;
}

// ===========================================================================
// 2. pending.ts boundaries
// ===========================================================================

export function checkPendingBoundaries(): string | null {
  const BASE = "https://pages.example.com/d/1/";
  const imgRoomy = new RoomEl("img", { src: `${BASE}sub/pic.png?v=1#h`, width: "200", height: "120" });
  imgRoomy.offsetWidth = 200;
  imgRoomy.offsetHeight = 120;
  imgRoomy.rectLeft = 30;
  imgRoomy.rectTop = 40;

  // Exact roomy boundary: 150x56 is roomy, 149x56 and 150x55 are small
  const imgExact = new RoomEl("img", { src: `${BASE}exact.png`, width: "150", height: "56" });
  imgExact.offsetWidth = 150;
  imgExact.offsetHeight = 56;
  const imgNarrow = new RoomEl("img", { src: `${BASE}narrow.png`, width: "149", height: "56" });
  imgNarrow.offsetWidth = 149;
  imgNarrow.offsetHeight = 56;
  const imgShort = new RoomEl("img", { src: `${BASE}short.png`, width: "150", height: "55" });
  imgShort.offsetWidth = 150;
  imgShort.offsetHeight = 55;
  // Image with zero height (must not get SVG size rule) & special quote/backslash in src
  const imgZero = new RoomEl("img", { src: `${BASE}zero.png`, width: "100", height: "0" });
  const imgQuoted = new RoomEl("img", { src: `${BASE}a"b\\c.png`, width: "160", height: "80" });
  imgQuoted.offsetWidth = 160;
  imgQuoted.offsetHeight = 80;
  // Link, video, external img, malformed %ZZ img, second img sharing path with imgRoomy
  const linkEl = new RoomEl("a", { href: `${BASE}doc.pdf` });
  linkEl.offsetWidth = 180;
  linkEl.offsetHeight = 20;
  linkEl.rectLeft = 20;
  linkEl.rectTop = 10;
  const videoEl = new RoomEl("video", { src: `${BASE}clip.mp4` });
  videoEl.offsetWidth = 220;
  videoEl.offsetHeight = 140;
  const extImg = new RoomEl("img", { src: "https://other.example.com/x.png", width: "200", height: "100" });
  const badPctImg = new RoomEl("img", { src: `${BASE}%ZZ.png`, width: "200", height: "100" });
  const imgDup = new RoomEl("img", { src: `${BASE}sub/pic.png`, width: "200", height: "120" });
  imgDup.offsetWidth = 200;
  imgDup.offsetHeight = 120;
  // Image for missing/error event
  const imgMissing = new RoomEl("img", { src: `${BASE}later.png`, width: "180", height: "90" });
  imgMissing.offsetWidth = 180;
  imgMissing.offsetHeight = 90;
  const imgMissingNoSize = new RoomEl("img", { src: `${BASE}nosize.png` });

  const baseDoc = makeMiniDoc(
    [],
    [imgRoomy, imgExact, imgNarrow, imgShort, imgZero, imgQuoted, linkEl, videoEl, extImg, badPctImg, imgDup, imgMissing, imgMissingNoSize]
  );
  const docListeners = new Map<string, { fn: (e: unknown) => void; capture: boolean }[]>();
  const doc = {
    ...baseDoc,
    createElement: (tag: string) => new RoomEl(tag),
    addEventListener(t: string, fn: (e: unknown) => void, cap = false) {
      docListeners.set(t, [...(docListeners.get(t) ?? []), { fn, capture: !!cap }]);
    },
    removeEventListener(t: string, fn: (e: unknown) => void, cap = false) {
      docListeners.set(
        t,
        (docListeners.get(t) ?? []).filter((x) => !(x.fn === fn && x.capture === !!cap))
      );
    },
  };

  let sheetText = "";
  let replaceSyncCalls = 0;
  let resizeCb: (() => void) | null = null;
  let resizeObserved: unknown = null;
  let resizeDisconnected = 0;
  let rafSeq = 1;
  const rafs = new Map<number, () => void>();
  let tSeq = 1;
  const timers = new Map<number, { fn: () => void; ms: number }>();
  const actions: [string, string][] = [];
  const createdUrls = new Set<string>();
  const revokedUrls: string[] = [];
  let urlSeq = 0;

  const g = globalThis as Record<string, unknown>;
  const origUrl = g.URL;
  class FakeURL extends URL {
    static override createObjectURL() {
      const u = `blob:pending/${++urlSeq}`;
      createdUrls.add(u);
      return u;
    }
    static override revokeObjectURL(u: string) {
      createdUrls.delete(u);
      revokedUrls.push(u);
    }
  }

  const win = {
    document: doc,
    scrollX: 5,
    scrollY: 10,
    innerWidth: 400,
    getComputedStyle: (el: unknown) => ({ borderTopLeftRadius: el === imgRoomy ? "8px" : "0px" }),
    CSSStyleSheet: class {
      replaceSync(css: string) {
        replaceSyncCalls++;
        sheetText = css;
      }
    },
    ResizeObserver: class {
      constructor(cb: () => void) {
        resizeCb = cb;
      }
      observe(el: unknown) {
        resizeObserved = el;
      }
      disconnect() {
        resizeDisconnected++;
      }
    },
    requestAnimationFrame(cb: () => void) {
      const id = rafSeq++;
      rafs.set(id, cb);
      return id;
    },
    cancelAnimationFrame(id: number) {
      rafs.delete(id);
    },
    setTimeout(fn: () => void, ms: number) {
      const id = tSeq++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id: number) {
      timers.delete(id);
    },
  } as unknown as Window;

  g.URL = FakeURL;
  try {
    const ctrl = mountPending(win, { base: BASE, act: (p, a) => actions.push([p, a]) });
    if (resizeObserved !== doc.body) return fail("pending ResizeObserver must observe doc.body");
    if (!docListeners.get("error")?.some((x) => x.capture) || !docListeners.get("load")?.some((x) => x.capture))
      return fail("pending error/load capture listeners");

    const flushRaf = () => {
      const list = [...rafs.entries()];
      rafs.clear();
      for (const [, fn] of list) fn();
    };

    // 1. add() + setOwn(): image gets blob URL, non-image pdf does not, exact roomy vs small, link geometry, problem badge & XSS esc, CSS quoting & dedup
    ctrl.add("sub/pic.png", { type: "image/png" } as File);
    if (createdUrls.size !== 1) return fail("pending add creates blob URL for image");
    const firstReplaceCount = replaceSyncCalls;
    // Same CSS again should dedup replaceSync
    ctrl.setOwn([
      { path: "sub/pic.png", p: 0.42, text: '1s <left> & "more"', file: { type: "image/png" } as File },
      { path: "exact.png", p: 0.5, text: "half" },
      { path: "narrow.png", p: 0.5, text: "narrow" },
      { path: "short.png", p: 0.5, text: "short" },
      { path: "zero.png", p: 0.5, text: "zero" },
      { path: 'a"b\\c.png', p: 0.5, text: "quoted" },
      {
        path: "doc.pdf",
        p: 0,
        text: "",
        file: { type: "application/pdf" } as File,
        problem: {
          lead: "Too <big>",
          text: 'Over "limit" & failed',
          actions: [
            { id: "retry", label: "Try <again>", primary: true },
            { id: "remove", label: "Remove" },
          ],
        },
      },
      { path: "clip.mp4", p: 0.25, text: "2s" },
    ]);
    if (createdUrls.size !== 1) return fail("pending non-image pdf must not create blob URL");
    if (doc.adoptedStyleSheets.length !== 1) return fail("pending single adopted stylesheet");
    if (
      !sheetText.includes('img[src="https://pages.example.com/d/1/sub/pic.png?v=1#h"] { content: url("blob:pending/1") !important; }') ||
      !sheetText.includes("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='150' height='56'/%3E") ||
      sheetText.includes("zero.png") ||
      !sheetText.includes('img[src="https://pages.example.com/d/1/a\\"b\\\\c.png"]') ||
      sheetText.includes("clip.mp4")
    )
      return fail(`pending size CSS rules mismatch: ${sheetText}`);

    // Re-running place() with identical CSS must skip replaceSync
    const beforeDedup = replaceSyncCalls;
    flushRaf();
    if (replaceSyncCalls !== beforeDedup || beforeDedup <= firstReplaceCount) return fail("pending CSS dedup");

    // Inspect rendered placeholders & badges in shadow root
    const host = doc.querySelector("erga-pending")!;
    const layer = host.shadowRoot!.querySelector(".c") as RoomEl;
    if (layer.classList.contains("dark")) return fail("pending initial dark must be false");
    const kids = layer.children as RoomEl[];
    const pairs = new Map<string, { ph: RoomEl; badge: RoomEl }>();
    for (let i = 0; i < kids.length; i += 2) {
      const ph = kids[i]!;
      const badge = kids[i + 1]!;
      if (!pairs.has(badge.dataset.path!)) pairs.set(badge.dataset.path!, { ph, badge });
    }
    const picPair = pairs.get("sub/pic.png")!;
    if (
      picPair.ph.className !== "ph" ||
      !picPair.ph.style.cssText.includes(
        'left:35px;top:50px;width:200px;height:120px;border-radius:8px;background-image:url("blob:pending/1");'
      ) ||
      picPair.ph.style["--p"] !== "0.42" ||
      picPair.badge.hidden !== false ||
      picPair.badge.className !== "badge" ||
      !picPair.badge.innerHTML.includes("42%") ||
      !picPair.badge.innerHTML.includes("1s &#60;left&#62; &#38; &#34;more&#34;") ||
      picPair.badge.style.cssText !== "--p:0.42;left:45px;top:129px"
    )
      return fail(`pending own roomy image mismatch: ph=${picPair.ph.style.cssText} badge=${picPair.badge.style.cssText}`);

    // Exact roomy (150x56) visible; narrow (149x56) & short (150x55) hidden & small
    if (pairs.get("exact.png")!.badge.hidden !== false) return fail("pending 150x56 must be roomy");
    if (pairs.get("narrow.png")!.badge.hidden !== true || !pairs.get("narrow.png")!.ph.className.includes("small"))
      return fail("pending 149x56 must be small");
    if (pairs.get("short.png")!.badge.hidden !== true || !pairs.get("short.png")!.ph.className.includes("small"))
      return fail("pending 150x55 must be small");

    // Link with problem: link geometry (-2/+4/+3, border-radius:3px), escaped problem HTML, visible even on link!
    const linkPair = pairs.get("doc.pdf")!;
    if (
      !linkPair.ph.className.includes("link") ||
      !linkPair.ph.className.includes("error") ||
      linkPair.ph.className.includes("wait") ||
      !linkPair.ph.style.cssText.includes("left:23px;top:20px;width:184px;height:23px;border-radius:3px;") ||
      linkPair.ph.style.cssText.includes("background-image") ||
      linkPair.badge.hidden !== false ||
      linkPair.badge.className !== "badge error" ||
      !linkPair.badge.innerHTML.includes("<b>Too &#60;big&#62;</b> Over &#34;limit&#34; &#38; failed") ||
      !linkPair.badge.innerHTML.includes('data-action="retry" class="primary">Try &#60;again&#62;</button>') ||
      !linkPair.badge.innerHTML.includes('data-action="remove">Remove</button>') ||
      !linkPair.badge.style.cssText.includes("top:50px") // y(20)+h(23)+7=50
    )
      return fail(`pending link problem mismatch: ph=${linkPair.ph.style.cssText} badge=${linkPair.badge.style.cssText}`);

    // Badge mousedown calls preventDefault; layer onclick dispatches act(path, action)
    let prevented = false;
    picPair.badge.dispatch("mousedown", { preventDefault: () => (prevented = true) });
    if (!prevented) return fail("pending badge mousedown preventDefault");
    const btn = new RoomEl("button", { "data-action": "cancel" });
    picPair.badge.appendChild(btn);
    layer.onclick?.({ target: btn });
    layer.onclick?.({ target: new RoomEl("div") }); // outside badge -> ignored
    if (actions.length !== 1 || actions[0]![0] !== "sub/pic.png" || actions[0]![1] !== "cancel")
      return fail(`pending onclick actions: ${JSON.stringify(actions)}`);

    // Roomy problem badge positioning inside bottom (h > bh + 40) vs below (h <= bh + 40)
    ctrl.setOwn([
      {
        path: "exact.png",
        p: 0,
        text: "",
        problem: { lead: "Err", text: "Bad", actions: [] },
      },
    ]);
    const findPair = (path: string) => {
      const ch = layer.children as RoomEl[];
      for (let i = 0; i < ch.length; i += 2) {
        if (ch[i + 1]?.dataset.path === path) return { ph: ch[i]!, badge: ch[i + 1]! };
      }
      return null;
    };
    const errPair = findPair("exact.png")!;
    // errPair.badge.offsetHeight=100, exact.png h=56 (56 <= 140 -> below: y=30 + 56 + 10 = 96)
    if (!errPair.badge.style.cssText.includes("top:96px")) return fail(`pending problem below: ${errPair.badge.style.cssText}`);
    imgRoomy.offsetHeight = 200;
    ctrl.setOwn([
      {
        path: "sub/pic.png",
        p: 0,
        text: "",
        problem: { lead: "Err", text: "Bad", actions: [] },
      },
    ]);
    const picErrPair = findPair("sub/pic.png")!;
    // picErrPair.badge.offsetHeight=100, roomy h=200 > 140 -> inside: y(50) + 200 - 100 - 13 = 137
    if (!picErrPair.badge.style.cssText.includes("top:137px")) return fail(`pending problem inside: ${picErrPair.badge.style.cssText}`);

    // 2. dark() toggle + setOthers() (precedence of own over others, clamped p=1, size=0 -> 0%, svg icon, basename)
    ctrl.dark(true);
    ctrl.setOwn([{ path: "sub/pic.png", p: 0.1, text: "mine", file: { type: "image/png" } as File }]);
    ctrl.setOthers({
      "sub/pic.png": { name: "Bob", login: "bob", got: 90, size: 100, until: 1 },
      "clip.mp4": { name: "Ada", login: "ada", got: 200, size: 100, until: 1 },
      "exact.png": { name: "Ada", login: "ada", got: 50, size: 0, until: 1 },
    });
    flushRaf();
    if (!layer.classList.contains("dark")) return fail("pending dark(true)");
    // Re-query current pairs
    const kids2 = layer.children as RoomEl[];
    const pairs2 = new Map<string, { ph: RoomEl; badge: RoomEl }>();
    for (let i = 0; i < kids2.length; i += 2) {
      const ph = kids2[i]!;
      const badge = kids2[i + 1]!;
      if (!pairs2.has(badge.dataset.path!)) pairs2.set(badge.dataset.path!, { ph, badge });
    }
    if (!pairs2.get("sub/pic.png")!.badge.innerHTML.includes("mine")) return fail("pending own wins over others");
    const clipPair = pairs2.get("clip.mp4")!;
    if (
      !clipPair.ph.className.includes("wait") ||
      !clipPair.ph.innerHTML.includes('<svg stroke-width="1.6" ') ||
      clipPair.badge.className !== "badge plain" ||
      !clipPair.badge.innerHTML.includes("100%") ||
      !clipPair.badge.innerHTML.includes("clip.mp4 · from Ada")
    )
      return fail(`pending others clip: ${clipPair.badge.innerHTML}`);
    if (!pairs2.get("exact.png")!.badge.innerHTML.includes("0%")) return fail("pending others size=0 -> 0%");

    // 3. Multi-element arrived(): imgRoomy AND imgDup share sub/pic.png; first load keeps picture until second loads (or 5000ms timer)!
    ctrl.arrived("sub/pic.png");
    if (![...timers.values()].every((t) => t.ms === 5000) || timers.size !== 2) return fail(`pending multi arrived timers=${timers.size}`);
    ctrl.setOwn([]);
    ctrl.setOthers({});
    flushRaf();
    const landedPair = findPair("sub/pic.png");
    if (!landedPair || !landedPair.ph.className.includes("landed") || !landedPair.ph.className.includes("idle") || !landedPair.badge.hidden)
      return fail(`pending landed+idle classes: ${landedPair?.ph.className}`);
    if (!eq(createdUrls.size, 1)) return fail("pending picture kept while 2 elements landed");
    imgRoomy.dispatch("load");
    if (!eq(createdUrls.size, 1)) return fail("pending picture kept while 1 element still landed");
    imgDup.dispatch("error");
    if (!eq(createdUrls.size, 0) || revokedUrls.length < 1) return fail("pending picture revoked when last landed finishes");
    // Finish remaining landed elements (from setOthers({}) -> arrived("clip.mp4"), arrived("exact.png"))
    videoEl.dispatch("load");
    imgExact.dispatch("load");
    flushRaf();

    // Arrived on path with NO matching DOM element drops immediately
    ctrl.setOwn([{ path: "ghost.png", p: 0.5, text: "g", file: { type: "image/png" } as File }]);
    ctrl.setOwn([]);
    ctrl.arrived("ghost.png");
    if (!eq(createdUrls.size, 0)) return fail("pending arrived with no DOM element drops immediately");

    // 4. missing images: error listener + ResizeObserver + load listener + disconnected ignored
    const fireDoc = (t: string, target: unknown) => {
      for (const l of [...(docListeners.get(t) ?? [])]) l.fn({ target });
    };
    const beforeResizeRaf = rafs.size;
    (resizeCb as (() => void) | null)?.(); // missing.size === 0 -> no queue
    if (rafs.size !== beforeResizeRaf) return fail("pending ResizeObserver with empty missing must not queue");
    fireDoc("error", videoEl); // not img -> ignored
    fireDoc("error", extImg); // not our base -> ignored
    fireDoc("error", imgMissingNoSize); // no width/height -> ignored
    fireDoc("error", imgMissing); // valid -> added to missing!
    flushRaf();
    if (!sheetText.includes("later.png")) return fail("pending missing image gets SVG placeholder");
    (resizeCb as (() => void) | null)?.(); // missing.size > 0 -> queues!
    if (rafs.size !== 1) return fail("pending ResizeObserver queues when missing non-empty");
    flushRaf();
    fireDoc("load", imgMissing); // removes from missing -> cleans up erga-pending!
    flushRaf();
    if (doc.querySelector("erga-pending") !== null) return fail("pending removes host when idle and empty");

    // 5. stop(): cleans up listeners, ResizeObserver, sheet, timers, rAF, URLs, and ignores subsequent calls
    ctrl.setOwn([{ path: "sub/pic.png", p: 0.2, text: "x", file: { type: "image/png" } as File }]);
    ctrl.arrived("sub/pic.png");
    ctrl.stop();
    if (
      !eq(resizeDisconnected, 1) ||
      !eq(docListeners.get("error")?.length ?? 0, 0) ||
      !eq(docListeners.get("load")?.length ?? 0, 0) ||
      !eq(sheetText, "") ||
      !eq(timers.size, 0) ||
      !eq(rafs.size, 0) ||
      !eq(createdUrls.size, 0)
    )
      return fail("pending stop cleanup");
    ctrl.setOwn([{ path: "sub/pic.png", p: 0.9, text: "after", file: { type: "image/png" } as File }]);
    ctrl.setOthers({ "clip.mp4": { name: "Ada", login: "ada", got: 1, size: 2, until: 1 } });
    ctrl.arrived("sub/pic.png");
    ctrl.dark(false);
    if (!eq(createdUrls.size, 0) || !eq(timers.size, 0) || !eq(rafs.size, 0)) return fail("pending stopped ignores calls");
  } finally {
    g.URL = origUrl;
  }

  return null;
}
