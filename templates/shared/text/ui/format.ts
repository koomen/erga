// The page editor's styles and links: bold, italic, code and underline on a selection or stored at a caret, clearing
// them, block types, and the links the link bar shows and changes. Pure rules live in templates/shared/text/api/format.ts and
// templates/shared/text/api/block-type.ts; this thin adapter applies them to the editor's selection with undo history.

import { EditorSelection, type ChangeSet, type SelectionRange } from "@codemirror/state";
import type { LinkEdit, LinkInfo } from "../../../../contracts/page/editor";
import { attrOf, textIn, type BlockType, type InlineStyle } from "../../../../contracts/page/source";
import * as F from "../api/format";
import * as M from "../../../../shared/manuscript";
import { blocksIn, setBlockType as apiSetBlockType, typeOf } from "../api/block-type";
import type { Change } from "../api/lists";
import { page, type TextState } from "./edit";

/** A style shortcut: always handled, so the browser never applies its own; if it can't apply, say why. */
export function styleKey(ts: TextState, style: InlineStyle): boolean {
  const why = ts.host.currentSelection().empty ? storeStyle(ts, style) : toggleStyle(ts, style);
  if (why) ts.host.config.onNotice?.(why);
  return true;
}

/** A style key with no selection: the text typed next has the style, or loses it; the key again takes that back. */
function storeStyle(ts: TextState, style: InlineStyle): string | null {
  const h = ts.host;
  const pos = h.state.selection.main.head;
  const live = ts.stored?.at == pos && ts.stored.doc == h.state.doc ? ts.stored : null;
  const r = F.toggleStoredStyle(page(ts), pos, style, live?.styles ?? null);
  if ("why" in r) return r.why;
  ts.stored = { at: pos, doc: h.state.doc, styles: r.styles };
  return null;
}

/** Why the selection can't be styled, or null if it can (for the toolbar's disabled state). */
export function styleBlocker(ts: TextState): string | null {
  const sel = ts.host.currentSelection();
  return F.styleSegments(page(ts), sel.from, sel.to).why;
}

/** Why the text here can't be styled: a selection's, or at a caret the text typed next; null if it can. */
export function styleStop(ts: TextState): string | null {
  const sel = ts.host.currentSelection();
  if (!sel.empty) return F.styleSegments(page(ts), sel.from, sel.to).why;
  const r = F.toggleStoredStyle(page(ts), sel.head, "strong", null);
  return "why" in r ? r.why : null;
}

/** Whether the whole selection already has the style (for the toolbar's pressed state). */
export function hasStyle(ts: TextState, style: InlineStyle): boolean {
  const sel = ts.host.currentSelection();
  return F.hasStyle(page(ts), sel.from, sel.to, style);
}

/**
 * Whether the style is on, for a button that shows it: on the whole selection; at a caret, on the text typed next (a
 * style key stored it, or the text around the caret has it).
 */
export function styleOn(ts: TextState, style: InlineStyle): boolean {
  const h = ts.host;
  const sel = h.currentSelection();
  if (!sel.empty) return F.hasStyle(page(ts), sel.from, sel.to, style);
  const live = ts.stored?.at == sel.head && ts.stored.doc == h.state.doc ? ts.stored.styles : null;
  const r = F.toggleStoredStyle(page(ts), sel.head, style, live);
  return "styles" in r && !r.styles.get(style);
}

/** Bold, italic, code or underline on the selection (api/format.ts, toggleStyle). Returns null when done, or why not. */
export function toggleStyle(ts: TextState, style: InlineStyle): string | null {
  const sel = ts.host.state.selection.main;
  return applyFormat(ts, F.toggleStyle(page(ts), sel.from, sel.to, style));
}

/** Clear formatting on the selection (api/format.ts, clearStyles). Returns null when done, or why not. */
export function clearStyles(ts: TextState): string | null {
  const sel = ts.host.state.selection.main;
  return applyFormat(ts, F.clearStyles(page(ts), sel.from, sel.to));
}

/** The type of the selection's blocks (api/block-type.ts), for the bar's type menu: "mixed" if they differ, null if none has one. */
export function blockType(ts: TextState): BlockType | "mixed" | null {
  const h = ts.host;
  const sel = h.currentSelection();
  return typeOf(page(ts), blocksIn(h.units, sel.from, sel.to));
}

/** The selection's blocks made paragraphs, headings, a list, a quote or a code block (api/block-type.ts). Returns null when done, or why not. */
export function setBlockType(ts: TextState, to: BlockType): string | null {
  const h = ts.host;
  const sel = h.state.selection.main;
  return applyFormat(ts, apiSetBlockType(page(ts), blocksIn(h.units, sel.from, sel.to), to));
}

/** A style's changes, made, the selection still over the same text; or why there are none. */
function applyFormat(ts: TextState, r: { changes: Change[] } | { why: string }): string | null {
  if ("why" in r) return r.why;
  if (!r.changes.length) return null;
  const h = ts.host;
  const sel = h.state.selection.main;
  const set = h.state.changes(r.changes);
  h.dispatch({
    changes: set,
    selection: EditorSelection.single(set.mapPos(sel.from, 1), set.mapPos(sel.to, -1)),
    userEvent: "input.format",
  });
  return null;
}

/** The link the selection or caret is in, if any (for the link bar): its address, text and rectangle in the frame. */
export function linkAt(ts: TextState): LinkInfo | null {
  const h = ts.host;
  let sel = h.state.selection.main;
  if (h.doc && !h.doc.activeElement?.localName.startsWith("erga-")) {
    if (!h.readSelection()) return null;
    sel = h.currentSelection();
  }
  const at = F.linkOf(page(ts), sel.from, sel.to);
  if (!at || !h.verify(at.u)) return null;
  const { u, el } = at;
  const open = h.state.doc.sliceString(el.from, el.openTo);
  let rect: DOMRect | null = null;
  const a = h.domAtPos(el.openTo, 1),
    b = h.domAtPos(el.closeFrom, -1);
  if (a && b && h.doc) {
    const r = h.doc.createRange();
    try {
      r.setStart(a.node, a.offset);
      r.setEnd(b.node, b.offset);
      rect = r.getBoundingClientRect();
    } catch {
      /* the page is rendering */
    }
  }
  return {
    href: attrOf(open, "href") ?? "",
    text: textIn([u], el.openTo, el.closeFrom),
    self: (attrOf(open, "target") ?? "").toLowerCase() == "_self",
    inside: !sel.empty || (textIn([u], el.openTo, sel.head) != "" && textIn([u], sel.head, el.closeFrom) != ""),
    rect: rect && (rect.width || rect.height) ? { left: rect.left, top: rect.top, width: rect.width, bottom: rect.bottom } : null,
  };
}

/**
 * Links the selection, or changes the link the caret or selection is in: its address, its text (when given and
 * different) and whether it opens in this tab (`target="_self"`; without one, a reader's click opens a new tab). An
 * empty address takes the link off and keeps its text. Returns null when done, or why not.
 */
export function setLink(ts: TextState, edit: LinkEdit): string | null {
  const h = ts.host;
  let moved: SelectionRange | null = null;
  if (edit.at) {
    const now = h.currentSelection(),
      clamp = (n: number) => Math.max(0, Math.min(h.state.doc.length, n));
    if (now.anchor != edit.at.anchor || now.head != edit.at.head) {
      moved = now;
      h.dispatch({ selection: EditorSelection.single(clamp(edit.at.anchor), clamp(edit.at.head)), userEvent: "select" });
    }
  }
  const done = applyLinkEdit(ts, edit);
  // The caret stays where it went.
  if (moved) {
    const map = (n: number) => (done.changes ? done.changes.mapPos(n) : n);
    h.dispatch({ selection: EditorSelection.single(map(moved.anchor), map(moved.head)), userEvent: "select" });
  }
  return done.why;
}

function applyLinkEdit(ts: TextState, edit: LinkEdit): { why: string | null; changes?: ChangeSet } {
  const h = ts.host;
  const sel = h.currentSelection();
  const r = F.applyLink(page(ts), sel.from, sel.to, edit);
  if ("why" in r) return { why: r.why };
  if (!r.changes.length) return { why: null };
  const set = h.state.changes(r.changes);
  const t = r.text;
  // A caret stays where it was, or goes to the end of new text; a selection covers the link's text.
  const selection = sel.empty
    ? EditorSelection.cursor(t.replaced ? set.mapPos(t.to, 1) : set.mapPos(sel.head, 1))
    : EditorSelection.single(set.mapPos(t.replaced ? t.from : sel.from, 1), set.mapPos(t.replaced ? t.to : sel.to, -1));
  h.dispatch({ changes: set, selection, userEvent: "input.format" });
  return { why: null, changes: set };
}

/** The selection's text, with its whitespace as one space. */
export function selectedText(ts: TextState): string {
  const h = ts.host;
  const sel = h.state.selection.main;
  return textIn(h.units, sel.from, sel.to).replace(/\s+/g, " ").trim();
}

/** The selection's rectangle in the frame's coordinates, if there is a non-empty one in editable text. */
export function selectionRect(ts: TextState): DOMRect | null {
  const h = ts.host;
  const sel = h.doc?.getSelection?.();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
  const live = h.readSelection()?.main;
  if (!live || live.empty) return null;
  // (From the end of a block to the start of the next, as a double-click beside a line gives: no text is selected.)
  if (M.unitAt(h.units, live.from) != M.unitAt(h.units, live.to) && !textIn(h.units, live.from, live.to)) return null;
  const r = sel.getRangeAt(0).getBoundingClientRect();
  return r.width || r.height ? r : null;
}
