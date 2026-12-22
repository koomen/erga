// Pointer actions on the text and the presses held among the keys across the page's reload (page-runtime/reader/held-keys.ts holds them, input.ts
// replays them): each is where it was on the page as it was pressed, read as a place in the text when the keys are
// handed over, and moved with the text as the keys before it change it.

import type { HeldInput } from "../../../../contracts/page/editor";
import * as M from "../../../../shared/manuscript";
import { findDiff, textIn } from "../../../../contracts/page/source";
import { EditorSelection } from "@codemirror/state";
import type { TextState } from "./edit";

/** Where each held press is in the text (handOver), as the keys before it change the text. */
const pressed = new WeakMap<HeldInput, number | null>();

/** The browser's caret under a pointer. Some browsers return a position instead of a range. */
export function rangeAtPoint(doc: Document | null, x: number, y: number): Range | null {
  if (!doc) return null;
  if (doc.caretRangeFromPoint) return doc.caretRangeFromPoint(x, y);
  const at = (
    doc as Document & { caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null }
  ).caretPositionFromPoint?.(x, y);
  if (!at) return null;
  const range = doc.createRange();
  range.setStart(at.offsetNode, at.offset);
  range.setEnd(at.offsetNode, at.offset);
  return range;
}

/** A held press's place in the text, from its point in the window: null if it was on no text. */
function pressAt(ts: TextState, p: { x: number; y: number }): number | null {
  const r = rangeAtPoint(ts.host.doc, p.x, p.y);
  return r ? ts.host.posFromDOM(r.startContainer, r.startOffset) : null;
}

/** A press's place after a change of the text from `was` to `now`: at its text, after what went in at its place. */
export function moved(at: number, was: string, now: string): number {
  const d = findDiff(was, now, -1);
  return !d || at < d.from ? at : at >= d.toA ? at + d.toB - d.toA : d.toB;
}

/** The held presses after a key that changed the text. */
export function movePresses(ts: TextState, was: string, now: string): void {
  for (const k of ts.held) {
    const at = pressed.get(k);
    if (at != null) pressed.set(k, moved(at, was, now));
  }
}

/** As the keys are handed over: each held press's place in the text, from the page as it shows the view it had. */
export function findPresses(ts: TextState): void {
  for (const k of ts.held) if ("click" in k) pressed.set(k, pressAt(ts, k.click));
}

/** A held press, replayed: the caret goes to its place in the text. */
export function press(ts: TextState, k: Extract<HeldInput, { click: unknown }>): void {
  const at = pressed.has(k) ? pressed.get(k)! : pressAt(ts, k.click);
  if (at != null) ts.host.setSelection(EditorSelection.single(at)), ts.host.syncDOMSelection(true);
}

/** A double click beyond the last letter selects the last word, not the invisible block break. */
export function lastWord(ts: TextState, e: MouseEvent): void {
  const h = ts.host;
  const dom = h.doc?.getSelection();
  const sel = dom ? h.readSelection()?.main : null;
  const u = sel && M.unitAt(h.units, sel.from);
  if (!dom || !sel || !u || sel.from != M.textEnd(u) || sel.from == M.textStart(u)) return;
  if (sel.empty) {
    // (Beside the block's own lines: a click in the space under it is not on a word.)
    const box = h.elOf(u)?.getBoundingClientRect();
    if (!box || e.clientY < box.top || e.clientY > box.bottom) return;
  } else if (M.unitAt(h.units, sel.to) == u || textIn(h.units, sel.from, sel.to)) return;
  const end = h.domAtPos(sel.from, -1);
  if (!end) return;
  dom.collapse(end.node, end.offset);
  dom.modify("extend", "backward", "word");
  const r = dom.rangeCount ? dom.getRangeAt(0) : null;
  if (r && !r.collapsed) dom.setBaseAndExtent(r.startContainer, r.startOffset, r.endContainer, r.endOffset);
}

/**
 * Where a press beside a line of a list item puts the caret: at that line's end to its right, at its start to its left,
 * for each line of the item. Null for a press on the text, or away from any item's line. (Chromium put the caret at the
 * item's start beside its first line when a list was in it; Firefox didn't move it for a press left of an item's text.)
 */
export function besideItem(ts: TextState, e: MouseEvent): number | null {
  const h = ts.host,
    t = e.target as Element;
  if (!t.closest?.("li, ul, ol")) return null;
  // (In a list's own box, beside its bullets: the items at the press's height.)
  const near = (li: Element) => ((r) => e.clientY >= r.top && e.clientY <= r.bottom)(li.getBoundingClientRect());
  const items = t.matches("ul, ol") ? [...t.children].filter(near) : [t];
  return besideLine(
    ts,
    items.map((li) => h.unitOf(li)),
    e.clientX,
    e.clientY
  );
}

/** The end or start of the line of the items' own text nearest the point (x, y), whichever is beside it; null on the text. */
export function besideLine(ts: TextState, units: (M.Unit | null)[], x: number, y: number): number | null {
  const h = ts.host;
  if (!h.doc) return null;
  const r = h.doc.createRange();
  let best: { d: number; at: number | null } | null = null;
  for (const u of units) {
    const el = u && h.verify(u) ? h.elOf(u) : null;
    if (!el?.closest("li") || el.classList.contains("erga-locked")) continue;
    // The item's own letters (not a list's in it), and the line nearest the point: the boxes nearest it up and down.
    const boxes: { t: Text; i: number; b: DOMRect; dy: number }[] = [];
    for (const n of h.textNodes(el))
      for (let i = 0; i < n.length; i++) {
        r.setStart(n, i), r.setEnd(n, i + 1);
        const b = r.getBoundingClientRect();
        if (b.width) boxes.push({ t: n, i, b, dy: Math.max(b.top - y, y - b.bottom, 0) });
      }
    const dy = Math.min(...boxes.map((b) => b.dy));
    const line = boxes.filter((b) => b.dy <= dy + 1);
    if (!line.length || dy > line[0].b.height) continue;
    const first = line.reduce((a, b) => (b.b.left < a.b.left ? b : a));
    // (A space where the line wraps is the next line's start: the caret goes before it, to show on this line.)
    const words = line.filter((b) => !/[ \t\n\r]/.test(b.t.data[b.i]));
    const last = (words.length ? words : line).reduce((a, b) => (b.b.right > a.b.right ? b : a));
    const d = x < first.b.left ? first.b.left - x : x > last.b.right ? x - last.b.right : 0;
    const at = !d ? null : x < first.b.left ? h.posFromDOM(first.t, first.i) : h.posFromDOM(last.t, last.i + 1);
    if (!best || dy * 1e4 + d < best.d) best = { d: dy * 1e4 + d, at };
  }
  return best?.at ?? null;
}
