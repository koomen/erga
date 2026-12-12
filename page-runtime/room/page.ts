// A document's page in the editor, with any editor on it: the page's HTML source is the model, an EditorState with its
// change sets and undo history. It runs in the page's own window (frame.ts), which the pages origin served from the
// same text (shared/page-html.ts). Every change to the source shows on the page in place (render.ts, through
// mirror.ts), or the page loads again (onReload) when a script or a structure changed that no patch can show: a change
// that the page's own edit made (ergaEditor.call: change.ts), one from elsewhere (applyExternal), an undo.
//
// A page whose text people type in has the text editor too: PageEditor (editor.ts), which is this page with the keys,
// the caret, the styles and the clipboard, and with its text blocks marked. A page with an editor of its own (it said
// so: ergaEditor.register) is this page alone: nothing in it is the text editor's, and its script edits it by its own
// edits and its files.

import type { ChangeSet, EditorSelection, EditorState } from "@codemirror/state";
import type { EditorHost, PageEditorConfig, Peer, TextEditor, TypingAgent } from "../../contracts/page/editor";
import { runPos, unitAt } from "../../shared/manuscript";
import { stepTypedSpan, textIn } from "../../contracts/page/source";
import { bindDrops, dropEdit, hasFiles, LOADING_AGAIN, placeAt, type DropFile, type PagePlace } from "./drop";
import {
  analyze,
  carrySrc,
  coordsAtPos,
  createCore,
  domAtPos,
  editable,
  elOf,
  focus,
  hasFocus,
  inText,
  leaveText,
  noHistory,
  notify,
  pageOwnBox,
  pointIn,
  posFromDOM,
  posNear,
  readSelection,
  runNodes,
  sameSpot,
  setReadOnly,
  src,
  syncDOMSelection,
  textNodes,
  unitOf,
  type EditorCore,
} from "./core";
import { mapMarks, paintMarks, playTyping, rangesIn, setPeers } from "./marks";
import {
  applyChanges,
  changed,
  isStale,
  keepView,
  redraw,
  render,
  restoreView,
  showChecks,
  teardown,
  topText,
  upToDate,
  verify,
} from "./render";
import { currentSelection, dispatch, make, redo, takePageEdits, undo } from "./change";
import { hasHistory } from "./history";
import { wholeTags } from "./mirror";
import { listenAsEditor } from "./text-guard";

function createHost(ed: EditorCore): EditorHost {
  return {
    get config() {
      return ed.config;
    },
    get win() {
      return ed.win;
    },
    get doc() {
      return ed.doc;
    },
    get host() {
      return ed.host;
    },
    get state() {
      return ed.state;
    },
    get units() {
      return ed.units;
    },
    get tree() {
      return ed.tree;
    },
    get bound() {
      return !!ed.mirror;
    },
    get decoder() {
      return ed.decoder;
    },
    get readOnly() {
      return ed.readOnly;
    },
    get rendering() {
      return ed.rendering;
    },
    get writingSelection() {
      return ed.writingSelection;
    },
    get told() {
      return ed.told;
    },
    get typedSpan() {
      return ed.typedSpan;
    },
    get composing() {
      return ed.composing;
    },
    set composing(on: EditorHost["composing"]) {
      ed.composing = on;
    },
    get leftText() {
      return ed.leftText;
    },
    set leftText(on: boolean) {
      ed.leftText = on;
    },
    src: () => src(ed),
    elOf: (u) => elOf(ed, u),
    nodeOf: (node) => ed.mirror?.nodeOf(node) as Element | undefined,
    unitOf: (node) => unitOf(ed, node),
    unitForEl: (el) => ed.unitByEl.get(el),
    runNodes: (u) => runNodes(ed, u),
    textNodes: (el) => textNodes(ed, el),
    pageOwnBox,
    pointIn,
    domAtPos: (pos, side) => domAtPos(ed, pos, side),
    posFromDOM: (node, offset) => posFromDOM(ed, node, offset),
    posNear: (node, offset, after) => posNear(ed, node, offset, after),
    coordsAtPos: (pos, side) => coordsAtPos(ed, pos, side),
    textRanges: (from, to) => (ed.doc && !ed.rendering ? rangesIn(ed, from, to) : []),
    sameSpot: (a, b) => sameSpot(ed, a, b),
    readSelection: () => readSelection(ed),
    currentSelection: () => currentSelection(ed),
    setSelection: (sel) => {
      ed.state = ed.state.update({ selection: sel, userEvent: "select" }).state;
      ed.typedSpan = stepTypedSpan(ed.typedSpan, { kind: "select", empty: sel.main.empty, head: sel.main.head });
    },
    syncDOMSelection: (force) => syncDOMSelection(ed, force),
    editable: (on) => editable(ed, on),
    inText: () => inText(ed),
    focus: () => focus(ed),
    hasFocus: () => hasFocus(ed),
    leaveText: () => leaveText(ed),
    notify: (u) => notify(ed, u),
    dispatch: (spec, u) => dispatch(ed, spec, u),
    undo: () => undo(ed),
    redo: () => redo(ed),
    hasHistory: (r) => hasHistory(ed.state, r),
    verify: (u) => verify(ed, u),
    redraw: (u, el) => redraw(ed, u, el),
    showChecks: () => showChecks(ed),
    hasFiles,
    loadingAgain: LOADING_AGAIN,
    onCleanup: (fn) => void ed.cleanup.push(fn),
    listenAsEditor,
  };
}

export class Page {
  readonly core: EditorCore;
  readonly host: EditorHost;
  readonly editor: TextEditor | null = null;

  /** `createText`: mounts the text editor's half (templates/shared/text/ui/editor.ts); omitted on a page with an editor of its own. */
  constructor(config: PageEditorConfig, createText?: (host: EditorHost) => TextEditor) {
    this.core = createCore(config, null);
    this.host = createHost(this.core);
    if (createText) {
      this.editor = createText(this.host);
      this.core.text = this.editor;
    }
    if (config.headless) {
      const a = analyze(this.core, src(this.core));
      this.core.units = a.units;
      this.core.tree = a.tree;
    } else {
      this.render();
    }
  }

  get state(): EditorState {
    return this.core.state;
  }

  set state(next: EditorState) {
    this.core.state = next;
  }

  get lastUndoRedo(): boolean {
    return this.core.lastUndoRedo;
  }

  get readOnly(): boolean {
    return this.core.readOnly;
  }

  get stale(): boolean {
    return isStale(this.core);
  }

  get upToDate(): boolean {
    return upToDate(this.core);
  }

  render(): void {
    const ed = this.core;
    render(
      ed,
      () => {
        takePageEdits(ed);
        bindDrops(ed);
        ed.text?.bind();
      },
      () => ed.text?.release()
    );
  }

  /** Keeps the page as it is when a requested reload is stopped (reload-loop guard). */
  keepAsIs(): void {
    const ed = this.core;
    ed.rendering = false;
    // Never allow blind edits or undos to mutate the saved file while the rendered DOM lacks unshown changes.
    if (ed.unshown) setReadOnly(ed, true);
    else if (ed.doc) ed.text?.release();
  }

  stop(): void {
    const ed = this.core;
    if (ed.stopped) return;
    ed.stopped = true;
    for (const f of ed.cleanup.splice(0)) f();
    teardown(ed);
  }

  restoreView(view: { pos: number; top: number }): void {
    restoreView(this.core, view);
  }

  topText(): { pos: number; top: number } | null {
    return topText(this.core);
  }

  setReadOnly(on: boolean): void {
    setReadOnly(this.core, on);
  }

  readSelection(): EditorSelection | null {
    return readSelection(this.core);
  }

  /** The selection now, in the source: the DOM's, which is ahead of the model until selectionchange fires. */
  selectionNow(): { from: number; to: number } {
    const { from, to } = currentSelection(this.core);
    return { from, to };
  }

  /** DOM ranges over the page's text of source [from, to): the comments' highlights (comments.ts). */
  textRanges(from: number, to: number): Range[] {
    return this.core.doc && !this.core.rendering ? rangesIn(this.core, from, to) : [];
  }

  posFromDOM(node: Node, offset: number): number | null {
    return posFromDOM(this.core, node, offset);
  }

  domAtPos(pos: number, side = 1): { node: Node; offset: number } | null {
    return domAtPos(this.core, pos, side);
  }

  coordsAtPos(pos: number, side = 1): DOMRect | null {
    return coordsAtPos(this.core, pos, side);
  }

  setPeers(peers: Peer[]): void {
    setPeers(this.core, peers);
  }

  make(changes: { from: number; to: number; insert: string }[], userEvent = "input.page", caret?: { at: number; select: boolean }): void {
    make(this.core, changes, userEvent, caret);
  }

  undo(): boolean {
    return undo(this.core);
  }

  redo(): boolean {
    return redo(this.core);
  }

  /** Whether there is a step to undo (`redo`: to redo). */
  hasHistory(redo = false): boolean {
    return hasHistory(this.core.state, redo);
  }

  placeAt(x: number, y: number, files: DropFile[], final: boolean): PagePlace | null {
    return placeAt(this.core, x, y, files, final);
  }

  dropEdit(edit: string, input: unknown): Promise<string | null> {
    return dropEdit(this.core, edit, input);
  }

  /**
   * Applies changes made elsewhere (a collaborator, an agent, an edit on disk) on top of the current document, with no
   * highlight: an agent's new text plays as typing behind its caret (marks.ts). The caret stays where it was, and focus
   * stays wherever it is. They stay out of this editor's undo history, which is mapped over them: ⌘Z only ever undoes
   * your own edits.
   */
  applyExternal(changes: ChangeSet, agent: TypingAgent | null = null): void {
    if (changes.empty) return;
    const ed = this.core;
    // (A block put in before another stays apart from it: the other one is the element that it was.)
    changes = wholeTags(changes, src(ed));
    const tr = ed.state.update({ changes, annotations: noHistory(), userEvent: "external" });
    const oldSrc = src(ed);
    const oldUnits = ed.units;
    // Convert the browser's text offset to a source position before the old runs are patched.
    // Read only context after the patch. Neither a save nor a script can supply typed words.
    const moved = ed.win?.__ergaReader?.watch?.((line, offset) => {
      for (const run of oldUnits[line]?.runs ?? []) {
        if (offset > run.text.length) {
          offset -= run.text.length;
          continue;
        }
        const pos = changes.mapPos(runPos(run, offset), -1);
        return () => {
          const unit = unitAt(ed.units, pos);
          if (!unit) return null;
          const neighbor = (n: number) =>
            ed.units[n]?.runs
              .map((r) => r.text)
              .join("")
              .replaceAll("\n", " ") ?? "";
          return {
            line: unit.id,
            before: neighbor(unit.id - 1).slice(-600) + "\n" + textIn([unit], unit.contentFrom, pos),
            after: textIn([unit], pos, unit.contentTo) + "\n" + neighbor(unit.id + 1).slice(0, 600),
          };
        };
      }
      return () => null;
    });
    // Measure before moving either the source or the DOM. A replaced block may also lose focus.
    const hadFocus = hasFocus(ed);
    keepView(
      ed,
      () => {
        carrySrc(ed, changes, tr.startState.doc, tr.newDoc);
        ed.state = tr.state;
        ed.typedSpan = stepTypedSpan(ed.typedSpan, { kind: "external", changes });
        mapMarks(ed, changes);
        applyChanges(ed, tr, oldUnits, oldSrc, true);
        if (hadFocus) syncDOMSelection(ed, true);
      },
      changes,
      hadFocus
    );
    moved?.();
    changed(ed);
    notify(ed, { docChanged: true, selectionSet: false, rendered: false, changes, remote: true });
    if (ed.staleSince == null && ed.unshown) ed.staleSince = oldSrc;
    // The view stays where the reader put it: a change off screen is not followed.
    if (agent) playTyping(ed, changes, agent);
    paintMarks(ed);
  }
}

/**
 * The page as a commenter's comments see it, and those of a page with an editor of its own: the browser's own
 * selection (the page has no caret of the text editor's), and no focus to give back.
 */
export const commenterPage = (p: Page) => ({
  selectionNow() {
    const s = p.readSelection()?.main;
    return s ? { from: s.from, to: s.to } : { from: 0, to: 0 };
  },
  textRanges: (from: number, to: number) => p.textRanges(from, to),
  focus() {},
});
