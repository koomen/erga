// Behavioral harness & deep boundary checks for page-runtime/room/comments.ts,
// imported by dev/oracles/client/runtime-room-laws.ts.

import * as Y from "yjs";
import { anchorOf, anchorToJSON } from "../../../contracts/page/anchors.ts";
import { mountComments, type CommentsOptions, type CommentsPage } from "../../../page-runtime/room/comments.ts";
import type { Thread } from "../../../page-runtime/room/comments-state.ts";
import { MiniEl, MiniNode, MiniText } from "./mini-dom.ts";

export type VisibilityCase =
  | "visible"
  | "attr-hidden"
  | "ancestor-hidden"
  | "until-found"
  | "ancestor-until-found"
  | "display-none"
  | "ancestor-display-none"
  | "details-closed-body"
  | "details-closed-summary"
  | "details-open-body"
  | "dialog-closed"
  | "popover-closed"
  | "visibility-hidden"
  | "visibility-collapse"
  | "visibility-override"
  | "content-visibility-hidden"
  | "ancestor-cv-hidden"
  | "opacity-zero"
  | "ancestor-opacity-zero"
  | "display-contents-visible"
  | "display-contents-in-details"
  | "display-contents-in-cv-hidden"
  | "display-contents-in-vis-hidden"
  | "display-contents-in-opacity-zero"
  | "display-contents-vis-override"
  | "zero-rect"
  | "disconnected";

export const EXPECTED_VISIBLE: Record<VisibilityCase, boolean> = {
  visible: true,
  "attr-hidden": false,
  "ancestor-hidden": false,
  "until-found": false,
  "ancestor-until-found": false,
  "display-none": false,
  "ancestor-display-none": false,
  "details-closed-body": false,
  "details-closed-summary": true,
  "details-open-body": true,
  "dialog-closed": false,
  "popover-closed": false,
  "visibility-hidden": false,
  "visibility-collapse": false,
  "visibility-override": true,
  "content-visibility-hidden": false,
  "ancestor-cv-hidden": false,
  "opacity-zero": false,
  "ancestor-opacity-zero": false,
  "display-contents-visible": true,
  "display-contents-in-details": false,
  "display-contents-in-cv-hidden": false,
  "display-contents-in-vis-hidden": false,
  "display-contents-in-opacity-zero": false,
  "display-contents-vis-override": true,
  "zero-rect": false,
  disconnected: false,
};

export interface RectLike {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
}

const ZERO_RECT: RectLike = { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 };

function firstSummary(details: CommentEl): CommentEl | null {
  return (details.children as CommentEl[]).find((c) => c.localName === "summary") ?? null;
}

/** MiniEl extended with realistic Chromium-matching visibility, rects, shadow DOM, and selector helpers. */
export class CommentEl extends MiniEl {
  computed = { display: "block", visibility: "visible", contentVisibility: "visible", opacity: "1" };
  rect: RectLike = { left: 100, right: 600, top: 120, bottom: 140, width: 500, height: 20 };
  popoverOpen = false;
  zeroRect = false;
  scrollTop = 0;
  clientHeight = 100;
  scrollHeight = 100;
  private rawHtml = "";
  shadowHost: CommentEl | null = null;
  checkVisibility?: (opts?: { visibilityProperty?: boolean; opacityProperty?: boolean }) => boolean;

  constructor(tag: string, initAttrs?: Record<string, string>, children?: MiniNode[], useCheckVisibility = true) {
    super(tag, initAttrs, children);
    if (["span", "small", "em", "strong", "a", "code"].includes(this.localName)) this.computed.display = "inline";
    if (useCheckVisibility) {
      this.checkVisibility = (opts?: { visibilityProperty?: boolean; opacityProperty?: boolean }) => this.chromiumCheckVisibility(opts);
    }
  }

  /** Matches Chromium's real Element.prototype.checkVisibility() semantics (including quirks). */
  chromiumCheckVisibility(opts?: { visibilityProperty?: boolean; opacityProperty?: boolean }): boolean {
    if (!this.isConnected) return false;
    if (this.computed.display === "contents") return false;
    let cur: CommentEl | null = this;
    while (cur) {
      const hid = cur.getAttribute("hidden");
      if (hid !== null && hid !== "until-found") return false;
      if (cur.computed.display === "none") return false;
      if (cur.localName === "dialog" && !cur.hasAttribute("open")) return false;
      if (cur.hasAttribute("popover") && !cur.popoverOpen) return false;
      // Chromium quirk: content-visibility: hidden / hidden="until-found" returns true on self, false on descendants.
      if (cur !== this && (cur.computed.contentVisibility === "hidden" || hid === "until-found")) return false;
      const p = cur.parentElement as CommentEl | null;
      if (p?.localName === "details" && !p.hasAttribute("open") && cur !== firstSummary(p)) return false;
      if (opts?.opacityProperty && Number(cur.computed.opacity) === 0) return false;
      cur = p;
    }
    if (opts?.visibilityProperty && (this.computed.visibility === "hidden" || this.computed.visibility === "collapse")) return false;
    return true;
  }

  /** True when layout generates no boxes (display:none, hidden, closed dialog/popover, disconnected). */
  hasNoLayoutBox(): boolean {
    if (!this.isConnected || this.zeroRect) return true;
    let cur: CommentEl | null = this;
    while (cur) {
      const hid = cur.getAttribute("hidden");
      if (hid !== null && hid !== "until-found") return true;
      if (cur.computed.display === "none") return true;
      if (cur.localName === "dialog" && !cur.hasAttribute("open")) return true;
      if (cur.hasAttribute("popover") && !cur.popoverOpen) return true;
      cur = cur.parentElement as CommentEl | null;
    }
    return false;
  }

  override getBoundingClientRect(): RectLike {
    return this.hasNoLayoutBox() ? ZERO_RECT : this.rect;
  }

  override get isConnected(): boolean {
    let cur: MiniNode | null = this;
    while (cur) {
      if (cur.nodeType === 1 && (cur as CommentEl).localName === "html") return true;
      cur = cur.parentNode ?? (cur as CommentEl).shadowHost ?? null;
    }
    return false;
  }

  override attachShadow(): CommentEl {
    const sr = new CommentEl("shadow");
    sr.shadowHost = this;
    this.shadowRoot = sr;
    return sr;
  }

  override get innerHTML(): string {
    return this.rawHtml || super.innerHTML;
  }

  override set innerHTML(v: string) {
    this.rawHtml = v;
    this.childNodes = [];
    if (v.includes('id="pill"') && v.includes('id="cbtn"')) {
      const style = new CommentEl("style");
      const c = new CommentEl("div", { class: "c", id: "c" });
      const pill = new CommentEl("div", { class: "card pill", id: "pill" });
      pill.hidden = true;
      const undo = new CommentEl("button", { class: "u", id: "undo" }, [new MiniText("Undo")]);
      pill.append(undo);
      const cbtn = new CommentEl("button", { class: "card cbtn", id: "cbtn" }, [new MiniText("Comment")]);
      cbtn.hidden = true;
      c.append(pill, cbtn);
      this.append(style, c);
      return;
    }
    // The marks of the threads on a line with no text (comments.ts, draw): one button each.
    if (this.id === "pins") {
      for (const m of v.matchAll(/<button type="button" class="(pin[^"]*)" data-thread="([^"]*)"[^>]*style="([^"]*)"/g)) {
        const mark = new CommentEl("button", { class: m[1]!, style: m[3]! });
        mark.dataset.thread = m[2]!;
        this.append(mark);
      }
      return;
    }
    if (v.includes('class="msgs"')) {
      const msgs = new CommentEl("div", { class: "msgs" }, [new MiniText(v)]);
      const more = new CommentEl("div", { class: "more" });
      this.append(msgs, more);
      if (v.includes('class="slot')) {
        // The card draws its box's look in the slot (comments.ts, slotHTML).
        const slot = new CommentEl("div", { class: "slot" }, [new CommentEl("div", { class: "reply" })]);
        slot.rect = { left: 720, right: 960, top: 160, bottom: 196, width: 240, height: 36 };
        this.append(slot);
      }
      return;
    }
    if (v) this.appendChild(new MiniText(v));
  }

  getElementById(id: string): CommentEl | null {
    const walk = (el: CommentEl): CommentEl | null => {
      if (el.id === id) return el;
      for (const c of el.children as CommentEl[]) {
        const hit = walk(c);
        if (hit) return hit;
      }
      return null;
    };
    return walk(this);
  }

  override querySelectorAll(sel: string): CommentEl[] {
    const out: CommentEl[] = [];
    const match = (el: CommentEl) => {
      if (sel === ".slot") return el.className.split(/\s+/).includes("slot");
      if (sel === ".msgs") return el.className.split(/\s+/).includes("msgs");
      if (sel === ".more") return el.className.split(/\s+/).includes("more");
      if (sel === ".card.th") return el.className.split(/\s+/).includes("card") && el.className.split(/\s+/).includes("th");
      return el.localName === sel;
    };
    const walk = (n: CommentEl) => {
      for (const c of n.children as CommentEl[]) {
        if (match(c)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }

  override querySelector(sel: string): CommentEl | null {
    return this.querySelectorAll(sel)[0] ?? null;
  }

  closest(sel: string): CommentEl | null {
    let cur: MiniNode | null = this;
    while (cur && cur.nodeType === 1) {
      const el = cur as CommentEl;
      if (sel === "[data-thread]" && el.dataset.thread) return el;
      if (sel === "#undo" && el.id === "undo") return el;
      if (sel === "#cbtn" && el.id === "cbtn") return el;
      if (sel === "button" && el.localName === "button") return el;
      if (sel === ".card.th" && el.className.split(/\s+/).includes("card") && el.className.split(/\s+/).includes("th")) return el;
      if (sel === ".card" && el.className.split(/\s+/).includes("card")) return el;
      cur = cur.parentNode;
    }
    return null;
  }
}

export function makeRangeFor(textNode: MiniText, el: CommentEl): Range {
  return {
    startContainer: textNode as unknown as Node,
    endContainer: textNode as unknown as Node,
    getClientRects: () => (el.hasNoLayoutBox() ? [] : [el.rect]),
  } as unknown as Range;
}

/** Builds a DOM subtree for a given VisibilityCase, returning the anchor element and its text node. */
export function buildVisibilityNode(
  kind: VisibilityCase,
  text: string,
  top: number,
  useCheckVisibility = true
): { root: CommentEl | null; el: CommentEl; textNode: MiniText } {
  const mk = (tag: string, attrs?: Record<string, string>, kids?: MiniNode[]) => new CommentEl(tag, attrs, kids, useCheckVisibility);
  const tn = new MiniText(text);
  const setPos = (e: CommentEl) => {
    e.rect = { left: 100, right: 600, top, bottom: top + 20, width: 500, height: 20 };
    return e;
  };
  switch (kind) {
    case "visible": {
      const p = setPos(mk("p", {}, [tn]));
      return { root: p, el: p, textNode: tn };
    }
    case "attr-hidden": {
      const p = setPos(mk("p", { hidden: "" }, [tn]));
      return { root: p, el: p, textNode: tn };
    }
    case "ancestor-hidden": {
      const p = setPos(mk("p", {}, [tn]));
      const div = setPos(mk("div", { hidden: "" }, [p]));
      return { root: div, el: p, textNode: tn };
    }
    case "until-found": {
      const p = setPos(mk("p", { hidden: "until-found" }, [tn]));
      p.computed.contentVisibility = "hidden";
      return { root: p, el: p, textNode: tn };
    }
    case "ancestor-until-found": {
      const p = setPos(mk("p", {}, [tn]));
      const div = setPos(mk("div", { hidden: "until-found" }, [p]));
      div.computed.contentVisibility = "hidden";
      return { root: div, el: p, textNode: tn };
    }
    case "display-none": {
      const p = setPos(mk("p", {}, [tn]));
      p.computed.display = "none";
      return { root: p, el: p, textNode: tn };
    }
    case "ancestor-display-none": {
      const p = setPos(mk("p", {}, [tn]));
      const div = setPos(mk("div", {}, [p]));
      div.computed.display = "none";
      return { root: div, el: p, textNode: tn };
    }
    case "details-closed-body": {
      const sum = setPos(mk("summary", {}, [new MiniText("Sum")]));
      const p = setPos(mk("p", {}, [tn]));
      const det = setPos(mk("details", {}, [sum, p]));
      return { root: det, el: p, textNode: tn };
    }
    case "details-closed-summary": {
      const sum = setPos(mk("summary", {}, [tn]));
      const p = setPos(mk("p", {}, [new MiniText("Body")]));
      const det = setPos(mk("details", {}, [sum, p]));
      return { root: det, el: sum, textNode: tn };
    }
    case "details-open-body": {
      const sum = setPos(mk("summary", {}, [new MiniText("Sum")]));
      const p = setPos(mk("p", {}, [tn]));
      const det = setPos(mk("details", { open: "" }, [sum, p]));
      return { root: det, el: p, textNode: tn };
    }
    case "dialog-closed": {
      const p = setPos(mk("p", {}, [tn]));
      const dlg = setPos(mk("dialog", {}, [p]));
      return { root: dlg, el: p, textNode: tn };
    }
    case "popover-closed": {
      const p = setPos(mk("p", {}, [tn]));
      const pop = setPos(mk("div", { popover: "" }, [p]));
      pop.popoverOpen = false;
      return { root: pop, el: p, textNode: tn };
    }
    case "visibility-hidden": {
      const p = setPos(mk("p", {}, [tn]));
      p.computed.visibility = "hidden";
      return { root: p, el: p, textNode: tn };
    }
    case "visibility-collapse": {
      const p = setPos(mk("p", {}, [tn]));
      p.computed.visibility = "collapse";
      return { root: p, el: p, textNode: tn };
    }
    case "visibility-override": {
      const sp = setPos(mk("span", {}, [tn]));
      sp.computed.visibility = "visible";
      const div = setPos(mk("div", {}, [sp]));
      div.computed.visibility = "hidden";
      return { root: div, el: sp, textNode: tn };
    }
    case "content-visibility-hidden": {
      const p = setPos(mk("p", {}, [tn]));
      p.computed.contentVisibility = "hidden";
      return { root: p, el: p, textNode: tn };
    }
    case "ancestor-cv-hidden": {
      const p = setPos(mk("p", {}, [tn]));
      const div = setPos(mk("div", {}, [p]));
      div.computed.contentVisibility = "hidden";
      return { root: div, el: p, textNode: tn };
    }
    case "opacity-zero": {
      const p = setPos(mk("p", {}, [tn]));
      p.computed.opacity = "0";
      return { root: p, el: p, textNode: tn };
    }
    case "ancestor-opacity-zero": {
      const p = setPos(mk("p", {}, [tn]));
      const div = setPos(mk("div", {}, [p]));
      div.computed.opacity = "0";
      return { root: div, el: p, textNode: tn };
    }
    case "display-contents-visible": {
      const sp = setPos(mk("span", {}, [tn]));
      sp.computed.display = "contents";
      const p = setPos(mk("p", {}, [sp]));
      return { root: p, el: sp, textNode: tn };
    }
    case "display-contents-in-details": {
      const sum = setPos(mk("summary", {}, [new MiniText("Sum")]));
      const sp = setPos(mk("span", {}, [tn]));
      sp.computed.display = "contents";
      const det = setPos(mk("details", {}, [sum, sp]));
      return { root: det, el: sp, textNode: tn };
    }
    case "display-contents-in-cv-hidden": {
      const sp = setPos(mk("span", {}, [tn]));
      sp.computed.display = "contents";
      const div = setPos(mk("div", {}, [sp]));
      div.computed.contentVisibility = "hidden";
      return { root: div, el: sp, textNode: tn };
    }
    case "display-contents-in-vis-hidden": {
      const sp = setPos(mk("span", {}, [tn]));
      sp.computed.display = "contents";
      sp.computed.visibility = "hidden";
      const div = setPos(mk("div", {}, [sp]));
      div.computed.visibility = "hidden";
      return { root: div, el: sp, textNode: tn };
    }
    case "display-contents-in-opacity-zero": {
      const sp = setPos(mk("span", {}, [tn]));
      sp.computed.display = "contents";
      const div = setPos(mk("div", {}, [sp]));
      div.computed.opacity = "0";
      return { root: div, el: sp, textNode: tn };
    }
    case "display-contents-vis-override": {
      const sp = setPos(mk("span", {}, [tn]));
      sp.computed.display = "contents";
      sp.computed.visibility = "visible";
      const div = setPos(mk("div", {}, [sp]));
      div.computed.visibility = "hidden";
      return { root: div, el: sp, textNode: tn };
    }
    case "zero-rect": {
      const p = setPos(mk("p", {}, [tn]));
      p.zeroRect = true;
      return { root: p, el: p, textNode: tn };
    }
    case "disconnected": {
      const p = setPos(mk("p", {}, [tn]));
      return { root: null, el: p, textNode: tn };
    }
  }
}

export interface CommentsHarness {
  win: Window;
  doc: CommentEl;
  body: CommentEl;
  highlights: Map<string, Set<Range>>;
  boxes: unknown[];
  calls: { op: string; args: Record<string, unknown> }[];
  explains: string[];
  flushRaf: () => void;
  fireMutation: (records: Record<string, unknown>[]) => void;
  fireResize: () => void;
  fireDocEvent: (type: string, ev?: Record<string, unknown>) => void;
  fireWinEvent: (type: string, ev?: Record<string, unknown>) => void;
  cards: () => CommentEl[];
  host: () => CommentEl | null;
  marks: () => { el: CommentEl; thread: string | undefined; on: boolean; at: string | null }[];
  cbtnHidden: () => boolean;
  roEls: () => Set<Element>;
  stats: () => {
    docListeners: number;
    winListeners: number;
    moActive: number;
    roActive: number;
    roObserved: number;
    pendingRafs: number;
  };
}

export function makeCommentsHarness(opts: { innerWidth?: number; innerHeight?: number; docHasFocus?: boolean } = {}): CommentsHarness {
  const html = new CommentEl("html");
  const head = new CommentEl("head");
  const body = new CommentEl("body");
  body.rect = { left: 80, right: 640, top: 0, bottom: 900, width: 560, height: 900 };
  html.append(head, body);

  const docListeners = new Map<string, { fn: (e: unknown) => void; capture: boolean }[]>();
  const winListeners = new Map<string, { fn: (e: unknown) => void; capture: boolean }[]>();
  let rafSeq = 1;
  const rafs = new Map<number, FrameRequestCallback>();
  const timers = new Map<number, () => void>();
  let tSeq = 1;
  const highlights = new Map<string, Set<Range>>();
  const boxes: unknown[] = [];
  const calls: { op: string; args: Record<string, unknown> }[] = [];
  const explains: string[] = [];

  type MOEntry = { cb: (recs: unknown[]) => void; opts: Record<string, boolean>; active: boolean };
  const mos: MOEntry[] = [];
  type ROEntry = { cb: () => void; els: Set<Element>; active: boolean };
  const ros: ROEntry[] = [];

  class FakeHighlight extends Set<Range> {
    constructor(...ranges: Range[]) {
      super(ranges);
    }
  }

  let docHasFocus = opts.docHasFocus ?? true;

  const doc = {
    documentElement: html,
    head,
    body,
    activeElement: null as unknown,
    defaultView: null as unknown,
    hasFocus: () => docHasFocus,
    createElement: (tag: string) => new CommentEl(tag),
    querySelector: (sel: string) => html.querySelector(sel),
    querySelectorAll: (sel: string) => html.querySelectorAll(sel),
    addEventListener(type: string, fn: (e: unknown) => void, o?: boolean | AddEventListenerOptions) {
      const capture = typeof o === "boolean" ? o : !!o?.capture;
      docListeners.set(type, [...(docListeners.get(type) ?? []), { fn, capture }]);
    },
    removeEventListener(type: string, fn: (e: unknown) => void, o?: boolean | AddEventListenerOptions) {
      const capture = typeof o === "boolean" ? o : !!o?.capture;
      docListeners.set(
        type,
        (docListeners.get(type) ?? []).filter((x) => !(x.fn === fn && x.capture === capture))
      );
    },
  };

  const win = {
    document: doc,
    innerWidth: opts.innerWidth ?? 1440,
    innerHeight: opts.innerHeight ?? 900,
    CSS: { highlights },
    Highlight: FakeHighlight,
    getComputedStyle: (el: CommentEl) => el.computed,
    scrollX: 0,
    scrollY: 0,
    scrollBy() {},
    requestAnimationFrame(cb: FrameRequestCallback) {
      const id = rafSeq++;
      rafs.set(id, cb);
      return id;
    },
    cancelAnimationFrame(id: number) {
      rafs.delete(id);
    },
    setTimeout(fn: () => void) {
      const id = tSeq++;
      timers.set(id, fn);
      return id;
    },
    clearTimeout(id: number) {
      timers.delete(id);
    },
    addEventListener(type: string, fn: (e: unknown) => void, o?: boolean | AddEventListenerOptions) {
      const capture = typeof o === "boolean" ? o : !!o?.capture;
      winListeners.set(type, [...(winListeners.get(type) ?? []), { fn, capture }]);
    },
    removeEventListener(type: string, fn: (e: unknown) => void, o?: boolean | AddEventListenerOptions) {
      const capture = typeof o === "boolean" ? o : !!o?.capture;
      winListeners.set(
        type,
        (winListeners.get(type) ?? []).filter((x) => !(x.fn === fn && x.capture === capture))
      );
    },
    MutationObserver: class {
      private entry: MOEntry;
      constructor(cb: (recs: unknown[]) => void) {
        this.entry = { cb, opts: {}, active: false };
        mos.push(this.entry);
      }
      observe(_target: unknown, o: Record<string, boolean>) {
        this.entry.opts = o;
        this.entry.active = true;
      }
      disconnect() {
        this.entry.active = false;
      }
    },
    ResizeObserver: class {
      private entry: ROEntry;
      constructor(cb: () => void) {
        this.entry = { cb, els: new Set(), active: true };
        ros.push(this.entry);
      }
      observe(el: Element) {
        this.entry.els.add(el);
      }
      unobserve(el: Element) {
        this.entry.els.delete(el);
      }
      disconnect() {
        this.entry.active = false;
        this.entry.els.clear();
      }
    },
  };
  doc.defaultView = win;

  const host = () => html.querySelector("erga-comments");
  const cards = () => {
    const sr = host()?.shadowRoot as CommentEl | null;
    return sr ? sr.querySelectorAll(".card.th") : [];
  };

  return {
    win: win as unknown as Window,
    doc: html,
    body,
    highlights,
    boxes,
    calls,
    explains,
    flushRaf() {
      const list = [...rafs.entries()];
      rafs.clear();
      for (const [, fn] of list) fn(0);
    },
    fireMutation(records) {
      for (const m of mos) {
        if (!m.active) continue;
        const matched = records.filter((r) => {
          const t = r.type as string | undefined;
          if (t === "attributes") return !!m.opts.attributes;
          if (t === "childList") return !!m.opts.childList;
          if (t === "characterData") return !!m.opts.characterData;
          return !!m.opts.attributes;
        });
        if (matched.length) m.cb(matched);
      }
    },
    fireResize() {
      for (const r of ros) if (r.active && r.els.size > 0) r.cb();
    },
    fireDocEvent(type, ev = {}) {
      for (const x of [...(docListeners.get(type) ?? [])]) x.fn(ev);
    },
    fireWinEvent(type, ev = {}) {
      for (const x of [...(winListeners.get(type) ?? [])]) x.fn(ev);
    },
    cards,
    host,
    /** The marks of the threads on a line with no text: each one's thread, whether it is the one in use, and its place. */
    marks() {
      const pins = (host()?.shadowRoot as CommentEl | null)?.getElementById("pins");
      return ((pins?.children ?? []) as CommentEl[]).map((m) => ({
        el: m,
        thread: m.dataset.thread,
        on: m.className.split(/\s+/).includes("on"),
        at: m.getAttribute("style"),
      }));
    },
    cbtnHidden() {
      const sr = host()?.shadowRoot as CommentEl | null;
      return sr?.getElementById("cbtn")?.hidden ?? true;
    },
    roEls() {
      const out = new Set<Element>();
      for (const r of ros) if (r.active) for (const el of r.els) out.add(el);
      return out;
    },
    stats() {
      return {
        docListeners: [...docListeners.values()].reduce((n, l) => n + l.length, 0),
        winListeners: [...winListeners.values()].reduce((n, l) => n + l.length, 0),
        moActive: mos.filter((m) => m.active).length,
        roActive: ros.filter((r) => r.active).length,
        roObserved: ros.filter((r) => r.active).reduce((n, r) => n + r.els.size, 0),
        pendingRafs: rafs.size,
      };
    },
  };
}

/** Deep boundary checks for comments visibility, live triggers, fallback without checkVisibility, draft, button, and teardown. */
export async function checkCommentsVisibilityBoundaries(): Promise<string | null> {
  // 1. Live toggle cycle across ALL triggers: attributes, childList, style characterData, toggle, change, input, ergastep, ergaplaced, ResizeObserver
  const env = makeCommentsHarness({ docHasFocus: false });
  const ydoc = new Y.Doc();
  const ytext = ydoc.getText("p");
  ytext.insert(0, "Alpha text | Beta text | Page wide");
  const aAlpha = anchorToJSON(anchorOf(ytext, 0, 10)!);
  const aBeta = anchorToJSON(anchorOf(ytext, 13, 22)!);

  const alphaNode = buildVisibilityNode("visible", "Alpha text", 120);
  const betaNode = buildVisibilityNode("visible", "Beta text", 240);
  const styleEl = new CommentEl("style", {}, [new MiniText(".x{}")]);
  env.doc.querySelector("head")!.append(styleEl);
  env.body.append(alphaNode.root!, betaNode.root!);

  const threads: Thread[] = [
    {
      id: "t-alpha",
      quote: "Alpha text",
      anchor: aAlpha,
      created_by: "ada",
      comments: [{ id: "c1", by: "ada", text: "On alpha", at: "2026-12-09T10:00:00Z" }],
    },
    {
      id: "t-beta",
      quote: "Beta text",
      anchor: aBeta,
      created_by: "ada",
      comments: [{ id: "c2", by: "ada", text: "On beta", at: "2026-12-09T10:00:00Z" }],
    },
    {
      id: "t-page",
      quote: "",
      anchor: null,
      created_by: "ada",
      comments: [{ id: "c3", by: "ada", text: "Page level", at: "2026-12-09T10:00:00Z" }],
    },
  ];

  let sel = { from: 0, to: 10 };
  const page: CommentsPage = {
    selectionNow: () => sel,
    textRanges(from, to) {
      const out: Range[] = [];
      if (from < 10 && to > 0) out.push(makeRangeFor(alphaNode.textNode, alphaNode.el));
      if (from < 22 && to > 13) out.push(makeRangeFor(betaNode.textNode, betaNode.el));
      return out;
    },
    lineAt: () => null,
    focus() {},
  };

  const opts: CommentsOptions = {
    text: () => ytext,
    person: (login) => ({ name: login, color: "#2f6fec" }),
    me: "ada",
    call: async (op, args) => {
      env.calls.push({ op, args });
      return op === "comments" ? { threads } : { thread: null };
    },
    explain: (m) => env.explains.push(m),
    zoom: () => 1,
    shows: () => ({ left: 0, right: 1440, top: 0, bottom: 900 }),
    shown: true,
    button: true,
    box: (b) => env.boxes.push(b),
  };

  const ctrl = mountComments(env.win, page, opts);
  // Before any box is opened (doc unfocused), writing() must be false.
  if (ctrl.writing()) return "initial writing() must be false before any card box opens";
  await Promise.resolve();
  env.flushRaf();

  // Initial: all 3 cards shown, both highlights painted, #cbtn visible, ResizeObserver observing anchored elements
  if (env.cards().length !== 3) return `initial cards expected 3, got ${env.cards().length}`;
  if ((env.highlights.get("erga-comment")?.size ?? 0) !== 2) return "initial erga-comment highlight expected 2";
  if (env.cbtnHidden()) return "initial #cbtn must be visible on visible selection";
  if (env.stats().roObserved < 2) return `ResizeObserver should observe anchored elements, got ${env.stats().roObserved}`;

  // Activate t-alpha by clicking on its highlight rect
  env.fireDocEvent("click", { target: alphaNode.el, clientX: 150, clientY: 130 });
  env.flushRaf();
  if ((env.highlights.get("erga-comment-on")?.size ?? 0) !== 1) return "active alpha highlight expected 1";
  if (!ctrl.writing()) return "writing() must be true while active card box is open and doc unfocused";
  const lastBoxBeforeHide = env.boxes.at(-1) as { card?: string } | null;
  if (lastBoxBeforeHide?.card !== "t-alpha") return `expected reply box for t-alpha, got ${JSON.stringify(lastBoxBeforeHide)}`;

  // Hide alpha via attribute mutation -> card, highlight, reply box, #cbtn all hide; writing()=false; cancel()=false; server untouched!
  alphaNode.el.setAttribute("hidden", "");
  env.fireMutation([{ type: "attributes", target: alphaNode.el }]);
  env.flushRaf();
  const visibleIds = env.cards().map((c) => c.dataset.thread);
  if (visibleIds.length !== 2 || visibleIds.includes("t-alpha") || !visibleIds.includes("t-beta") || !visibleIds.includes("t-page"))
    return `after hiding alpha expected [t-beta, t-page], got ${JSON.stringify(visibleIds)}`;
  if ((env.highlights.get("erga-comment-on")?.size ?? 0) !== 0) return "hidden active alpha must not keep erga-comment-on highlight";
  if ((env.highlights.get("erga-comment")?.size ?? 0) !== 1) return "visible beta must keep erga-comment highlight";
  if (env.boxes.at(-1) !== null) return `hiding active card must send o.box(null), got ${JSON.stringify(env.boxes.at(-1))}`;
  if (ctrl.writing()) return "writing() must be false when active card is hidden";
  if (ctrl.cancel()) return "cancel() must return false when active card is hidden";
  if (!env.cbtnHidden()) return "#cbtn must hide when selected text is hidden";
  if (env.calls.some((c) => c.op === "comment")) return "hiding must never call resolve/delete on server";

  // Composing on hidden selection must be refused (no stray draft card!)
  ctrl.compose();
  env.flushRaf();
  if (env.cards().some((c) => !c.dataset.thread)) return "compose on hidden selection must not render stray draft card";

  // Show alpha again via attribute mutation -> card & highlight return at the right top!
  alphaNode.el.removeAttribute("hidden");
  env.fireMutation([{ type: "attributes", target: alphaNode.el }]);
  env.flushRaf();
  const alphaCard = env.cards().find((c) => c.dataset.thread === "t-alpha");
  if (!alphaCard || alphaCard.style.top !== "120px") return `reshown alpha card top expected 120px, got ${alphaCard?.style.top}`;

  // Test every live trigger hides/shows beta:
  // (a) toggle event (<details>/<popover>)
  betaNode.el.computed.display = "none";
  env.fireDocEvent("toggle");
  env.flushRaf();
  if (env.cards().some((c) => c.dataset.thread === "t-beta")) return "toggle event must hide beta";
  // (b) change event (:has(input:checked))
  betaNode.el.computed.display = "block";
  env.fireDocEvent("change");
  env.flushRaf();
  if (!env.cards().some((c) => c.dataset.thread === "t-beta")) return "change event must show beta";
  // (c) input event
  betaNode.el.computed.display = "none";
  env.fireDocEvent("input");
  env.flushRaf();
  if (env.cards().some((c) => c.dataset.thread === "t-beta")) return "input event must hide beta";
  // (d) ergastep event (slide deck)
  betaNode.el.computed.display = "block";
  env.fireWinEvent("ergastep");
  env.flushRaf();
  if (!env.cards().some((c) => c.dataset.thread === "t-beta")) return "ergastep event must show beta";
  // (e) ergaplaced event (reload reveal)
  betaNode.el.computed.visibility = "hidden";
  env.fireWinEvent("ergaplaced");
  env.flushRaf();
  if (env.cards().some((c) => c.dataset.thread === "t-beta")) return "ergaplaced event must hide beta";
  // Clicking over visibility:hidden beta rect must NOT activate it!
  env.fireDocEvent("click", { target: betaNode.el, clientX: 150, clientY: 250 });
  env.flushRaf();
  if ((env.highlights.get("erga-comment-on")?.size ?? 0) !== 0) return "clicking hidden beta must not activate it";
  // (f) ResizeObserver (adoptedStyleSheets)
  betaNode.el.computed.visibility = "visible";
  env.fireResize();
  env.flushRaf();
  if (!env.cards().some((c) => c.dataset.thread === "t-beta")) return "ResizeObserver must show beta";
  // (g) childList mutation (new <style> element)
  betaNode.el.computed.display = "none";
  env.fireMutation([{ type: "childList", target: env.doc.querySelector("head"), addedNodes: [new CommentEl("style")], removedNodes: [] }]);
  env.flushRaf();
  if (env.cards().some((c) => c.dataset.thread === "t-beta")) return "childList mutation must hide beta";
  // (h) <style> characterData mutation
  betaNode.el.computed.display = "block";
  env.fireMutation([{ type: "characterData", target: styleEl.firstChild }]);
  env.flushRaf();
  if (!env.cards().some((c) => c.dataset.thread === "t-beta")) return "style characterData mutation must show beta";
  // (i) erga-* own mutations must be ignored (no redundant rAF)
  env.fireMutation([
    { type: "childList", target: env.doc, addedNodes: [new CommentEl("erga-peers")], removedNodes: [] },
    { type: "characterData", target: betaNode.textNode },
  ]);
  if (env.stats().pendingRafs !== 0) return "erga-* childList and non-style characterData must not schedule rAF";

  // Draft comment whose anchor hides mid-compose must remove its draft card, close box, and reset boxFocus
  sel = { from: 13, to: 22 };
  ctrl.compose();
  env.flushRaf();
  if (!env.cards().some((c) => !c.dataset.thread)) return "compose on visible beta must show draft card";
  if ((env.boxes.at(-1) as { focus?: boolean } | null)?.focus !== true) return "compose must request focus on initial draft box";
  // Esc on a box emptied in the frame before: closed, with no question.
  ctrl.fromShell({ type: "erga-comment-height", card: "", height: 30, words: true });
  ctrl.fromShell({ type: "erga-comment-cancel", card: "" });
  env.flushRaf();
  if (env.cards().some((c) => !c.dataset.thread)) return "Esc on an emptied box must close its card";
  ctrl.compose();
  env.flushRaf();
  betaNode.el.setAttribute("hidden", "");
  env.fireMutation([{ type: "attributes", target: betaNode.el }]);
  env.flushRaf();
  if (env.cards().some((c) => !c.dataset.thread)) return "hiding draft anchor must remove draft card";
  if (env.boxes.at(-1) !== null) return "hiding draft anchor must send o.box(null)";
  // When anchor reappears, draft box must NOT steal focus (boxFocus was cleared on hide)
  betaNode.el.removeAttribute("hidden");
  env.fireMutation([{ type: "attributes", target: betaNode.el }]);
  env.flushRaf();
  if ((env.boxes.at(-1) as { focus?: boolean } | null)?.focus === true) return "reshowing hidden draft must not steal focus";
  // Clicking a card sets boxFocus=true; hiding BEFORE rAF runs must clear boxFocus so reshowing doesn't steal focus
  const betaCard = env.cards().find((c) => c.dataset.thread === "t-beta")!;
  (env.host()!.shadowRoot as CommentEl).getElementById("c")!.dispatch("click", { target: betaCard });
  betaNode.el.setAttribute("hidden", "");
  env.flushRaf();
  if (env.boxes.at(-1) !== null) return "hiding clicked card before rAF must send o.box(null)";
  betaNode.el.removeAttribute("hidden");
  env.fireMutation([{ type: "attributes", target: betaNode.el }]);
  env.flushRaf();
  if ((env.boxes.at(-1) as { focus?: boolean } | null)?.focus === true) return "boxFocus must be reset when card hides before rAF";

  // Teardown removes every observer & listener cleanly
  ctrl.remove();
  const after = env.stats();
  if (after.docListeners !== 0 || after.winListeners !== 0 || after.moActive !== 0 || after.roActive !== 0)
    return `remove() leaked listeners/observers: ${JSON.stringify(after)}`;

  // 1b. A thread on a line with no text (the empty line that a typed "@agent" left): no highlight; a mark where the
  // line's text would start, and its card beside it. The mark opens the thread, and goes with the line when that
  // hides, and with the comments when they are hidden. A place with no line on the page (lineAt: null) shows nothing.
  {
    const e = makeCommentsHarness();
    const t = new Y.Doc().getText("p");
    t.insert(0, "<p>Costs</p><p><br></p><p><br></p>");
    const line = buildVisibilityNode("visible", "", 300);
    e.body.append(line.root!);
    const at = { left: 100, right: 100, top: 302, bottom: 318, width: 0, height: 16 } as DOMRect;
    const on = (id: string, from: number): Thread => ({
      id,
      quote: 'empty line after "Costs"',
      anchor: anchorToJSON(anchorOf(t, from, from + 11)!),
      created_by: "ada",
      comments: [{ id: `c-${id}`, by: "ada", text: "@agent a list here", at: "2026-12-09T10:00:00Z" }],
    });
    const ths = [on("t-line", 12), on("t-gone", 23)];
    const boxes: unknown[] = [];
    const c = mountComments(
      e.win,
      {
        selectionNow: () => ({ from: 0, to: 0 }),
        textRanges: () => [],
        lineAt: (from, to) => (from == 12 && to == 23 ? { el: line.el as unknown as Element, rect: at } : null),
        focus() {},
      },
      {
        text: () => t,
        person: (l) => ({ name: l, color: "#000" }),
        me: "ada",
        call: async () => ({ threads: ths }),
        explain() {},
        zoom: () => 2,
        shows: () => ({ left: 0, right: 1440, top: 0, bottom: 900 }),
        shown: true,
        box: (b) => boxes.push(b),
      }
    );
    await Promise.resolve();
    e.flushRaf();
    const seen = () =>
      JSON.stringify([e.marks().map((m) => [m.thread, m.on, m.at]), e.cards().map((x) => [x.dataset.thread, x.style.top])]);
    // (At a zoom of 2: the mark's place and size are the line's, on the screen.)
    const place = "left:200px;top:604px;width:14px;height:32px";
    if (seen() !== JSON.stringify([[["t-line", false, place]], [["t-line", "604px"]]])) return `an empty line's thread: ${seen()}`;
    if (e.highlights.size) return "an empty line's thread has no highlight";
    (e.host()!.shadowRoot as CommentEl).getElementById("c")!.dispatch("click", { target: e.marks()[0]!.el });
    e.flushRaf();
    if (seen() !== JSON.stringify([[["t-line", true, place]], [["t-line", "604px"]]]))
      return `a click on the mark opens its thread: ${seen()}`;
    if ((boxes.at(-1) as { card?: string } | null)?.card !== "t-line") return "the mark's thread has its box for a reply";
    line.el.setAttribute("hidden", "");
    e.fireMutation([{ type: "attributes", target: line.el }]);
    e.flushRaf();
    if (seen() !== "[[],[]]" || boxes.at(-1) !== null) return `a hidden line's thread shows nothing: ${seen()}`;
    line.el.removeAttribute("hidden");
    e.fireMutation([{ type: "attributes", target: line.el }]);
    e.flushRaf();
    if (e.marks().length !== 1 || e.cards().length !== 1) return `a line that shows again has its mark and card: ${seen()}`;
    at.height = 0;
    e.fireResize();
    e.flushRaf();
    if (seen() !== "[[],[]]") return `a line with no height shows nothing: ${seen()}`;
    at.height = 16;
    c.show(false);
    e.flushRaf();
    if (seen() !== "[[],[]]") return `comments hidden: no mark: ${seen()}`;
    c.remove();
  }

  // 2. Exhaustive deterministic check of ALL VisibilityCases (with checkVisibility) + nested display:contents + custom checkVisibility + rect shapes + detached/Element startContainer
  const checkSingle = async (
    node: { root: CommentEl | null; el: CommentEl; textNode: MiniText },
    opts: { forceRect?: RectLike[]; startEl?: boolean; detachText?: boolean } = {}
  ): Promise<boolean> => {
    const e = makeCommentsHarness();
    const d = new Y.Doc();
    const t = d.getText("p");
    t.insert(0, "Check target");
    if (node.root) e.body.append(node.root);
    const ths: Thread[] = [
      {
        id: "tx",
        quote: "Check target",
        anchor: anchorToJSON(anchorOf(t, 0, 12)!),
        created_by: "ada",
        comments: [{ id: "cx", by: "ada", text: "Note", at: "2026-12-09T10:00:00Z" }],
      },
    ];
    const startNode = opts.detachText ? new MiniText("orphan") : opts.startEl ? node.el : node.textNode;
    const range = {
      startContainer: startNode as unknown as Node,
      endContainer: startNode as unknown as Node,
      getClientRects: () => (opts.forceRect ? opts.forceRect : node.el.hasNoLayoutBox() ? [] : [node.el.rect]),
    } as unknown as Range;
    const c = mountComments(
      e.win,
      { selectionNow: () => ({ from: 0, to: 0 }), textRanges: () => [range], lineAt: () => null, focus() {} },
      {
        text: () => t,
        person: (l) => ({ name: l, color: "#000" }),
        me: "ada",
        call: async () => ({ threads: ths }),
        explain() {},
        zoom: () => 1,
        shows: () => ({ left: 0, right: 1440, top: 0, bottom: 900 }),
        shown: true,
        box() {},
      }
    );
    await Promise.resolve();
    e.flushRaf();
    const shown = e.cards().length === 1;
    c.remove();
    return shown;
  };

  for (const kind of Object.keys(EXPECTED_VISIBLE) as VisibilityCase[]) {
    const got = await checkSingle(buildVisibilityNode(kind, "Check target", 100, true));
    if (got !== EXPECTED_VISIBLE[kind]) return `checkVisibility mismatch for ${kind}: got=${got} want=${EXPECTED_VISIBLE[kind]}`;
  }
  // Nested display:contents (walks >1 level up to box), Element startContainer (nodeType==1), detached text (!el),
  // 0x0 rect filtered out, 0x20 & 20x0 rects kept, disconnected node with stale non-empty rect rejected,
  // and custom checkVisibility returning false with non-empty rect respected!
  const innerDc = new CommentEl("span", {}, [new MiniText("Nested")]);
  innerDc.computed.display = "contents";
  const outerDc = new CommentEl("span", {}, [innerDc]);
  outerDc.computed.display = "contents";
  const wrapP = new CommentEl("p", {}, [outerDc]);
  if (!(await checkSingle({ root: wrapP, el: innerDc, textNode: innerDc.firstChild as MiniText })))
    return "nested display:contents inside visible p must show";
  if (!(await checkSingle(buildVisibilityNode("visible", "El", 100), { startEl: true })))
    return "Element startContainer must resolve element";
  if (
    await checkSingle(buildVisibilityNode("attr-hidden", "HidEl", 100), {
      startEl: true,
      forceRect: [{ left: 10, right: 90, top: 10, bottom: 30, width: 80, height: 20 }],
    })
  )
    return "hidden Element startContainer inside visible parent must hide (not check parentElement)";
  if (await checkSingle(buildVisibilityNode("visible", "Detached", 100), { detachText: true }))
    return "detached text startContainer (!el) must hide";
  if (
    await checkSingle(buildVisibilityNode("visible", "Z", 100), {
      forceRect: [{ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 }],
    })
  )
    return "0x0 client rect must hide";
  if (
    !(await checkSingle(buildVisibilityNode("visible", "H", 100), {
      forceRect: [{ left: 10, right: 10, top: 10, bottom: 30, width: 0, height: 20 }],
    }))
  )
    return "0x20 rect must count as visible";
  if (
    !(await checkSingle(buildVisibilityNode("visible", "W", 100), {
      forceRect: [{ left: 10, right: 30, top: 10, bottom: 10, width: 20, height: 0 }],
    }))
  )
    return "20x0 rect must count as visible";
  if (
    await checkSingle(buildVisibilityNode("disconnected", "Stale", 100, false), {
      forceRect: [{ left: 10, right: 90, top: 10, bottom: 30, width: 80, height: 20 }],
    })
  )
    return "disconnected element must hide in fallback even with non-empty rect";
  const openDlgP = new CommentEl("p", {}, [new MiniText("Open dlg")], false);
  const openDlg = new CommentEl("dialog", { open: "" }, [openDlgP], false);
  if (!(await checkSingle({ root: openDlg, el: openDlgP, textNode: openDlgP.firstChild as MiniText })))
    return "open <dialog open> must show in fallback";
  const customHidden = buildVisibilityNode("visible", "Custom", 100);
  customHidden.el.checkVisibility = () => false;
  if (await checkSingle(customHidden)) return "custom checkVisibility()===false must hide";

  // 3. Fallback visibility path when Element.prototype.checkVisibility is unavailable (including non-empty rects!)
  for (const kind of [
    "visible",
    "attr-hidden",
    "ancestor-hidden",
    "until-found",
    "display-none",
    "ancestor-display-none",
    "details-closed-body",
    "details-closed-summary",
    "details-open-body",
    "dialog-closed",
    "visibility-hidden",
    "visibility-collapse",
    "visibility-override",
    "content-visibility-hidden",
    "ancestor-cv-hidden",
    "opacity-zero",
    "ancestor-opacity-zero",
    "display-contents-visible",
    "display-contents-in-details",
    "zero-rect",
    "disconnected",
  ] as const) {
    const node = buildVisibilityNode(kind, "Fallback target", 100, false);
    const forceRect =
      kind === "attr-hidden" || kind === "dialog-closed" || kind === "display-none" || kind === "ancestor-display-none"
        ? [{ left: 10, right: 90, top: 10, bottom: 30, width: 80, height: 20 }]
        : undefined;
    const got = await checkSingle(node, forceRect ? { forceRect } : {});
    if (got !== EXPECTED_VISIBLE[kind]) return `fallback visibility mismatch for ${kind}: got=${got} want=${EXPECTED_VISIBLE[kind]}`;
  }

  // 4. observableBox skips inline/contents, syncObserved unobserves removed threads, hasWork gates events when hidden/empty, boxFocus resets on hide
  const obEnv = makeCommentsHarness({ docHasFocus: false });
  const obDoc = new Y.Doc();
  const obText = obDoc.getText("p");
  obText.insert(0, "Inline span text");
  const sp = new CommentEl("span", {}, [new MiniText("Inline span text")]);
  const dcWrap = new CommentEl("span", {}, [sp]);
  dcWrap.computed.display = "contents";
  const blockP = new CommentEl("p", {}, [dcWrap]);
  obEnv.body.append(blockP);
  let obThreads: Thread[] = [
    {
      id: "to",
      quote: "Inline span text",
      anchor: anchorToJSON(anchorOf(obText, 0, 16)!),
      created_by: "ada",
      comments: [{ id: "co", by: "ada", text: "Hi", at: "2026-12-09T10:00:00Z" }],
    },
  ];
  const obCtrl = mountComments(
    obEnv.win,
    {
      selectionNow: () => ({ from: 0, to: 16 }),
      textRanges: () => [makeRangeFor(sp.firstChild as MiniText, sp)],
      lineAt: () => null,
      focus() {},
    },
    {
      text: () => obText,
      person: (l) => ({ name: l, color: "#000" }),
      me: "ada",
      call: async () => ({ threads: obThreads }),
      explain() {},
      zoom: () => 1,
      shows: () => ({ left: 0, right: 1440, top: 0, bottom: 900 }),
      shown: true,
      box: (b) => obEnv.boxes.push(b),
    }
  );
  await Promise.resolve();
  obEnv.flushRaf();
  const observedEls = obEnv.roEls();
  if (
    observedEls.size !== 1 ||
    !observedEls.has(blockP as unknown as Element) ||
    observedEls.has(sp as unknown as Element) ||
    observedEls.has(dcWrap as unknown as Element)
  )
    return `observableBox must skip inline & display:contents and observe blockP, got size=${observedEls.size}`;
  // Hide comments -> hasWork() becomes false -> events/mutations must not schedule rAF
  obCtrl.show(false);
  obEnv.flushRaf();
  obEnv.fireDocEvent("toggle");
  obEnv.fireMutation([{ type: "childList", target: obEnv.body, addedNodes: [new CommentEl("div")], removedNodes: [] }]);
  if (obEnv.stats().pendingRafs !== 0) return "when shown=false, DOM events/mutations must not queue rAF";
  // Empty thread list -> syncObserved unobserves removed thread's block & hasWork() gates events
  obCtrl.show(true);
  obEnv.flushRaf();
  obThreads = [];
  await obCtrl.refresh();
  obEnv.flushRaf();
  if (obEnv.stats().roObserved !== 0) return `removed thread must be unobserved, got ${obEnv.stats().roObserved}`;
  obEnv.fireDocEvent("toggle");
  obEnv.fireMutation([{ type: "childList", target: obEnv.body, addedNodes: [new CommentEl("div")], removedNodes: [] }]);
  if (obEnv.stats().pendingRafs !== 0) return "with 0 threads/no draft/no button, DOM events/mutations must not queue rAF";
  obCtrl.remove();

  // 5. Narrow phone sheet: hiding an active thread clears host.style.height so no blank spacer stays
  const pEnv = makeCommentsHarness({ innerWidth: 390, innerHeight: 760 });
  const pDoc = new Y.Doc();
  const pText = pDoc.getText("p");
  pText.insert(0, "Phone text");
  const pNode = buildVisibilityNode("visible", "Phone text", 100);
  pEnv.body.append(pNode.root!);
  const pThreads: Thread[] = [
    {
      id: "tp",
      quote: "Phone text",
      anchor: anchorToJSON(anchorOf(pText, 0, 10)!),
      created_by: "ada",
      comments: [{ id: "cp", by: "ada", text: "Hi", at: "2026-12-09T10:00:00Z" }],
    },
  ];
  const pCtrl = mountComments(
    pEnv.win,
    {
      selectionNow: () => ({ from: 0, to: 0 }),
      textRanges: () => [makeRangeFor(pNode.textNode, pNode.el)],
      lineAt: () => null,
      focus() {},
    },
    {
      text: () => pText,
      person: (l) => ({ name: l, color: "#000" }),
      me: "ada",
      call: async () => ({ threads: pThreads }),
      explain() {},
      zoom: () => 1,
      shows: () => ({ left: 0, right: 390, top: 0, bottom: 844 }),
      shown: true,
      box: (b) => pEnv.boxes.push(b),
    }
  );
  await Promise.resolve();
  pEnv.flushRaf();
  pEnv.fireDocEvent("click", { target: pNode.el, clientX: 150, clientY: 110 });
  pEnv.flushRaf();
  if (pEnv.cards().length !== 1 || !pEnv.host()?.style.height) return "phone active thread must show sheet with host height";
  pNode.el.setAttribute("hidden", "");
  pEnv.fireMutation([{ type: "attributes", target: pNode.el }]);
  pEnv.flushRaf();
  if (pEnv.cards().length !== 0 || pEnv.host()?.style.height !== "")
    return `phone hidden active thread must clear sheet and host height, got cards=${pEnv.cards().length} height=${pEnv.host()?.style.height}`;
  pCtrl.remove();

  return null;
}
