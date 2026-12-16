// The text editor on a document's page: the page itself is the editing surface. It attaches to room sync's Page
// (page-runtime/room/page.ts) solely through the single EditorHost interface in contracts/page/editor.ts, adding the
// keys, the caret, the styles, the "/" menu, and the clipboard while keeping zero imports into page-runtime/ or client/.
//
// Trap: room sync (page-runtime/room/frame.ts) loads on every page that is edited; this half loads lazily only where
// people type in the text (templates/shared/text/ui/text.ts). Nothing in page-runtime/ may statically import templates/shared/text/
// (tests/rules/imports.test.ts and tests/rules/browser-imports.test.ts refuse it).

import type { EditorHost, HeldInput, LinkEdit, LinkInfo, SlashKind, TextEditor } from "../../../../contracts/page/editor";
import type { BlockType, InlineStyle } from "../../../../contracts/page/source";
import * as M from "../../../../shared/manuscript";
import { holdLine } from "./caret";
import { canIndent, deleteChar, enter, indentItem, insertText, replaceRange, type TextState } from "./edit";
import {
  blockType,
  clearStyles,
  hasStyle,
  linkAt,
  selectedText,
  selectionRect,
  setBlockType,
  setLink,
  styleBlocker,
  styleKey,
  styleOn,
  styleStop,
  toggleStyle,
} from "./format";
import { mention, mentionText, slashBlock, slashText } from "./markdown";
import { bind, handOver, insertFiles, release, textDrop } from "./input";
import { bindScope } from "./scope";

/** Creates the text editor half for a page, bound to room sync through `host` (EditorHost). */
export function createTextEditor(host: EditorHost): TextEditor & { readonly ts: TextState } {
  const held = [...(host.config.held ?? [])];
  const ts: TextState = {
    host,
    stored: null,
    held,
    // (They wait for the page to have the focus: the caller hands them over, handOver.)
    holding: held.length > 0,
    killed: "",
    pendingInputEl: null,
    gap: null,
  };
  return {
    ts,
    holdLine: () => holdLine(host.doc),
    bind: () => (bind(ts), bindScope(ts)),
    release: () => release(ts),
    dropAt: (e, images) => textDrop(ts, e, images),
    get state() {
      return host.state;
    },
    get hasFocus() {
      return host.hasFocus();
    },
    get composing() {
      return !!host.composing;
    },
    focus: () => host.focus(),
    leaveText: () => host.leaveText(),
    // Escape in a cell (including a paragraph inside a cell). Move without adding a row
    // or a paragraph. With nowhere to go, Escape still leaves the editor as usual.
    leaveTable() {
      if (!host.inText()) return false;
      const here = M.unitAt(host.units, host.currentSelection().head);
      if (!here) return false;
      let table = here.node.parent;
      while (table && table.tag !== "table") table = table.parent;
      if (!table) return false;
      for (let i = here.id + 1; i < host.units.length; i++) {
        const u = host.units[i];
        if (u.from < table.to || !host.verify(u)) continue;
        const anchor = M.textStart(u);
        if (!host.coordsAtPos(anchor)?.height) continue;
        host.dispatch({ selection: { anchor }, userEvent: "select", scrollIntoView: true });
        return true;
      }
      return false;
    },
    syncDOMSelection: (force = false) => host.syncDOMSelection(force),
    coordsAtPos: (pos: number) => host.coordsAtPos(pos),
    textRanges: (from: number, to: number) => host.textRanges(from, to),
    lineAt: (from: number, to: number) => host.lineAt(from, to),
    selectionNow: () => {
      if (host.doc) {
        const sel = host.readSelection()?.main;
        return sel ? { from: sel.from, to: sel.to } : { from: 0, to: 0 };
      }
      const { from, to } = host.currentSelection();
      return { from, to };
    },
    undo: () => host.undo(),
    redo: () => host.redo(),
    hasHistory: (redo = false) => host.hasHistory(redo),
    insertText: (text: string, range: { from: number; to: number } | null, userEvent = "input.type") =>
      insertText(ts, text, range, userEvent),
    replaceRange: (from: number, to: number, text: string, userEvent: string) => replaceRange(ts, from, to, text, userEvent),
    deleteChar: (forward: boolean) => deleteChar(ts, forward),
    enter: (shift: boolean) => enter(ts, shift),
    indentItem: (out: boolean) => indentItem(ts, out),
    styleBlocker: () => styleBlocker(ts),
    hasStyle: (style: InlineStyle) => hasStyle(ts, style),
    toggleStyle: (style: InlineStyle) => toggleStyle(ts, style),
    styleKey: (style: InlineStyle) => {
      styleKey(ts, style);
    },
    styleOn: (style: InlineStyle) => styleOn(ts, style),
    styleStop: () => styleStop(ts),
    canIndent: (out: boolean) => canIndent(ts, out),
    clearStyles: () => clearStyles(ts),
    blockType: (): BlockType | "mixed" | null => blockType(ts),
    setBlockType: (to: BlockType) => setBlockType(ts, to),
    linkAt: (): LinkInfo | null => linkAt(ts),
    setLink: (edit: LinkEdit) => setLink(ts, edit),
    pictures: () => import("./picture-page").then((m) => m.picturePage(ts)),
    selectedText: () => selectedText(ts),
    selectionRect: () => selectionRect(ts),
    slashText: () => slashText(ts),
    slashBlock: (kind: SlashKind) => slashBlock(ts, kind),
    mentionText: () => mentionText(ts),
    mention: (back: number, text: string) => mention(ts, back, text),
    handOver: () => handOver(ts),
    held: (): HeldInput[] => ts.held.slice(),
    insertFiles: (at: number, items: { href: string; name: string; image: boolean; width?: number; height?: number }[]) =>
      insertFiles(ts, at, items),
  };
}
