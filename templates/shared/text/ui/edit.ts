// The text editor's edits: the keys through the pure Layer 1 rules (rules.ts, format.ts, markdown.ts), each one
// transaction on the source (via EditorHost.dispatch).

import * as M from "../../../../shared/manuscript";
import { EditorSelection, type Text as Source } from "@codemirror/state";
import type * as C from "../../../../contracts/page/clipboard";
import type { EditorHost, HeldInput } from "../../../../contracts/page/editor";
import type { StoredStyles } from "../../../../contracts/page/source";
import { blockRange, rules, type Intent, type Page, type Step } from "../api/rules";
import * as F from "../api/format";
import * as MD from "../api/markdown";
import { scoped } from "../api/scope";
import { scopeOf } from "./scope";
import type { Gap } from "./space";

/** Text-editor-only mutable state paired with the room-sync host seam (`EditorHost`). */
export interface TextState {
  readonly host: EditorHost;
  /** The styles a style key with no selection set for the text typed next at the caret (format.ts). */
  stored: { at: number; doc: Source; styles: StoredStyles } | null;
  /** Keys and input held while the editor couldn't take them, oldest first (input.ts). */
  held: HeldInput[];
  /** Set while the keys held across the page's reload wait for the caller (input.ts, handOver). */
  holding: boolean;
  /** The text the last Ctrl+K deleted, for Ctrl+Y (input.ts). */
  killed: string;
  /** Element of the unit targeted by a non-cancelable beforeinput, reconciled when the matching input event fires. */
  pendingInputEl: Element | null;
  /** The gap caret, between a block with no text and the next (space.ts), while one stands. */
  gap: Gap | null;
}

/** The page as the editing rules know it (rules.ts): its HTML, its text blocks, and what the page says about them. */
export function page(ts: TextState): Page {
  const h = ts.host;
  return {
    src: h.src(),
    units: h.units,
    decode: h.decoder,
    editable: (u) => h.verify(u),
    open: (u) => !!(h.elOf(u)?.parentElement as HTMLDetailsElement | null)?.open,
  };
}

/** The step for a key by the editing rules (rules.ts), and on a page with scopes by theirs (scope.ts). */
function stepFor(ts: TextState, sel: { anchor: number; head: number }, intent: Intent): Step | "stay" | null {
  const of = scopeOf(ts);
  return of ? scoped(page(ts), of, sel, intent) : rules(page(ts), sel, intent);
}

/** A key, through the editing rules; false if the editor doesn't take it. */
export function apply(ts: TextState, intent: Intent, sel: { anchor: number; head: number } = ts.host.state.selection.main): boolean {
  const step = stepFor(ts, sel, intent);
  if (step && step != "stay") take(ts, step);
  return !!step;
}

/** Whether Tab (`out`: Shift+Tab) would change the text here: for a button's state. */
export function canIndent(ts: TextState, out: boolean): boolean {
  const step = stepFor(ts, ts.host.currentSelection(), { kind: "indent", out });
  return !!step && step != "stay" && step.changes.length > 0;
}

/** Makes a step of the editing rules: one transaction, one undo step as the step says. */
export function take(ts: TextState, step: Step): void {
  const { anchor, head } = step.selection;
  ts.host.dispatch(
    { changes: step.changes, selection: EditorSelection.single(anchor, head ?? anchor), userEvent: step.userEvent, scrollIntoView: true },
    step.undo
  );
}

function typeStored(ts: TextState, pos: number, text: string): boolean {
  const s = ts.stored;
  ts.stored = null;
  if (!s || s.at != pos || s.doc != ts.host.state.doc) return false;
  const step = F.typeWithStored(page(ts), pos, text, s.styles);
  if (!step) return false;
  take(ts, step);
  return true;
}

function typeAtLinkEdge(ts: TextState, pos: number, text: string, userEvent: string): boolean {
  const step = F.typeAtLinkEdge(page(ts), pos, text, userEvent);
  if (!step) return false;
  take(ts, step);
  return true;
}

export function insertText(ts: TextState, text: string, range: { from: number; to: number } | null, userEvent = "input.type"): boolean {
  const h = ts.host;
  const sel = h.currentSelection();
  // The browser's target range is a DOM caret; if it's the same spot as the model's, the model's wins (see sameSpot).
  if (range && range.from == range.to && h.sameSpot(EditorSelection.cursor(range.from), sel)) range = null;
  const { from, to } = blockRange(h.units, range ? range.from : sel.from, range ? range.to : sel.to);
  const done =
    (from == to && userEvent == "input.type" && typeStored(ts, from, text)) ||
    (from == to && (userEvent == "input.type" || userEvent == "input.paste") && typeAtLinkEdge(ts, from, text, userEvent)) ||
    replaceRange(ts, from, to, text, userEvent);
  if (done && userEvent == "input.type" && /^[*_`~)]$/.test(text)) {
    const step = MD.inputRule(page(ts), h.state.selection.main.head);
    if (step) take(ts, step);
  }
  if (done && userEvent == "input.type" && /[ \u00a0]$/.test(text)) {
    const link = MD.linkRule(page(ts), h.state.selection.main.head, h.typedSpan);
    if (link) take(ts, link);
    if (text == " ") {
      const block = MD.blockRule(page(ts), h.state.selection.main.head);
      if (block) take(ts, block);
    }
  }
  return done;
}

/** Replaces [from, to) of the text with typed text (rules.ts, replace); false if it can't be replaced. */
export function replaceRange(ts: TextState, from: number, to: number, text: string, userEvent: string): boolean {
  return apply(ts, { kind: "type", from, to, text, userEvent });
}

/** Backspace / Delete. */
export function deleteChar(ts: TextState, forward: boolean): boolean {
  return apply(ts, { kind: "delete", forward }, ts.host.currentSelection());
}

/** Enter: split the block (Shift: a line break). Markdown rules (enterRule, linkRule) go first. */
export function enter(ts: TextState, shift: boolean): boolean {
  const h = ts.host;
  let sel = h.currentSelection();
  if (sel.empty && !shift) {
    const rule = MD.enterRule(page(ts), sel.head);
    if (rule) {
      take(ts, rule);
      return true;
    }
  }
  if (sel.empty) {
    const link = MD.linkRule(page(ts), sel.head, h.typedSpan, false);
    if (link) {
      take(ts, link);
      sel = h.state.selection.main;
    }
  }
  return apply(ts, { kind: "enter", shift }, sel);
}

/** Tab and Shift+Tab (rules.ts, indent): the editor always takes the key. */
export function indentItem(ts: TextState, out: boolean): boolean {
  apply(ts, { kind: "indent", out }, ts.host.currentSelection());
  return true;
}

/** A paste of blocks, in place of the selection (rules.ts, paste). */
export function pasteBlocks(ts: TextState, blocks: C.Block[]): void {
  apply(ts, { kind: "paste", blocks }, ts.host.currentSelection());
}

export function selectAll(ts: TextState): boolean {
  const h = ts.host;
  const sel = h.currentSelection();
  const u = M.unitAt(h.units, sel.from);
  if (!u) return false;
  const whole = M.textStart(u) == sel.from && M.textEnd(u) == sel.to;
  // (All of the text is all of the caret's scope, on a page with scopes.)
  const of = scopeOf(ts),
    home = of?.(u);
  const editableUnits = h.units.filter((x) => x.runs.some((r) => r.editable && r.text) && (!of || of(x) == home));
  if (!editableUnits.length) return true;
  const range = whole
    ? EditorSelection.single(M.textStart(editableUnits[0]), M.textEnd(editableUnits[editableUnits.length - 1]))
    : EditorSelection.single(M.textStart(u), M.textEnd(u));
  h.dispatch({ selection: range, userEvent: "select" });
  return true;
}
