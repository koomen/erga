// A change to the page's source: one transaction on it, which the page shows in place (render.ts) and its listeners
// hear; the page's own edits (ergaEditor.call); and undo and redo. A page has these with any editor on it: the text
// editor's keys make their changes through them (edit.ts), and a page with an editor of its own makes its edits
// through them alone.

import * as M from "../../shared/manuscript";
import { Transaction, type TransactionSpec } from "@codemirror/state";
import { hasHistory, historyReplaced, undo as historyUndo, redo as historyRedo, isolateHistory } from "./history";
import { HEADING, caretNear, stepTypedSpan, undoOf } from "../../contracts/page/source";
import {
  analyze,
  carrySrc,
  coordsAtPos,
  elOf,
  focus,
  inText,
  noHistory,
  notify,
  readSelection,
  sameSpot,
  src,
  syncDOMSelection,
  type EditorCore,
} from "./core";
import { mapMarks, paintMarks, queuePaint } from "./marks";
import { anchorOff, applyChanges, changed, isStale, requestReload } from "./render";

/**
 * The selection an edit applies to: the DOM's, which is ahead of the model until selectionchange fires. Recording it
 * first keeps the undo history's grouping right (a caret move separates two typing runs).
 */
export function currentSelection(ed: EditorCore) {
  const fromDOM = readSelection(ed);
  if (!fromDOM) return ed.state.selection.main;
  const main = ed.state.selection.main;
  if (sameSpot(ed, fromDOM.main, main)) return main;
  if (fromDOM.main.anchor != main.anchor || fromDOM.main.head != main.head) {
    ed.state = ed.state.update({ selection: fromDOM, userEvent: "select" }).state;
    ed.typedSpan = stepTypedSpan(ed.typedSpan, { kind: "select", empty: fromDOM.main.empty, head: fromDOM.main.head });
  }
  return fromDOM.main;
}

/**
 * The undo steps: an edit that changes tags (Enter, Tab, a join, a paste of blocks), and isn't typing, is a step of
 * its own (source.ts, undoOf), apart from the typing before and after it; CodeMirror's history would join it to them (a
 * "delete" or "input.type" event next to the last, within 500 ms).
 */
function undoStep(ed: EditorCore, spec: TransactionSpec, undo?: "type" | "own"): TransactionSpec {
  if (!undo) {
    const tr = ed.state.update(spec);
    undo = undoOf(src(ed), tr.changes, tr.annotation(Transaction.userEvent) ?? "");
  }
  if (undo != "own") return spec;
  const own = spec.annotations ? (Array.isArray(spec.annotations) ? spec.annotations : [spec.annotations]) : [];
  return { ...spec, annotations: [...own, isolateHistory.of("full")] };
}

export function dispatch(ed: EditorCore, spec: TransactionSpec | Transaction, undo?: "type" | "own"): void {
  if (!(spec instanceof Transaction) && spec.changes) spec = undoStep(ed, spec, undo);
  let tr = spec instanceof Transaction ? spec : ed.state.update(spec);
  // An id is unique in the page: an element an edit here adds (Enter, one of the page's own edits) loses an id the page has already.
  // Edits from elsewhere (the source, an agent, the disk) and undo (a Transaction) stay as they are.
  if (!(spec instanceof Transaction) && tr.docChanged && !tr.isUserEvent("external")) {
    const added: [number, number][] = [];
    tr.changes.iterChangedRanges((_fromA, _toA, from, to) => {
      if (to > from) added.push([from, to]);
    });
    // (Typed text has no id: the whole text is read only when what was added could hold one.)
    const drops = added.some(([from, to]) => M.ID_ATTR.test(tr.newDoc.sliceString(from, to)))
      ? M.duplicateIds(tr.newDoc.toString(), added)
      : [];
    if (drops.length) tr = ed.state.update(spec, { changes: drops, sequential: true });
  }
  const history = tr.isUserEvent("undo") || tr.isUserEvent("redo");
  const keep = !ed.headless && (history || tr.isUserEvent("input.format")) ? ed.text?.holdLine() : undefined;
  const oldUnits = ed.units,
    oldSrc = src(ed);
  // (Dropped files go in where the pointer was: the page stays where the person looks. The browser keeps the first
  // block in view in its place (scroll anchoring): an image that went in before it moved the page by its height, and
  // out of sight. Pete's bug. Off for the drop's layout, as keepView (render.ts) does.)
  const anchored = tr.docChanged && tr.isUserEvent("input.drop") && !ed.headless ? anchorOff(ed.doc?.documentElement) : null;
  carrySrc(ed, tr.changes, tr.startState.doc, tr.newDoc);
  ed.state = tr.state;
  if (tr.docChanged) {
    const ev = tr.annotation(Transaction.userEvent) ?? "";
    ed.typedSpan = stepTypedSpan(
      ed.typedSpan,
      ev.startsWith("input.type")
        ? { kind: "insert", changes: tr.changes }
        : ev.startsWith("delete")
          ? { kind: "delete", changes: tr.changes }
          : { kind: "reset" }
    );
  } else if (tr.selection) {
    const main = tr.state.selection.main;
    ed.typedSpan = stepTypedSpan(ed.typedSpan, { kind: "select", empty: main.empty, head: main.head });
  }
  const showUndo = tr.docChanged && tr.isUserEvent("undo") ? ed.undoFeedback?.prepare(tr.changes) : undefined;
  if (tr.docChanged) {
    const playing = ed.typing.length > 0;
    mapMarks(ed, tr.changes);
    try {
      applyChanges(ed, tr, oldUnits, oldSrc);
    } finally {
      anchored?.();
    }
    // A change the page can't show in place (a script or a style changed): the page is made afresh.
    if (ed.unshown) requestReload(ed, "unshown");
    // Keep an agent's still-hidden words hidden. Otherwise measure peer selections once
    // per frame, after the local text, caret and save have all advanced.
    if (playing) paintMarks(ed);
    else queuePaint(ed);
    caretInText(ed);
  }
  const phrase = ed.doc?.activeElement?.hasAttribute("data-erga-phrase");
  if (!phrase) syncDOMSelection(ed, true);
  if (tr.docChanged) changed(ed);
  // The caret into sight after an edit at it (typing) or one that put it somewhere; not after an edit elsewhere that
  // left it where it was: a click on a to-do's box, a page's own control. (Pete, Dec 15: ticking Cy's line scrolled
  // the page up to the caret, the line near the bottom.)
  // (The caret as the edit left it: caretInText may have moved it since, into the text nearby.)
  const head = tr.newSelection.main.head;
  let atCaret = !!tr.selection;
  tr.changes.iterChangedRanges((_fa, _ta, from, to) => (atCaret ||= from <= head && head <= to));
  if (!phrase && ((tr.docChanged && atCaret && !tr.isUserEvent("input.drop")) || tr.scrollIntoView)) scrollCaretIntoView(ed);
  if (keep) {
    const was = M.unitAt(oldUnits, tr.startState.selection.main.head);
    const now = M.unitAt(ed.units, ed.state.selection.main.head);
    // Undo can take the caret to another block entirely. Only anchor a change of this block's type.
    if (
      was &&
      now &&
      (!history || was.from == now.from) &&
      was.tag != now.tag &&
      (HEADING.test(now.tag) || (HEADING.test(was.tag) && now.tag == "p"))
    ) {
      const el = elOf(ed, now);
      if (el) keep(el);
    }
  }
  showUndo?.();
  ed.lastUndoRedo = history;
  notify(ed, {
    docChanged: tr.docChanged,
    selectionSet: !!tr.selection,
    rendered: false,
    changes: tr.docChanged ? tr.changes : null,
    remote: false,
  });
}

/** A caret the change left outside every text block goes into the nearest one (source.ts, caretNear). */
function caretInText(ed: EditorCore): void {
  const main = ed.state.selection.main;
  const pos = main.empty ? caretNear(ed.units, main.head) : null;
  if (pos != null) ed.state = ed.state.update({ selection: { anchor: pos }, annotations: noHistory() }).state;
}

function scrollCaretIntoView(ed: EditorCore): void {
  const win = ed.win;
  if (ed.headless || !win) return;
  const head = ed.state.selection.main.head;
  const r = coordsAtPos(ed, head);
  if (!r) return;
  // Text in a box that scrolls sideways by itself (a code block's long line, a wide table on a phone): the box goes
  // to the caret. The browser does that for its own edits only.
  const u = M.unitAt(ed.units, head);
  for (let box = u && elOf(ed, u); box && box != ed.doc?.body; box = box.parentElement) {
    if (box.scrollWidth <= box.clientWidth || !/auto|scroll/.test(win.getComputedStyle(box).overflowX)) continue;
    const left = box.getBoundingClientRect().left + box.clientLeft,
      pad = Math.min(24, box.clientWidth / 4);
    if (r.left > left + box.clientWidth - pad) box.scrollLeft += r.left - (left + box.clientWidth - pad);
    else if (r.left < left + pad) box.scrollLeft -= left + pad - r.left;
  }
  const margin = Math.round(win.innerHeight * 0.25);
  if (r.top < 80) win.scrollBy(0, r.top - 80);
  else if (r.bottom > win.innerHeight - margin) win.scrollBy(0, r.bottom - (win.innerHeight - margin));
}

const target = (ed: EditorCore) => ({ state: ed.state, dispatch: (tr: Transaction) => dispatch(ed, tr) });

function runHistory(ed: EditorCore, isRedo: boolean): boolean {
  if (ed.readOnly) {
    ed.config.onNotice?.(
      ed.unshown
        ? "This page is out of date with the saved file. Reload to undo or keep editing."
        : `This page is read-only, so that can't be ${isRedo ? "redone" : "undone"}.`
    );
    return false;
  }
  const ok = (isRedo ? historyRedo : historyUndo)(target(ed));
  if (!ok && historyReplaced(ed.state, isRedo))
    ed.config.onNotice?.(`Nothing to ${isRedo ? "redo" : "undo"} — another edit replaced your last change.`);
  return ok;
}

export function undo(ed: EditorCore): boolean {
  return runHistory(ed, false);
}

export function redo(ed: EditorCore): boolean {
  return runHistory(ed, true);
}

/**
 * Takes the page's own edits (`ergaEditor.call`, page-runtime/inline/page-editing-api.ts): those it asked for before the
 * editor was there, then each as it comes. And answers whether there is a step to undo, and one to redo
 * (`ergaEditor.history`): a page's own Undo button shows it.
 */
export function takePageEdits(ed: EditorCore): void {
  type EditWindow = Window & {
    __ergaCall?: (edit: unknown, input: unknown) => Promise<{ ok: boolean; error?: string }>;
    __ergaCallQueue?: [unknown, unknown, (r: unknown) => void][];
    __ergaHistory?: () => { undo: boolean; redo: boolean };
  };
  const win = ed.win as EditWindow | null;
  if (!win) return;
  const call = (win.__ergaCall = (edit, input) => pageEdit(ed, win, edit, input));
  win.__ergaHistory = () => ({ undo: hasHistory(ed.state), redo: hasHistory(ed.state, true) });
  // (Once the editor stops (the viewer said standby or view), a call waits for the next editor: this one's text is old.)
  ed.cleanup.push(() => (win.__ergaCall = win.__ergaHistory = undefined));
  for (const [edit, input, done] of win.__ergaCallQueue?.splice(0) ?? []) void call(edit, input).then(done);
}

/**
 * One of the page's own edits, from its own controls: its API (in the document's sandbox) gives the change, which the
 * editor makes to the source as the person's own (one undo step), or refuses whole. The page may ask at any time.
 */
async function pageEdit(ed: EditorCore, win: Window, edit: unknown, input: unknown): Promise<{ ok: boolean; error?: string }> {
  const refuse = (error: string) => {
    ed.config.onNotice?.(
      `The page asked for an edit that can't be made: ${error}`,
      `The page's own edit (ergaEditor.call) was refused: “${error}”. Fix the page's API module or its script so its edits work.`
    );
    return { ok: false, error };
  };
  // (A person who may comment and not edit: no edit of the page's own either, and nothing to tell them.)
  if (ed.config.comment) return { ok: false, error: "a person who may only comment makes no edit." };
  if (typeof edit != "string" || !edit) return refuse("ergaEditor.call takes the edit's name, then its input.");
  if (!ed.config.pageEdit) return refuse("this editor can't make the page's own edits.");
  const html = src(ed);
  const r = await ed.config.pageEdit(html, edit, input);
  if ("error" in r) return refuse(r.error);
  if (ed.stopped || win != ed.win || src(ed) != html) return refuse("the page changed while its edit was made. Try once more.");
  make(ed, r.changes, "input.page", r.caret, r.still);
  return { ok: true };
}

/**
 * Changes to the source from controls on the page (its own edits: ergaEditor.call), made as the person's own: one undo
 * step, and the caret where the change is, so typing and undo go on from there; new text selected, to type over it.
 * `caret`: where it goes instead, in the text block at or after `at` (in the new text), and whether that block's text is selected.
 * `still`: the caret stays where it is (attributes alone changed: a frame's size. The next key would else type over
 * the text after the tag: the frame's name). So does the focus, if a control of the page's has it and not the text:
 * no caret comes back, and on a phone no keyboard.
 */
export function make(
  ed: EditorCore,
  changes: { from: number; to: number; insert: string }[],
  userEvent = "input.page",
  caret?: { at: number; select: boolean },
  still?: boolean
): void {
  if (!changes.length) return;
  const set = ed.state.changes(changes);
  const inserted = changes.find((c) => c.insert.trim());
  const at = caret?.at ?? set.mapPos((inserted ?? changes[0]).from, -1);
  const select = caret?.select ?? !!inserted;
  // (A page with an editor of its own has no text blocks, and so no caret of the text editor's to place.)
  const nextUnits = ed.text ? analyze(ed, set.apply(ed.state.doc).toString()).units : [];
  const u = nextUnits.find((x) => x.to > at && x.runs.some((r) => r.editable)) ?? nextUnits.at(-1);
  const selection = u && !still ? (select ? { anchor: M.textStart(u), head: M.textEnd(u) } : { anchor: M.textEnd(u) }) : undefined;
  const spec = { changes: set, ...(selection ? { selection } : {}), userEvent };
  const kept = !!still && fromControl(ed, () => dispatch(ed, spec));
  if (!kept) dispatch(ed, spec);
  // (The page's script draws its controls on the new elements: shared/instructions.ts, "page-api".)
  if (isStale(ed) || ed.unshown) requestReload(ed, "page-edit");
  if (!kept) focus(ed);
}
/**
 * Runs a change that a control of the page's asked for, if that control has the focus and not the text: the focus
 * stays there, as if the text was left (Escape) for the time of the change. Answers whether it ran.
 */
function fromControl(ed: EditorCore, run: () => void): boolean {
  if (!ed.doc?.hasFocus() || inText(ed) || ed.leftText) return false;
  ed.leftText = true;
  try {
    run();
  } finally {
    ed.leftText = false;
  }
  return true;
}
