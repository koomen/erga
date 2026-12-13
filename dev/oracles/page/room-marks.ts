// Erga Oracle for Page Runtime room typing marks and peer carets (`page-runtime/room/marks.ts`): an agent's edit
// that plays as typing (what is hidden, how fast it shows, where the agent's caret is meanwhile), and the others'
// carets and selections as the page draws them: whose, on which text and where in it, also for a position that is
// in no text (a tag, the space between two blocks, past the end).
// Imported by dev/oracles/page/runtime-laws.ts.
//
// Survivors: 166 of the 183 faults that gaps.ts plants in marks.ts are caught.
//   - addedText's `toB > fromB` (1): a change that adds nothing has no text, and the test for text refuses it too.
//   - mapMarks' `if (!ed.typing.length) return` (1): mapping no typing gives no typing.
//   - `ed.win ?? window` (1): no history plays an edit in an editor that has no window of its own.
//   - `t.to - t.shown` in a step (1): the step is held at the edit's end either way (the outer `Math.min(t.to, …)`).
//   - A typing caret's `key`, and its `label` set to undefined (2): paintPeers reads no key, and an undefined label
//     is no label.
//   - paintMarks' `ed.headless || !doc` (1): differs only for a headless editor with a document; nothing plays there
//     (playTyping refuses), so no text is hidden, and paintPeers has its own guard.
//   - rangesIn's `if (!el) continue` (1): a block with no element has no text nodes either (the history that clears
//     the page's nodes), and each of those is skipped.
//   - `if (caretAt == null) continue` (1): with no block on the page coordsAtPos has no place either: no caret.
//   - visibleNear, a position exactly at an end (5): at the end of a text run the nearest end is that position
//     (2, line 184); the start of a block's content is in its text, and a block that ends or starts at the position
//     holds it in its tags: the branch before has taken each (3, lines 197 to 199).
//   - visibleNear's `if (!prev && !next) return null` (1): with neither, `return start` gives null as well.
//   - A tie (2, lines 189 and 205): no history's position is as far from one end as from the other.

import { ChangeSet, EditorState } from "@codemirror/state";
import { Arbitrary, Schema } from "effect";
import type { Peer } from "../../../contracts/page/editor.ts";
import { createCore } from "../../../page-runtime/room/core.ts";
import {
  bindUndoFeedback,
  mapMarks,
  paintMarks,
  playTyping,
  queuePaint,
  rangesIn,
  rgba,
  setPeers,
} from "../../../page-runtime/room/marks.ts";
import type { Mirror } from "../../../page-runtime/room/mirror.ts";
import * as M from "../../../shared/manuscript.ts";
import { mountSimEditor } from "./input-sim.ts";
import { defineOracle, differs, type Observation, pass } from "../index.ts";
import { saveGlobals } from "./room-timers.ts";

const obsOf = (trace: readonly Observation[], checkpoint: string) => trace.find((o) => o.checkpoint === checkpoint)?.value;

// ===========================================================================
// ORACLE 1: `marks.ts` (rgba, mapMarks, playTyping, queuePaint, paintMarks, rangesIn, setPeers)
// ===========================================================================

/** How wide the fake page draws one character. */
const CHAR_PX = 6;

class FakeMarkText {
  nodeType = 3;
  nodeValue: string;
  isConnected = true;
  parentElement: FakeMarkEl;
  /** Where the fake page draws its first character: each text node has a left of its own, each block a line. */
  left = 0;
  top = 0;
  constructor(text: string, parent: FakeMarkEl) {
    this.nodeValue = text;
    this.parentElement = parent;
  }
}

class FakeMarkEl {
  nodeType = 1;
  tagName: string;
  isConnected = true;
  parentElement: FakeMarkEl | null = null;
  children: (FakeMarkEl | FakeMarkText)[] = [];
  attrs = new Map<string, string>();
  style: { cssText: string } = { cssText: "" };
  title = "";
  private _text = "";
  rect = { left: 20, top: 30, right: 220, bottom: 50, width: 200, height: 20 };

  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }
  get textContent() {
    return this._text;
  }
  set textContent(v: string) {
    this._text = v;
    if (v === "") this.children = [];
  }
  append(...nodes: (FakeMarkEl | FakeMarkText)[]) {
    for (const n of nodes) {
      n.parentElement = this;
      this.children.push(n);
    }
  }
  remove() {
    this.isConnected = false;
    if (this.parentElement) {
      this.parentElement.children = this.parentElement.children.filter((c) => c !== this);
      this.parentElement = null;
    }
  }
  contains(node: unknown): boolean {
    return this === node || this.children.includes(node as FakeMarkEl | FakeMarkText);
  }
  setAttribute(k: string, v: string) {
    this.attrs.set(k, v);
  }
  getBoundingClientRect() {
    return this.rect;
  }
}

interface FakeRangeObj {
  startNode: unknown;
  startOffset: number;
  endNode: unknown;
  endOffset: number;
  setStart(n: unknown, o: number): void;
  setEnd(n: unknown, o: number): void;
  getClientRects(): { left: number; top: number; width: number; height: number }[];
}

class FakeHighlight {
  readonly ranges: unknown[];
  constructor(...ranges: unknown[]) {
    this.ranges = ranges;
  }
  add(r: unknown) {
    this.ranges.push(r);
  }
}

function makeFakeMarkEnv(opts: {
  html: string;
  headless: boolean;
  hidden: boolean;
  rendering: boolean;
  zeroCaretRect: boolean;
  zeroHeightRect: boolean;
  throwOnRange: boolean;
  disconnectSecondRun: boolean;
  /** A caret's rect on the window's first line: its top is 0, and as in a browser it has no width. */
  caretAtWindowTop?: boolean;
  /** A browser that has the highlights' registry, but no Highlight to put in it. */
  noHighlightConstructor?: boolean;
  /** An editor that has the page's document, but no window. */
  noWindow?: boolean;
}) {
  const analysis = M.analyzeHtml(opts.html);
  const domMap = new Map<M.SourceNode, FakeMarkEl | FakeMarkText>();
  const docEl = new FakeMarkEl("html");
  const texts: FakeMarkText[] = [];

  for (let ui = 0; ui < analysis.units.length; ui++) {
    const u = analysis.units[ui]!;
    const el = new FakeMarkEl(u.node.tag);
    el.rect = { left: 10 + ui * 10, top: 40 + ui * 30, right: 210 + ui * 10, bottom: 60 + ui * 30, width: 200, height: 20 };
    docEl.append(el);
    domMap.set(u.node, el);
    for (let ri = 0; ri < u.runs.length; ri++) {
      const r = u.runs[ri]!;
      const tn = new FakeMarkText(r.text, el);
      tn.left = 1000 * (texts.length + 1);
      tn.top = 25 + ui * 30;
      texts.push(tn);
      if (opts.disconnectSecondRun && ui === 0 && ri === 1) tn.isConnected = false;
      el.append(tn);
      domMap.set(r.node, tn);
    }
  }

  const highlights = new Map<string, FakeHighlight>();
  const intervals = new Map<number, { fn: () => void; ms: number; cleared: boolean }>();
  let nextIntervalId = 1;

  const doc = {
    hidden: opts.hidden,
    documentElement: docEl,
    createElement(tag: string) {
      // (As a browser: an element has a name.)
      if (!tag) throw new Error("createElement: no tag name");
      return new FakeMarkEl(tag);
    },
    createRange(): FakeRangeObj {
      const r: FakeRangeObj = {
        startNode: null,
        startOffset: 0,
        endNode: null,
        endOffset: 0,
        setStart(n, o) {
          if (opts.throwOnRange) throw new Error("range fail");
          r.startNode = n;
          r.startOffset = o;
        },
        setEnd(n, o) {
          if (opts.throwOnRange) throw new Error("range fail");
          r.endNode = n;
          r.endOffset = o;
        },
        getClientRects() {
          // A range is drawn where its text node is, CHAR_PX for each character; a caret (a collapsed range) has no width.
          const node = r.startNode as { left?: number; top?: number };
          const left = (node.left ?? 0) + r.startOffset * CHAR_PX,
            top = node.top ?? 0;
          if (r.startNode === r.endNode && r.startOffset === r.endOffset) {
            if (opts.zeroCaretRect) return [{ left: 0, top: 0, width: 0, height: 0 }];
            if (opts.zeroHeightRect) return [{ left, top, width: 0, height: 0 }];
            if (opts.caretAtWindowTop) return [{ left, top: 0, width: 0, height: 16 }];
            return [{ left, top, width: 0, height: 16 }];
          }
          return [{ left, top, width: (r.endOffset - r.startOffset) * CHAR_PX, height: 16 }];
        },
      };
      return r;
    },
  };

  const win = {
    document: doc,
    scrollX: 5,
    scrollY: 10,
    innerHeight: 300,
    CSS: { highlights },
    Highlight: opts.noHighlightConstructor ? undefined : FakeHighlight,
    setInterval(fn: () => void, ms: number) {
      const id = nextIntervalId++;
      intervals.set(id, { fn, ms, cleared: false });
      return id;
    },
  };

  const ed = createCore(
    {
      state: EditorState.create({ doc: opts.html }),
      ...(opts.noWindow ? {} : { win: win as unknown as Window }),
      headless: opts.headless,
    },
    null
  );
  ed.doc = doc as unknown as Document;
  ed.units = analysis.units;
  ed.tree = analysis.tree;
  ed.rendering = opts.rendering;
  ed.mirror = { nodeOf: (n: M.SourceNode) => domMap.get(n) } as unknown as Mirror;

  return { ed, doc, win, docEl, highlights, intervals, domMap, texts };
}

type MarkEnv = ReturnType<typeof makeFakeMarkEnv>;

/** A caret in a text as a person sees it: the text, with "|" where the caret is. */
const caretIn = (text: string, at: number) => `${text.slice(0, at)}|${text.slice(at)}`;
/** A stretch of a text: the text, with "[" and "]" around the stretch. */
const boxIn = (text: string, from: number, to: number) => `${text.slice(0, from)}[${text.slice(from, to)}]${text.slice(to)}`;

/** The text the fake page draws at a point of the page (not the window: the scroll is in it), and the offset in it. */
function textAt(env: MarkEnv, left: number, top: number): { text: string; at: number } | null {
  for (const t of env.texts) {
    const at = (left - env.win.scrollX - t.left) / CHAR_PX;
    if (top - env.win.scrollY === t.top && Number.isInteger(at) && at >= 0 && at <= t.nodeValue.length) return { text: t.nodeValue, at };
  }
  return null;
}

const px = (css: string, key: string) => Number(new RegExp(`(?:^|;)${key}:(-?[\\d.]+)px`).exec(css)?.[1]);

/**
 * What the page shows of the others, read off what is drawn: each caret (the name on it, its tooltip, an agent's
 * look, where it is in which text, its height and colour), each box of a selection (the text it is over), and how
 * many layers hold them. Null: nothing is drawn.
 */
function marksOf(env: MarkEnv) {
  const layer = env.ed.peerLayer as unknown as FakeMarkEl | null;
  if (!layer) return null;
  const carets: { name: string; title: string; agent: boolean; at: string; height: number; color: string }[] = [];
  const boxes: { over: string; height: number; bg: string }[] = [];
  for (const el of layer.children) {
    if (!(el instanceof FakeMarkEl)) continue;
    const css = el.style.cssText,
      at = textAt(env, px(css, "left"), px(css, "top"));
    if (el.tagName === "ERGA-PEER") {
      const label = el.children[0] as FakeMarkEl;
      carets.push({
        name: label.textContent,
        title: label.title,
        agent: el.attrs.has("data-agent"),
        at: at ? caretIn(at.text, at.at) : "nowhere",
        height: px(css, "height"),
        color: /--erga-peer:(.*)$/.exec(css)?.[1] ?? "",
      });
    } else {
      boxes.push({
        over: at ? boxIn(at.text, at.at, at.at + px(css, "width") / CHAR_PX) : "nowhere",
        height: px(css, "height"),
        bg: /background:(.*)$/.exec(css)?.[1] ?? "",
      });
    }
  }
  const layers = env.docEl.children.filter((c) => c instanceof FakeMarkEl && c.tagName === "ERGA-PEERS").length;
  return { carets, boxes, layers };
}

/** The stretches of text some ranges are over. */
const stretches = (ranges: readonly unknown[]) =>
  (ranges as FakeRangeObj[]).map((r) => boxIn((r.startNode as FakeMarkText).nodeValue, r.startOffset, r.endOffset));
/** The text the page hides while an agent's edit plays (not shown yet), or null: nothing is hidden. */
const hiddenOf = (env: MarkEnv) => {
  const h = env.highlights.get("erga-unshown");
  return h ? stretches(h.ranges) : null;
};

const MarksScenarioSchema = Schema.Struct({
  color: Schema.Literals(["#ff0080", "#1a2b3c", "#00ff00"]),
  alpha: Schema.Literals([0.18, 0.5]),
  mode: Schema.Literals([
    "undo",
    "typing-short-and-peers",
    "typing-long-budget",
    "typing-hidden-skip",
    "typing-headless-skip",
    "typing-whitespace-only",
    "peers-visible-near-branches",
    "peers-zero-height-and-zero-rect",
    "ranges-disconnected-and-throw",
    "peers-rendering-skip",
    "page-without-highlights-or-window",
  ]),
});

type MarksScenario = typeof MarksScenarioSchema.Type;

function refRgba(hex: string, alpha: number): string {
  const n = Number.parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

// A page with what a caret can be in or between: a space before the first block; a block with text, a part that is
// not for editing, and text again; markup between two blocks; two blocks that touch; a block with a long opening tag
// after a line break; a line break after the last block.
const MARKS_HTML = ` <p>Hi <span data-erga-noedit>NO</span> end</p>\n<!-- gap -->\n<p>Second</p><p class="third">Third</p>\n<p class="fourth">Fourth</p>\n`;
/** The text an agent types in the short history, and the agent's label on its caret. */
const TYPED = "Hello world from Erga agent typing demo!";
const BOT_LABEL = { label: "Bot · writing", title: "Ada's agent (Bot)" };
/** A short line at the end of a long page. */
const TAIL = "and a short line at the end";

defineOracle<MarksScenario>({
  id: "page.room-marks",
  owns: ["page-runtime/room/marks.ts"],
  law: {
    id: "room-marks-typing-highlights-and-peer-carets",
    statement:
      "rgba converts hex colors; mapMarks maps and prunes typing spans across edits; playTyping animates visible agent text additions via interval ticks (skipping headless/hidden/whitespace-only), 600 characters a second and at most 2 seconds an edit wherever it is in the page, and hides unshown ranges via CSS.highlights while replacing that agent's own peer caret; local input immediately updates the hidden words of a playing edit before the next frame. queuePaint coalesces rAF repaints and asks for one only when there is something to paint; rangesIn maps connected runs safely; setPeers draws selection boxes only on lines in view and redraws on scroll, agent/person carets at the selection's head on the right text, labels/tooltips, in one layer that comes back when the page drops it, and snaps positions outside text via visibleNear. Undo marks only the changed text or its deletion point and announces it once. An edit, expiry or leaving the page clears the marks.",
    authority: "page-runtime/room/marks.ts, page-runtime/room/change.ts",
  },
  arbitrary: Arbitrary.schema(MarksScenarioSchema),
  states: [
    "typing-animated",
    "typing-skipped",
    "typing-mapped-and-pruned",
    "queue-paint-coalesced",
    "peers-drawn-and-cleared",
    "visible-near-snapped",
  ],
  histories: {
    fixedSeeds: [0, 1],
    runs: 25,
    fixed: [
      {
        name: "undo",
        enters: ["typing-mapped-and-pruned"],
        history: { color: "#ff0080", alpha: 0.18, mode: "undo" },
      },
      {
        name: "typing-short-and-peers",
        enters: ["typing-animated", "typing-mapped-and-pruned", "queue-paint-coalesced", "peers-drawn-and-cleared"],
        history: { color: "#ff0080", alpha: 0.18, mode: "typing-short-and-peers" },
      },
      {
        name: "typing-long-budget",
        enters: ["typing-animated", "typing-mapped-and-pruned", "queue-paint-coalesced", "peers-drawn-and-cleared"],
        history: { color: "#1a2b3c", alpha: 0.5, mode: "typing-long-budget" },
      },
      {
        name: "typing-hidden-skip",
        enters: ["typing-skipped", "typing-mapped-and-pruned", "peers-drawn-and-cleared"],
        history: { color: "#00ff00", alpha: 0.18, mode: "typing-hidden-skip" },
      },
      {
        name: "typing-headless-skip",
        enters: ["typing-skipped", "typing-mapped-and-pruned"],
        history: { color: "#ff0080", alpha: 0.18, mode: "typing-headless-skip" },
      },
      {
        name: "typing-whitespace-only",
        enters: ["typing-skipped", "typing-mapped-and-pruned", "queue-paint-coalesced", "peers-drawn-and-cleared"],
        history: { color: "#1a2b3c", alpha: 0.18, mode: "typing-whitespace-only" },
      },
      {
        name: "peers-visible-near-branches",
        enters: ["typing-mapped-and-pruned", "peers-drawn-and-cleared", "visible-near-snapped"],
        history: { color: "#1a2b3c", alpha: 0.18, mode: "peers-visible-near-branches" },
      },
      {
        name: "peers-zero-height-and-zero-rect",
        enters: ["typing-mapped-and-pruned", "peers-drawn-and-cleared"],
        history: { color: "#00ff00", alpha: 0.5, mode: "peers-zero-height-and-zero-rect" },
      },
      {
        name: "ranges-disconnected-and-throw",
        enters: ["typing-mapped-and-pruned", "peers-drawn-and-cleared"],
        history: { color: "#ff0080", alpha: 0.18, mode: "ranges-disconnected-and-throw" },
      },
      {
        name: "peers-rendering-skip",
        enters: ["typing-mapped-and-pruned", "queue-paint-coalesced", "peers-drawn-and-cleared"],
        history: { color: "#1a2b3c", alpha: 0.5, mode: "peers-rendering-skip" },
      },
      {
        name: "page-without-highlights-or-window",
        enters: ["typing-mapped-and-pruned", "peers-drawn-and-cleared"],
        history: { color: "#00ff00", alpha: 0.18, mode: "page-without-highlights-or-window" },
      },
    ],
  },
  model: (h) => {
    // A caret as marksOf reads it: a person's (the name on it), or the agent's (its label, its tooltip, an agent's look).
    const person = (name: string, at: string, color: string = h.color) => ({ name, title: "", agent: false, at, height: 16, color });
    const bot = (at: string) => ({ name: BOT_LABEL.label, title: BOT_LABEL.title, agent: true, at, height: 16, color: h.color });
    // The short history: Ada has "ello " selected, her caret after it; Bot's own caret is after "Hello w".
    const ada = person("Ada", caretIn(TYPED, 6), "#00aa00");
    const adaBox = { over: boxIn(TYPED, 1, 6), height: 16, bg: "rgba(0, 170, 0, 0.18)" };
    const atRest = { carets: [ada, bot(caretIn(TYPED, 7))], boxes: [adaBox], layers: 1 };
    const box = (over: string) => ({ over, height: 16, bg: refRgba(h.color, 0.18) });
    return {
      rgbaVal: refRgba(h.color, h.alpha),
      mapMarksKept: { from: 12, to: 22, shown: 16 },
      mapMarksPrunedEmpty: 0,
      modeResult:
        h.mode === "typing-short-and-peers"
          ? {
              before: atRest,
              stepMs: 33,
              oneTimer: true,
              // Two edits of Bot play (40 characters, and "Hi" at the same place): all of both is hidden, Bot's caret
              // is where each has got to (the start) in place of its own, and Ada's marks stay.
              playing: {
                hidden: [boxIn(TYPED, 0, 40), boxIn(TYPED, 0, 2)],
                marks: { carets: [ada, bot(caretIn(TYPED, 0)), bot(caretIn(TYPED, 0))], boxes: [adaBox], layers: 1 },
              },
              // One step shows 20 characters (600 a second, a step of 33 ms): the short edit is done.
              afterOneStep: {
                hidden: [boxIn(TYPED, 20, 40)],
                marks: { carets: [ada, bot(caretIn(TYPED, 20))], boxes: [adaBox], layers: 1 },
              },
              steps: 2,
              // The end: the timer is stopped once, nothing is hidden, Bot's own caret is back.
              done: { timer: 0, stopped: 1, hidden: null, marks: atRest },
              redrawnAfterLayerDropped: atRest,
              queued: { twiceInOneFrame: 1, afterThatFrame: 1 },
              clearedLayerNull: true,
            }
          : h.mode === "typing-long-budget"
            ? {
                queuedWhilePlaying: 1,
                // 3000 characters in at most 2 seconds: 50 a step, 60 steps of 33 ms.
                firstStepShows: 50,
                typingCaret: { name: "Scribe", title: "", agent: true },
                steps: 60,
                done: { timer: 0, hidden: null },
                // 27 characters far down the page play as at its top: 20 a step.
                tailSteps: 2,
                queuedWithNothing: 0,
              }
            : h.mode === "typing-hidden-skip" || h.mode === "typing-headless-skip" || h.mode === "typing-whitespace-only"
              ? { startedTimer: false, typingLen: 0, queuedWithNothing: 0, peersDrawn: h.mode !== "typing-headless-skip" }
              : h.mode === "peers-visible-near-branches"
                ? {
                    marks: {
                      carets: [
                        // A selection's caret is at its head, whichever way it was made.
                        person("Ada", " e|nd"),
                        person("Eve", "S|econd"),
                        // In a tag inside the block, or in a part not for editing: the nearest end of a text run.
                        bot("Hi |"),
                        person("Noe", "| end"),
                        // In text: there.
                        person("In", "H|i "),
                        // In the block's opening tag: the start of its text; in its closing tag: the end.
                        person("Open", "|Hi "),
                        person("Close", " end|"),
                        // Outside every block: the nearer of the end of the text before and the start of the text after.
                        person("Lead", "|Hi "),
                        person("Mid1", " end|"),
                        person("Mid2", "|Second"),
                        // Where two blocks touch: the end of the first. At the first character of an opening tag: that block.
                        person("Touch", "Second|"),
                        person("Edge", "|Fourth"),
                        // Past the end of the source: the end of the last text.
                        person("End", "Fourth|"),
                      ],
                      // Ada's selection starts where "Hi " ends (no box on it) and covers part of two texts; Eve's is in one.
                      boxes: [box("[NO]"), box("[ e]nd"), box("S[eco]nd")],
                      layers: 1,
                    },
                    inView: [1, 2, 3],
                    layoutReadsAfterWrite: false,
                    waitForFrame: [true, true],
                    hiddenBeforeFrame: [" trails", " trails", null],
                    noUnitsCaretCount: 0,
                    clearedLayerNull: true,
                  }
                : h.mode === "peers-zero-height-and-zero-rect"
                  ? { zeroHeight: [18], allZero: [], windowTop: [16] }
                  : h.mode === "ranges-disconnected-and-throw"
                    ? {
                        noDoc: [],
                        partOfEachRun: ["a[b]", "[c]d"],
                        touchedAtItsEnd: ["[c]d"],
                        disconnectedSkipped: ["[ab]"],
                        throwReturnsEmpty: [],
                      }
                    : h.mode === "peers-rendering-skip"
                      ? { renderingSkipsPaint: true, queuedOnceLoaded: 1, drawnOnceLoaded: ["H|i"] }
                      : h.mode === "undo"
                        ? {
                            restored: ["Undo. Restored “bc”.", ["a[b]", "[c]d"], null, 1200],
                            edited: ["", [], null, null],
                            removed: ["Undo. Removed “x”.", [], "a|b", 1200],
                            expired: ["", [], null, null],
                            fallback: ["Undo. Restored “bc”.", [], "a|b", 1200],
                            stopped: [null, [], null, null],
                          }
                        : { noHighlight: { hidden: null, carets: ["Ada", BOT_LABEL.label] }, noWindowDrawn: false },
    };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive(h, observe) {
        const saved = saveGlobals(["setTimeout", "clearTimeout", "clearInterval", "requestAnimationFrame", "__ergaTimescale"]);
        const rafQueue: (() => void)[] = [];
        let clearedIntervals: number[] = [];
        try {
          // (The speed of an agent's typing is told at a person's pace.)
          saved.set("__ergaTimescale", 1);
          saved.set("requestAnimationFrame", (fn: () => void) => {
            rafQueue.push(fn);
            return rafQueue.length;
          });
          const rgbaVal = rgba(h.color, h.alpha);

          // Test mapMarks: empty no-op, shift & clamp, and full deletion pruning
          const mapEnv = makeFakeMarkEnv({
            html: MARKS_HTML,
            headless: true,
            hidden: false,
            rendering: false,
            zeroCaretRect: false,
            zeroHeightRect: false,
            throwOnRange: false,
            disconnectSecondRun: false,
          });
          const agentAuthor = { name: "Bot", color: h.color, label: BOT_LABEL };
          mapMarks(mapEnv.ed, ChangeSet.empty(MARKS_HTML.length));
          mapEnv.ed.typing = [{ from: 10, to: 20, shown: 14, author: agentAuthor }];
          mapMarks(mapEnv.ed, ChangeSet.of({ from: 0, to: 0, insert: "ab" }, MARKS_HTML.length));
          const mapMarksKept = {
            from: mapEnv.ed.typing[0]!.from,
            to: mapEnv.ed.typing[0]!.to,
            shown: mapEnv.ed.typing[0]!.shown,
          };
          mapMarks(mapEnv.ed, ChangeSet.of({ from: 5, to: 30, insert: "" }, MARKS_HTML.length + 2));
          const mapMarksPrunedEmpty = mapEnv.ed.typing.length;
          observe("reach", "typing-mapped-and-pruned");

          const installClearInterval = (intervals: Map<number, { fn: () => void; ms: number; cleared: boolean }>) => {
            clearedIntervals = [];
            saved.set("clearInterval", (id: number) => {
              clearedIntervals.push(id);
              const entry = intervals.get(id);
              if (entry) entry.cleared = true;
            });
          };

          let modeResult: Record<string, unknown> = {};
          // A page that is drawn, in a window that shows, with every text node there.
          const plain = {
            headless: false,
            hidden: false,
            rendering: false,
            zeroCaretRect: false,
            zeroHeightRect: false,
            throwOnRange: false,
            disconnectSecondRun: false,
          };
          let nextKey = 100;
          const person = (name: string, anchor: number, head: number | null = null): Peer => ({
            key: nextKey++,
            name,
            color: h.color,
            anchor,
            head,
            agent: false,
          });

          if (h.mode === "undo") {
            const timers = new Map<number, { fn: () => void; delay: number }>();
            let id = 0;
            saved.set("setTimeout", (fn: () => void, delay: number) => {
              timers.set(++id, { fn, delay });
              return id;
            });
            saved.set("clearTimeout", (n: number) => timers.delete(n));
            const result = (env: MarkEnv) => {
              const part = (tag: string) => env.docEl.children.find((e): e is FakeMarkEl => e instanceof FakeMarkEl && e.tagName === tag);
              const point = part("ERGA-UNDO-POINT")?.style.cssText;
              const at = point && textAt(env, px(point, "left"), px(point, "top"));
              return [
                part("ERGA-UNDO-STATUS")?.textContent ?? null,
                stretches(env.highlights.get("erga-undo")?.ranges ?? []),
                at ? caretIn(at.text, at.at) : null,
                timers.get(id)?.delay ?? null,
              ];
            };
            // Restoring b and c on either side of a tag paints only those two letters.
            const html = "<p>ab<b>cd</b></p>";
            const before = "<p>ad</p>";
            const insert = ChangeSet.of(
              [
                { from: 4, insert: "b<b>c" },
                { from: 5, insert: "</b>" },
              ],
              before.length
            );
            const env = makeFakeMarkEnv({ ...plain, html });
            bindUndoFeedback(env.ed);
            env.ed.undoFeedback!.prepare(insert)();
            const restored = result(env);
            mapMarks(env.ed, ChangeSet.of({ from: 4, insert: "!" }, html.length));
            const edited = result(env);
            const old = "<p>axb<b>cd</b></p>";
            const current = env.ed.units;
            env.ed.units = M.analyzeHtml(old).units;
            const show = env.ed.undoFeedback!.prepare(ChangeSet.of({ from: 4, to: 5 }, old.length));
            env.ed.units = current;
            show();
            const removed = result(env);
            timers.get(id)?.fn();
            const expired = result(env);
            const plainBrowser = makeFakeMarkEnv({ ...plain, html, noHighlightConstructor: true });
            bindUndoFeedback(plainBrowser.ed);
            plainBrowser.ed.undoFeedback!.prepare(insert)();
            const fallback = result(plainBrowser);
            for (const f of plainBrowser.ed.cleanup) f();
            const stopped = result(plainBrowser);
            modeResult = { restored, edited, removed, expired, fallback, stopped };
          } else if (h.mode === "typing-short-and-peers") {
            const env = makeFakeMarkEnv({ ...plain, html: `<p>${TYPED}</p>` });
            installClearInterval(env.intervals);
            const peers: Peer[] = [
              { key: 1, name: "Ada", color: "#00aa00", anchor: 4, head: 9, agent: false },
              { key: 2, name: "Bot", color: h.color, anchor: 10, head: null, agent: true, label: agentAuthor.label },
            ];
            setPeers(env.ed, peers);
            const before = marksOf(env);
            playTyping(env.ed, ChangeSet.of({ from: 3, to: 3, insert: TYPED }, 7), agentAuthor);
            const entry = env.intervals.get(env.ed.typingTimer)!;
            // A second edit while the first plays: the same timer plays both.
            playTyping(env.ed, ChangeSet.of({ from: 3, to: 3, insert: "Hi" }, 7), agentAuthor);
            const oneTimer = env.intervals.size === 1;
            paintMarks(env.ed);
            const playing = { hidden: hiddenOf(env), marks: marksOf(env) };
            entry.fn();
            const afterOneStep = { hidden: hiddenOf(env), marks: marksOf(env) };
            let steps = 1;
            for (; steps < 20 && !entry.cleared; steps++) entry.fn();
            const done = { timer: env.ed.typingTimer, stopped: clearedIntervals.length, hidden: hiddenOf(env), marks: marksOf(env) };
            // A page made afresh drops the layer: the next paint puts the marks back on the page.
            (env.ed.peerLayer as unknown as FakeMarkEl).remove();
            paintMarks(env.ed);
            const redrawnAfterLayerDropped = marksOf(env);
            // Two asks for a paint before the frame: one paint. After that frame, an ask queues again.
            rafQueue.length = 0;
            queuePaint(env.ed);
            queuePaint(env.ed);
            const twiceInOneFrame = rafQueue.length;
            rafQueue.shift()!();
            queuePaint(env.ed);
            const afterThatFrame = rafQueue.length;
            observe("reach", "queue-paint-coalesced");
            setPeers(env.ed, []);
            const clearedLayerNull = env.ed.peerLayer === null;
            observe("reach", "typing-animated");
            observe("reach", "peers-drawn-and-cleared");
            modeResult = {
              before,
              stepMs: entry.ms,
              oneTimer,
              playing,
              afterOneStep,
              steps,
              done,
              redrawnAfterLayerDropped,
              queued: { twiceInOneFrame, afterThatFrame },
              clearedLayerNull,
            };
          } else if (h.mode === "typing-long-budget") {
            const longText = "word ".repeat(600);
            const html = `<p>${longText}</p><p>${TAIL}</p>`;
            const env = makeFakeMarkEnv({ ...plain, html });
            installClearInterval(env.intervals);
            // (An agent with no label: its name is on its caret.)
            const scribe = { name: "Scribe", color: h.color };
            playTyping(env.ed, ChangeSet.of({ from: 3, to: 3, insert: longText }, html.length - longText.length), scribe);
            // An edit that plays, on a page with no caret drawn yet, is something to paint.
            rafQueue.length = 0;
            queuePaint(env.ed);
            const queuedWhilePlaying = rafQueue.length;
            rafQueue.shift()?.();
            const entry = env.intervals.get(env.ed.typingTimer)!;
            entry.fn();
            const firstStepShows = (env.highlights.get("erga-unshown")?.ranges[0] as FakeRangeObj | undefined)?.startOffset;
            const caret = marksOf(env)?.carets[0];
            let steps = 1;
            for (; steps < 100 && !entry.cleared; steps++) entry.fn();
            const done = { timer: env.ed.typingTimer, hidden: hiddenOf(env) };
            // A short edit far down the page.
            const tailFrom = env.ed.units[1]!.contentFrom;
            playTyping(env.ed, ChangeSet.of({ from: tailFrom, to: tailFrom, insert: TAIL }, html.length - TAIL.length), scribe);
            const tail = env.intervals.get(env.ed.typingTimer)!;
            let tailSteps = 0;
            for (; tailSteps < 100 && !tail.cleared; tailSteps++) tail.fn();
            // Nothing plays, nobody else is here, no layer is on the page: nothing to paint.
            rafQueue.length = 0;
            queuePaint(env.ed);
            observe("reach", "queue-paint-coalesced");
            observe("reach", "typing-animated");
            observe("reach", "peers-drawn-and-cleared");
            modeResult = {
              queuedWhilePlaying,
              firstStepShows,
              typingCaret: caret && { name: caret.name, title: caret.title, agent: caret.agent },
              steps,
              done,
              tailSteps,
              queuedWithNothing: rafQueue.length,
            };
          } else if (h.mode === "typing-hidden-skip" || h.mode === "typing-headless-skip" || h.mode === "typing-whitespace-only") {
            const html = "<p>   hello</p>";
            const env = makeFakeMarkEnv({
              ...plain,
              html,
              headless: h.mode === "typing-headless-skip",
              hidden: h.mode === "typing-hidden-skip",
            });
            installClearInterval(env.intervals);
            const cs =
              h.mode === "typing-whitespace-only"
                ? ChangeSet.of({ from: 3, to: 3, insert: "   " }, 11)
                : ChangeSet.of({ from: 6, to: 6, insert: "hello" }, 9);
            playTyping(env.ed, cs, agentAuthor);
            rafQueue.length = 0;
            queuePaint(env.ed);
            const queuedWithNothing = rafQueue.length;
            // Someone's caret: a page out of sight still has it (only the typing does not play); a headless editor draws none.
            setPeers(env.ed, [person("Ada", 7)]);
            if (h.mode === "typing-whitespace-only") {
              observe("reach", "queue-paint-coalesced");
              observe("reach", "peers-drawn-and-cleared");
            } else if (h.mode === "typing-hidden-skip") {
              observe("reach", "peers-drawn-and-cleared");
            }
            observe("reach", "typing-skipped");
            modeResult = {
              startedTimer: env.ed.typingTimer > 0,
              typingLen: env.ed.typing.length,
              queuedWithNothing,
              peersDrawn: marksOf(env) !== null,
            };
          } else if (h.mode === "peers-visible-near-branches") {
            const env = makeFakeMarkEnv({ ...plain, html: MARKS_HTML });
            const [u0, u1, , u3] = env.ed.units as [M.Unit, M.Unit, M.Unit, M.Unit];
            const [hi, no, end] = u0.runs as [M.TextRun, M.TextRun, M.TextRun];
            const peers: Peer[] = [
              // Two selections: from the end of "Hi " into " end", and backwards in "Second".
              person("Ada", hi.to, end.from + 2),
              person("Eve", u1.contentFrom + 4, u1.contentFrom + 1),
              // An agent's caret in the tag of the part that is not for editing; a person's in that part's text.
              { key: 2, name: "Bot", color: h.color, anchor: hi.to + 1, head: null, agent: true, label: agentAuthor.label },
              person("Noe", no.from + 1),
              person("In", hi.from + 1),
              // In the first block's opening tag, and in its closing tag.
              person("Open", u0.from + 1),
              person("Close", u0.to - 2),
              // Before the first block; between two blocks, nearer the first, then nearer the second.
              person("Lead", 0),
              person("Mid1", u0.to + 2),
              person("Mid2", u1.from - 3),
              // Where the second block ends and the third starts; at the first character of the fourth's opening tag.
              person("Touch", u1.to),
              person("Edge", u3.from),
              // Past the end of the source.
              person("End", 999),
            ];
            let layoutReadsAfterWrite = false;
            const [a, b, c, d] = env.texts;
            const top = d.top;
            Object.defineProperty(d, "top", {
              configurable: true,
              get() {
                layoutReadsAfterWrite ||= !!env.ed.peerLayer?.children.length;
                return top;
              },
            });
            setPeers(env.ed, peers);
            Object.defineProperty(d, "top", { value: top, writable: true });
            const marks = marksOf(env);

            // A selection can cover thousands of lines. Only draw the part in the window.
            // Text can appear in any order. Include lines that straddle either edge.
            a.top = -1200;
            b.top = -16;
            c.top = -15;
            d.top = env.win.innerHeight;
            paintMarks(env.ed);
            const inView = [marksOf(env)!.boxes.length];
            d.top = env.win.innerHeight - 1;
            queuePaint(env.ed);
            rafQueue.shift()!();
            inView.push(marksOf(env)!.boxes.length);
            b.top = 10;
            paintMarks(env.ed);
            inView.push(marksOf(env)!.boxes.length);

            // Also test visibleNear when no unit has an element -> returns null (0 carets)
            env.domMap.clear();
            paintMarks(env.ed);
            const noUnitsCaretCount = marksOf(env)?.carets.length;

            setPeers(env.ed, []);
            observe("reach", "visible-near-snapped");
            observe("reach", "peers-drawn-and-cleared");
            // A burst of input should change the text before measuring another reader's selection.
            const { page, win } = mountSimEditor("<body><p>One</p><p>Two</p></body>");
            const other = page.core.units[1];
            page.core.peers = [person("Eve", other.contentFrom, other.contentTo)];
            rafQueue.length = 0;
            for (const insert of ["x", "y"])
              page.host.dispatch({ changes: { from: page.core.units[0].contentTo, insert }, userEvent: "input.type" }, "own");
            const waiting = rafQueue.length === 1 && !page.core.peerLayer && page.state.doc.toString().includes("Onexy");
            rafQueue.shift()?.();
            const waitForFrame = [waiting, !!page.core.peerLayer];

            // While an agent is typing, a local key shifts the still-hidden words.
            // Inspect the actual highlight before any animation frame or typing tick.
            Object.assign(win, { Highlight: FakeHighlight, setInterval: () => 1 });
            const pending = " trails";
            const { contentFrom, contentTo } = page.core.units[1];
            page.applyExternal(ChangeSet.of({ from: contentTo, insert: pending }, page.state.doc.length), agentAuthor);
            const hidden = () => (win.CSS.highlights.get("erga-unshown") as FakeHighlight | undefined)?.ranges.join("") ?? null;
            const hiddenBeforeFrame = [hidden()];
            page.host.dispatch({ changes: { from: contentFrom, insert: "Only " }, userEvent: "input.type" }, "own");
            hiddenBeforeFrame.push(hidden());
            const to = page.core.units[1].contentTo;
            page.host.dispatch({ changes: { from: to - pending.length, to }, userEvent: "delete.selection" }, "own");
            hiddenBeforeFrame.push(hidden());
            modeResult = {
              marks,
              inView,
              layoutReadsAfterWrite,
              waitForFrame,
              hiddenBeforeFrame,
              noUnitsCaretCount,
              clearedLayerNull: env.ed.peerLayer === null,
            };
          } else if (h.mode === "peers-zero-height-and-zero-rect") {
            // A caret's rect with no height gets one; one that is nothing at all (all zero) is not drawn; one on the
            // window's first line (top 0, no width) is.
            const heights = (opts: { zeroHeightRect?: boolean; zeroCaretRect?: boolean; caretAtWindowTop?: boolean }) => {
              const env = makeFakeMarkEnv({ ...plain, html: "<p>Hi</p>", ...opts });
              setPeers(env.ed, [person("Ada", 4)]);
              return marksOf(env)?.carets.map((c) => c.height);
            };
            observe("reach", "peers-drawn-and-cleared");
            modeResult = {
              zeroHeight: heights({ zeroHeightRect: true }),
              allZero: heights({ zeroCaretRect: true }),
              windowTop: heights({ caretAtWindowTop: true }),
            };
          } else if (h.mode === "ranges-disconnected-and-throw") {
            const envNoDoc = makeFakeMarkEnv({ ...plain, html: MARKS_HTML });
            envNoDoc.ed.doc = null;
            const noDoc = stretches(rangesIn(envNoDoc.ed, 0, MARKS_HTML.length));

            // "<p>ab<b>cd</b></p>": "ab" is at 3 to 5 of the source, "cd" at 8 to 10.
            const envTwo = makeFakeMarkEnv({ ...plain, html: "<p>ab<b>cd</b></p>" });
            const partOfEachRun = stretches(rangesIn(envTwo.ed, 4, 9));
            // (From the end of "ab": no range on "ab", not even an empty one.)
            const touchedAtItsEnd = stretches(rangesIn(envTwo.ed, 5, 9));

            const envDisc = makeFakeMarkEnv({ ...plain, html: "<p>ab<b>cd</b></p>", disconnectSecondRun: true });
            const disconnectedSkipped = stretches(rangesIn(envDisc.ed, 0, 16));

            const envThrow = makeFakeMarkEnv({ ...plain, html: "<p>ab</p>", throwOnRange: true });
            const throwReturnsEmpty = stretches(rangesIn(envThrow.ed, 0, 9));
            observe("reach", "peers-drawn-and-cleared");
            modeResult = { noDoc, partOfEachRun, touchedAtItsEnd, disconnectedSkipped, throwReturnsEmpty };
          } else if (h.mode === "peers-rendering-skip") {
            const envRend = makeFakeMarkEnv({ ...plain, html: "<p>Hi</p>", rendering: true });
            setPeers(envRend.ed, [person("Ada", 4)]);
            paintMarks(envRend.ed);
            const renderingSkipsPaint = envRend.ed.peerLayer === null;
            // The page is loaded again: the caret set meanwhile is something to paint, and the frame draws it.
            envRend.ed.rendering = false;
            rafQueue.length = 0;
            queuePaint(envRend.ed);
            const queuedOnceLoaded = rafQueue.length;
            rafQueue.shift()?.();
            observe("reach", "queue-paint-coalesced");
            observe("reach", "peers-drawn-and-cleared");
            modeResult = { renderingSkipsPaint, queuedOnceLoaded, drawnOnceLoaded: marksOf(envRend)?.carets.map((c) => c.at) };
          } else {
            // A browser with no Highlight: the text that waits is not hidden, and the carets are drawn all the same.
            const envOld = makeFakeMarkEnv({ ...plain, html: `<p>${TYPED}</p>`, noHighlightConstructor: true });
            installClearInterval(envOld.intervals);
            setPeers(envOld.ed, [person("Ada", 4)]);
            playTyping(envOld.ed, ChangeSet.of({ from: 3, to: 3, insert: TYPED }, 7), agentAuthor);
            paintMarks(envOld.ed);
            const noHighlight = { hidden: hiddenOf(envOld), carets: marksOf(envOld)?.carets.map((c) => c.name) };
            // An editor with the page's document but no window draws nothing.
            const envNoWin = makeFakeMarkEnv({ ...plain, html: "<p>Hi</p>", noWindow: true });
            setPeers(envNoWin.ed, [person("Ada", 4)]);
            paintMarks(envNoWin.ed);
            observe("reach", "peers-drawn-and-cleared");
            modeResult = { noHighlight, noWindowDrawn: envNoWin.ed.peerLayer !== null };
          }

          observe("out", { rgbaVal, mapMarksKept, mapMarksPrunedEmpty, modeResult });
        } finally {
          saved.restore();
        }
      },
    },
  ],
  check: (_h, trace, exp) =>
    differs("room-marks-typing-highlights-and-peer-carets", "out", obsOf(trace, "out"), exp, "room marks diverged") ?? pass,
  calibrations: [
    {
      name: "rgba-red-channel-corrupted-caught",
      law: "room-marks-typing-highlights-and-peer-carets",
      difference: "diverged",
      history: "typing-short-and-peers",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "out"
            ? { checkpoint: o.checkpoint, value: { ...(o.value as Record<string, unknown>), rgbaVal: "rgba(0, 0, 128, 0.18)" } }
            : o
        ),
    },
  ],
  determinism: true,
});
