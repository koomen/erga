// A page's scopes on the page itself (api/scope.ts has the keys' rules): which element is one, by the selector the
// page's own script gave (ergaEditor.register({ text: true, scope }): page-runtime/inline/page-editing-api.ts), and
// the selection, which stays in one: a key that moves the caret stops at its scope's edge, and a selection that a
// drag or Shift+click pulls out of its scope ends at the edge too. A click puts the caret in any scope.
//
// The two values here (`from`, `down`) are no machine of states: each lives from one event to the next. The one timer
// (clamp's `tries`) stands for an event that the editor does not give: "the last key's work is done". The page says
// only once that the selection changed, and that may come while the editor still writes; with no second look, a fast
// key leaves the selection outside its scope.

import { EditorSelection } from "@codemirror/state";
import * as M from "../../../../shared/manuscript";
import type { ScopeOf } from "../api/scope";
import type { TextState } from "./edit";

type ScopeWindow = Window & { __ergaScope?: () => string | null };

/** The page's scopes, or null on a page that names none. */
export function scopeOf(ts: TextState): ScopeOf | null {
  const h = ts.host,
    selector = (h.win as ScopeWindow | null)?.__ergaScope?.();
  if (!selector) return null;
  return (u) => {
    try {
      for (let n: M.ElementNode | null = u.node; n; n = n.parent) if (h.nodeOf(n)?.matches(selector)) return n;
    } catch {}
    return null;
  };
}

/** The keys that move the caret: it stays in the scope it is in when one goes down. */
const MOVES = /^(Arrow|Home$|End$|Page)/;

/** Keeps the selection in one scope, from now on. */
export function bindScope(ts: TextState): void {
  const h = ts.host,
    doc = h.doc!;
  const on = (type: string, f: (e: Event) => void, capture = true) => h.onCleanup(h.listenAsEditor(doc, type, f, capture));
  /** A scope's element on the page: the same one after the source is read again. */
  const elOf = (of: ScopeOf, u: M.Unit | null) => {
    const node = u && of(u);
    return node ? (h.nodeOf(node) ?? null) : null;
  };
  const elAt = (of: ScopeOf, pos: number) => elOf(of, M.unitAt(h.units, pos));
  /**
   * The scope the caret was in when the first of a run of keys that move it went down. (Not each key's own: a key held
   * down comes again before the page says where the last one took the caret.) Only until the page says where the
   * caret is, or another key goes down: the page's own script may put the caret in another scope (a deck's Tab).
   */
  let from: Element | null = null,
    /** A pointer is down: its drag selects as the browser has it, and the selection is put right when it lets go. */
    down = false;
  // (On the window: a page that takes a key for itself stops it before the document, and this must know of it.)
  const keydown = (e: KeyboardEvent) => {
    if (/^(Shift|Meta|Control|Alt)$/.test(e.key)) return;
    // (The caret as the page has it now: the editor may not have read the last typed letter yet.)
    const selector = MOVES.test(e.key) ? (h.win as ScopeWindow | null)?.__ergaScope?.() : null,
      at = doc.getSelection()?.focusNode;
    try {
      from = selector ? (from ?? (at instanceof Element ? at : at?.parentElement)?.closest(selector) ?? null) : null;
    } catch {
      from = null;
    }
    down = false;
  };
  doc.defaultView!.addEventListener("keydown", keydown, true);
  h.onCleanup(() => doc.defaultView?.removeEventListener("keydown", keydown, true));
  on("pointerdown", () => ((from = null), (down = true)));
  // (After the editor's own listener, input.ts: the editor's selection is the page's by now.)
  const clamp = (tries = 8) => {
    const of = scopeOf(ts);
    if (!of || down) return;
    if (h.writingSelection || h.composing || h.rendering || !h.readSelection()) {
      // (The editor is at work on the key before: again when it is done, while a key's scope waits.)
      if (from && tries) setTimeout(() => clamp(tries - 1), 30);
      return;
    }
    // (A key's scope first: the key before it may have left the scope, and this one selects from there.)
    const main = h.currentSelection(),
      home = from ?? elAt(of, main.anchor),
      mine = h.units.filter((u) => elOf(of, u) == home);
    from = null;
    if (!home || !mine.length) return;
    const lo = M.textStart(mine[0]),
      hi = M.textEnd(mine[mine.length - 1]),
      [anchor, head] = [main.anchor, main.head].map((pos) => Math.max(lo, Math.min(hi, pos)));
    if (anchor == main.anchor && head == main.head) return;
    h.dispatch({ selection: EditorSelection.single(anchor, head), userEvent: "select" });
    h.syncDOMSelection(true);
  };
  on("selectionchange", () => clamp(), false);
  for (const type of ["pointerup", "pointercancel"]) on(type, () => ((down = false), clamp()), false);
}
