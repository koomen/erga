// Clicks in the page's empty space, where no text is: below the last block (a paragraph there), and between a block
// that has no text (a demo marked data-erga-noedit, a figure, an embed) and the block beside it. There the caret is
// a gap caret, as ProseMirror's and Notion's: a plain paragraph's caret, drawn in the gap, with no paragraph in the
// file yet. The first key that types puts the paragraph there (materialize); a click elsewhere, Backspace, Escape or
// an arrow leave the file as it was. The DOM's caret meanwhile sits in the next text block (the model's too), so the
// keys still come to the editor: `gapLive` says when they are the gap's.

import type { Text } from "@codemirror/state";
import * as M from "../../../../shared/manuscript";
import { TEXT_ATTR } from "../../../../shared/page-html";
import { clickBelow, documentEnd } from "../api/blocks";
import type { TextState } from "./edit";

const EMPTY_P = "<p><br></p>";

/** Whether `c` is a plain, unstyled flow box (not positioned, bordered or painted as a card or widget). */
export function isFlowBox(c: CSSStyleDeclaration): boolean {
  return (
    ["static", "relative"].includes(c.position) &&
    c.borderStyle == "none" &&
    c.backgroundImage == "none" &&
    c.backgroundColor == "rgba(0, 0, 0, 0)"
  );
}

/** Whether `t` is non-interactive surface space (not a control, widget, no-edit region, own editable box, or custom cursor). */
export function openSpace(ts: TextState, t: Element): CSSStyleDeclaration | null {
  const h = ts.host;
  if (!t?.querySelectorAll || t.localName.startsWith("erga-")) return null;
  if (t.closest(`a[href], button, input, textarea, select, label, [data-erga], [${M.NO_EDIT_ATTR}]`)) return null;
  const own = t.closest("[contenteditable]");
  if (own && own != h.host) return null;
  const c = h.doc!.defaultView!.getComputedStyle(t);
  return ["auto", "default", "text"].includes(c.cursor) ? c : null;
}

/** Whether `t` is empty space in the page's text flow (not a control, widget, no-edit region or custom cursor). */
function emptyFlowSpace(ts: TextState, t: Element): boolean {
  const c = openSpace(ts, t);
  if (!c) return false;
  const root = t == ts.host.doc!.documentElement || t == ts.host.doc!.body;
  return root || isFlowBox(c);
}

/**
 * A click in the empty space below the document's last element: reuses a trailing empty paragraph or appends a new one
 * (blocks.ts, clickBelow). Null for clicks beside/above content, in non-scrolling full-window pages (slides, canvas),
 * or outside plain flow space.
 */
export function belowEnd(ts: TextState, e: MouseEvent): (ReturnType<typeof clickBelow> & { after: Element | null }) | null {
  const h = ts.host;
  const doc = h.doc,
    win = h.win;
  if (!doc || !win || !h.tree || !h.bound || h.rendering) return null;
  const t = e.target as Element;
  if (!emptyFlowSpace(ts, t)) return null;
  // Full-window non-scrolling pages (canvas, slides, pan boards) have no document bottom to append a paragraph to.
  if (typeof (win as Window & { ergaInset?: unknown }).ergaInset == "function") return null;
  const rootY = win.getComputedStyle(doc.documentElement).overflowY;
  const bodyY = rootY == "visible" && doc.body ? win.getComputedStyle(doc.body).overflowY : rootY;
  if (bodyY == "hidden" || bodyY == "clip") return null;
  const canEnter = (node: M.ElementNode): boolean => {
    const dom = h.nodeOf(node);
    if (!dom) return false;
    const r = dom.getBoundingClientRect();
    if (!r.width && !r.height) return false;
    const cs = win.getComputedStyle(dom);
    if (!isFlowBox(cs) || cs.boxShadow != "none") return false;
    if (cs.overflowY == "hidden" || cs.overflowY == "clip") return false;
    if (cs.display.includes("flex") && !cs.flexDirection.startsWith("column")) return false;
    return true;
  };
  const html = h.src();
  const { last } = documentEnd(html, h.tree, h.units, canEnter);
  const root = t == doc.documentElement || t == doc.body;
  if (last) {
    const lastDom = h.nodeOf(last);
    if (!lastDom) return null;
    const r = lastDom.getBoundingClientRect();
    if ((!r.width && !r.height) || e.clientY <= r.bottom) return null;
    if (!root && !t.contains(lastDom)) return null;
    for (const el of doc.querySelectorAll(`[${TEXT_ATTR}]`)) {
      const box = el.getBoundingClientRect();
      if ((box.width || box.height) && e.clientY <= box.bottom) return null;
    }
  } else if (!root) {
    return null;
  }
  const step = clickBelow(html, h.tree, h.units, { editable: (u) => h.verify(u), canEnter });
  // A click on an unfocused page (dismissing a popover or switching windows) focuses the page without mutating it.
  return step.changes.length && !doc.hasFocus() ? null : { ...step, after: last ? (h.nodeOf(last) ?? null) : null };
}
/** A gap caret: where its paragraph goes, and the source and caret it stands on (a change of either ends it). */
export interface Gap {
  at: number;
  /** The HTML that goes in at `at`, with the empty paragraph (EMPTY_P) the typing goes into. */
  insert: string;
  doc: Text;
  caret: number;
  /** Where it shows now, in the page's coordinates (they move with a scroll or a layout's change). */
  place: () => { left: number; top: number; height: number } | null;
}

/** A block with no text a person types in: a demo, a figure, an embed, a widget. */
const BLOCKS = "figure, img, picture, video, audio, iframe, embed, object, canvas, svg, hr";
function noText(el: Element): boolean {
  return el.matches(`[${M.NO_EDIT_ATTR}], ${BLOCKS}`) || (!el.matches(`[${TEXT_ATTR}]`) && !el.querySelector(`[${TEXT_ATTR}]`));
}
/** The element's box, if it shows (not a script, a style, or Erga's own). */
const shown = (el: Element | null) => {
  if (!el || el.localName.startsWith("erga-")) return null;
  const r = el.getBoundingClientRect();
  return r.width || r.height ? r : null;
};
/** A line's height of plain text in `el`. */
const lineOf = (el: Element) => {
  const c = el.ownerDocument.defaultView!.getComputedStyle(el);
  return parseFloat(c.lineHeight) || parseFloat(c.fontSize) * 1.5 || 24;
};

/**
 * The gap caret for a click between `above` and `below` (a block after it, or none: the page's end), one of them
 * with no text: the paragraph goes after `above` in the source, and the caret is the next text's (or the last).
 */
function gapAfter(ts: TextState, above: Element, below: Element | null, insert?: { at: number; insert: string }): Gap | null {
  const h = ts.host;
  const node = h.sourceOf(above);
  if (!node || (node.selfClosing && !/^(img|hr|embed)$/.test(node.tag))) return null;
  const src = h.src();
  const at = insert?.at ?? node.to;
  const next = h.units.find((u) => u.from >= at && h.verify(u));
  const prev = [...h.units].reverse().find((u) => u.to <= at && h.verify(u));
  const caret = next ? M.textStart(next) : prev ? M.textEnd(prev) : null;
  if (caret == null) return null;
  const win = h.win!;
  const place = () => {
    const a = shown(above);
    if (!a) return null;
    const b = below && shown(below);
    // (Its top: the first line of the block below, past its padding, where it has text.)
    let bottom = b ? b.top : a.bottom + 2 * lineOf(above.parentElement ?? above);
    if (b && below!.matches(`[${TEXT_ATTR}]`)) {
      const r = h.doc!.createRange();
      r.selectNodeContents(below!);
      bottom = r.getClientRects()[0]?.top ?? bottom;
    }
    const line = Math.min(lineOf(above.parentElement ?? above), Math.max(8, bottom - a.bottom - 4));
    const left = Math.min(a.left, b?.left ?? a.left);
    return { left: left + win.scrollX, top: (a.bottom + bottom - line) / 2 + win.scrollY, height: line };
  };
  return { at, insert: insert?.insert ?? `\n${M.lineIndent(src, node.from)}${EMPTY_P}`, doc: h.state.doc, caret, place };
}

/**
 * The gap caret a click makes, if it is in a gap: between two blocks of a column, one with no text, or in the
 * padding above a text block that follows one; and below the page's last block when that has no text (`below`:
 * what a click there would do, belowEnd).
 */
export function gapAt(ts: TextState, e: MouseEvent, below: ReturnType<typeof belowEnd>): Gap | null {
  const h = ts.host;
  if (below) {
    const one = below.changes.length == 1 ? below.changes[0] : null;
    return one?.insert?.includes(EMPTY_P) && below.after && noText(below.after)
      ? gapAfter(ts, below.after, null, { at: one.from, insert: one.insert })
      : null;
  }
  const t = e.target as Element;
  const y = e.clientY;
  const u = h.unitOf(t),
    el = u && h.elOf(u);
  if (el) {
    // In the padding above a text block's first line, after a block with no text.
    let prev = el.previousElementSibling;
    while (prev && !shown(prev)) prev = prev.previousElementSibling;
    const r = h.doc!.createRange();
    r.selectNodeContents(el);
    const top = r.getClientRects()[0]?.top;
    return prev && noText(prev) && top != null && y < top ? gapAfter(ts, prev, el) : null;
  }
  if (!openSpace(ts, t)) return null;
  const kids = [...t.children].filter((c) => shown(c));
  for (let i = 0; i + 1 < kids.length; i++) {
    const a = kids[i],
      b = kids[i + 1];
    if (y < shown(a)!.bottom || y >= shown(b)!.top) continue;
    // (A gap of a few pixels is the blocks' own edge, not room for a line.)
    if (shown(b)!.top - shown(a)!.bottom < 6) return null;
    return noText(a) || noText(b) ? gapAfter(ts, a, b) : null;
  }
  return null;
}

/** Whether the gap caret stands: on the source and the caret it was made on. */
export function gapLive(ts: TextState): boolean {
  const g = ts.gap,
    h = ts.host;
  return !!g && g.doc == h.state.doc && h.state.selection.main.empty && h.state.selection.main.head == g.caret && !!h.doc;
}

/** Shows the gap caret, in place of the editor's own, until it no longer stands (each frame: gapLive). */
export function showGap(ts: TextState, gap: Gap): void {
  const h = ts.host;
  const doc = h.doc!,
    win = h.win!;
  ts.gap = gap;
  h.dispatch({ selection: { anchor: gap.caret }, userEvent: "select" });
  const bar = doc.createElement("erga-gap");
  bar.style.cssText =
    "all: initial; position: absolute; z-index: 2147483644; pointer-events: none; width: 2px; border-radius: 1px; background: currentColor; animation: erga-gap 1s step-end 0.5s infinite;";
  const style = doc.createElement("style");
  style.textContent = "@keyframes erga-gap { 50% { opacity: 0; } } html.erga-gap erga-caret { display: none !important; }";
  const color = win.getComputedStyle(doc.body).color;
  bar.style.color = color;
  doc.documentElement.append(style, bar);
  doc.documentElement.classList.add("erga-gap");
  const frame = () => {
    const at = ts.gap == gap && gapLive(ts) && h.hasFocus() ? gap.place() : null;
    if (!at) {
      if (ts.gap == gap) ts.gap = null;
      bar.remove();
      style.remove();
      if (!ts.gap) doc.documentElement.classList.remove("erga-gap");
      return;
    }
    Object.assign(bar.style, { left: `${at.left}px`, top: `${at.top}px`, height: `${at.height}px` });
    win.requestAnimationFrame(frame);
  };
  frame();
}

/** The gap caret's paragraph, empty, in the file now, the caret in it: for the key that types into it. */
export function materialize(ts: TextState): void {
  const g = ts.gap!;
  ts.gap = null;
  const p = g.at + g.insert.indexOf(EMPTY_P) + 3;
  // (One undo step with the typing that follows: the undo after "Hi" takes the paragraph too.)
  ts.host.dispatch(
    { changes: { from: g.at, insert: g.insert }, selection: { anchor: p }, userEvent: "input.type", scrollIntoView: true },
    "type"
  );
}
