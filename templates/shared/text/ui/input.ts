// The page editor's events: the keys, input, composition, the pointer and the selection, turned into edits; and the
// keys held while the editor can't take them.

import { EditorSelection } from "@codemirror/state";
import * as M from "../../../../shared/manuscript";
import { escapeAttr, escapeHtmlText } from "../../../../shared/html";
import { TEXT_ATTR } from "../../../../shared/page-html";
import { followMod, isMac } from "../../../../shared/browser/app-keys";
import type { EditorHost, HeldInput, ImageSpot, TextHalf } from "../../../../contracts/page/editor";
import { contentIn, exitAnchorEnd, findDiff, norm, placeholderBr, same, setChecked, textIn } from "../../../../contracts/page/source";
import * as MD from "../api/markdown";
import { clickBelow, documentEnd, leaveCode } from "../api/blocks";
import { blockRange, editableAt, placeholderDrops, rules } from "../api/rules";
import { deleteChar, enter, indentItem, insertText, page, replaceRange, selectAll, take, type TextState } from "./edit";
import { clearStyles, styleKey } from "./format";
import { tableRow } from "./markdown";
import { copy, cut, paste } from "./clipboard";
import { findPresses, movePresses, press } from "./presses";

/** The selection moves a held arrow, Home or End key makes, if the editor doesn't take the key itself. */
const MOVES: Record<string, [string, string]> = {
  ArrowLeft: ["backward", "character"],
  ArrowRight: ["forward", "character"],
  ArrowUp: ["backward", "line"],
  ArrowDown: ["forward", "line"],
  Home: ["backward", "lineboundary"],
  End: ["forward", "lineboundary"],
};

/** A checkbox's tag in the source. */
const CHECKBOX = /<input\b[^>]*\btype\s*=\s*["']?checkbox\b[^>]*>/gi;

/** The Mac's Control keys that move the caret as the arrows do (Control-N a line down, ...): at a unit's edge, into the next. */
const EMACS: Record<string, string> = { n: "ArrowDown", p: "ArrowUp", f: "ArrowRight", b: "ArrowLeft" };

/** Whether a keydown event is an undo or redo shortcut (platform-aware). */
function historyKey(e: KeyboardEvent): "undo" | "redo" | null {
  const mod = isMac ? e.metaKey : e.ctrlKey;
  if (!mod || e.altKey) return null;
  const k = e.key.toLowerCase();
  if (k == "z") return e.shiftKey ? "redo" : "undo";
  if (k == "y" && !e.shiftKey && !isMac) return "redo";
  return null;
}

export function bind(ts: TextState): void {
  const h = ts.host;
  const doc = h.doc!;
  const win = h.win!;
  const on = <K extends keyof DocumentEventMap>(type: K, f: (e: DocumentEventMap[K]) => void, opts?: AddEventListenerOptions) => {
    h.onCleanup(h.listenAsEditor(doc, type, f as EventListener, opts));
  };
  // Read-only (readOnly: someone edits the source, or reload was stopped): nothing changes the text; undo/redo refuses visibly.
  on("beforeinput", (e) => {
    const ie = e as InputEvent;
    if (h.readOnly) {
      e.preventDefault();
      if (ie.inputType == "historyUndo") h.undo();
      else if (ie.inputType == "historyRedo") h.redo();
      return;
    }
    if (!holdKey(ts, e, { input: ie.inputType, data: ie.data })) beforeinput(ts, ie);
  });
  // Reconciles native DOM mutations the editor couldn't prevent (non-cancelable beforeinput, macOS inline predictive
  // text, autocorrect, Safari composition commit events, or direct browser replacements).
  on("input", (e) => {
    if (h.readOnly || h.composing || h.rendering) return;
    reconcileInput(ts, e as InputEvent);
  });
  on("keydown", (e) => {
    if (h.readOnly) {
      const hk = historyKey(e);
      if (hk) {
        e.preventDefault();
        e.stopPropagation();
        if (hk == "redo") h.redo();
        else h.undo();
      }
      return;
    }
    if (!holdKey(ts, e, { key: e.key, shift: e.shiftKey, alt: e.altKey, ctrl: e.ctrlKey, meta: e.metaKey })) keydown(ts, e);
  });
  on("compositionstart", (e) => {
    if (!ours(ts, e)) return;
    // A selection across blocks that the composed text replaces goes first, by the editor: the browser would
    // delete it itself, and join the blocks in the page alone.
    const sel = h.currentSelection();
    if (M.unitAt(h.units, sel.from) != M.unitAt(h.units, sel.to)) replaceRange(ts, sel.from, sel.to, "", "delete");
    ts.pendingInputEl = null;
    const node = h.doc?.getSelection()?.anchorNode;
    const u = (node ? h.unitOf(node) : null) ?? M.unitAt(h.units, h.state.selection.main.head);
    h.composing = { el: (u && h.elOf(u)) ?? null, phase: "draft" };
  });
  // The composed letters are in the page before they are in the source: a block that was empty shows them, and no
  // longer what the page says of an empty block (its grey hint: render.ts, erga-composing).
  on("compositionupdate", (e) => {
    // (The block by the page's own selection: the editor's stays where it was until the composition's end.)
    const node = ours(ts, e) ? h.doc?.getSelection()?.anchorNode : null;
    const u = node ? h.unitOf(node) : null;
    const el = u ? h.elOf(u) : null;
    if (el) {
      // Some keyboards first supply a selection on update. Record the insertion point with its
      // block once so a concurrent edit can map it. Later updates already include provisional text.
      if (h.composing && !h.composing.el) {
        h.currentSelection();
        h.composing.el = el;
      }
      el.classList.toggle("erga-composing", !!(e as CompositionEvent).data);
    }
  });
  on("compositionend", (e) => {
    if (h.composing || ours(ts, e)) compositionend(ts, (e as CompositionEvent).data);
  });
  on("selectionchange", () => selectionchange(ts));
  // The page's window has the focus again (the shell closed a card): the text that had it takes it at once, before
  // the shell's word comes, or a key meanwhile would find a <body> the browser does not edit in.
  const back = () => {
    if (!h.leftText && h.inText()) h.focus();
  };
  win.addEventListener("focus", back);
  h.onCleanup(() => win.removeEventListener("focus", back));
  let focused = false;
  on("focusin", (e) => {
    if (e.target != h.host) return;
    focused = true;
    h.leftText = false;
  });
  // The text lost the focus to something else in the page (a script's blur(), a button): the <body> is not editable
  // until a click on text, so the page's own keys work there. Not when the window lost it (a card in the shell).
  on("focusout", (e) => {
    if (e.target != h.host) return;
    focused = false;
    setTimeout(() => {
      if (!focused && h.doc?.hasFocus()) {
        h.editable(false);
        if (!inOwnControls(h.doc)) h.notify({ docChanged: false, selectionSet: true, rendered: false, changes: null, remote: false });
      }
    });
  });
  on("paste", (e) => {
    if (ours(ts, e) && !h.readOnly) paste(ts, e);
  });
  on("cut", (e) => {
    if (ours(ts, e) && !h.readOnly) cut(ts, e);
  });
  on("copy", (e) => {
    if (ours(ts, e)) copy(ts, e);
  });
  on("dragstart", (e) => {
    if (ours(ts, e)) e.preventDefault();
  });
  // (Files dragged from the computer: drop.ts, bindDrops. Nothing else is dropped into the text.)
  on("drop", (e) => {
    if (!h.hasFiles(e) && ours(ts, e)) e.preventDefault();
  });
  on("mousedown", (e) => mousedown(ts, e));
  on("dblclick", (e) => {
    if (ours(ts, e)) lastWord(ts, e as MouseEvent);
  });
  on("click", (e) => tick(ts, e));
  // Holding ⌘ (Mac) or Ctrl (other) shows links in editable text as clickable pointers (terminal convention).
  const setMod = (on: boolean) => doc.documentElement.toggleAttribute("data-erga-mod", on);
  on("keydown", (e) => setMod(followMod(e)), { capture: true });
  on("keyup", (e) => setMod(followMod(e)), { capture: true });
  on("pointermove", (e) => setMod(followMod(e)), { capture: true, passive: true });
  const clearMod = () => setMod(false);
  win.addEventListener("blur", clearMod);
  doc.addEventListener("visibilitychange", clearMod);
  h.onCleanup(() => {
    win.removeEventListener("blur", clearMod);
    doc.removeEventListener("visibilitychange", clearMod);
    clearMod();
  });
  // A caret the browser put outside the text goes into it before the next paint (see snapCaret).
  on("mouseup", () => win.requestAnimationFrame(() => snapCaret(ts, true)));
  on("keydown", () => win.requestAnimationFrame(() => snapCaret(ts, false)));
}

/** Where files dragged over the page would go in: a source position in editable text, and the DOM's caret there. */
function dropAt(ts: TextState, e: DragEvent): { pos: number; range: Range } | null {
  const h = ts.host;
  const range = h.doc?.caretRangeFromPoint?.(e.clientX, e.clientY);
  if (!range) return null;
  const node = range.startContainer,
    el = node.nodeType == 1 ? (node as Element) : node.parentElement;
  if (!el || el.closest('[contenteditable="false"], input, textarea, select')) return null;
  const u = h.unitOf(node);
  const pos = u && h.verify(u) ? h.posFromDOM(node, range.startOffset) : null;
  return pos != null && editableAt(u!, pos) ? { pos, range } : null;
}

/**
 * Where images dragged over the text go: before or after the paragraph or heading under the pointer (its upper half:
 * before), never inside its text. Null on any other block: they go in at the pointer, as other files do.
 */
function imageDropAt(ts: TextState, e: DragEvent): { pos: number; spot: ImageSpot } | null {
  const h = ts.host;
  const at = dropAt(ts, e),
    u = at && M.unitAt(h.units, at.pos),
    el = u && h.elOf(u);
  if (!u || !el || !/^(p|h[1-6])$/.test(u.tag)) return null;
  const r = el.getBoundingClientRect(),
    side = e.clientY < r.top + r.height / 2 ? "before" : "after";
  return { pos: side == "before" ? u.contentFrom : u.contentTo, spot: { el, side } };
}

/** Where files dragged to the pointer go into the text (drop.ts asks: TextHalf.dropAt): images between two blocks, others in the line. */
export function textDrop(ts: TextState, e: DragEvent, images: boolean): ReturnType<TextHalf["dropAt"]> {
  const spot = images ? imageDropAt(ts, e) : null;
  if (spot) return { pos: spot.pos, sign: { spot: spot.spot } };
  const at = dropAt(ts, e);
  return at && { pos: at.pos, sign: { range: at.range } };
}

/**
 * Puts the files dropped or pasted at `at` (drop.ts, pasteFiles) there, in order: an image as an `<img>` (with its
 * size, if known: the page keeps its place while the bytes come), another file as a link to it with its name as the
 * text. Images at the start or end of a paragraph or heading go in as paragraphs of their own, before or after it;
 * in the middle of the text, or into an empty line, as they are. No image is wider than the text. The caret stays
 * where it is. False if the text there can't take them (it changed meanwhile).
 */
export function insertFiles(
  ts: TextState,
  at: number,
  items: { href: string; name: string; image: boolean; width?: number; height?: number }[]
): boolean {
  const h = ts.host;
  const u = M.unitAt(h.units, at);
  if (!items.length || !u || !h.verify(u) || !editableAt(u, at)) return false;
  const htmlSrc = h.src();
  const size = (i: { width?: number; height?: number }) => (i.width && i.height ? ` width="${i.width}" height="${i.height}"` : "");
  const html = items.map((i) =>
    i.image
      ? `<img style="max-width: 100%; height: auto" src="${escapeAttr(i.href)}"${size(i)} alt="${escapeAttr(i.name)}">`
      : `<a href="${escapeAttr(i.href)}">${escapeHtmlText(i.name)}</a>`
  );
  const before = contentIn(htmlSrc, u, u.contentFrom, at),
    after = contentIn(htmlSrc, u, at, u.contentTo);
  if (items.some((i) => i.image) && /^(p|h[1-6])$/.test(u.tag) && before != after) {
    // Each image centred, in a paragraph of its own.
    const sep = "\n" + M.lineIndent(htmlSrc, u.openFrom),
      blocks = html.map((img) => (img.startsWith("<img ") ? `<p style="text-align: center">${img}</p>` : `<p>${img}</p>`)).join(sep);
    h.dispatch({
      changes: before ? { from: u.to, insert: sep + blocks } : { from: u.from, insert: blocks + sep },
      userEvent: "input.drop",
    });
    return true;
  }
  // A link can't hold another: the links go between the parts of the one at the drop.
  const stack = M.inlineStackAt(htmlSrc, u, at),
    split = items.some((i) => !i.image) && stack.some((t) => t.tag == "a");
  const insert = split ? M.closeTags(stack) + html.join("") + M.openTags(stack) : html.join("");
  h.dispatch({ changes: [{ from: at, to: at, insert }, ...placeholderDrops(htmlSrc, [u], at, at, true)], userEvent: "input.drop" });
  return true;
}

/**
 * Whether an event comes from manuscript rather than from a widget, input or plain page. Keys, input and the clipboard
 * go to the editing host itself: there, the selection says whether they are the text's.
 */
function ours(ts: TextState, e: Event): boolean {
  const h = ts.host;
  const t = e.target as Node | null;
  if (!t) return false;
  const el = t.nodeType == 1 ? (t as Element) : t.parentElement;
  if (!el || inIsland(ts, el)) return false;
  if (el.closest(`[${TEXT_ATTR}]`)) return true;
  if (el != h.host || /^(mouse|pointer|click|drag|drop)/.test(e.type)) return false;
  const sel = h.doc?.getSelection?.();
  const inEditable = (n: Node | null | undefined) => {
    const fe = n && (n.nodeType == 1 ? (n as Element) : n.parentElement);
    return !!fe && h.host!.contains(fe) && !inIsland(ts, fe);
  };
  return inEditable(sel?.focusNode) || inEditable(sel?.anchorNode);
}

/** Whether an element is in an island of the editing host, or is a control of its own, or a box the page edits itself. */
function inIsland(ts: TextState, el: Element): boolean {
  return !!el.closest(`[contenteditable="false"], [${M.NO_EDIT_ATTR}], input, textarea, select`) || ts.host.pageOwnBox(el);
}

/** Whether focus is in Erga's own page controls (link bar, type menu, comments), which act on the editor's selection. */
function inOwnControls(doc: Document): boolean {
  return !!doc.activeElement?.localName.startsWith("erga-");
}

/**
 * A caret the browser put outside the text (between blocks, in an island it does not skip, as an <svg>, or after the
 * last block in Firefox) goes into the nearest text block, the way it moved: none that way, the other way. A click in
 * an island (`click`) leaves it there: the click was the island's (a widget's).
 */
function snapCaret(ts: TextState, click: boolean): void {
  const h = ts.host;
  const sel = h.doc?.getSelection?.();
  if (!sel?.focusNode || !sel.isCollapsed || !h.inText() || h.composing || h.rendering) return;
  if (h.posFromDOM(sel.focusNode, sel.focusOffset) != null) return;
  const at = sel.focusNode.nodeType == 1 ? (sel.focusNode as Element) : sel.focusNode.parentElement;
  if (click && at && inIsland(ts, at)) return;
  // Forward, unless the caret that was is after this one. (It has no place on the page when the page's script took
  // its block out: then forward.)
  const was = h.domAtPos(h.state.selection.main.head);
  const r = h.doc!.createRange();
  r.setStart(sel.focusNode, sel.focusOffset);
  const forward = ((was && h.pointIn(r, was.node, was.offset)) ?? 0) <= 0;
  const pos = h.posNear(sel.focusNode, sel.focusOffset, forward) ?? h.posNear(sel.focusNode, sel.focusOffset, !forward);
  if (pos == null) return;
  h.dispatch({ selection: { anchor: pos }, userEvent: "select" });
}

/**
 * A double-click on the right half of a block's last letter, or beside its last line: the browser selects the break
 * after the block (from its end to the start of the next), which shows nothing, or, after the page's last block,
 * nothing at all. The block's last word is selected, as in a word processor.
 */
function lastWord(ts: TextState, e: MouseEvent): void {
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

function mousedown(ts: TextState, e: MouseEvent): void {
  const h = ts.host;
  // Inside manuscript the browser doesn't follow links; a ⌘-click (Mac) or Ctrl-click (other) opens one in a new tab
  // (page-runtime/reader/reader.ts, on the click), leaving the caret and any selection where they were.
  if (e.button == 0 && followMod(e) && ours(ts, e) && (e.target as Element).closest?.("a[href]")) {
    e.preventDefault();
    return;
  }
  // A to-do item's checkbox takes the click (tick), never the focus: the caret stays where it is, and so do the keys.
  if (e.button == 0 && (e.target as Element).matches?.('input[type="checkbox" i]') && h.unitOf(e.target as Node)) {
    e.preventDefault();
    return;
  }
  // A click on the text after Escape (leaveText), or after the text lost the focus: the page's text is editable again,
  // before the browser puts the caret.
  if ((h.leftText || !h.host?.hasAttribute("contenteditable")) && e.button == 0 && ours(ts, e)) {
    h.leftText = false;
    h.editable(true);
  }
  if (e.button == 0) {
    // A press in the selection would drag its text, which the editor doesn't do (dragstart): it starts a new one.
    const sel = h.doc!.getSelection();
    if (!e.shiftKey && sel && !sel.isCollapsed && ours(ts, e)) sel.removeAllRanges();
    // A double or triple click in a block that shows no text (its grey hint, "Untitled") is a click: it has no word or
    // line to select. (Chromium's selected into the next block; Firefox's lost the caret.)
    const u = e.detail > 1 && !e.shiftKey && !h.readOnly && ours(ts, e) ? h.unitOf(e.target as Node) : null;
    const at = u && h.verify(u) && h.elOf(u)?.classList.contains("erga-empty") ? (placeholderBr(h.src(), u)?.from ?? M.textStart(u)) : null;
    if (at != null && editableAt(u!, at)) {
      e.preventDefault();
      h.dispatch({ selection: { anchor: at }, userEvent: "select" });
      if (!h.hasFocus()) h.focus();
      return;
    }
    // A click in the empty space below the document's last element places the caret in a trailing empty paragraph or
    // creates one; a click beside text puts the caret in the nearest unit so typed keys aren't lost.
    if (!e.shiftKey && e.detail <= 1 && !ours(ts, e)) {
      const below = !h.readOnly ? belowEnd(ts, e) : null;
      if (below) {
        e.preventDefault();
        h.leftText = false;
        take(ts, below);
        if (!h.hasFocus()) h.focus();
        return;
      }
      const beside = caretBeside(ts, e);
      if (beside != null) {
        e.preventDefault();
        h.leftText = false;
        h.dispatch({ selection: { anchor: beside }, userEvent: "select" });
        if (!h.hasFocus()) h.focus();
        return;
      }
    }
  }
}

/** Whether `c` is a plain, unstyled flow box (not positioned, bordered or painted as a card or widget). */
function isFlowBox(c: CSSStyleDeclaration): boolean {
  return (
    ["static", "relative"].includes(c.position) &&
    c.borderStyle == "none" &&
    c.backgroundImage == "none" &&
    c.backgroundColor == "rgba(0, 0, 0, 0)"
  );
}

/** Whether `t` is non-interactive surface space (not a control, widget, no-edit region, own editable box, or custom cursor). */
function openSpace(ts: TextState, t: Element): CSSStyleDeclaration | null {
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
function belowEnd(ts: TextState, e: MouseEvent): ReturnType<typeof clickBelow> | null {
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
  return step.changes.length && !doc.hasFocus() ? null : step;
}

/**
 * Where a click on the page next to its text puts the caret: in the unit nearest the click (up and down first), at
 * the start or end of the line beside the click, or of the unit if the click is above or below it. Null for a click
 * on anything else (a button, a link, the page's own editable box), or with no unit to take it.
 */
function caretBeside(ts: TextState, e: MouseEvent): number | null {
  const h = ts.host;
  if (h.readOnly) return null;
  const t = e.target as Element;
  const c = openSpace(ts, t);
  if (!c) return null;
  const flow = t == h.doc!.documentElement || t == h.doc!.body || isFlowBox(c);
  const off = (v: number, lo: number, hi: number) => (v < lo ? lo - v : v > hi ? v - hi : 0);
  let best: { el: Element; r: DOMRect } | null = null,
    bd = Infinity;
  for (const el of t.querySelectorAll(`[${TEXT_ATTR}]`)) {
    if (el.classList.contains("erga-locked") || inIsland(ts, el)) continue;
    if (!flow && !el.classList.contains("erga-empty")) continue;
    const r = el.getBoundingClientRect();
    if (!r.width && !r.height) continue;
    const dy = off(e.clientY, r.top, r.bottom);
    if (!flow && dy > 20) continue;
    // (A tie goes to the later unit: a nested list's item over the item that holds it.)
    const d = dy * 1e4 + off(e.clientX, r.left, r.right);
    if (d <= bd) [best, bd] = [{ el, r }, d];
  }
  const u = best && h.unitOf(best.el);
  if (!best || !u || !h.verify(u)) return null;
  const br = placeholderBr(h.src(), u);
  if (br) return br.from;
  const { r } = best;
  if (e.clientY < r.top) return M.textStart(u);
  if (e.clientY > r.bottom) return M.textEnd(u);
  const x = Math.min(Math.max(e.clientX, r.left + 1), r.right - 1);
  const hit = h.doc!.caretRangeFromPoint?.(x, e.clientY);
  const pos = hit && best.el.contains(hit.startContainer) ? h.posFromDOM(hit.startContainer, hit.startOffset) : null;
  return pos ?? (e.clientX < r.left ? M.textStart(u) : M.textEnd(u));
}

/**
 * A click on a checkbox in the text (a to-do item's) ticks it in the file: its `checked` attribute, an edit like any
 * other, which undo takes back.
 */
function tick(ts: TextState, e: MouseEvent): void {
  const h = ts.host;
  const box = e.target as HTMLInputElement;
  if (!box.matches?.('input[type="checkbox" i]')) return;
  const u = h.unitOf(box),
    el = u && h.elOf(u);
  if (!u || !el || !h.verify(u)) return;
  const html = h.src();
  const k = [...el.querySelectorAll('input[type="checkbox" i]')].indexOf(box);
  const tag = [...html.slice(u.contentFrom, u.contentTo).matchAll(CHECKBOX)][k];
  if (!tag) return;
  const from = u.contentFrom + tag.index!;
  // The file decides: the click is cancelled, and the checkbox shows the file once the browser has put it back.
  e.preventDefault();
  h.dispatch({
    changes: { from, to: from + tag[0].length, insert: setChecked(tag[0], !/\schecked\b/i.test(tag[0])) },
    userEvent: "input.check",
  });
  setTimeout(() => h.showChecks());
}

function selectionchange(ts: TextState): void {
  const h = ts.host;
  if (h.writingSelection || h.composing || h.rendering || !h.doc) return;
  const sel = h.readSelection();
  const main = h.state.selection.main;
  if (!sel) {
    // Keep the model's selection while focus is in the editor's own bar/menu, or left the frame without selecting
    // elsewhere on the page; otherwise collapse any stale range so bars and menus hide while keeping the DOM selection.
    if (inOwnControls(h.doc)) return;
    if (!h.doc.getSelection?.()?.anchorNode && !h.doc.hasFocus()) return;
    if (!main.empty) h.setSelection(EditorSelection.single(main.head));
    h.notify({ docChanged: false, selectionSet: true, rendered: false, changes: null, remote: false });
    return;
  }
  // Already the model's (currentSelection reads the DOM's first, for the shell's snapshot say), but maybe not told yet.
  if (sel.main.anchor == main.anchor && sel.main.head == main.head) {
    if (!h.told?.eq(main)) h.notify({ docChanged: false, selectionSet: true, rendered: false, changes: null, remote: false });
    return;
  }
  if (h.sameSpot(sel.main, main)) return;
  h.setSelection(sel);
  h.notify({ docChanged: false, selectionSet: true, rendered: false, changes: null, remote: false });
}

/** Returns whether the editor took the key (the browser does nothing with it then). */
function keydown(ts: TextState, e: KeyboardEvent): boolean {
  const h = ts.host;
  if (h.composing || e.isComposing) return false;
  // App shortcuts work anywhere in the page; editing keys only in manuscript.
  if (h.config.onKey?.(e)) {
    e.preventDefault();
    e.stopPropagation();
    return true;
  }
  if (!h.inText() || !ours(ts, e)) return false;
  const mod = isMac ? e.metaKey : e.ctrlKey;
  const key = e.key.toLowerCase();
  const hk = historyKey(e);
  let handled = false;
  if (key == "enter" && !mod && !e.altKey) handled = enter(ts, e.shiftKey);
  else if (isMac && (key == "home" || key == "end") && !e.altKey && !e.ctrlKey) handled = lineEnd(ts, key == "end", e.shiftKey, e.metaKey);
  else if (key.startsWith("arrow")) handled = arrow(ts, e);
  else if (isMac && e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && EMACS[key])
    handled = arrow(ts, { key: EMACS[key] } as KeyboardEvent);
  else if (key == "tab" && !mod && !e.altKey)
    handled = (!e.shiftKey && tableRow(ts)) || cellStep(ts, e.shiftKey) || indentItem(ts, e.shiftKey);
  else if (hk) {
    if (hk == "redo") h.redo();
    else h.undo();
    handled = true;
  } else if (mod && !e.altKey && !e.shiftKey && key == "b") handled = styleKey(ts, "strong");
  else if (mod && !e.altKey && !e.shiftKey && key == "i") handled = styleKey(ts, "em");
  else if (mod && !e.altKey && !e.shiftKey && key == "e") handled = styleKey(ts, "code");
  else if (mod && !e.altKey && !e.shiftKey && key == "u") handled = styleKey(ts, "u");
  else if (mod && !e.altKey && e.shiftKey && key == "x") handled = styleKey(ts, "s");
  else if (mod && !e.altKey && !e.shiftKey && key == "\\") {
    const why = clearStyles(ts);
    if (why) h.config.onNotice?.(why);
    handled = true;
  } else if (mod && !e.altKey && !e.shiftKey && key == "a") handled = selectAll(ts);
  if (handled) {
    e.preventDefault();
    e.stopPropagation();
  }
  return handled;
}

/**
 * Holds a key or input on the page while earlier ones wait for the caller (see handOver), or while the page is about
 * to load again (render: the page that comes applies them); returns whether it did.
 */
function holdKey(ts: TextState, e: KeyboardEvent | InputEvent, held: HeldInput): boolean {
  const h = ts.host;
  if (!(ts.holding || (h.rendering && h.doc)) || e.isComposing || !ours(ts, e)) return false;
  e.preventDefault();
  e.stopPropagation();
  ts.held.push(held);
  return true;
}

/** Takes input on the page again, once it's rendered and not handed over: what was held meanwhile goes in first, in order. */
export function release(ts: TextState): void {
  const h = ts.host;
  if (!h.doc) return;
  // A held key can render the page afresh itself (an indent): the keys after it wait for that render too.
  while (ts.held.length && !ts.holding && !h.rendering) {
    const was = h.state.doc;
    replay(ts, ts.held.shift()!);
    if (h.state.doc != was) movePresses(ts, was.toString(), h.state.doc.toString());
  }
}

/** The keys held across the page's reload (the config's `held`) go in now: the caller says when the page is ready for them. */
export function handOver(ts: TextState): void {
  findPresses(ts);
  ts.holding = false;
  release(ts);
}

/** Applies a held key or input as if it came now, in the unit with the caret: the editor's own keys, else what the browser does with it. */
function replay(ts: TextState, held: HeldInput): void {
  const h = ts.host;
  const base = () => ({ target: h.host ?? h.doc!.body, cancelable: true, isComposing: false, preventDefault() {}, stopPropagation() {} });
  const input = (inputType: string, data: string | null) =>
    beforeinput(ts, { ...base(), inputType, data, dataTransfer: null, getTargetRanges: () => [] } as unknown as InputEvent);
  if ("input" in held) {
    input(held.input, held.data);
    return;
  }
  if ("click" in held) return press(ts, held);
  if (
    keydown(ts, {
      ...base(),
      key: held.key,
      shiftKey: held.shift,
      altKey: held.alt,
      ctrlKey: held.ctrl,
      metaKey: held.meta,
    } as unknown as KeyboardEvent)
  )
    return;
  if (held.ctrl || held.meta) return;
  if (held.key == "Backspace") input(held.alt ? "deleteWordBackward" : "deleteContentBackward", null);
  else if (held.key == "Delete") input(held.alt ? "deleteWordForward" : "deleteContentForward", null);
  else if (held.key == "Enter") input(held.shift ? "insertLineBreak" : "insertParagraph", null);
  else if ([...held.key].length == 1) input("insertText", held.key);
  else if (MOVES[held.key]) h.doc!.getSelection()?.modify(held.shift ? "extend" : "move", MOVES[held.key][0], MOVES[held.key][1]);
}

/**
 * The arrow keys are the browser's: in the one editing host it moves the caret and the selection through the blocks as
 * in any document. The editor takes two: ArrowDown on the last line of a code block that ends the page, which makes a
 * paragraph after it (blocks.ts, leaveCode); and Option+ArrowRight or Left (Control elsewhere) at a block's edge,
 * which goes on to the next block's word, as a Mac does (Chromium stops at the block's edge).
 */
function arrow(ts: TextState, e: KeyboardEvent): boolean {
  const h = ts.host;
  const forward = e.key == "ArrowRight" || e.key == "ArrowDown";
  const word =
    (e.key == "ArrowRight" || e.key == "ArrowLeft") &&
    !e.shiftKey &&
    !e.metaKey &&
    (isMac ? e.altKey && !e.ctrlKey : e.ctrlKey && !e.altKey);
  if (!word && (e.key != "ArrowDown" || e.shiftKey || e.altKey || e.metaKey || e.ctrlKey)) return false;
  const sel = h.currentSelection();
  const u = sel.empty ? M.unitAt(h.units, sel.head) : null;
  if (!u) return false;
  if (word) {
    const next = (forward ? sel.head >= M.textEnd(u) : sel.head <= M.textStart(u)) && h.units[u.id + (forward ? 1 : -1)];
    if (!next) return false;
    h.dispatch({ selection: { anchor: forward ? M.textStart(next) : M.textEnd(next) }, userEvent: "select", scrollIntoView: true });
    const dom = h.doc!.getSelection();
    dom?.modify("move", forward ? "forward" : "backward", "word");
    const pos = dom?.focusNode ? h.posFromDOM(dom.focusNode, dom.focusOffset) : null;
    if (pos != null) h.dispatch({ selection: { anchor: pos }, userEvent: "select" });
    return true;
  }
  const out = leaveCode(h.src(), h.units, u);
  if (!out || !h.verify(u) || !lineEdge(ts, sel.head, true)?.onEdge) return false;
  take(ts, { ...out, undo: "own" });
  return true;
}

/**
 * Tab in a table's cell: the caret goes to the end of the next cell's text, and with Shift, of the cell before, as in
 * a word processor. (Tab in the last cell makes a row: markdown.ts, tableRow.) False out of a table, and at its first
 * cell with Shift.
 */
export function cellStep(ts: TextState, back: boolean): boolean {
  const h = ts.host;
  const sel = h.currentSelection();
  const u = M.unitAt(h.units, sel.head);
  if (!u || !/^t[dh]$/.test(u.tag)) return false;
  const to = h.units[u.id + (back ? -1 : 1)];
  const between = to && (back ? h.src().slice(to.to, u.from) : h.src().slice(u.to, to.from));
  // (Shift+Tab in the first cell does nothing, and nothing else takes the key.)
  if (!to || !/^t[dh]$/.test(to.tag) || /<\/?table\b/i.test(between ?? "")) return back;
  h.dispatch({ selection: { anchor: M.textEnd(to) }, userEvent: "select", scrollIntoView: true });
  return true;
}

/**
 * Home and End on a Mac: there the browser scrolls the page and leaves the caret, but a keyboard that has the keys is
 * a PC's, and whoever presses them means the line's start and end, as in a word processor (with ⌘: the text's). With
 * Shift, the selection goes there.
 */
function lineEnd(ts: TextState, forward: boolean, extend: boolean, whole: boolean): boolean {
  const dom = ts.host.doc!.getSelection();
  if (!dom?.focusNode) return false;
  dom.modify(extend ? "extend" : "move", forward ? "forward" : "backward", whole ? "documentboundary" : "lineboundary");
  return true;
}

/** The caret's box at `pos`, its unit's element, and whether the caret is on the unit's first line (`down`: its last). */
function lineEdge(ts: TextState, pos: number, down: boolean): { caret: DOMRect; el: Element; onEdge: boolean } | null {
  const h = ts.host;
  const u = M.unitAt(h.units, pos);
  const caret = h.coordsAtPos(pos),
    el = u && h.elOf(u);
  if (!caret || !el) return null;
  const r = el.getBoundingClientRect(),
    cs = h.doc!.defaultView!.getComputedStyle(el);
  const hPx = caret.height || 16;
  const onEdge = down
    ? caret.bottom + hPx * 0.6 >= r.bottom - parseFloat(cs.paddingBottom)
    : caret.top - hPx * 0.6 <= r.top + parseFloat(cs.paddingTop);
  return { caret, el, onEdge };
}

function beforeinput(ts: TextState, e: InputEvent): void {
  const h = ts.host;
  if (!ours(ts, e)) return;
  const type = e.inputType;
  if (
    h.composing &&
    (e.isComposing || type == "insertCompositionText" || type == "deleteCompositionText" || type == "insertFromComposition")
  )
    return;
  if (h.rendering) {
    e.preventDefault();
    return;
  }
  // A non-cancelable browser input (macOS inline predictive text, autocorrect, Safari insertFromComposition /
  // deleteCompositionText / non-cancelable insertReplacementText) will mutate the DOM regardless of preventDefault():
  // applying it here would double-apply it. Record the unit and reconcile from the DOM on the matching `input` event.
  if (e.cancelable === false) {
    const r = e.getTargetRanges?.()[0];
    const node = r?.startContainer ?? h.doc?.getSelection()?.anchorNode ?? (e.target as Node);
    const u = node ? h.unitOf(node) : null;
    ts.pendingInputEl = (u && h.elOf(u)) ?? null;
    return;
  }
  // Never fall back to the model's caret when the browser's can't be mapped: that caret is somewhere else, maybe the
  // top of the page, and the edit would land there. If the caret is inside an unlocked unit whose DOM drifted (e.g.
  // split text nodes after a browser edit), recover that unit first so typing keeps working.
  if (!type.startsWith("history") && !h.readSelection()) {
    const sel = h.doc?.getSelection?.();
    const node = sel?.focusNode ?? (e.target as Node);
    const u = node ? h.unitOf(node) : null;
    const el = u ? h.elOf(u) : null;
    if (u && el && !el.classList.contains("erga-locked")) {
      const pos = approxPos(h, u, el, sel?.focusNode ?? null, sel?.focusOffset ?? 0);
      if (pos != null) h.setSelection(EditorSelection.single(pos));
      if (h.verify(u)) h.syncDOMSelection(true);
    }
    if (!h.readSelection()) {
      e.preventDefault();
      // In a locked unit the key is dropped: its text can't be edited on the page.
      if (!u || h.verify(u))
        h.config.onNotice?.("Can't tell where the caret is in the file, so that wasn't typed. Click into the text again.");
      return;
    }
  }
  switch (type) {
    case "historyUndo":
      e.preventDefault();
      h.undo();
      return;
    case "historyRedo":
      e.preventDefault();
      h.redo();
      return;
    case "insertText":
    case "insertReplacementText":
    case "insertFromYank": {
      e.preventDefault();
      const raw = type == "insertFromYank" ? ts.killed : e.data;
      const text = (raw || e.dataTransfer?.getData("text/plain")) ?? "";
      insertText(ts, text, targetRange(ts, e));
      return;
    }
    case "insertParagraph":
      e.preventDefault();
      enter(ts, false);
      return;
    case "insertLineBreak":
      e.preventDefault();
      enter(ts, true);
      return;
    case "deleteContentBackward":
      e.preventDefault();
      deleteChar(ts, false);
      return;
    case "deleteContentForward":
      e.preventDefault();
      deleteChar(ts, true);
      return;
    case "deleteWordBackward":
    case "deleteWordForward":
    case "deleteSoftLineBackward":
    case "deleteSoftLineForward":
    case "deleteHardLineBackward":
    case "deleteHardLineForward":
    case "deleteEntireSoftLine":
    case "deleteContent":
    case "deleteByCut": {
      e.preventDefault();
      const sel = h.currentSelection();
      // A delete from a caret (a word, the rest of the line: Ctrl+K) stays in the caret's block (rules.ts, blockRange).
      const t = targetRange(ts, e);
      const r = t && sel.empty ? blockRange(h.units, t.from, t.to, sel.head) : t;
      if (r && r.from < r.to && type == "deleteHardLineForward") {
        const tpl = h.doc!.createElement("template");
        tpl.innerHTML = h.src().slice(r.from, r.to);
        ts.killed = tpl.content.textContent ?? "";
      }
      if (r && r.from < r.to) replaceRange(ts, r.from, r.to, "", /Forward/.test(type) ? "delete.forward" : "delete.backward");
      else deleteChar(ts, /Forward/.test(type));
      return;
    }
    default:
      e.preventDefault();
  }
}

/** The browser's target range for an input event, mapped to source, clamped to one run. */
function targetRange(ts: TextState, e: InputEvent): { from: number; to: number } | null {
  const h = ts.host;
  const ranges = e.getTargetRanges ? e.getTargetRanges() : [];
  if (!ranges.length) return null;
  const r = ranges[0];
  const from = h.posFromDOM(r.startContainer, r.startOffset);
  const to = h.posFromDOM(r.endContainer, r.endOffset);
  if (from == null || to == null) return null;
  return { from: Math.min(from, to), to: Math.max(from, to) };
}

/** Approximate source position inside `u` from a DOM point when its text nodes have drifted from the binding. */
function approxPos(h: EditorHost, u: M.Unit, el: Element, node: Node | null, offset: number): number | null {
  if (!node || !el.contains(node) || !h.doc?.createRange) return null;
  const r = h.doc.createRange();
  r.setStart(el, 0);
  try {
    r.setEnd(node, offset);
  } catch {
    return M.textStart(u);
  }
  let len = r.toString().length;
  for (const run of u.runs) {
    if (len <= run.text.length) return M.runPos(run, len);
    len -= run.text.length;
  }
  return M.textEnd(u);
}

/** Reconciles an uncanceled native browser edit (`input` event) back into the model so DOM and model never diverge. */
function reconcileInput(ts: TextState, e: InputEvent): void {
  const h = ts.host;
  const pending = ts.pendingInputEl;
  ts.pendingInputEl = null;
  const selNode = h.doc?.getSelection?.()?.anchorNode ?? null;
  const fromPending = pending?.isConnected ? (h.unitForEl(pending) ?? null) : null;
  const u =
    (fromPending && h.units[fromPending.id] == fromPending ? fromPending : null) ??
    (selNode ? h.unitOf(selNode) : null) ??
    (e.target ? h.unitOf(e.target as Node) : null);
  if (!u) return;
  const el = h.elOf(u);
  if (!el || el.classList.contains("erga-locked")) return;
  const live = h.runNodes(u);
  const all = h.textNodes(el);
  const bound = new Set(live);
  const extra = live.some((n) => !n || !el.contains(n)) || all.some((n) => !bound.has(n));
  const matches = !extra && u.runs.every((r, i) => !live[i] || same(live[i]!.nodeValue!, r.text));
  if (matches) return;
  const userEvent = e.inputType?.startsWith("delete") ? "delete.backward" : "input.type";
  readBack(ts, u, userEvent, !selNode || h.unitOf(selNode) == u);
}

function compositionend(ts: TextState, word: string): void {
  const h = ts.host;
  const draft = h.composing;
  h.composing = null;
  const startedEl = draft?.el;
  const selNode = h.doc?.getSelection?.()?.anchorNode ?? null;
  const selUnit = selNode ? h.unitOf(selNode) : null;
  const startedUnit = startedEl?.isConnected ? (h.unitForEl(startedEl) ?? null) : null;
  const u = startedUnit && h.units[startedUnit.id] == startedUnit ? startedUnit : selUnit;
  for (const el of h.doc?.querySelectorAll(".erga-composing") ?? []) {
    el.classList.remove("erga-composing");
    if (!el.classList.length) el.removeAttribute("class");
  }
  if (!u) return;
  const focusedHere = !!selNode && selUnit == u;
  if (draft?.phase == "changed" && startedEl && u == startedUnit) {
    // The DOM still has the old paragraph plus the draft. Diffing it against the new paragraph would
    // undo the other writer. Show their text, then apply only the confirmed word at the mapped selection.
    const { from, to } = h.state.selection.main;
    const restoreSel = keepOtherSelection(h, startedEl);
    if (!h.redraw(u, startedEl) || (word && !replaceRange(ts, from, to, word, "input.type.compose"))) {
      h.config.onNotice?.("The paragraph changed while you were typing. Check your last word.");
    } else if (!word && focusedHere) h.syncDOMSelection(true);
    if (!focusedHere) restoreSel();
    return;
  }
  // A style that waits for the next letters (⌘B at a caret; Bold in a phone's row of tools, whose keyboard composes
  // each word) takes the composed word as it takes typed letters: the block is drawn as the text has it, without the
  // word, and the editor types the word there. Only where the word is all that the composition changed.
  const s = ts.stored,
    el = h.elOf(u);
  const shown = el ? h.textNodes(el).reduce((n, t) => n + t.nodeValue!.length, 0) : -1;
  const had = u.runs.reduce((n, r) => n + r.text.length, 0);
  if (focusedHere && word && el && s && s.at == h.state.selection.main.head && s.doc == h.state.doc && shown == had + word.length) {
    h.redraw(u, el);
    h.syncDOMSelection(true);
    insertText(ts, word, null);
    return;
  }
  readBack(ts, u, "input.type.compose", focusedHere);
}

/** A click in another block before the input finished must keep its selection. */
function keepOtherSelection(h: EditorHost, el: Element) {
  const sel = h.doc?.getSelection?.();
  const restore =
    sel?.anchorNode && sel.focusNode && !el.contains(sel.anchorNode)
      ? { aNode: sel.anchorNode, aOff: sel.anchorOffset, fNode: sel.focusNode, fOff: sel.focusOffset }
      : null;
  return () => {
    if (!restore || !sel || !restore.aNode.isConnected || !restore.fNode.isConnected) return;
    sel.setBaseAndExtent(restore.aNode, restore.aOff, restore.fNode, restore.fOff);
    const mapped = h.readSelection();
    if (mapped) h.setSelection(mapped);
  };
}

/** Folds what the browser changed in a unit's text into the model. */
function readBack(ts: TextState, u: M.Unit, userEvent: string, syncFocus = true): void {
  const h = ts.host;
  const el = h.elOf(u);
  if (!el || el.classList.contains("erga-locked")) return;
  const restoreSel = keepOtherSelection(h, el);
  const all = h.textNodes(el);
  if (!u.runs.length && all.length) {
    // An empty block: what the browser put there is all new, and takes the place of a placeholder <br>.
    const text = norm(all.map((n) => n.nodeValue!).join(""));
    if (!text) {
      h.redraw(u, el);
      if (syncFocus) h.syncDOMSelection(true);
      else restoreSel();
      return;
    }
    const htmlSrc = h.src(),
      br = placeholderBr(htmlSrc, u);
    const head = h.state.selection.main.head;
    const at = br ? br.from : head >= u.contentFrom && head <= u.contentTo ? head : u.contentFrom;
    const insert = escapeHtmlText(text);
    h.dispatch({ changes: { from: at, to: br ? br.to : at, insert }, selection: { anchor: at + insert.length }, userEvent });
    if (/[ \u00a0]$/.test(text)) {
      const link = MD.linkRule(page(ts), h.state.selection.main.head, h.typedSpan);
      if (link) take(ts, link);
    }
    // Mirror preserves unowned text nodes: redraw so the browser's IME text node does not stay beside the bound run.
    const now = h.unitForEl(el);
    if (now && h.units[now.id] == now) {
      h.redraw(now, el);
      if (syncFocus) h.syncDOMSelection(true);
      else restoreSel();
    }
    return;
  }
  // The browser writes the text into the runs' own nodes, or into a node it makes: the block's text is read whole, and
  // in the second case the block is drawn again from its HTML after the edit, without the browser's node.
  const live = h.runNodes(u);
  const bound = new Set(live);
  const own = live.some((n) => !n || !el.contains(n)) || all.some((n) => !bound.has(n));
  const perRunDrift = !own && u.runs.some((r, i) => live[i] && !same(live[i]!.nodeValue!, r.text));
  const before = u.runs.map((r) => r.text).join("");
  const after = norm(all.map((n) => n.nodeValue!).join(""));
  // Offsets in the concatenated text -> source positions.
  const starts: number[] = [];
  let acc = 0;
  for (const r of u.runs) {
    starts.push(acc);
    acc += r.text.length;
  }
  const toPos = (k: number) => {
    let i = u.runs.length - 1;
    while (i > 0 && starts[i] > k) i--;
    return i < 0 ? u.contentFrom : M.runPos(u.runs[i], k - starts[i]);
  };
  const hint = h.state.selection.main.from;
  let hintK = 0;
  for (let i = 0; i < u.runs.length; i++)
    if (u.runs[i].from <= hint && hint <= u.runs[i].to) hintK = starts[i] + M.runOffset(u.runs[i], hint);
  const diff = findDiff(norm(before), after, hintK);
  let moved = false,
    applied = false;
  if (diff) {
    const from = toPos(diff.from),
      to = toPos(diff.toA);
    const rawInsert = after.slice(diff.from, diff.toB);
    if (from == to && rawInsert && exitAnchorEnd(h.src(), u, from) != from) moved = true;
    // Go through `rules` (not raw dispatch) so a replacement across inline tags closes and reopens them cleanly.
    const step = rules(
      { ...page(ts), editable: (x) => !h.elOf(x)?.classList.contains("erga-locked") },
      { anchor: from, head: to },
      { kind: "type", from, to, text: rawInsert, userEvent }
    );
    if (step && step != "stay") {
      applied = true;
      take(ts, step);
      if (/[ \u00a0]$/.test(rawInsert)) {
        const link = MD.linkRule(page(ts), h.state.selection.main.head, h.typedSpan);
        if (link) take(ts, link);
      }
    }
  }
  const now = (own || moved || (diff && !applied) || (!diff && perRunDrift)) && h.unitForEl(el);
  if (now && h.units[now.id] == now) {
    h.redraw(now, el);
    if (syncFocus) h.syncDOMSelection(true);
    else restoreSel();
  } else if (!syncFocus) {
    restoreSel();
  } else if (!diff) {
    h.syncDOMSelection(true);
  }
}
