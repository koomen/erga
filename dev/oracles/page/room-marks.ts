// Erga Oracle for Page Runtime room typing marks and peer carets (`page-runtime/room/marks.ts`).

import { ChangeSet, EditorState } from "@codemirror/state";
import { Arbitrary, Schema } from "effect";
import type { Peer } from "../../../contracts/page/editor.ts";
import { createCore } from "../../../page-runtime/room/core.ts";
import { mapMarks, paintMarks, playTyping, queuePaint, rangesIn, rgba, setPeers } from "../../../page-runtime/room/marks.ts";
import type { Mirror } from "../../../page-runtime/room/mirror.ts";
import * as M from "../../../shared/manuscript.ts";
import { defineOracle, differs, type Observation, pass } from "../index.ts";
import { saveGlobals } from "./room-helpers.ts";

const obsOf = (trace: readonly Observation[], checkpoint: string) => trace.find((o) => o.checkpoint === checkpoint)?.value;

// ===========================================================================
// ORACLE 1: `marks.ts` (rgba, mapMarks, playTyping, queuePaint, paintMarks, rangesIn, setPeers)
// ===========================================================================

class FakeMarkText {
  nodeType = 3;
  nodeValue: string;
  isConnected = true;
  parentElement: FakeMarkEl;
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
}) {
  const analysis = M.analyzeHtml(opts.html);
  const domMap = new Map<M.SourceNode, FakeMarkEl | FakeMarkText>();
  const docEl = new FakeMarkEl("html");

  for (let ui = 0; ui < analysis.units.length; ui++) {
    const u = analysis.units[ui]!;
    const el = new FakeMarkEl(u.node.tag);
    el.rect = { left: 10 + ui * 10, top: 40 + ui * 30, right: 210 + ui * 10, bottom: 60 + ui * 30, width: 200, height: 20 };
    docEl.append(el);
    domMap.set(u.node, el);
    for (let ri = 0; ri < u.runs.length; ri++) {
      const r = u.runs[ri]!;
      const tn = new FakeMarkText(r.text, el);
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
          if (r.startNode === r.endNode && r.startOffset === r.endOffset) {
            if (opts.zeroCaretRect) return [{ left: 0, top: 0, width: 0, height: 0 }];
            if (opts.zeroHeightRect) return [{ left: 15, top: 25, width: 0, height: 0 }];
            return [{ left: 15 + r.startOffset * 6, top: 25, width: 2, height: 16 }];
          }
          return [{ left: 15 + r.startOffset * 6, top: 25, width: Math.max(4, (r.endOffset - r.startOffset) * 6), height: 16 }];
        },
      };
      return r;
    },
  };

  const win = {
    document: doc,
    scrollX: 5,
    scrollY: 10,
    CSS: { highlights },
    Highlight: FakeHighlight,
    setInterval(fn: () => void, ms: number) {
      const id = nextIntervalId++;
      intervals.set(id, { fn, ms, cleared: false });
      return id;
    },
  };

  const ed = createCore(
    {
      state: EditorState.create({ doc: opts.html }),
      win: win as unknown as Window,
      headless: opts.headless,
    },
    null
  );
  ed.doc = doc as unknown as Document;
  ed.units = analysis.units;
  ed.tree = analysis.tree;
  ed.rendering = opts.rendering;
  ed.mirror = { nodeOf: (n: M.SourceNode) => domMap.get(n) } as unknown as Mirror;

  return { ed, doc, win, docEl, highlights, intervals, domMap };
}

const MarksScenarioSchema = Schema.Struct({
  color: Schema.Literals(["#ff0080", "#1a2b3c", "#00ff00"]),
  alpha: Schema.Literals([0.18, 0.5]),
  mode: Schema.Literals([
    "typing-short-and-peers",
    "typing-long-budget",
    "typing-hidden-skip",
    "typing-headless-skip",
    "typing-whitespace-only",
    "peers-visible-near-branches",
    "peers-zero-height-and-zero-rect",
    "ranges-disconnected-and-throw",
    "peers-rendering-skip",
  ]),
});

type MarksScenario = typeof MarksScenarioSchema.Type;

function refRgba(hex: string, alpha: number): string {
  const n = Number.parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

// Rich HTML exercising multiple units, inline tags, non-editable span, and inter-block gap:
// "<p>Hi <span data-erga-noedit>NO</span> end</p>   <p>Second</p>"
const MARKS_HTML = `<p>Hi <span data-erga-noedit>NO</span> end</p>   <p>Second</p>`;

defineOracle<MarksScenario>({
  id: "page.room-marks",
  owns: ["page-runtime/room/marks.ts"],
  law: {
    id: "room-marks-typing-highlights-and-peer-carets",
    statement:
      "rgba converts hex colors; mapMarks maps and prunes typing spans across edits; playTyping animates visible agent text additions via interval ticks (skipping headless/hidden/whitespace-only) and hides unshown ranges via CSS.highlights while replacing that agent's own peer caret; queuePaint coalesces rAF repaints; rangesIn maps connected runs safely; setPeers renders selection rects, agent/person carets, labels/tooltips, and snaps positions outside text via visibleNear.",
    authority: "page-runtime/room/marks.ts",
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
        enters: ["typing-mapped-and-pruned"],
        history: { color: "#1a2b3c", alpha: 0.5, mode: "peers-rendering-skip" },
      },
    ],
  },
  model: (h) => ({
    rgbaVal: refRgba(h.color, h.alpha),
    mapMarksKept: { from: 12, to: 22, shown: 16 },
    mapMarksPrunedEmpty: 0,
    modeResult:
      h.mode === "typing-short-and-peers"
        ? {
            startedTimer: true,
            dedupedSecondTimer: true,
            midHighlightPresent: true,
            midAgentDedupedCount: 3, // 1 human + 2 typing entries for Bot (original agent peer suppressed!)
            finishedTimerCleared: true,
            endHighlightPresent: false,
            endPeerCount: 2, // 1 human + 1 real agent peer
            rafCoalesced: 1,
            clearedLayerNull: true,
          }
        : h.mode === "typing-long-budget"
          ? {
              startedTimer: true,
              ticksToFinishUnder65: true,
              finishedTimerCleared: true,
              endHighlightPresent: false,
            }
          : h.mode === "typing-hidden-skip" || h.mode === "typing-headless-skip" || h.mode === "typing-whitespace-only"
            ? { startedTimer: false, typingLen: 0 }
            : h.mode === "peers-visible-near-branches"
              ? {
                  caretCount: 7,
                  selCount: 1,
                  selBg: refRgba(h.color, 0.18),
                  agentHasAttr: true,
                  agentLabelText: "Bot · writing",
                  agentTitle: "Ada's agent (Bot)",
                  noUnitsCaretCount: 0,
                  clearedLayerNull: true,
                }
              : h.mode === "peers-zero-height-and-zero-rect"
                ? {
                    fallbackHeight18: true,
                    zeroRectSkipped: true,
                  }
                : h.mode === "ranges-disconnected-and-throw"
                  ? {
                      noDocEmpty: 0,
                      disconnectedSkipsOne: 1,
                      throwReturnsEmpty: 0,
                    }
                  : {
                      renderingSkipsPaint: true,
                    },
  }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive(h, observe) {
        const saved = saveGlobals(["clearInterval", "requestAnimationFrame"]);
        const rafQueue: (() => void)[] = [];
        let clearedIntervals: number[] = [];
        try {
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
          const agentAuthor = { name: "Bot", color: h.color, label: { label: "Bot · writing", title: "Ada's agent (Bot)" } };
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

          if (h.mode === "typing-short-and-peers") {
            const html = "<p>Hello world from Erga agent typing demo!</p>";
            const env = makeFakeMarkEnv({
              html,
              headless: false,
              hidden: false,
              rendering: false,
              zeroCaretRect: false,
              zeroHeightRect: false,
              throwOnRange: false,
              disconnectSecondRun: false,
            });
            installClearInterval(env.intervals);
            const peers: Peer[] = [
              { key: 1, name: "Ada", color: "#00aa00", anchor: 4, head: 9, agent: false },
              { key: 2, name: "Bot", color: h.color, anchor: 10, head: null, agent: true, label: agentAuthor.label },
            ];
            setPeers(env.ed, peers);
            const cs = ChangeSet.of({ from: 3, to: 3, insert: "Hello world from Erga agent typing demo!" }, 7);
            playTyping(env.ed, cs, agentAuthor);
            const startedTimer = env.ed.typingTimer > 0 && env.intervals.size === 1;
            // Second playTyping reuses existing typingTimer
            playTyping(env.ed, ChangeSet.of({ from: 3, to: 3, insert: "Hi" }, 7), agentAuthor);
            const dedupedSecondTimer = env.intervals.size === 1;
            paintMarks(env.ed);
            const midHighlightPresent = env.highlights.has("erga-unshown");
            const midCarets = (env.ed.peerLayer as unknown as FakeMarkEl).children.filter(
              (c) => c instanceof FakeMarkEl && c.tagName === "ERGA-PEER"
            );
            const midAgentDedupedCount = midCarets.length;
            // Drive ticks until finished
            const entry = env.intervals.get(env.ed.typingTimer)!;
            for (let i = 0; i < 20 && !entry.cleared; i++) entry.fn();
            const finishedTimerCleared = entry.cleared && env.ed.typingTimer === 0 && clearedIntervals.length === 1;
            const endHighlightPresent = env.highlights.has("erga-unshown");
            const endCarets = (env.ed.peerLayer as unknown as FakeMarkEl).children.filter(
              (c) => c instanceof FakeMarkEl && c.tagName === "ERGA-PEER"
            );
            const endPeerCount = endCarets.length;
            // queuePaint coalescing
            rafQueue.length = 0;
            queuePaint(env.ed);
            queuePaint(env.ed);
            const rafCoalesced = rafQueue.length;
            rafQueue.shift()!();
            observe("reach", "queue-paint-coalesced");
            setPeers(env.ed, []);
            const clearedLayerNull = env.ed.peerLayer === null;
            observe("reach", "typing-animated");
            observe("reach", "peers-drawn-and-cleared");
            modeResult = {
              startedTimer,
              dedupedSecondTimer,
              midHighlightPresent,
              midAgentDedupedCount,
              finishedTimerCleared,
              endHighlightPresent,
              endPeerCount,
              rafCoalesced,
              clearedLayerNull,
            };
          } else if (h.mode === "typing-long-budget") {
            const longText = "word ".repeat(600);
            const html = `<p>${longText}</p>`;
            const env = makeFakeMarkEnv({
              html,
              headless: false,
              hidden: false,
              rendering: false,
              zeroCaretRect: false,
              zeroHeightRect: false,
              throwOnRange: false,
              disconnectSecondRun: false,
            });
            installClearInterval(env.intervals);
            const cs = ChangeSet.of({ from: 3, to: 3, insert: longText }, 7);
            playTyping(env.ed, cs, agentAuthor);
            const startedTimer = env.ed.typingTimer > 0;
            const entry = env.intervals.get(env.ed.typingTimer)!;
            let ticks = 0;
            while (!entry.cleared && ticks < 100) {
              entry.fn();
              ticks++;
            }
            // queuePaint when empty is a no-op
            rafQueue.length = 0;
            queuePaint(env.ed);
            observe("reach", "queue-paint-coalesced");
            observe("reach", "typing-animated");
            observe("reach", "peers-drawn-and-cleared");
            modeResult = {
              startedTimer,
              ticksToFinishUnder65: ticks > 1 && ticks <= 65,
              finishedTimerCleared: entry.cleared && env.ed.typingTimer === 0,
              endHighlightPresent: env.highlights.has("erga-unshown"),
            };
          } else if (h.mode === "typing-hidden-skip" || h.mode === "typing-headless-skip" || h.mode === "typing-whitespace-only") {
            const html = "<p>   hello</p>";
            const env = makeFakeMarkEnv({
              html,
              headless: h.mode === "typing-headless-skip",
              hidden: h.mode === "typing-hidden-skip",
              rendering: false,
              zeroCaretRect: false,
              zeroHeightRect: false,
              throwOnRange: false,
              disconnectSecondRun: false,
            });
            installClearInterval(env.intervals);
            const cs =
              h.mode === "typing-whitespace-only"
                ? ChangeSet.of({ from: 3, to: 3, insert: "   " }, 11)
                : ChangeSet.of({ from: 6, to: 6, insert: "hello" }, 9);
            playTyping(env.ed, cs, agentAuthor);
            queuePaint(env.ed);
            if (h.mode === "typing-whitespace-only") {
              observe("reach", "queue-paint-coalesced");
              observe("reach", "peers-drawn-and-cleared");
            } else if (h.mode === "typing-hidden-skip") {
              observe("reach", "peers-drawn-and-cleared");
            }
            observe("reach", "typing-skipped");
            modeResult = { startedTimer: env.ed.typingTimer > 0, typingLen: env.ed.typing.length };
          } else if (h.mode === "peers-visible-near-branches") {
            const env = makeFakeMarkEnv({
              html: MARKS_HTML,
              headless: false,
              hidden: false,
              rendering: false,
              zeroCaretRect: false,
              zeroHeightRect: false,
              throwOnRange: false,
              disconnectSecondRun: false,
            });
            // Positions exercising all visibleNear branches:
            // 1. Inside editable run ("Hi ") -> pos 4
            // 2. Inside non-editable span inside unit 0 ("NO" at ~29) -> snaps to nearest editable run boundary
            // 3. Inside opening tag "<p>" (pos 1 < contentFrom 3) -> textStart(u0)
            // 4. Inside closing tag "</p>" (pos 45 > contentTo) -> textEnd(u0)
            // 5. Between two blocks closer to prev (pos 47) vs closer to next (pos 49)
            // 6. Past last block (pos 999 -> clamped to len -> textEnd(u1))
            // Plus selection from pos 4 to 6 on peer 1, and agent peer with label & title!
            const u0 = env.ed.units[0]!;
            const u1 = env.ed.units[1]!;
            const noeditPos = MARKS_HTML.indexOf("NO") + 1;
            const closeTagPos = u0.to - 2;
            const betweenNearPrev = u0.to;
            const betweenNearNext = u1.from;
            const peers: Peer[] = [
              { key: 1, name: "Ada", color: h.color, anchor: 4, head: 6, agent: false },
              { key: 2, name: "Bot", color: h.color, anchor: noeditPos, head: null, agent: true, label: agentAuthor.label },
              { key: 3, name: "Open", color: h.color, anchor: 1, head: null, agent: false },
              { key: 4, name: "Close", color: h.color, anchor: closeTagPos, head: null, agent: false },
              { key: 5, name: "Mid1", color: h.color, anchor: betweenNearPrev, head: null, agent: false },
              { key: 6, name: "Mid2", color: h.color, anchor: betweenNearNext, head: null, agent: false },
              { key: 7, name: "End", color: h.color, anchor: 999, head: null, agent: false },
            ];
            setPeers(env.ed, peers);
            const layer = env.ed.peerLayer as unknown as FakeMarkEl;
            const carets = layer.children.filter((c): c is FakeMarkEl => c instanceof FakeMarkEl && c.tagName === "ERGA-PEER");
            const sels = layer.children.filter((c): c is FakeMarkEl => c instanceof FakeMarkEl && c.tagName === "ERGA-PEER-SEL");
            const agentCaret = carets[1]!;
            const agentLabelEl = agentCaret.children[0] as FakeMarkEl;
            const selBgMatch = /background:(rgba\([^)]+\))/.exec(sels[0]!.style.cssText);

            // Also test visibleNear when no unit has an element -> returns null (0 carets)
            env.domMap.clear();
            paintMarks(env.ed);
            const noUnitsCaretCount = (env.ed.peerLayer as unknown as FakeMarkEl).children.filter(
              (c): c is FakeMarkEl => c instanceof FakeMarkEl && c.tagName === "ERGA-PEER"
            ).length;

            setPeers(env.ed, []);
            observe("reach", "visible-near-snapped");
            observe("reach", "peers-drawn-and-cleared");
            modeResult = {
              caretCount: carets.length,
              selCount: sels.length,
              selBg: selBgMatch?.[1] ?? "",
              agentHasAttr: agentCaret.attrs.has("data-agent"),
              agentLabelText: agentLabelEl.textContent,
              agentTitle: agentLabelEl.title,
              noUnitsCaretCount,
              clearedLayerNull: env.ed.peerLayer === null,
            };
          } else if (h.mode === "peers-zero-height-and-zero-rect") {
            const envZeroH = makeFakeMarkEnv({
              html: "<p>Hi</p>",
              headless: false,
              hidden: false,
              rendering: false,
              zeroCaretRect: false,
              zeroHeightRect: true,
              throwOnRange: false,
              disconnectSecondRun: false,
            });
            setPeers(envZeroH.ed, [{ key: 1, name: "Ada", color: h.color, anchor: 4, head: null, agent: false }]);
            const caret1 = (envZeroH.ed.peerLayer as unknown as FakeMarkEl).children[0] as FakeMarkEl;
            const fallbackHeight18 = caret1.style.cssText.includes("height:18px;");

            const envZeroAll = makeFakeMarkEnv({
              html: "<p>Hi</p>",
              headless: false,
              hidden: false,
              rendering: false,
              zeroCaretRect: true,
              zeroHeightRect: false,
              throwOnRange: false,
              disconnectSecondRun: false,
            });
            setPeers(envZeroAll.ed, [{ key: 1, name: "Ada", color: h.color, anchor: 4, head: null, agent: false }]);
            const zeroRectSkipped = (envZeroAll.ed.peerLayer as unknown as FakeMarkEl).children.length === 0;
            observe("reach", "peers-drawn-and-cleared");
            modeResult = { fallbackHeight18, zeroRectSkipped };
          } else if (h.mode === "ranges-disconnected-and-throw") {
            const envNoDoc = makeFakeMarkEnv({
              html: MARKS_HTML,
              headless: false,
              hidden: false,
              rendering: false,
              zeroCaretRect: false,
              zeroHeightRect: false,
              throwOnRange: false,
              disconnectSecondRun: false,
            });
            envNoDoc.ed.doc = null;
            const noDocEmpty = rangesIn(envNoDoc.ed, 0, MARKS_HTML.length).length;

            const envDisc = makeFakeMarkEnv({
              html: "<p>ab<b>cd</b></p>",
              headless: false,
              hidden: false,
              rendering: false,
              zeroCaretRect: false,
              zeroHeightRect: false,
              throwOnRange: false,
              disconnectSecondRun: true,
            });
            const disconnectedSkipsOne = rangesIn(envDisc.ed, 0, 16).length;

            const envThrow = makeFakeMarkEnv({
              html: "<p>ab</p>",
              headless: false,
              hidden: false,
              rendering: false,
              zeroCaretRect: false,
              zeroHeightRect: false,
              throwOnRange: true,
              disconnectSecondRun: false,
            });
            const throwReturnsEmpty = rangesIn(envThrow.ed, 0, 9).length;
            observe("reach", "peers-drawn-and-cleared");
            modeResult = { noDocEmpty, disconnectedSkipsOne, throwReturnsEmpty };
          } else {
            const envRend = makeFakeMarkEnv({
              html: "<p>Hi</p>",
              headless: false,
              hidden: false,
              rendering: true,
              zeroCaretRect: false,
              zeroHeightRect: false,
              throwOnRange: false,
              disconnectSecondRun: false,
            });
            setPeers(envRend.ed, [{ key: 1, name: "Ada", color: h.color, anchor: 4, head: null, agent: false }]);
            paintMarks(envRend.ed);
            modeResult = { renderingSkipsPaint: envRend.ed.peerLayer === null };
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
