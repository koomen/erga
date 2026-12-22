// Your own caret on the page, drawn by the editor. The browser's caret in
// editable text is always 1 px wide, and CSS can change only its colour: next
// to the letters of a large heading it is a hair, hard to find. So the native
// caret is made transparent and this one is drawn in its place, in the page's
// document (like the other people's carets, editor.ts), as wide as suits the
// text at the caret as it shows on the screen: 2 px for body text, up to 3 px
// for large type. A page that scales its text (a canvas with a camera: a
// transform) and the editor's zoom (zoom.ts: the page's frame scaled) change
// its height with the text's, never its width beyond those bounds.
//
// It moves only when something could have moved it (a selection change,
// typing, a scroll, a change to the page's layout, a pan of the page's own:
// moves.ts), at most once a frame. It
// blinks like the native caret, and stays solid for a moment after each move,
// so it doesn't blink away while someone types. It shows only for a collapsed
// selection in editable text, while the page has the focus. Where it can't
// tell where the caret is, it lets the native caret show instead. It is drawn
// under the comments' cards and the editor's controls (one z-index below them): a card hides the text under it, and
// the caret there too.

import type { CaretHooks, TextHalf } from "../../../../contracts/page/editor";
import { isMac } from "../../../../shared/browser/app-keys";

/** The caret's width on the screen: this fraction of the text's size there, from MIN_WIDTH to MAX_WIDTH screen px. */
const WIDTH_EM = 0.085;
const MIN_WIDTH = 1.5,
  MAX_WIDTH = 3;
/** Set on the page's <html> while this caret is drawn: the native one is transparent then. */
const DRAWN = "erga-caret-drawn";
/** Any editable box, a "plaintext-only" one too (a phrase's: page-runtime/room/phrases.ts): else both carets show. */
const EDITS = '[contenteditable]:not([contenteditable="false"])';

const STYLE = `
html.${DRAWN} ${EDITS}, html.${DRAWN} ${EDITS} :not(input, textarea, select) { caret-color: transparent !important; }
erga-caret { all: initial; position: absolute; top: 0; left: 0; z-index: 2147483644; pointer-events: none; display: none; border-radius: 1px; }
erga-caret.on { display: block; animation: erga-caret-a 1s step-end 0.5s infinite; }
erga-caret.on.again { animation-name: erga-caret-b; }
@keyframes erga-caret-a { from, to { opacity: 1; } 50% { opacity: 0; } }
@keyframes erga-caret-b { from, to { opacity: 1; } 50% { opacity: 0; } }
`;

/**
 * Draws the caret in the page (its window: the editor runs in it), at the editor's zoom (`zoom`, how much larger the
 * viewer draws the page). Returns what stops it: the page's own caret again, and nothing of this one left.
 */
export function drawCaret(win: Window & typeof globalThis, zoom: () => number, hooks: CaretHooks): () => void {
  return attach(win.document, win, zoom, hooks);
}

/** A block shortcut can replace the whole line between two paints. Measure the live selection on both sides. */
const lines = new WeakMap<Document, TextHalf["holdLine"]>();

export function holdLine(doc: Document | null) {
  return doc ? lines.get(doc)?.() : undefined;
}

interface Spot {
  x: number;
  y: number;
  width: number;
  height: number;
  color: string;
}

function attach(doc: Document, win: Window & typeof globalThis, zoomOf: () => number, hooks: CaretHooks): () => void {
  const html = doc.documentElement;
  const style = doc.createElement("style");
  style.setAttribute("data-erga-caret", "");
  style.textContent = STYLE;
  (doc.head ?? html).append(style);
  const caret = doc.createElement("erga-caret");
  html.classList.add(DRAWN);
  /** The native caret's colour for each element (the page's caret-color, else its text colour). */
  let colors = new WeakMap<Element, string>();
  let last = "",
    queued = false,
    moved = false,
    stopped = false;
  /**
   * Where a caret at a line's soft wrap shows: at the end of the line above after End or Cmd+ArrowRight, or a click
   * on that line; else at the start of the line below, as the browser draws it. A DOM range can't say which.
   */
  let lineEnd = false,
    clickY: number | null = null;

  const queue = (restart = false) => {
    moved ||= restart;
    if (queued || stopped) return;
    queued = true;
    win.requestAnimationFrame(paint);
  };

  // A heading changes both the margin above the line and the height of the caret. Hold its centre.
  let held: { el: Element; motion: Animation } | null = null;
  function line(includeClipped = false) {
    const spot = measure(includeClipped);
    if (spot && spot != "native") return spot.y - win.scrollY + spot.height / 2;
  }
  lines.set(doc, () => {
    const before = line();
    if (before == null || before < 0 || before >= win.innerHeight) return;
    return (el) => {
      // The new margin can put the line just outside a scrolling box.
      const after = line(true);
      if (after == null) return;
      // Leave subpixel differences from rounding the two caret heights alone.
      let dy = Math.trunc(after - before);
      for (let box = el.parentElement; box && box != doc.scrollingElement && Math.abs(dy) >= 0.5; box = box.parentElement) {
        if (box.scrollHeight <= box.clientHeight || !/auto|scroll/.test(win.getComputedStyle(box).overflowY)) continue;
        const y = box.scrollTop,
          scale = scaleOf(box);
        box.scrollBy({ top: Math.trunc(dy / scale), behavior: "instant" });
        dy -= (box.scrollTop - y) * scale;
      }
      if (Math.abs(dy) < 0.5) return;
      const y = win.scrollY;
      win.scrollBy({ top: dy, behavior: "instant" });
      dy -= win.scrollY - y;
      if (Math.abs(dy) < 0.5 || el.localName == "p") return;
      // The page ran out of scroll. Hold the remaining distance on the heading alone until the writer
      // leaves it. An additive animation keeps the page's own styles intact and never enters the saved HTML.
      held?.motion.cancel();
      const motion = el.animate([{ translate: `0 ${-dy / scaleOf(el)}px` }, { translate: "0 0" }], {
        composite: "add",
        duration: 150,
        easing: "ease-out",
      });
      motion.pause();
      held = { el, motion };
    };
  });

  function paint() {
    queued = false;
    if (stopped) return;
    if (held && !held.el.contains(doc.getSelection()?.focusNode ?? null)) {
      if (held.el.isConnected && !win.matchMedia("(prefers-reduced-motion: reduce)").matches) held.motion.play();
      else held.motion.cancel();
      held = null;
    }
    const spot = measure();
    if (spot == "native") {
      html.classList.remove(DRAWN);
      hide();
      return;
    }
    if (!html.classList.contains(DRAWN)) html.classList.add(DRAWN);
    if (!spot) {
      hide();
      return;
    }
    // The page's own scripts may have replaced the document's children.
    if (!caret.isConnected) {
      last = "";
      html.append(caret);
    }
    if (!style.isConnected) (doc.head ?? html).append(style);
    const key = `${spot.x},${spot.y},${spot.width},${spot.height},${spot.color}`;
    if (key != last) {
      caret.style.cssText = `transform:translate(${spot.x}px,${spot.y}px);width:${spot.width}px;height:${spot.height}px;background:${spot.color}`;
      moved = moved || last != "";
      last = key;
    }
    // Solid again for a moment after each move or keystroke (a new animation restarts its delay).
    if (moved) caret.classList.toggle("again");
    moved = false;
    caret.classList.add("on");
  }

  function hide() {
    if (!last && !caret.classList.contains("on")) return;
    caret.classList.remove("on");
    last = "";
  }

  /** Where to draw the caret; null for no caret; "native" to let the browser's show. */
  function measure(includeClipped = false): Spot | null | "native" {
    if (!doc.hasFocus()) return null;
    const sel = doc.getSelection();
    if (!sel || !sel.rangeCount || !sel.isCollapsed || !sel.focusNode) return null;
    const node = sel.focusNode;
    const el = node.nodeType == 1 ? (node as Element) : node.parentElement;
    if (!el || !(el as HTMLElement).isContentEditable) return null;
    const active = doc.activeElement as HTMLElement | null;
    if (!active?.isContentEditable) return null;
    // The page's scale on the screen (the editor's zoom), and the text's in the page (a transform of the page's own).
    const zoom = zoomOf(),
      scale = scaleOf(el);
    const box = caretBox(sel.getRangeAt(0), el, scale);
    if (!box) return "native";
    if (!includeClipped && cutOff(el, box)) return null;
    const cs = win.getComputedStyle(el);
    // On whole device pixels: the width in the screen's, the place in the page's.
    const dpr = win.devicePixelRatio || 1,
      px = dpr * zoom;
    const snap = (v: number) => Math.round(v * px) / px;
    const screen = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, parseFloat(cs.fontSize) * scale * zoom * WIDTH_EM));
    const width = Math.max(1, Math.round(screen * dpr)) / dpr / zoom;
    return {
      x: snap(box.left - width / 2 + win.scrollX),
      y: snap(box.top + win.scrollY),
      width,
      height: snap(box.height),
      color: colorOf(el),
    };
  }

  /**
   * Whether the caret is out of sight in a box that scrolls its own text (a code block's long line, scrolled away):
   * the browser's own caret is cut off there, and this one would show beside the box, and widen the page.
   */
  function cutOff(el: Element, box: { left: number; top: number; height: number }): boolean {
    for (let e: Element | null = el; e && e != doc.body && e != html; e = e.parentElement) {
      if (e.scrollWidth <= e.clientWidth && e.scrollHeight <= e.clientHeight) continue;
      const cs = win.getComputedStyle(e);
      const r = e.getBoundingClientRect(),
        left = r.left + e.clientLeft,
        top = r.top + e.clientTop,
        k = r.width / ((e as HTMLElement).offsetWidth || r.width || 1);
      if (cs.overflowX != "visible" && (box.left < left - 1 || box.left > left + e.clientWidth * k + 1)) return true;
      if (cs.overflowY != "visible" && (box.top + box.height < top || box.top > top + e.clientHeight * k)) return true;
    }
    return false;
  }

  /** How much larger than its own size an element shows (1 unless a transform scales it). */
  function scaleOf(el: Element): number {
    let e: Element | null = el;
    while (e && !((e as HTMLElement).offsetWidth > 0)) e = e.parentElement;
    if (!e) return 1;
    const k = e.getBoundingClientRect().width / (e as HTMLElement).offsetWidth;
    return Number.isFinite(k) && k > 0 ? k : 1;
  }

  /**
   * The caret's place on screen: the collapsed range's rectangle, or else one worked out from the empty line or
   * block it's in (whose styles are at its own size: `scale` turns them into the page's pixels).
   */
  function caretBox(range: Range, el: Element, scale: number): { left: number; top: number; height: number } | null {
    const rects = range.getClientRects();
    const r = rects[rects.length - 1];
    const before = r && r.height > 0 && (lineEnd || clickY != null) ? lineAbove(range, r) : null;
    if (before && (lineEnd || (clickY! >= before.top && clickY! < before.bottom)))
      return { left: Math.min(before.right, el.getBoundingClientRect().right), top: before.top, height: before.height };
    if (r && r.height > 0) return r;
    // An empty line: a <br> holds it open, and its box is where the line is (also after a code block's last "\n").
    const c = range.startContainer;
    // A caret put after a text node, not in it, has no box of its own: it is at the end of that text.
    const text = c.nodeType == 1 ? c.childNodes[range.startOffset - 1] : null;
    if (text?.nodeType == 3 && /[^\n]$/.test(text.nodeValue!)) {
      const end = doc.createRange();
      end.setStart(text, text.nodeValue!.length);
      const b = end.getBoundingClientRect();
      if (b.height > 0) return b;
    }
    const child =
      c.nodeType == 1
        ? (c.childNodes[range.startOffset] ?? c.childNodes[range.startOffset - 1])
        : range.startOffset == (c as Text).length
          ? c.nextSibling
          : null;
    if (child instanceof win.HTMLBRElement) {
      const b = child.getBoundingClientRect();
      if (b.height > 0) return { left: b.left, top: b.top, height: b.height };
    }
    // Beside an inline image (or another inline box with no text): at its edge, a line tall on its bottom, where
    // typed text goes. Pete's bug: the empty block's place below drew it in the middle of a centred image.
    const kids = c.nodeType == 1 ? c.childNodes : null,
      leftward = win.getComputedStyle(el).direction == "rtl";
    for (const [box, after] of [
      [kids?.[range.startOffset - 1], true],
      [kids?.[range.startOffset], false],
    ] as const) {
      if (!(box instanceof win.Element) || box.textContent?.trim() || !win.getComputedStyle(box).display.startsWith("inline")) continue;
      const b = box.getBoundingClientRect();
      if (!b.width || !b.height) continue;
      const height = Math.min(parseFloat(win.getComputedStyle(el).fontSize) * scale * 1.2, b.height);
      return { left: after != leftward ? b.right : b.left, top: b.bottom - height, height };
    }
    return emptyBlock(win, el, scale);
  }

  /** The box of the character before a caret at the start of a line, if it is on the line above (a soft wrap). */
  function lineAbove(range: Range, r: DOMRect): DOMRect | null {
    const c = range.startContainer,
      k = range.startOffset;
    if (c.nodeType != 3 || k == 0) return null;
    const ch = doc.createRange();
    ch.setStart(c, k - 1);
    ch.setEnd(c, k);
    // (A space at the wrap has a box on each line.)
    return [...ch.getClientRects()].find((b) => b.height > 0 && b.bottom <= r.top + r.height / 2) ?? null;
  }

  /** The colour the native caret would have here: what the page sets, else the text's colour. */
  function colorOf(el: Element): string {
    let color = colors.get(el);
    if (color) return color;
    // Disable our stylesheet instead of toggling html.classList: mutating <html>'s class fires our theme observer,
    // watchMoves and reader.ts, which wiped `colors` and forced full-document style recalcs on every frame.
    const sheet = style.sheet;
    if (sheet) sheet.disabled = true;
    else html.classList.remove(DRAWN);
    const cs = win.getComputedStyle(el);
    color = cs.caretColor == "auto" ? cs.color : cs.caretColor;
    if (sheet) sheet.disabled = false;
    else html.classList.add(DRAWN);
    colors.set(el, color);
    return color;
  }

  const off: (() => void)[] = [];
  const on = (target: Document | Window, type: string, restart = false) => {
    const opts = { capture: true, passive: true },
      f = () => queue(restart);
    if (target == doc) off.push(hooks.listenAsEditor(doc, type, f, opts));
    else {
      target.addEventListener(type, f, opts);
      off.push(() => target.removeEventListener(type, f, opts));
    }
  };
  on(doc, "selectionchange");
  const keyed = (e: Event) => {
    const k = e as KeyboardEvent;
    if (["Shift", "Meta", "Control", "Alt"].includes(k.key)) return;
    lineEnd = k.key == "End" || (isMac && k.metaKey && k.key == "ArrowRight") || (isMac && k.ctrlKey && k.key == "e");
    clickY = null;
  };
  const clicked = (e: Event) => {
    lineEnd = false;
    clickY = (e as MouseEvent).clientY;
  };
  off.push(
    hooks.listenAsEditor(doc, "keydown", keyed, { capture: true, passive: true }),
    hooks.listenAsEditor(doc, "mousedown", clicked, { capture: true, passive: true })
  );
  for (const type of ["keydown", "input", "compositionstart", "compositionupdate", "compositionend", "mousedown"]) on(doc, type, true);
  for (const type of ["mouseup", "focusin", "focusout"]) on(doc, type);
  for (const type of ["focus", "blur", "resize"]) on(win, type);
  // Dark mode can change the text's colour, and so the caret's.
  const dark = win.matchMedia("(prefers-color-scheme: dark)"),
    recolor = () => {
      colors = new WeakMap();
      queue();
    };
  dark.addEventListener("change", recolor);
  // (And the page's own switch of theme: a class, a style or data-theme on <html> or <body>, ignoring our own DRAWN class.)
  const ownless = (c: string) =>
    c
      .replace(/\berga-caret-drawn\b/g, "")
      .trim()
      .replace(/\s+/g, " ");
  let htmlClass = ownless(html.className);
  const themed = new win.MutationObserver((records) => {
    const changed = records.some((r) => {
      if (r.target != html || r.attributeName != "class") return true;
      const next = ownless(html.className);
      if (next == htmlClass) return false;
      htmlClass = next;
      return true;
    });
    if (changed) recolor();
  });
  themed.observe(html, { attributes: true, attributeFilter: ["class", "style", "data-theme"] });
  if (doc.body) themed.observe(doc.body, { attributes: true, attributeFilter: ["class", "style", "data-theme"] });
  // The text around the caret can move without the selection changing: someone else's edit above it, an image that loads, a font.
  const sized = new win.ResizeObserver(() => queue());
  sized.observe(html);
  const changed = new win.MutationObserver(() => queue());
  changed.observe(doc, { childList: true, characterData: true, subtree: true });
  // A scroll, here or in an element, and a page that moves its text itself: a board panned by a drag, a transition.
  off.push(hooks.watchMoves(doc, win, () => queue()));
  queue();
  return () => {
    stopped = true;
    lines.delete(doc);
    held?.motion.cancel();
    for (const f of off) f();
    dark.removeEventListener("change", recolor);
    themed.disconnect();
    sized.disconnect();
    changed.disconnect();
    caret.remove();
    style.remove();
    html.classList.remove(DRAWN);
  };
}

/**
 * Where the caret shows in an empty block (`scale`: how much larger the page draws it): at its content's start, on its
 * first line, by its text-align and direction; null for a block with no box. The gap caret's too (space.ts).
 */
export function emptyBlock(win: Window, block: Element, scale = 1): { left: number; top: number; height: number } | null {
  const b = block.getBoundingClientRect();
  if (!b.width && !b.height) return null;
  const cs = win.getComputedStyle(block);
  const size = parseFloat(cs.fontSize) * scale,
    line = cs.lineHeight == "normal" ? size * 1.2 : parseFloat(cs.lineHeight) * scale;
  const height = Math.min(line, size * 1.2);
  const padL = (parseFloat(cs.paddingLeft) + parseFloat(cs.borderLeftWidth)) * scale,
    padR = (parseFloat(cs.paddingRight) + parseFloat(cs.borderRightWidth)) * scale;
  const rtl = cs.direction == "rtl",
    align = cs.textAlign;
  const end = align == "right" || (align == "end" && !rtl) || ((align == "start" || align == "") && rtl);
  const left = align == "center" ? b.left + (b.width + padL - padR) / 2 : end ? b.right - padR : b.left + padL;
  const top = b.top + (parseFloat(cs.paddingTop) + parseFloat(cs.borderTopWidth)) * scale + (line - height) / 2;
  return { left, top, height };
}
