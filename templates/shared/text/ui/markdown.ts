// Thin UI adapter for the page editor's "/" menu and table-row shortcut; all pure Markdown, table and slash rules
// live in templates/shared/text/api/markdown.ts (Layer 1).

import * as M from "../../../../shared/manuscript";
import type { SlashKind } from "../../../../contracts/page/editor";
import * as MD from "../api/markdown";
import { spaced } from "../../../../shared/browser/mention-state";
import { enter, insertText, page, replaceRange, take, type TextState } from "./edit";

/** The caret, for the menus at it (slash.ts); null while there is none, or an IME has a draft in the page. */
function caret(ts: TextState): { empty: boolean; head: number } | null {
  const h = ts.host;
  // A room edit asks again while an IME has a draft in the page. Checking whether the block is
  // editable then would "repair" that draft away, taking the browser's composition range with it.
  if (h.composing) return null;
  if (!h.doc) return h.state.selection.main;
  return h.inText() && h.readSelection() ? h.currentSelection() : null;
}

/** The "/" menu (slash.ts): what the caret's paragraph holds after "/" at its end, else null. */
export function slashText(ts: TextState): string | null {
  const sel = caret(ts);
  return sel && MD.slashText(page(ts), sel);
}

/** The "@" list (slash.ts): the caret's paragraph's text before it, when that ends in "@" and letters, else null. */
export function mentionText(ts: TextState): string | null {
  const sel = caret(ts);
  return sel && MD.mentionText(page(ts), sel);
}

/**
 * The "@" list's pick: `text` in place of the `back` characters before the caret, and a space after it unless one
 * (or a stop) is there. Not typed: its comment comes from the pick (slash.ts), not from page-runtime/room/agent-tag.ts.
 */
export function mention(ts: TextState, back: number, text: string): { from: number; to: number } | null {
  const head = ts.host.state.selection.main.head,
    from = head - back;
  // (A space of the source may be "&nbsp;".)
  const next = ts.host.src().slice(head, head + 6);
  const done = replaceRange(ts, from, head, text + (next == "&nbsp;" ? "" : spaced(next)), "input.complete");
  return done ? { from, to: from + text.length } : null;
}

/**
 * The "/" menu's choice: the paragraph that holds the "/" becomes the block, by the same rules as its Markdown typed
 * by hand; a 3x3 table via slashTable; for an image, an empty paragraph and the place for the file.
 */
export function slashBlock(ts: TextState, kind: SlashKind): number | false {
  const h = ts.host;
  const typed = slashText(ts);
  const head = h.state.selection.main.head;
  const u = M.unitAt(h.units, head);
  if (typed == null || !u) return false;
  const from = head - typed.length - 1;
  if (kind == "table") {
    const step = MD.slashTable(h.src(), u);
    take(ts, step);
    return step.selection.anchor;
  }
  const mark = { heading: "##", list: "-", todo: "[ ]", quote: ">", code: "```", divider: "---", image: "" }[kind];
  if (!replaceRange(ts, from, head, mark, "input.type")) return false;
  if (kind == "code" || kind == "divider") enter(ts, false);
  else if (kind != "image") insertText(ts, " ", null);
  return h.state.selection.main.head;
}

/** Tab in the last cell of a table: a new row under it, with as many cells, and the caret in its first. */
export function tableRow(ts: TextState): boolean {
  const sel = ts.host.state.selection.main;
  if (!sel.empty) return false;
  const step = MD.tableRow(page(ts), sel.head);
  if (!step) return false;
  take(ts, step);
  return true;
}
